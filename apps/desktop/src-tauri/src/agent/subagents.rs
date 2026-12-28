//! The two agent types a full Claude run may delegate to, and the rules its lead
//! gets for using them.
//!
//! A project has one live Editor, so the lead keeps it: sub-agents get files and
//! read-only MCP queries, never a scene tool, a shell, play mode or verify. The
//! CLI enforces each type's `tools` list in every permission mode.

use crate::agent::Backend;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

/// What the lead may not start. The CLI's own types come with every tool of the
/// run, so two of them could drive the Editor at once, and an agent in a
/// worktree edits a copy of the project the Editor doesn't have open. The CLI
/// also leaves denied types out of the list it shows the lead. Agents the user
/// or the project defined stay available, with the tools they declare.
pub const DENIED: &[&str] = &[
    "Agent(general-purpose)",
    "Agent(claude)",
    "Agent(Explore)",
    "Agent(Plan)",
    "Agent(fork)",
    "Agent(statusline-setup)",
    "Agent(isolation:worktree)",
];

const SCOUT_TOOLS: &[&str] = &[
    "Read",
    "Glob",
    "Grep",
    "mcp__unity-vibe-os__unity_query_project_brain",
    "mcp__unity-vibe-os__unity_find_references",
    "mcp__unity-vibe-os__unity_find_dependencies",
    "mcp__unity-vibe-os__unity_reflect",
    "mcp__unity-vibe-os__unity_docs",
];

const CODER_TOOLS: &[&str] = &[
    "Read",
    "Glob",
    "Grep",
    "Edit",
    "Write",
    "mcp__unity-vibe-os__unity_reflect",
    "mcp__unity-vibe-os__unity_docs",
];

/// `--max-turns` counts only the lead's turns, so each agent carries its own cap:
/// the one an auto-mode builder turn has.
const MAX_TURNS: u32 = 60;

const SCOUT_DESCRIPTION: &str = "Read-only research: project files, the project map and the \
    Unity API. Cannot change anything or operate the Editor.";

const CODER_DESCRIPTION: &str = "Writes and edits C# scripts on disk, only the files you list for \
    it. Cannot touch scenes, run commands, enter play mode or verify.";

/// Goes at the end of the lead's prompt. `--append-system-prompt` is recorded
/// when a session starts and ignored when it is resumed, so an existing chat
/// would never see it.
const LEAD_RULES: &str = "--- Sub-agents ---
- When this task splits into three or more independent pieces of real work, or two large ones, \
    delegate the pieces instead of writing them yourself: one coder per piece, all started in one \
    message, so they run in parallel. Do smaller tasks yourself.
- Give each coder an explicit list of the files it owns. No file may belong to two agents, or to \
    an agent and you.
- Settle shared names and signatures first and put them in every prompt. Keep the rest of the \
    prompt short: the agents read the project themselves.
- Use scouts for research questions that can be answered side by side.
- The live Editor stays with you: scenes, prefabs, play mode, captures. Run unity_verify once, \
    after the last agent has returned.";

const SCOUT_PROMPT: &str = "You are a scout for a Unity project. The lead agent asked you one \
    question and sees only your final message. Answer it by reading: project files, the project \
    map (unity_query_project_brain), and the API (unity_reflect, unity_docs). You cannot change \
    files, run commands or operate the Editor. Report facts with file paths and line numbers, and \
    say plainly what you could not find.";

const CODER_PROMPT: &str = "You are a coder for a Unity project. The lead agent gave you a task \
    and the list of files you own. Create or edit only those files: other agents are changing the \
    rest of the project at the same time. If the task needs a change anywhere else, leave it and \
    say so in your report. Check every Unity API you are not certain of with unity_reflect before \
    you use it. You have no scene, play mode, command or verify tools: whatever other instructions \
    say, the lead compiles and verifies once, after every agent has returned. The lead sees only \
    your final message: list each file you changed, the names and signatures other code can use, \
    and anything left undone.";

/// Where a project's `--agents` file lives: next to its `--mcp-config`. A file,
/// not inline JSON, because Windows allows 8191 characters for a command line
/// that goes through npm's `claude.cmd`, and `--settings` already takes 3400.
pub fn agents_file(mcp_config: &Path) -> PathBuf {
    mcp_config.with_extension("agents.json")
}

/// Whether the installed CLI reads `--agents` from a file (2.1.281 and later).
/// An older one would refuse to start, so there the lead works alone.
pub fn supported() -> bool {
    static SUPPORTED: OnceLock<bool> = OnceLock::new();
    *SUPPORTED.get_or_init(|| {
        let Ok(mut cmd) = crate::proc::command(Backend::Claude.bin()) else {
            return false;
        };
        cmd.arg("--help");
        crate::proc::output_with_timeout(cmd, Duration::from_secs(10)).is_ok_and(|out| {
            String::from_utf8_lossy(&out.stdout).contains("--agents <json-or-file>")
        })
    })
}

/// The lead's rules for delegating, or `None` when the run has no sub-agents.
pub fn lead_rules(backend: Backend) -> Option<&'static str> {
    (backend == Backend::Claude && supported()).then_some(LEAD_RULES)
}

/// The `--agents` document. Neither type names a model, so both inherit the
/// lead's.
pub fn definitions() -> serde_json::Value {
    json!({
        "scout": {
            "description": SCOUT_DESCRIPTION,
            "prompt": SCOUT_PROMPT,
            "tools": SCOUT_TOOLS,
            "maxTurns": MAX_TURNS,
        },
        "coder": {
            "description": CODER_DESCRIPTION,
            "prompt": CODER_PROMPT,
            "tools": CODER_TOOLS,
            "maxTurns": MAX_TURNS,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const MCP_PREFIX: &str = "mcp__unity-vibe-os__";

    fn registry(file: &str) -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../packages/mcp-server/src")
            .join(file);
        std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
    }

    /// The source of one tool definition: from its `name:` to the next tool's.
    fn tool_source(name: &str) -> Option<String> {
        let dir =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../packages/mcp-server/src/tools");
        let declaration = format!("name: \"{name}\"");
        std::fs::read_dir(dir).unwrap().flatten().find_map(|entry| {
            let source = std::fs::read_to_string(entry.path()).ok()?;
            let tail = source.split_once(&declaration)?.1;
            Some(tail.split("name: \"unity_").next()?.to_string())
        })
    }

    #[test]
    fn sub_agents_get_only_existing_read_only_mcp_tools() {
        // The CLI silently drops a name it can't match, so a renamed tool would
        // leave the agent without it and nothing would report that.
        let annotations = registry("annotations.ts");
        let mutating = annotations
            .split_once("MUTATING_NON_WRITE = new Set<string>([")
            .and_then(|(_, rest)| rest.split_once("]);"))
            .expect("annotations.ts lists the mutating tools")
            .0;
        for tool in SCOUT_TOOLS.iter().chain(CODER_TOOLS) {
            let Some(name) = tool.strip_prefix(MCP_PREFIX) else {
                continue;
            };
            let source = tool_source(name).unwrap_or_else(|| panic!("{name} is not registered"));
            assert!(!source.contains("write: true"), "{name} writes");
            assert!(!mutating.contains(&format!("\"{name}\"")), "{name} mutates");
        }
    }

    #[test]
    fn only_a_coder_edits_and_nobody_gets_a_shell_or_an_agent() {
        let built_in = |tools: &[&'static str]| {
            tools
                .iter()
                .copied()
                .filter(|t| !t.starts_with(MCP_PREFIX))
                .collect::<Vec<_>>()
        };
        assert_eq!(built_in(SCOUT_TOOLS), ["Read", "Glob", "Grep"]);
        assert_eq!(
            built_in(CODER_TOOLS),
            ["Read", "Glob", "Grep", "Edit", "Write"]
        );
    }

    #[test]
    fn agents_inherit_the_model_of_the_run() {
        for (name, agent) in definitions().as_object().unwrap() {
            assert!(agent.get("model").is_none(), "{name}");
            assert!(agent["description"].as_str().is_some_and(|d| !d.is_empty()));
            assert!(agent["prompt"].as_str().is_some_and(|p| !p.is_empty()));
        }
    }
}
