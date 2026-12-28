/**
 * Server instructions. The MCP protocol delivers this string to the client (Claude Code) on
 * connect, so it is the one place that teaches the agent the right workflows *inside the user's
 * Unity project* — where there is no wazzicode CLAUDE.md.
 *
 * Claude Code truncates server instructions at 2KB, and the generated project primer is appended
 * to this string — so the two share one budget and anything past it is silently discarded. Keep
 * the workflow rules only: the tool list is self-describing (name + description + schema are sent
 * separately) and project architecture lives behind unity_query_project_brain.
 */
export const SERVER_INSTRUCTIONS = `The unity_* tools read and edit the user's OPEN Unity Editor. Work from its live state, never from .unity/.prefab YAML.

1. Start every task with unity_orient({task:"<the user's request>"}): live state, git and matching project-map entries in one call.
2. Before writing C# against a Unity/package API, confirm it with unity_reflect (THIS project's loaded assemblies). Trust it over memory.
3. After ANY C# change run unity_verify (refresh, compile, console, tests: one verdict). Never say a change works until it passes.
4. Write game code yourself with the script tools; never hand C# back for the user to paste.
5. Send a known multi-step edit as ONE unity_batch call.
6. All agents share this ONE Editor. Only the lead agent edits scenes, verifies, plays or captures. Give sub-agents independent work only: research, or script files no other agent touches; then run unity_verify once.
7. Captures are real images: unity_capture_game_view (still), unity_capture_frames (motion). On macOS never call unity_capture_editor_window.
8. 3D models: with pyrite_* tools, pyrite_generate_asset out_dir=Assets/Models/Pyrite. A .glb needs com.unity.cloud.gltfast (unity_add_package; else formats obj); then unity_refresh_assets and place it.

ERRORS: UNITY_RELOADING is retried for you. PROJECT_BUSY = another agent's operation still runs; retry later. UNITY_NOT_CONNECTED = no Editor: unity_orient starts one, else unity_launch_editor; ask the user only if that cannot. UNITY_EDITOR_STALLED = Unity frozen while unfocused; retrying is USELESS: ask the user to focus Unity or enable Window ▸ Unity Vibe OS ▸ Keep Unity awake. Never retry a timed-out call more than twice.

"What handles this?" → unity_query_project_brain. unity_manage_tools trims unused tool groups.`;

/** Claude Code truncates the instructions field at 2KB; static text + primer must fit inside it. */
export const INSTRUCTIONS_BUDGET_BYTES = 2000;

const SEPARATOR = "\n\n";
const PRIMER_POINTER = "\nFull map: unity://project-brain.";

/**
 * Joins the static instructions with the generated project primer, trimming the primer (never the
 * workflow rules) so the delivered string stays inside the client's 2KB window. A primer trimmed
 * for space keeps a pointer to the resource that holds the rest.
 */
export function composeInstructions(primer?: string): string {
  const trimmed = primer?.trim();
  if (!trimmed) return SERVER_INSTRUCTIONS;
  const available =
    INSTRUCTIONS_BUDGET_BYTES -
    Buffer.byteLength(SERVER_INSTRUCTIONS) -
    Buffer.byteLength(SEPARATOR);
  if (Buffer.byteLength(trimmed) <= available) return `${SERVER_INSTRUCTIONS}${SEPARATOR}${trimmed}`;
  // Too big to fit whole: a trimmed primer must still have room for its own pointer, otherwise
  // there is nothing useful to say and the workflow rules keep the whole budget.
  const room = available - Buffer.byteLength(PRIMER_POINTER);
  if (room <= 0) return SERVER_INSTRUCTIONS;
  const primerText = truncateToBytes(trimmed, room) + PRIMER_POINTER;
  return `${SERVER_INSTRUCTIONS}${SEPARATOR}${primerText}`;
}

/** Truncates on a UTF-8 boundary so a multi-byte character is never cut in half. */
function truncateToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  return new TextDecoder("utf-8", { fatal: false }).decode(buf.subarray(0, maxBytes)).replace(/�+$/, "");
}
