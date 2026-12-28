//! Shared headless-agent spawn + stream core.
//!
//! Both the chat session manager (`session.rs`) and the auto-loop runner
//! (`looprunner`) spawn a headless coding agent — `claude -p --output-format
//! stream-json …`, `codex exec --json …` or `opencode run --format json …` —
//! stream each parsed JSON line to the webview as `agent:stream:<runId>`, and
//! need the same cancellation semantics (kill the whole process *group*: the
//! agent spawns the MCP server as a child, so a plain SIGKILL on the parent
//! would orphan it). This module is that single implementation.
//!
//! The backend only changes two things here: which binary we spawn, and which
//! JSON vocabulary we read off stdout. Everything else — process-group kill,
//! stdin prompt, stderr tail, the [`ExitInfo`] contract — is shared, and the
//! webview receives whichever raw lines the CLI produced (its reducer handles
//! all three shapes).
//!
//! `spawn_streaming` returns a [`ChildHandle`] (for cancellation) plus a
//! `JoinHandle<ExitInfo>` the caller can either **await** (the loop drives
//! turns sequentially and consumes the `ExitInfo`) or **detach** (chat fires
//! its terminal `agent:done`/`agent:error` events off the reader task). The
//! core itself only emits the streaming events; terminal events are the
//! caller's concern.

use crate::agent::Backend;
use crate::error::{AppError, AppResult};
use std::collections::BTreeMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Mutex as AsyncMutex;
use tokio::task::JoinHandle;

/// Fields captured off a run's stream, returned when it exits.
#[derive(Debug, Default, Clone)]
pub struct ExitInfo {
    pub session_id: Option<String>,
    /// Turn cost in USD. `None` for backends that don't price a turn (Codex
    /// reports tokens instead) — distinct from `Some(0.0)`, which would mean a
    /// genuinely free turn and would silently defeat the loop's cost cap.
    pub cost_usd: Option<f64>,
    /// Total tokens for the run, when the backend reports them (Codex).
    pub tokens: Option<u64>,
    pub is_error: bool,
    pub result_text: Option<String>,
    /// Explicit error payload from the agent protocol, kept separate from the
    /// last assistant message so a partial result is never shown as the cause.
    pub error_text: Option<String>,
    pub num_turns: Option<u64>,
    /// A terminal "the run produced an answer" line was seen.
    pub result_seen: bool,
    /// The run was cancelled via its [`ChildHandle`] (killed process tree).
    pub cancelled: bool,
    pub exit_code: Option<i32>,
    /// Last ~4 KiB of stderr, for crash diagnostics.
    pub stderr_tail: String,
    /// Why the startup watchdog killed the run. Set only when the agent never
    /// wrote a line, which is also the case where there is no stderr and no
    /// meaningful exit code to explain the failure from.
    pub startup_failure: Option<String>,
}

/// The runs in flight, by pid, for [`stop_all`].
static LIVE: Mutex<BTreeMap<u32, Backend>> = Mutex::new(BTreeMap::new());

/// Stop every run in flight. For when the app exits: each child leads its own
/// process group, so it would otherwise finish its task with nobody watching.
pub fn stop_all() {
    // On Windows it still does: `taskkill /T` could take down an Editor that the
    // agent has opened, unsaved scenes included.
    #[cfg(unix)]
    for (pid, backend) in LIVE.lock().unwrap().iter() {
        terminate_tree(*backend, *pid);
    }
}

/// Handle to a live child, enough to cancel it. Cheap to clone.
#[derive(Clone)]
pub struct ChildHandle {
    backend: Backend,
    child: Arc<AsyncMutex<tokio::process::Child>>,
    cancelled: Arc<AtomicBool>,
    /// Process-group leader pid (== child pid; we spawn it in its own group).
    pid: Option<u32>,
}

impl ChildHandle {
    /// Mark cancelled (so the reader reports `cancelled: true`) and kill the
    /// whole process tree. No-op if the child already exited.
    pub async fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        kill_tree(self.backend, self.pid, self.child.clone()).await;
    }
}

/// Spawn a headless `backend` run for `project` with `args` (everything after
/// the program name; the prompt is fed via stdin, not argv). Each parsed JSON
/// line is emitted as `agent:stream:<run_id>`; non-JSON lines go to `debug:raw`.
///
/// An OpenCode child also gets the app-managed `opencode.json` (its MCP server +
/// read-only agent definitions) written here and handed over as
/// `OPENCODE_CONFIG`, since `opencode run` has no `--mcp-config` flag. It is
/// keyed by project, so concurrently prepared projects can't collide.
///
/// Returns the cancellation handle and the reader task's join handle, which
/// resolves to the captured [`ExitInfo`] once the child exits.
pub async fn spawn_streaming(
    app: AppHandle,
    backend: Backend,
    run_id: String,
    project: &Path,
    args: Vec<String>,
    prompt: String,
) -> AppResult<(ChildHandle, JoinHandle<ExitInfo>)> {
    // Spawning is synchronous and can block for seconds before the child even
    // exists: Claude's pre-flight `auth status` is itself a subprocess we wait
    // on. Off the async workers, so one slow start can't stall everything else
    // the runtime is driving.
    let project = project.to_path_buf();
    tokio::task::spawn_blocking(move || spawn_child(app, backend, run_id, &project, args, prompt))
        .await
        .map_err(|e| AppError::Other(format!("could not start the agent: {e}")))?
}

fn spawn_child(
    app: AppHandle,
    backend: Backend,
    run_id: String,
    project: &Path,
    args: Vec<String>,
    prompt: String,
) -> AppResult<(ChildHandle, JoinHandle<ExitInfo>)> {
    let opencode_config = match backend {
        Backend::Opencode => Some(crate::mcpconfig::ensure_opencode_config(&app, project)?),
        _ => None,
    };
    let mut child = {
        // Reuse proc's PATH augmentation + no-window handling, then override
        // the stdio it nulls (we write the prompt and read the stream).
        let mut std_cmd = crate::proc::command(backend.bin())?;
        std_cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .current_dir(project)
            .args(&args);
        // OpenCode has no `--config` flag; its agent + MCP definitions reach
        // the child through this env var, merged over the user's global config.
        if let Some(path) = &opencode_config {
            std_cmd.env("OPENCODE_CONFIG", path);
        }
        if backend == Backend::Claude {
            // Sub-agents start in the background unless the model asks otherwise.
            // The lead would go on to verify while they still edit, and the run
            // would report one result per wake-up instead of one at the end.
            std_cmd.env("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "1");
            // Pyrite's generate → render → review loop runs for minutes; give
            // Claude's MCP client room to wait for it unless the user set a limit.
            let pyrite = args
                .iter()
                .flat_map(|arg| arg.split(','))
                .any(|tool| tool == "mcp__pyrite");
            if pyrite && std::env::var_os("MCP_TOOL_TIMEOUT").is_none() {
                std_cmd.env("MCP_TOOL_TIMEOUT", "1800000");
            }
        }
        // Use each CLI's own stored login rather than provider keys inherited
        // from the app's launch environment. A stray key could silently switch
        // the account and billing path for a non-interactive run. The guard's
        // scope deliberately ends immediately after spawn.
        let _credential_guard = match backend {
            Backend::Claude => {
                let guard = crate::claudeauth::configure_child(&mut std_cmd)?;
                if args.iter().any(|arg| arg == "--effort") {
                    crate::claudeauth::prefer_cli_effort(&mut std_cmd);
                }
                Some(guard)
            }
            Backend::Codex => {
                crate::codexauth::isolate_child_environment(&mut std_cmd);
                None
            }
            Backend::Opencode => None,
        };
        // Own process group so cancellation can kill the whole tree (the agent
        // + its MCP server child) with a single group signal.
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            std_cmd.process_group(0);
        }

        let mut cmd = tokio::process::Command::from(std_cmd);
        cmd.kill_on_drop(true);
        cmd.spawn()
            .map_err(|e| AppError::Other(format!("could not start {}: {e}", backend.label())))
    }?;

    let pid = child.id();
    LIVE.lock().unwrap().extend(pid.map(|pid| (pid, backend)));
    let child_stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    // Prompt → stdin, then EOF so the agent starts working.
    if let Some(mut sin) = child_stdin {
        tokio::spawn(async move {
            let _ = sin.write_all(prompt.as_bytes()).await;
            let _ = sin.shutdown().await;
        });
    }

    let child = Arc::new(AsyncMutex::new(child));
    let cancelled = Arc::new(AtomicBool::new(false));
    let handle = ChildHandle {
        backend,
        child: child.clone(),
        cancelled: cancelled.clone(),
        pid,
    };

    let join = tokio::spawn(async move {
        let mut captured = Captured::default();
        let mut startup_failure = None;
        // Drain stderr concurrently. Reading it only after stdout reaches EOF
        // can deadlock when a CLI fills the stderr pipe while stdout stays open.
        let stderr_task = tokio::spawn(async move {
            match stderr {
                Some(err) => read_tail(err).await,
                None => String::new(),
            }
        });

        if let Some(out) = stdout {
            let mut lines = BufReader::new(out).split(b'\n');
            let mut pending = match first_line(&mut lines, backend, startup_timeout(backend)).await
            {
                Ok(line) => line,
                Err(reason) => {
                    // Kill the group, not just the child: the agent's MCP server
                    // is the thing most likely to be wedged, and it is a child.
                    kill_tree(backend, pid, child.clone()).await;
                    startup_failure = Some(reason);
                    None
                }
            };
            while let Some(line) = pending {
                if !line.trim().is_empty() {
                    match serde_json::from_str::<serde_json::Value>(&line) {
                        Ok(value) => {
                            capture(backend, &mut captured, &value);
                            let _ = app.emit(&format!("agent:stream:{run_id}"), &value);
                        }
                        Err(_) => {
                            // Non-JSON line — surface only to the debug drawer.
                            let _ = app.emit(
                                "debug:raw",
                                serde_json::json!({ "runId": run_id, "line": line }),
                            );
                        }
                    }
                }
                pending = next_line(&mut lines).await;
            }
        }

        let stderr_tail = stderr_task.await.unwrap_or_default();
        let status = child.lock().await.wait().await;
        if let Some(pid) = pid {
            LIVE.lock().unwrap().remove(&pid);
        }
        let exit_code = status.ok().and_then(|s| s.code());

        ExitInfo {
            session_id: captured.session_id,
            cost_usd: captured.cost_usd,
            tokens: captured.tokens,
            is_error: captured.is_error,
            result_text: captured.result_text,
            error_text: captured.error_text,
            num_turns: captured.num_turns,
            result_seen: captured.result_seen,
            cancelled: cancelled.load(Ordering::SeqCst),
            exit_code,
            stderr_tail,
            startup_failure,
        }
    });

    Ok((handle, join))
}

/// Escalating group kill: SIGTERM the groups, then SIGKILL after 3s (unix);
/// `taskkill /T /F` the tree on Windows. Falls back to killing just the child
/// if we somehow don't have a pid.
async fn kill_tree(
    backend: Backend,
    pid: Option<u32>,
    child: Arc<AsyncMutex<tokio::process::Child>>,
) {
    let Some(pid) = pid else {
        let _ = child.lock().await.start_kill();
        return;
    };
    let stopping = tokio::task::spawn_blocking(move || terminate_tree(backend, pid)).await;
    #[cfg(unix)]
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(3)).await;
        signal(&stopping.unwrap_or_default(), libc::SIGKILL);
        let _ = child.lock().await.start_kill();
    });
    #[cfg(windows)]
    let _ = stopping;
}

/// Ask a run to stop, and return the process groups that were asked.
#[cfg(unix)]
fn terminate_tree(backend: Backend, pid: u32) -> Vec<i32> {
    let mut ps = std::process::Command::new("/bin/ps");
    ps.args(["axo", "pid=,ppid=,pgid=,comm="]);
    let processes = crate::proc::output_with_timeout(ps, Duration::from_secs(2))
        .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
        .unwrap_or_default();
    let groups = process_groups(backend, pid as i32, &processes);
    signal(&groups, libc::SIGTERM);
    groups
}

#[cfg(windows)]
fn terminate_tree(_backend: Backend, pid: u32) {
    let mut cmd = std::process::Command::new("taskkill");
    cmd.args(["/T", "/F", "/PID", &pid.to_string()]);
    crate::proc::no_window(&mut cmd);
    let _ = cmd.spawn();
}

#[cfg(unix)]
fn signal(groups: &[i32], signal: i32) {
    for group in groups {
        // Negative pid targets the whole process group.
        unsafe {
            libc::kill(-group, signal);
        }
    }
}

/// The groups that make up the run `pid` leads: its own, and those its CLI's
/// children lead. Codex and OpenCode start every shell command in a group of its
/// own and leave it running when they are stopped. Processes further down don't
/// count: an Editor that the MCP server launched has to survive a cancel.
#[cfg(unix)]
fn process_groups(backend: Backend, pid: i32, processes: &str) -> Vec<i32> {
    let mut groups = vec![pid];
    // npm's launcher script runs the real binary as its child.
    let mut cli = vec![pid];
    while let Some(parent) = cli.pop() {
        for process in processes.lines() {
            let mut ids = process.split_whitespace().map_while(|id| id.parse().ok());
            let (Some(child), Some(started_by), Some(group)) = (ids.next(), ids.next(), ids.next())
            else {
                continue;
            };
            if started_by != parent {
                continue;
            }
            if group == child {
                groups.push(group);
            }
            if process.trim_end().rsplit(['/', ' ']).next() == Some(backend.bin()) {
                cli.push(child);
            }
        }
    }
    groups
}

/// How long a backend may stay completely silent before we call the run dead.
/// Codex gets no deadline of its own: it already enforces `startup_timeout_sec`
/// on its MCP servers and reports that failure itself.
fn startup_timeout(backend: Backend) -> Option<Duration> {
    match backend {
        Backend::Claude => Some(Duration::from_secs(60)),
        Backend::Codex => None,
        Backend::Opencode => Some(Duration::from_secs(60)),
    }
}

/// The next stdout line, or `None` at EOF. Bytes that aren't UTF-8 (a Windows
/// `.cmd` shim prints in the console's code page) are replaced: tokio's `Lines`
/// makes them an error, and stopping there leaves the agent writing into a pipe
/// nobody reads.
async fn next_line<R>(lines: &mut tokio::io::Split<R>) -> Option<String>
where
    R: tokio::io::AsyncBufRead + Unpin,
{
    let mut line = lines.next_segment().await.ok().flatten()?;
    if line.last() == Some(&b'\r') {
        line.pop();
    }
    Some(
        String::from_utf8(line)
            .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned()),
    )
}

/// Wait for the run's first stream line, on a clock.
///
/// A CLI that starts but never speaks — a wedged MCP server handshake is the
/// usual cause — leaves this reader parked on `next_line` indefinitely, and the
/// UI showing "Thinking…" for as long as the user is willing to watch. Only the
/// *first* line is timed: once the agent is talking, a long silence is just a
/// long tool call and killing it would be wrong.
async fn first_line<R>(
    lines: &mut tokio::io::Split<R>,
    backend: Backend,
    limit: Option<Duration>,
) -> Result<Option<String>, String>
where
    R: tokio::io::AsyncBufRead + Unpin,
{
    let Some(limit) = limit else {
        return Ok(next_line(lines).await);
    };
    match tokio::time::timeout(limit, next_line(lines)).await {
        Ok(line) => Ok(line),
        Err(_) => Err(format!(
            "{} produced no output for {}s — it may be stuck starting an MCP server; \
             check that the project's MCP config is valid.",
            backend.label(),
            limit.as_secs()
        )),
    }
}

/// Fields pulled off the stream for the `ExitInfo` / terminal events. Written by
/// whichever backend's `capture` is driving; shared so both normalize onto one
/// shape.
#[derive(Default)]
pub struct Captured {
    pub session_id: Option<String>,
    pub cost_usd: Option<f64>,
    pub tokens: Option<u64>,
    pub is_error: bool,
    pub result_text: Option<String>,
    pub error_text: Option<String>,
    pub num_turns: Option<u64>,
    pub result_seen: bool,
}

/// Pull the fields we need off each stream line, per the backend's vocabulary.
fn capture(backend: Backend, c: &mut Captured, v: &serde_json::Value) {
    match backend {
        Backend::Claude => capture_claude(c, v),
        Backend::Codex => crate::agent::codex::capture(c, v),
        Backend::Opencode => crate::agent::opencode::capture(c, v),
    }
}

fn capture_claude(c: &mut Captured, v: &serde_json::Value) {
    match v.get("type").and_then(|t| t.as_str()) {
        Some("system") if v.get("subtype").and_then(|s| s.as_str()) == Some("init") => {
            if let Some(sid) = v.get("session_id").and_then(|s| s.as_str()) {
                c.session_id = Some(sid.to_string());
            }
        }
        Some("result") => {
            c.result_seen = true;
            if let Some(sid) = v.get("session_id").and_then(|s| s.as_str()) {
                c.session_id = Some(sid.to_string());
            }
            // `total_cost_usd` includes the turns before a `--resume`, so adding
            // it up over a chat or a loop counts the first turns again and again.
            // CLIs that report only that still count that way.
            let since_last_result = v
                .get("model_usage_since_last_result")
                .and_then(|models| models.as_object());
            if let Some(models) = since_last_result {
                let cost: f64 = models
                    .values()
                    .filter_map(|model| model.get("costUSD").and_then(|n| n.as_f64()))
                    .sum();
                c.cost_usd = Some(c.cost_usd.unwrap_or(0.0) + cost);
            } else if let Some(cost) = v.get("total_cost_usd").and_then(|n| n.as_f64()) {
                c.cost_usd = Some(cost);
            }
            c.is_error = v.get("is_error").and_then(|b| b.as_bool()).unwrap_or(false);
            if let Some(r) = v.get("result").and_then(|s| s.as_str()) {
                c.result_text = Some(r.to_string());
                if c.is_error {
                    c.error_text = Some(r.to_string());
                }
            }
            if let Some(n) = v.get("num_turns").and_then(|n| n.as_u64()) {
                c.num_turns = Some(n);
            }
        }
        _ => {}
    }
}

/// Keep the last ~4KiB of a child's stderr for the crash-diagnostics payload.
async fn read_tail<R: tokio::io::AsyncRead + Unpin>(mut r: R) -> String {
    const CAP: usize = 4096;
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match r.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() > CAP {
                    let drop = buf.len() - CAP;
                    buf.drain(..drop);
                }
            }
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

/// Best-effort human message when the agent dies without producing a result. The
/// webview's `errorMessages.ts` refines this further from the raw tail.
pub fn friendly_spawn_error(backend: Backend, stderr_tail: &str, exit_code: Option<i32>) -> String {
    let lower = stderr_tail.to_lowercase();
    // The options come from us, so the CLI is older than this app needs.
    if lower.contains("error: unknown option") || lower.contains("error: unexpected argument") {
        return format!(
            "This version of the {} CLI is too old — go to Settings → Install CLI to update it.",
            backend.label()
        );
    }
    if lower.contains("not logged in")
        || lower.contains("api key")
        || lower.contains("oauth")
        || lower.contains("401")
        || lower.contains("unauthorized")
        || lower.contains("authentication")
    {
        return match backend {
            Backend::Claude => "Your connection expired — go to Settings → Re-pair account.".into(),
            Backend::Codex => "Codex isn't signed in — go to Settings → Sign in to Codex.".into(),
            Backend::Opencode => {
                "OpenCode has no usable provider — go to Settings → Providers to add an API key."
                    .into()
            }
        };
    }
    if lower.contains("enoent") || lower.contains("not found") {
        return format!(
            "The {} CLI couldn't start. It may not be installed.",
            backend.label()
        );
    }
    // A Windows startup failure exits with an NTSTATUS and writes nothing, so
    // the raw code is all we'd otherwise have to show.
    if let Some(reason) =
        exit_code.and_then(|code| crate::proc::launch_failure(backend.label(), code as u32))
    {
        return reason;
    }
    match exit_code {
        Some(code) => format!(
            "{} stopped unexpectedly (exit code {code}).",
            backend.label()
        ),
        None => format!("{} stopped unexpectedly.", backend.label()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auth_failures_point_at_the_right_sign_in() {
        let claude = friendly_spawn_error(Backend::Claude, "Error: not logged in", Some(1));
        assert!(claude.contains("Re-pair"));
        let codex = friendly_spawn_error(Backend::Codex, "401 Unauthorized", Some(1));
        assert!(codex.contains("Sign in to Codex"));
        let opencode = friendly_spawn_error(Backend::Opencode, "no api key", Some(1));
        assert!(opencode.contains("Providers"));
    }

    #[test]
    fn a_cli_that_does_not_know_our_options_is_called_too_old() {
        // As Claude Code 2.0.28 and codex-cli 0.173.0 print it.
        for (backend, stderr) in [
            (Backend::Claude, "error: unknown option '--tools'\n"),
            (Backend::Codex, "error: unexpected argument '--x' found\n"),
        ] {
            let msg = friendly_spawn_error(backend, stderr, Some(1));
            assert!(msg.contains(backend.label()), "{msg}");
            assert!(msg.contains("too old"), "{msg}");
        }
    }

    #[test]
    fn a_windows_startup_failure_is_explained_not_printed_as_a_negative_code() {
        // 0xC0000142 (STATUS_DLL_INIT_FAILED) as std's signed exit code.
        let msg = friendly_spawn_error(Backend::Claude, "", Some(-1_073_741_502));
        assert!(msg.contains("0xC0000142"), "{msg}");
        assert!(!msg.contains("-1073741502"), "{msg}");
    }

    #[cfg(unix)]
    #[test]
    fn quitting_stops_a_run_and_the_processes_it_started() {
        use std::io::Read;
        use std::os::unix::process::CommandExt;
        let mut child = std::process::Command::new("/bin/sh")
            // `set -m` gives the job a group of its own, as Codex does.
            .args(["-c", "set -m; sleep 30 & echo started; wait"])
            .stdout(Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        let mut stdout = child.stdout.take().unwrap();
        stdout.read_exact(&mut [0u8; 8]).unwrap();
        LIVE.lock().unwrap().insert(child.id(), Backend::Codex);

        let start = std::time::Instant::now();
        stop_all();

        // EOF only comes once the `sleep` holding the pipe is gone too.
        stdout.read_to_end(&mut Vec::new()).unwrap();
        LIVE.lock().unwrap().remove(&child.id());
        assert!(!child.wait().unwrap().success());
        assert!(start.elapsed() < Duration::from_secs(20));
    }

    #[cfg(unix)]
    #[test]
    fn a_cancel_reaches_shell_commands_but_not_an_editor_the_mcp_server_launched() {
        let processes = "
            200     1   200 codex
            210   200   210 node
            211   210   211 /Applications/Unity Hub/Unity.app/Contents/MacOS/Unity
            220   200   220 /bin/zsh
            221   220   220 sleep
            300     1   300 node
            301   300   300 /opt/homebrew/lib/node modules/bin/opencode
            310   301   300 node
            311   310   311 /Applications/Godot.app/Contents/MacOS/Godot
            320   301   320 /bin/zsh
            400     1   400 /bin/zsh";
        assert_eq!(
            process_groups(Backend::Codex, 200, processes),
            [200, 210, 220]
        );
        assert_eq!(
            process_groups(Backend::Opencode, 300, processes),
            [300, 320]
        );
        // Without a process list the run's own group still goes.
        assert_eq!(process_groups(Backend::Codex, 200, ""), [200]);
    }

    #[test]
    fn missing_binary_names_the_selected_backend() {
        let msg = friendly_spawn_error(Backend::Codex, "ENOENT", None);
        assert!(msg.contains("Codex CLI"));
    }

    #[tokio::test]
    async fn a_run_that_never_says_anything_is_reported_not_waited_on() {
        // The write half stays alive and silent, so the reader would otherwise
        // block here forever.
        let (silent, _writer) = tokio::io::duplex(64);
        let mut lines = BufReader::new(silent).split(b'\n');

        let reason = first_line(&mut lines, Backend::Claude, Some(Duration::from_millis(20)))
            .await
            .expect_err("a silent start must not hang the reader");

        assert!(reason.contains("MCP"), "{reason}");
        assert!(reason.starts_with("Claude produced no output"), "{reason}");
    }

    #[tokio::test]
    async fn the_first_line_is_returned_when_it_arrives_in_time() {
        let (reader, mut writer) = tokio::io::duplex(64);
        writer.write_all(b"{\"type\":\"system\"}\n").await.unwrap();
        let mut lines = BufReader::new(reader).split(b'\n');

        let first = first_line(&mut lines, Backend::Claude, Some(Duration::from_secs(5)))
            .await
            .expect("a talking child is not a failure");

        assert_eq!(first.as_deref(), Some("{\"type\":\"system\"}"));
    }

    #[tokio::test]
    async fn a_line_that_is_not_utf8_does_not_end_the_stream() {
        let output: &[u8] = b"Ung\x81ltiger Befehl\r\n{\"type\":\"result\"}\n";
        let mut lines = BufReader::new(output).split(b'\n');

        let garbled = next_line(&mut lines).await.expect("the line itself");
        assert_eq!(garbled, "Ung\u{fffd}ltiger Befehl");
        assert_eq!(
            next_line(&mut lines).await.as_deref(),
            Some("{\"type\":\"result\"}")
        );
        assert_eq!(next_line(&mut lines).await, None);
    }

    #[test]
    fn claude_and_opencode_get_our_own_startup_deadline_but_codex_does_not() {
        assert_eq!(
            startup_timeout(Backend::Claude),
            Some(Duration::from_secs(60))
        );
        assert_eq!(
            startup_timeout(Backend::Opencode),
            Some(Duration::from_secs(60))
        );
        assert_eq!(startup_timeout(Backend::Codex), None);
    }

    #[test]
    fn claude_capture_reads_result_line() {
        let mut c = Captured::default();
        capture(
            Backend::Claude,
            &mut c,
            &serde_json::json!({"type":"system","subtype":"init","session_id":"s1"}),
        );
        capture(
            Backend::Claude,
            &mut c,
            &serde_json::json!({"type":"result","total_cost_usd":0.42,"is_error":false,
                "result":"ok","num_turns":3,"session_id":"s1"}),
        );
        assert_eq!(c.session_id.as_deref(), Some("s1"));
        assert_eq!(c.cost_usd, Some(0.42));
        assert!(c.result_seen);
        assert_eq!(c.num_turns, Some(3));
    }

    #[test]
    fn a_resumed_claude_run_reports_only_its_own_cost() {
        // The second turn of a session, as CLI 2.1.358 printed it.
        let mut c = Captured::default();
        capture(
            Backend::Claude,
            &mut c,
            &serde_json::json!({"type":"result","is_error":false,"result":"2","session_id":"s1",
                "total_cost_usd":0.00090873,
                "model_usage_since_last_result":{"claude-haiku-5-5":{"costUSD":0.00006762}}}),
        );
        assert_eq!(c.cost_usd, Some(0.00006762));
    }
}
