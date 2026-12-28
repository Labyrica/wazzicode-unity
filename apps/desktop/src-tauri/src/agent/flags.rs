//! Build the argument vector for a headless agent run.
//!
//! [`build_args`] dispatches on the selected [`Backend`]: the Claude builder
//! lives here (verified against Claude Code CLI 2.1.358), the Codex one in
//! [`crate::agent::codex`], the OpenCode one in [`crate::agent::opencode`].
//! Neither passes the prompt as an argument — it's written to the child's stdin
//! (see `spawn.rs`).

use crate::agent::subagents;
use crate::agent::AgentRunOptions;
use crate::agent::Backend;
use crate::mcpconfig::McpEntry;
use crate::store::settings::Settings;
use std::path::Path;

/// Per-run inputs, distinct from the persisted `Settings`. Carries the MCP
/// server in both renderings because the backends consume it differently:
/// Claude reads the JSON file, Codex takes TOML `-c` overrides built from the
/// entry, OpenCode gets a whole app-managed `opencode.json` (agent + MCP)
/// handed to the child as `OPENCODE_CONFIG` at spawn time. All describe the
/// same server (see `mcpconfig`).
pub struct FlagInput<'a> {
    /// App-managed `--mcp-config` file (Claude). The `--agents` file sits next
    /// to it (see [`crate::agent::subagents::agents_file`]).
    pub mcp_config_path: &'a Path,
    /// The same server as a backend-neutral entry (Codex / the OpenCode config
    /// renderer).
    pub mcp_entry: &'a McpEntry,
    /// Continue an existing agent session (multi-turn chat) when set.
    pub resume_session_id: Option<&'a str>,
    /// Cap on agent turns for this run — the auto-loop sets it, chat doesn't.
    /// Claude enforces it with `--max-turns`; Codex and OpenCode have no
    /// equivalent flag and ignore it (their runs are bounded by the loop's
    /// iteration cap instead).
    pub max_turns: Option<u32>,
    /// Explicit per-task controls. `Some` wins over persisted defaults, even
    /// when its model/effort is Automatic (`None`).
    pub run_options: Option<&'a AgentRunOptions>,
    /// Answer-only run (the project map's Ask box): the agent may read the
    /// project but must not change it. Enforced by the CLI, not by asking
    /// nicely — Claude gets three reading tools and no MCP server, Codex gets an
    /// OS-level read-only sandbox with no MCP server or ChatGPT app, OpenCode
    /// gets the `unity-reader` agent, which has the same three tools.
    pub read_only: bool,
}

/// Built-in tools of a full run. Two flags take this list and they do different
/// jobs: `--tools` decides what exists, for the run and its sub-agents, while
/// `--allowedTools` only waives the approval prompt and restricts nothing.
/// Without `--tools` the CLI adds tools that break a headless Studio run:
/// `EnterWorktree` moves it to a copy of the project the Editor doesn't have
/// open, `ScheduleWakeup` keeps it alive and replaces its answer.
const TOOLS: &[&str] = &[
    "Bash",
    // The shell on a Windows machine without Git Bash.
    "PowerShell",
    "Read",
    "Glob",
    "Grep",
    "Edit",
    "Write",
    "TodoWrite",
    "TaskCreate",
    "TaskGet",
    "TaskList",
    "TaskUpdate",
    "WebFetch",
    "WebSearch",
    "LSP",
    "Skill",
    // The CLI defers MCP tool schemas; this is how the agent loads them.
    "ToolSearch",
    "Agent",
];

/// Every tool of an answer-only run. `--tools` leaves nothing else to call, and
/// `--strict-mcp-config` without a config leaves no MCP server either.
const READ_ONLY_TOOLS: &[&str] = &["Read", "Glob", "Grep"];

/// Assemble the full argv (everything after the program name) for `backend`.
pub fn build_args(backend: Backend, settings: &Settings, input: &FlagInput) -> Vec<String> {
    match backend {
        Backend::Claude => build_claude_args(settings, input, subagents::supported()),
        Backend::Codex => crate::agent::codex::build_args(settings, input),
        Backend::Opencode => crate::agent::opencode::build_args(settings, input),
    }
}

fn build_claude_args(settings: &Settings, input: &FlagInput, agents: bool) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "-p".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--verbose".into(),
        "--include-partial-messages".into(),
    ];

    // Studio is a task-running application, not an approval console. Its own
    // checkpoint/Undo/action-log safety remains active, while the headless CLI
    // runs without interactive permission prompts that cannot be answered from
    // the app UI.
    args.push("--permission-mode".into());
    args.push("bypassPermissions".into());

    // One comma-separated value per flag: some CLI versions refuse to start on
    // these lists when they are spread over several arguments.
    let tools = if input.read_only {
        READ_ONLY_TOOLS
    } else {
        TOOLS
    }
    .join(",");
    let mut allowed = tools.clone();
    args.push("--tools".into());
    args.push(tools);

    // Only the servers in `--mcp-config` count, so the run is reproducible and
    // machine-specific paths stay out of the game repo. Without it the CLI also
    // starts the project's `.mcp.json` servers, unasked, and connects the user's
    // own servers and connectors.
    args.push("--strict-mcp-config".into());
    if !input.read_only {
        args.push("--mcp-config".into());
        args.push(input.mcp_config_path.to_string_lossy().into_owned());
        // A server name without a `__tool` suffix allows all of its tools, so we
        // don't enumerate the 60-odd `unity_*` ones.
        allowed.push_str(",mcp__unity-vibe-os");
        for c in &input.mcp_entry.companions {
            allowed.push_str(&format!(",mcp__{}", c.name));
        }

        if agents {
            args.push("--agents".into());
            args.push(
                subagents::agents_file(input.mcp_config_path)
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        args.push("--disallowedTools".into());
        args.push(subagents::DENIED.join(","));
    }
    args.push("--allowedTools".into());
    args.push(allowed);

    if let Some(model) = effective_model(settings, input, Backend::Claude) {
        args.push("--model".into());
        args.push(model.to_string());
    }

    if let Some(effort) = effective_effort(settings, input, Backend::Claude) {
        args.push("--effort".into());
        args.push(effort.to_string());
    }

    if let Some(sid) = input.resume_session_id.filter(|s| !s.is_empty()) {
        args.push("--resume".into());
        args.push(sid.to_string());
    }

    if let Some(max) = input.max_turns {
        args.push("--max-turns".into());
        args.push(max.to_string());
    }

    args
}

pub(crate) fn effective_model<'a>(
    settings: &'a Settings,
    input: &'a FlagInput<'a>,
    backend: Backend,
) -> Option<&'a str> {
    match input.run_options {
        Some(options) => options.model(),
        None => settings.model_for(backend),
    }
}

pub(crate) fn effective_effort<'a>(
    settings: &'a Settings,
    input: &'a FlagInput<'a>,
    backend: Backend,
) -> Option<&'a str> {
    match input.run_options {
        Some(options) => options.effort(),
        None => settings.effort_for(backend),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn entry() -> McpEntry {
        McpEntry {
            command: "node".into(),
            args: vec!["/opt/uvibe.cjs".into(), "serve".into()],
            project: "/Users/x/Game".into(),
            companions: vec![],
        }
    }

    fn claude_args(
        settings: &Settings,
        resume: Option<&str>,
        max_turns: Option<u32>,
    ) -> Vec<String> {
        let cfg = PathBuf::from("/tmp/mcp.json");
        build_args(
            Backend::Claude,
            settings,
            &FlagInput {
                mcp_config_path: &cfg,
                mcp_entry: &entry(),
                resume_session_id: resume,
                max_turns,
                run_options: None,
                read_only: false,
            },
        )
    }

    fn value<'a>(args: &'a [String], flag: &str) -> &'a str {
        let at = args.iter().position(|arg| arg == flag).expect(flag);
        &args[at + 1]
    }

    fn list<'a>(args: &'a [String], flag: &str) -> Vec<&'a str> {
        value(args, flag).split(',').collect()
    }

    #[test]
    fn companion_servers_are_whitelisted_except_for_read_only_runs() {
        let cfg = PathBuf::from("/tmp/mcp.json");
        let mut e = entry();
        e.companions = vec![crate::mcpconfig::CompanionServer {
            name: "pyrite".into(),
            command: "node".into(),
            args: vec!["/opt/pyrite.mjs".into(), "mcp".into()],
        }];
        let input = |read_only| FlagInput {
            mcp_config_path: &cfg,
            mcp_entry: &e,
            resume_session_id: None,
            max_turns: None,
            run_options: None,
            read_only,
        };
        let args = build_args(Backend::Claude, &Settings::default(), &input(false));
        assert!(list(&args, "--allowedTools").contains(&"mcp__pyrite"));
        let ro = build_args(Backend::Claude, &Settings::default(), &input(true));
        assert!(!ro.iter().any(|arg| arg.contains("mcp__")));
    }

    #[test]
    fn a_full_run_gets_its_tools_the_unity_server_and_no_prompts() {
        let args = claude_args(&Settings::default(), None, None);
        assert!(args.contains(&"stream-json".to_string()));
        assert!(args.contains(&"--include-partial-messages".to_string()));
        assert!(args.contains(&"--strict-mcp-config".to_string()));
        assert_eq!(value(&args, "--mcp-config"), "/tmp/mcp.json");
        assert_eq!(list(&args, "--tools"), TOOLS);
        // Everything the run has is allowed: nobody could answer a prompt.
        let allowed = list(&args, "--allowedTools");
        assert!(TOOLS.iter().all(|tool| allowed.contains(tool)));
        assert!(allowed.contains(&"mcp__unity-vibe-os"));
        // App-managed runs never stop for an invisible permission prompt.
        let i = args.iter().position(|a| a == "--permission-mode").unwrap();
        assert_eq!(args[i + 1], "bypassPermissions");
        let model = args.iter().position(|a| a == "--model").unwrap();
        assert_eq!(args[model + 1], "opus");
        let effort = args.iter().position(|a| a == "--effort").unwrap();
        assert_eq!(args[effort + 1], "max");
        // No resume / turn cap when unset.
        assert!(!args.contains(&"--resume".to_string()));
        assert!(!args.contains(&"--max-turns".to_string()));
    }

    #[test]
    fn an_answer_only_claude_run_cannot_reach_a_write_tool() {
        let cfg = PathBuf::from("/tmp/mcp.json");
        let args = build_args(
            Backend::Claude,
            &Settings::default(),
            &FlagInput {
                mcp_config_path: &cfg,
                mcp_entry: &entry(),
                resume_session_id: None,
                max_turns: Some(12),
                run_options: None,
                read_only: true,
            },
        );
        // `--tools` is what takes the others away; `--allowedTools` restricts
        // nothing under bypassPermissions.
        assert_eq!(list(&args, "--tools"), ["Read", "Glob", "Grep"]);
        assert_eq!(list(&args, "--allowedTools"), ["Read", "Glob", "Grep"]);
        // No MCP server: not ours, and not one the user or the project set up.
        assert!(!args.contains(&"--mcp-config".to_string()));
        assert!(args.contains(&"--strict-mcp-config".to_string()));
        assert!(!args.contains(&"--agents".to_string()));
    }

    #[test]
    fn full_runs_bring_their_own_agent_types_and_deny_the_built_in_ones() {
        let args = |resume_session_id, agents| {
            build_claude_args(
                &Settings::default(),
                &FlagInput {
                    mcp_config_path: Path::new("/tmp/mcp.json"),
                    mcp_entry: &entry(),
                    resume_session_id,
                    max_turns: Some(60),
                    run_options: None,
                    read_only: false,
                },
                agents,
            )
        };
        for resume in [None, Some("sess-123")] {
            let args = args(resume, true);
            assert_eq!(value(&args, "--agents"), "/tmp/mcp.agents.json");
            assert!(list(&args, "--tools").contains(&"Agent"));
            assert!(list(&args, "--disallowedTools").contains(&"Agent(general-purpose)"));
        }
        // A CLI that can't read the file would refuse to start with the flag.
        assert!(!args(None, false).contains(&"--agents".to_string()));
    }

    #[test]
    fn resumed_runs_keep_non_interactive_permissions() {
        let args = claude_args(&Settings::default(), Some("sess-123"), None);
        let i = args.iter().position(|a| a == "--permission-mode").unwrap();
        assert_eq!(args[i + 1], "bypassPermissions");
        let r = args.iter().position(|a| a == "--resume").unwrap();
        assert_eq!(args[r + 1], "sess-123");
    }

    #[test]
    fn model_appended_when_set() {
        let s = Settings {
            model: Some("claude-opus-4-8".into()),
            ..Settings::default()
        };
        let args = claude_args(&s, None, None);
        let m = args.iter().position(|a| a == "--model").unwrap();
        assert_eq!(args[m + 1], "claude-opus-4-8");
    }

    #[test]
    fn max_turns_caps_loop_runs() {
        let args = claude_args(&Settings::default(), None, Some(60));
        let i = args.iter().position(|a| a == "--max-turns").unwrap();
        assert_eq!(args[i + 1], "60");
    }

    #[test]
    fn dispatches_to_codex_when_selected() {
        let s = Settings {
            agent_backend: Backend::Codex,
            ..Settings::default()
        };
        let cfg = PathBuf::from("/tmp/mcp.json");
        let args = build_args(
            Backend::Codex,
            &s,
            &FlagInput {
                mcp_config_path: &cfg,
                mcp_entry: &entry(),
                resume_session_id: None,
                max_turns: Some(60),
                run_options: None,
                read_only: false,
            },
        );
        assert_eq!(args[0], "exec");
        assert!(args.contains(&"--json".to_string()));
        // Claude-only flags must never reach Codex.
        assert!(!args.contains(&"--mcp-config".to_string()));
        assert!(!args.contains(&"--max-turns".to_string()));
    }

    #[test]
    fn per_task_model_and_effort_override_defaults() {
        let settings = Settings {
            model: Some("opus".into()),
            effort: Some("low".into()),
            ..Settings::default()
        };
        let run = AgentRunOptions {
            backend: Backend::Claude,
            model: Some("sonnet".into()),
            effort: Some("high".into()),
        };
        let cfg = PathBuf::from("/tmp/mcp.json");
        let args = build_args(
            Backend::Claude,
            &settings,
            &FlagInput {
                mcp_config_path: &cfg,
                mcp_entry: &entry(),
                resume_session_id: Some("session-1"),
                max_turns: None,
                run_options: Some(&run),
                read_only: false,
            },
        );
        let model = args.iter().position(|a| a == "--model").unwrap();
        let effort = args.iter().position(|a| a == "--effort").unwrap();
        assert_eq!(args[model + 1], "sonnet");
        assert_eq!(args[effort + 1], "high");
    }

    #[test]
    fn every_documented_claude_effort_is_emitted_verbatim() {
        let cfg = PathBuf::from("/tmp/mcp.json");
        for effort in ["low", "medium", "high", "xhigh", "max"] {
            let run = AgentRunOptions {
                backend: Backend::Claude,
                model: Some("opus".into()),
                effort: Some(effort.into()),
            };
            let args = build_args(
                Backend::Claude,
                &Settings::default(),
                &FlagInput {
                    mcp_config_path: &cfg,
                    mcp_entry: &entry(),
                    resume_session_id: Some("session-1"),
                    max_turns: None,
                    run_options: Some(&run),
                    read_only: false,
                },
            );
            let index = args.iter().position(|arg| arg == "--effort").unwrap();
            assert_eq!(args[index + 1], effort);
        }
    }

    #[test]
    fn explicit_automatic_ignores_persisted_defaults() {
        let settings = Settings {
            model: Some("opus".into()),
            effort: Some("max".into()),
            ..Settings::default()
        };
        let run = AgentRunOptions {
            backend: Backend::Claude,
            model: None,
            effort: None,
        };
        let cfg = PathBuf::from("/tmp/mcp.json");
        let args = build_args(
            Backend::Claude,
            &settings,
            &FlagInput {
                mcp_config_path: &cfg,
                mcp_entry: &entry(),
                resume_session_id: None,
                max_turns: None,
                run_options: Some(&run),
                read_only: false,
            },
        );
        assert!(!args.iter().any(|a| a == "--model" || a == "--effort"));
    }
}
