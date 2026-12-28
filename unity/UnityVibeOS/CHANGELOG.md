# Changelog

## Unreleased

## 0.8.1 — 2026-12-28

- Version only: no C# changes. Tracks the server release that never sends a call to another project's
  Editor. Up to 0.8.0, a session in a project that was not open in Unity used the Editor on the default
  port, whichever project that had open, and edited it.

## 0.8.0 — 2026-12-28

- Every edit is one Undo step of its own, and an edit that fails is rolled back. Edits that Unity
  refuses return an error instead of reporting success.
- `script.applyEdits` keeps the given order of edits that start at the same position. They used
  to be applied in reverse.
- `script.applyStructuredEdits` changes only the method it names. Replacing or deleting a method, or
  inserting before one, also removed the line in front of it: often a field or the closing brace of
  the method before. Comments and attributes now stay with their method, and files keep their line
  endings and byte order mark. Edits that would cut an `#if` block in two are refused. Constructors
  with `: this(...)` or `: base(...)` are found, and scripts that are not UTF-8 keep their characters.
- While a prefab is open, paths mean the prefab first. They could hit an object with the same path in
  the scene behind it. The hierarchy shows the prefab, new objects go into it, and leaving it with
  unsaved changes returns `UNSAVED_CHANGES` instead of opening a modal dialog. Moves and references
  between the two are refused, and so is play mode with an open prefab that Unity would ask about.
- A path that several objects share is an error that lists them. An arbitrary one was changed. New
  objects return their `instanceId`, and `parentInstanceId` names their parent.
- An Editor in the background answers faster. It serves calls that follow each other in one update,
  asks Unity for the next update sooner, and takes the Test Framework's own steps without waiting
  for one each. A run with a single Edit Mode test takes half a second instead of eight.
- A test run that finds no test reports `total: 0`. It reported one passed test, so a mistyped filter
  passed verification.
- `test.run` and `playmode.enter` are refused while scripts have compile errors, and `test.run` returns
  `UNITY_COMPILING` during a compile. The tests ran the old code, and a Play Mode run never ended.
- Scene edits are refused while Unity runs tests. They went into a temporary scene and were lost.
- Play Mode runs work with Test Framework 1.1, the one in Unity 2021.3 and 2022.3. It forgets a run
  when it enters play mode, so every run was reported as failed.
- Changes to prefab instances are recorded as overrides, so they survive saving the scene.
- Scene edits in play mode and saving an untitled scene (a modal dialog) are refused with a reason.
  Asset edits save only the asset they changed.
- `BridgeServer`: requests from web pages are refused. Answers of calls that already ran get out
  before a domain reload. A call that times out while it is still queued never runs. Waiting calls
  no longer hold thread-pool threads, so `/health` answers at once, and request bodies are UTF-8.
- The bridge no longer starts in Unity's helper processes (asset import workers, standalone profiler).
  A worker could take the port during a reload, so calls hung or reached a process without scenes.
- When its port is taken, the bridge moves to the next one. It gave up instead, because Unity's Mono
  reports a taken port as a `SocketException`. A second open project therefore had no bridge.
- Compile errors leave the console buffer when the next compile starts, as in Unity's own Console.
  Verification used to fail on errors that were already fixed.
- `test.run` saves unsaved scenes first if auto-save is on, and returns `UNSAVED_CHANGES` otherwise.
  Unity asked in a modal dialog.
- `capture.frames` works in play mode. Unity refused to add its helper component, because the script
  was in an Editor assembly. The component is now in `UnityVibeOS.Runtime`, which players never
  include. Frames cover the whole Game view and keep the wanted interval, and `changed`, which
  replaces `hash`, notices small moving objects.
- `input.simulate` works for keys and buttons. It failed for every one of them, because the delta
  events it used cannot change a single bit. It now queues whole states in the game's own input
  updates, holds a press for 0.1 s, works while Unity is in the background, adds a missing device
  such as a gamepad until play mode ends, and answers once the game has processed the input.
- The package compiles in projects without `com.unity.test-framework`. `UNITY_INCLUDE_TESTS` is
  always set in Unity 6, so the test runner assembly now checks for the package itself.
- Reflection runs off the main thread, `limit: 0` means the default, and repeated
  `asset.findReferences` calls reuse one scan until assets change.
- Agent-supplied regular expressions are stopped after 2 seconds, and deeply nested JSON is an error
  instead of a crash. Two texture leaks in the captures are fixed.
- `screenshot.sceneView` shows what the view points at even while its window is hidden, and
  `screenshot.selected` shows the whole object. It cut off the corners.
- `unity/tests/run.sh` tests the logic that runs without an Editor.

## 0.7.2 — 2026-10-06

- Unity 6.3 (6000.3) compatibility: `EditorCompat.IdToObject` uses `EditorUtility.EntityIdToObject`
  on 6.3+ instead of the obsolete `InstanceIDToObject` (older Editors keep the old path). Verified
  to compile on 6000.3.8f1 with zero errors and zero obsolete-API warnings from this package.
- New `package.list` / `package.add` bridge methods (`PackageManagerBridge`) over
  `UnityEditor.PackageManager.Client`, backing `unity_list_packages` / `unity_add_package` — e.g.
  to install glTFast (`com.unity.cloud.gltfast`) so generated `.glb` models import. Only registry
  names and https git URLs are accepted.
- Added the missing `.meta` files for `FrameCapture.cs` and `FrameCapturePump.cs`.

## 0.7.1 — 2026-08-21

- Version only: no C# changes. Tracks the server release that fixes the stale-lockfile launch hang.

## 0.7.0 — 2026-08-21

- Version only: no C# changes. The package version tracks the MCP server's `PRODUCT_VERSION` so
  `unity_diagnose_connection` can tell them apart; 0.7.0 is a server-side release (install
  self-update, Editor launch diagnosis, per-turn project-map header) that needs nothing new from
  the Editor side. A project carrying 0.6.0 is refreshed automatically on the next server start.

## 0.6.0 — 2026-08-20

- Version only: no C# changes. The package version is compared against the MCP server's
  `PRODUCT_VERSION` (`unity_diagnose_connection` → `unityPackage.matchesServer`), so it moves with
  the server release even when the Editor-side code is untouched. 0.6.0 adds the `machine` tool
  group, which drives Unity's own `unity` CLI from outside the Editor and needs nothing from this
  package.

## 0.5.2 — 2026-08-05

- Consolidate the per-file RPC param parsers (`Str`/`Int`/`GetInt`/`GetBool`/`GetFloat`/`TryFloat`, ~18 duplicate definitions across 10 handler files) into a shared `BridgeParams` static class, pulled in via `using static`; call sites unchanged (`BridgeRouter`'s `GetString`→`Str` and `BridgeServer`'s `GetParam*` renamed to the shared names). `GetBool` now uniformly tolerates string/number-encoded bools everywhere.
- `BridgeServer.DeleteDiscovery` now logs a warning when removing `bridge.json` fails (a stale discovery file makes clients dial a dead port and misreport `UNITY_RELOADING`).

- Add `screenshot.editorWindow` method / `unity_capture_editor_window` tool: captures the entire Editor main window (all docked panels) from the OS framebuffer via `InternalEditorUtility.ReadScreenPixel`, with optional `maxWidth` downscale. Distinct from the existing camera-render captures (game/scene/selected).
- Add `AutoSaveGuard`: in autonomous sessions, automatically persists dirty (already-on-disk) scenes just before an assembly/domain reload or entering play mode, so Unity's blocking "Scene(s) have been modified — save before reloading?" modal can never freeze an unattended loop. Gated to `safetyMode: "autopilot"` (or an explicit `"autoSaveBeforeReload": true` in `.unity-vibe/config.json`); interactive read-only/confirm sessions are unaffected, and untitled scenes are skipped to avoid a Save-As dialog.

## 0.1.0 — initial MVP

- Editor-only HTTP JSON-RPC bridge on `127.0.0.1:38578`.
- Methods: `system.health`, `system.summary`, `scene.getOpenScenes`, `scene.getHierarchy`, `selection.inspect`, `console.getLogs`, `compile.status`.
- Console capture via `Application.logMessageReceivedThreaded` (post-load only).
- Compile state via `UnityEditor.Compilation.CompilationPipeline`.
- Read-only. No write methods exposed.
- Menu: `Window → Unity Vibe OS → Status`.
