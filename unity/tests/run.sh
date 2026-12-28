#!/bin/bash
# Runs the bridge's own code against small Unity stubs, on the compiler and Mono runtime of an
# installed Unity. Starts no Editor and never uses the port of a live bridge.
#   unity/tests/run.sh [test name part]      UNITY_APP=/path/to/Unity.app picks the installation
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
editor=$here/../UnityVibeOS/Editor
app=${UNITY_APP:-$(ls -d /Applications/Unity/Hub/Editor/*/Unity.app 2>/dev/null | sort -V | tail -1 || true)}
for scripting in "$app/Contents/Resources/Scripting" "$app/Contents"; do
  [ -d "$scripting/MonoBleedingEdge" ] && break
done
[ -d "$scripting/MonoBleedingEdge" ] || { echo "No Unity installation found; set UNITY_APP." >&2; exit 2; }
mono=$scripting/MonoBleedingEdge
api=$mono/lib/mono/4.8-api
runtime=$mono/lib/mono/unityjit-macos

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
sources=()
for f in MiniJson BridgeParams MainThreadDispatcher BackgroundPower BackgroundKeepAlive EditorStateMirror ConsoleCapture BridgeServer \
         ProjectInfo ReflectionBridge ScriptEditor SceneInspector AssetGraph UndoStep TestRunner/TestRunnerBridge; do
  sources+=("$editor/$f.cs")
done
"$scripting/NetCoreRuntime/dotnet" exec "$scripting/DotNetSdkRoslyn/csc.dll" -nologo -noconfig -nostdlib -langversion:9.0 -debug:portable -define:UNITY_TESTS_FRAMEWORK \
  -nowarn:CS0067,CS0649 -r:"$api/mscorlib.dll" -r:"$api/System.dll" -r:"$api/System.Core.dll" -r:"$api/Facades/netstandard.dll" \
  -r:"$api/Facades/System.Runtime.dll" -r:"$api/Facades/System.Runtime.InteropServices.RuntimeInformation.dll" \
  -out:"$out/tests.exe" "$here/Stubs.cs" "$here/TestFrameworkStubs.cs" "$here/BridgeTests.cs" "${sources[@]}"

# Without LANG, as when Finder or the Hub starts the Editor: Mono's default encoding is then ASCII.
run() {
  env -u LANG -u LC_ALL -u LC_CTYPE MONO_PATH="$runtime:$runtime/Facades" UVIBE_BRIDGE_PORT=47661 "$@" \
    "$mono/bin/mono" --debug "$out/tests.exe" "$out/project" "$filter"
}
filter=${1:-}
run UVIBE_TEST_PROCESS=import
run UVIBE_TEST_PROCESS=profiler
run
