//! Unity bridge status poller.
//!
//! The webview can't run the Node bridge client, so this replicates just the
//! slice needed for a status pill: discovery-file read + `GET /health` +
//! project-identity check.
//!
//! Protocol source of truth (keep in sync):
//!   - packages/bridge-client/src/httpClient.ts  (discovery, identity guard,
//!     refused-vs-timeout → UNITY_RELOADING mapping)
//!   - packages/core/src/protocol.ts             (request envelope shape:
//!     `makeBridgeRequest` → {id, version, method, params})
//!
//! A single 2s loop runs at a time; `start_status_loop` restarts it when the
//! focused project changes. Each tick emits one `status:update` event.

use crate::error::{AppError, AppResult};
use crate::state::AppState;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const DISCOVERY_REL: &str = "Library/UnityVibeOS/bridge.json";
const DEFAULT_HOST: &str = "127.0.0.1";
/// Matches PROTOCOL_VERSION in packages/core/src/version.ts. The bridge does
/// not strictly validate it for reads, but we send the real value anyway.
const PROTOCOL_VERSION: &str = "1.0";
const REQUEST_TIMEOUT: Duration = Duration::from_millis(1500);
const POLL_INTERVAL: Duration = Duration::from_secs(2);
/// Same limit as EDITOR_STALL_THRESHOLD_MS in packages/core/src/version.ts.
const STALLED_AFTER_MS: f64 = 5_000.0;

/// Connection state surfaced to the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BridgeState {
    Disconnected,
    Reloading,
    IdentityMismatch,
    Connected,
}

/// Payload of the `status:update` event.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusUpdate {
    pub state: BridgeState,
    pub compiling: bool,
    pub play_mode: bool,
    pub friendly: String,
}

/// Minimal view of `Library/UnityVibeOS/bridge.json`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Discovery {
    port: u16,
    #[serde(default)]
    host: Option<String>,
    #[serde(default)]
    project_path: Option<String>,
}

/// The running poll loop and the project it's polling.
pub struct StatusTask {
    pub project: PathBuf,
    pub handle: tokio::task::JoinHandle<()>,
}

/// Start (or restart) the status loop for `project`. If a loop for the same
/// project is already running it's left alone; a different project aborts and
/// replaces it.
pub async fn start_status_loop(app: AppHandle, state: &AppState, project: PathBuf) {
    let mut guard = state.status_task.lock().await;
    if let Some(existing) = guard.as_ref() {
        if existing.project == project {
            return;
        }
        existing.handle.abort();
    }
    let app_loop = app.clone();
    let project_loop = project.clone();
    let handle = tokio::spawn(async move { run_loop(app_loop, project_loop).await });
    *guard = Some(StatusTask { project, handle });
}

/// Stop any running status loop.
pub async fn stop_status_loop(state: &AppState) {
    if let Some(task) = state.status_task.lock().await.take() {
        task.handle.abort();
    }
}

/// How many consecutive disconnected polls to ride out as a calm "connecting"
/// state before escalating to "Unity isn't running". Covers the app
/// launching a moment before the Editor writes bridge.json, and transient reads
/// of a half-written discovery file. At POLL_INTERVAL that's ~8s of grace.
const CONNECT_GRACE_TICKS: u32 = 4;

async fn run_loop(app: AppHandle, project: PathBuf) {
    let client = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .unwrap_or_default();
    let mut miss_streak: u32 = 0;
    loop {
        let mut update = poll_once(&project, &client).await;
        // Soften the very first disconnected polls: a freshly launched app that
        // beat the Editor to bridge.json shouldn't flash "not running" — show
        // "Connecting…" until the miss actually persists.
        if update.state == BridgeState::Disconnected {
            miss_streak = miss_streak.saturating_add(1);
            if miss_streak <= CONNECT_GRACE_TICKS {
                update.friendly = "Connecting to Unity…".into();
            }
        } else {
            miss_streak = 0;
        }
        let _ = app.emit("status:update", update);
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

/// What the status pill needs from the bridge's `GET /health`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Health {
    #[serde(default)]
    project_path: Option<String>,
    #[serde(default)]
    is_compiling: bool,
    #[serde(default)]
    is_playing: bool,
    /// Milliseconds since Unity's main loop last ran.
    #[serde(default)]
    editor_tick_age_ms: f64,
}

/// One poll cycle. Public so a future one-shot command / test can reuse it.
///
/// `GET /health` is answered off Unity's main thread. An RPC would run on it,
/// and wake and repaint an Editor in the background on every poll.
pub async fn poll_once(project: &Path, client: &reqwest::Client) -> StatusUpdate {
    let name = project_name(project);

    let Some(disco) = read_discovery(project) else {
        return StatusUpdate {
            state: BridgeState::Disconnected,
            compiling: false,
            play_mode: false,
            // The status bar carries an "Open Unity" button beside this text, and the agent can
            // start the Editor itself — so state the fact rather than issuing an instruction.
            friendly: format!("Unity isn't running for {name}"),
        };
    };
    let host = disco.host.unwrap_or_else(|| DEFAULT_HOST.into());
    let url = format!("http://{host}:{}/health", disco.port);
    let health = match client.get(&url).send().await {
        Ok(resp) if resp.status().is_success() => resp.json::<Health>().await.ok(),
        _ => None,
    };

    // Identity guard: the Editor that answered must be *this* project.
    let other_project = health
        .as_ref()
        .and_then(|health| health.project_path.as_deref())
        .is_some_and(|path| !same_path(path, project));
    if other_project {
        return StatusUpdate {
            state: BridgeState::IdentityMismatch,
            compiling: false,
            play_mode: false,
            friendly: "A different Unity project is open".into(),
        };
    }
    let ticking = match &health {
        Some(health) if health.editor_tick_age_ms <= STALLED_AFTER_MS => true,
        // The main loop is blocked, or asleep because Unity is in the
        // background. A call tells them apart: it wakes a sleeping one.
        Some(_) => {
            let call = call(project, "system.health", serde_json::json!({}));
            matches!(tokio::time::timeout(REQUEST_TIMEOUT, call).await, Ok(Ok(_)))
        }
        None => false,
    };
    match health.filter(|_| ticking) {
        Some(health) => StatusUpdate {
            state: BridgeState::Connected,
            compiling: health.is_compiling,
            play_mode: health.is_playing,
            friendly: "Unity connected".into(),
        },
        // Discovery file present but Unity doesn't answer → almost always a
        // script-domain reload (post-compile or entering play). Recoverable.
        None => StatusUpdate {
            state: BridgeState::Reloading,
            compiling: true,
            play_mode: false,
            friendly: "Unity is recompiling — hang on…".into(),
        },
    }
}

/// Timeout for on-demand bridge calls (screenshots render a frame — allow more
/// than the 1.5s status poll budget).
const CALL_TIMEOUT: Duration = Duration::from_secs(15);

/// Make a one-shot bridge RPC for `project` and return its `result` payload.
///
/// Unlike the status poller (which only classifies reachability), this surfaces
/// real errors so callers can map them to friendly text: `UNITY_NOT_CONNECTED`
/// when there's no discovery file, `UNITY_RELOADING` when the socket is down,
/// or the bridge's own `CODE: message` on an `ok:false` response.
pub async fn call(
    project: &Path,
    method: &str,
    params: serde_json::Value,
) -> AppResult<serde_json::Value> {
    let disco =
        read_discovery(project).ok_or_else(|| AppError::Other("UNITY_NOT_CONNECTED".into()))?;
    let host = disco.host.unwrap_or_else(|| DEFAULT_HOST.into());
    let url = format!("http://{host}:{}/rpc", disco.port);

    let client = reqwest::Client::builder()
        .timeout(CALL_TIMEOUT)
        .build()
        .map_err(|e| AppError::Other(format!("http client: {e}")))?;
    let body = serde_json::json!({
        "id": "studio",
        "version": PROTOCOL_VERSION,
        "method": method,
        "params": params,
    });

    // A refused/timed-out socket with a discovery file present is almost always
    // a script-domain reload — recoverable, so map it to UNITY_RELOADING.
    let resp = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|_| AppError::Other("UNITY_RELOADING".into()))?;
    if !resp.status().is_success() {
        return Err(AppError::Other(format!("bridge HTTP {}", resp.status())));
    }
    let v: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| AppError::Other(format!("bridge response: {e}")))?;

    ensure_response_project(&v, project)?;

    if v.get("ok").and_then(|b| b.as_bool()).unwrap_or(false) {
        return Ok(v.get("result").cloned().unwrap_or(serde_json::Value::Null));
    }
    let code = v
        .get("error")
        .and_then(|e| e.get("code"))
        .and_then(|c| c.as_str())
        .unwrap_or("BRIDGE_ERROR");
    let msg = v
        .get("error")
        .and_then(|e| e.get("message"))
        .and_then(|m| m.as_str())
        .unwrap_or("bridge returned an error");
    Err(AppError::Other(format!("{code}: {msg}")))
}

fn ensure_response_project(response: &serde_json::Value, project: &Path) -> AppResult<()> {
    let Some(actual) = response
        .get("meta")
        .and_then(|meta| meta.get("projectPath"))
        .and_then(|value| value.as_str())
    else {
        return Ok(());
    };
    if same_path(actual, project) {
        return Ok(());
    }
    Err(AppError::Other(format!(
        "PROJECT_IDENTITY_MISMATCH: Connected Unity is '{actual}' but expected '{}'.",
        project.display()
    )))
}

fn read_discovery(project: &Path) -> Option<Discovery> {
    let raw = std::fs::read_to_string(project.join(DISCOVERY_REL)).ok()?;
    let d: Discovery = serde_json::from_str(&raw).ok()?;
    // A copied Library folder brings along the address of the original project's Editor.
    let copied = d
        .project_path
        .as_deref()
        .is_some_and(|path| Path::new(path).exists() && !same_path(path, project));
    if d.port == 0 || copied {
        return None;
    }
    Some(d)
}

fn project_name(project: &Path) -> String {
    project
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| project.display().to_string())
}

/// Case-insensitive, trailing-separator-normalized path compare that sees
/// through symlinks — mirrors `samePath` in httpClient.ts.
fn same_path(a: &str, project: &Path) -> bool {
    let norm = |s: &str| s.replace('\\', "/").trim_end_matches('/').to_lowercase();
    let real = |p: &Path| crate::pathutil::canonicalize(p).map(|p| norm(&p.to_string_lossy()));
    norm(a) == norm(&project.to_string_lossy())
        || matches!((real(Path::new(a)), real(project)), (Ok(a), Ok(b)) if a == b)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_path_normalizes() {
        assert!(same_path("/Users/x/Game/", Path::new("/Users/x/Game")));
        assert!(same_path(
            "C:\\Users\\X\\Game",
            Path::new("C:/Users/x/Game")
        ));
        assert!(!same_path("/Users/x/Other", Path::new("/Users/x/Game")));
    }

    #[test]
    fn a_copied_library_folder_does_not_lead_to_the_original_project() {
        let root = std::env::temp_dir().join(format!("uvibe-copy-{}", nanoid::nanoid!(8)));
        let (original, copy) = (root.join("Game"), root.join("Game copy"));
        for project in [&original, &copy] {
            let discovery = project.join(DISCOVERY_REL);
            std::fs::create_dir_all(discovery.parent().unwrap()).unwrap();
            let address = serde_json::json!({ "port": 40123, "projectPath": original });
            std::fs::write(&discovery, address.to_string()).unwrap();
        }
        assert!(read_discovery(&original).is_some());
        assert!(read_discovery(&copy).is_none());

        #[cfg(unix)]
        {
            let link = root.join("link");
            std::os::unix::fs::symlink(&original, &link).unwrap();
            assert!(read_discovery(&link).is_some());
        }
        std::fs::remove_dir_all(&root).ok();
    }

    /// Polls a bridge that gives these answers, one per request, and is then
    /// gone. Returns the update together with the requests it received.
    async fn poll_against(answers: Vec<serde_json::Value>) -> (StatusUpdate, Vec<String>) {
        use std::io::{BufRead, BufReader, Read, Write};
        let project = std::env::temp_dir().join(format!("uvibe-poll-{}", nanoid::nanoid!(8)));
        let discovery = project.join(DISCOVERY_REL);
        std::fs::create_dir_all(discovery.parent().unwrap()).unwrap();
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        std::fs::write(&discovery, format!("{{\"port\":{port}}}")).unwrap();
        let mut answers = answers;
        for answer in &mut answers {
            if answer["projectPath"].is_null() {
                answer["projectPath"] = serde_json::json!(project);
            }
        }
        let bridge = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for answer in answers {
                let mut stream = BufReader::new(server.accept().unwrap().0);
                let mut head = Vec::new();
                loop {
                    let mut line = String::new();
                    stream.read_line(&mut line).unwrap();
                    if line.trim().is_empty() {
                        break;
                    }
                    head.push(line.trim().to_ascii_lowercase());
                }
                let length = head
                    .iter()
                    .find_map(|line| line.strip_prefix("content-length: ")?.parse().ok())
                    .unwrap_or(0);
                stream.read_exact(&mut vec![0; length]).unwrap();
                let body = answer.to_string();
                write!(
                    stream.get_mut(),
                    "HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
                requests.push(head[0].trim_end_matches(" http/1.1").to_string());
            }
            requests
        });
        let update = poll_once(&project, &reqwest::Client::new()).await;
        std::fs::remove_dir_all(&project).ok();
        (update, bridge.join().unwrap())
    }

    #[tokio::test]
    async fn a_poll_leaves_the_main_thread_alone_while_unity_ticks() {
        let (update, requests) = poll_against(vec![serde_json::json!({
            "status": "ok", "isCompiling": true, "isPlaying": true, "editorTickAgeMs": 900
        })])
        .await;
        assert_eq!(requests, ["get /health"]);
        assert_eq!(update.state, BridgeState::Connected);
        assert!(update.compiling && update.play_mode);

        let (other, _) = poll_against(vec![serde_json::json!({
            "projectPath": "/Users/x/Other", "editorTickAgeMs": 0
        })])
        .await;
        assert_eq!(other.state, BridgeState::IdentityMismatch);
    }

    #[tokio::test]
    async fn a_main_loop_that_stands_still_is_asleep_if_a_call_wakes_it() {
        let stale = serde_json::json!({ "isPlaying": true, "editorTickAgeMs": 9_000 });

        let (asleep, requests) =
            poll_against(vec![stale.clone(), serde_json::json!({ "ok": true })]).await;
        assert_eq!(requests, ["get /health", "post /rpc"]);
        assert_eq!(asleep.state, BridgeState::Connected);

        let (blocked, _) = poll_against(vec![stale]).await;
        assert_eq!(blocked.state, BridgeState::Reloading);
    }

    #[test]
    fn response_identity_rejects_a_different_project() {
        let response = serde_json::json!({
            "ok": true,
            "meta": { "projectPath": "/Users/x/Other" },
            "result": {}
        });
        let error = ensure_response_project(&response, Path::new("/Users/x/Game"))
            .expect_err("a different Unity project must be rejected");
        assert!(error.to_string().contains("PROJECT_IDENTITY_MISMATCH"));
    }
}
