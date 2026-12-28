// Just enough of UnityEngine and UnityEditor to run the bridge's own code without an Editor.
using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Threading;

namespace UnityEngine
{
    [Flags] public enum HideFlags { None = 0, HideAndDontSave = 61 }

    public class Object
    {
        public string name = "";
        public HideFlags hideFlags;
        public int GetInstanceID() => GetHashCode();
    }

    public class ScriptableObject : Object { public static T CreateInstance<T>() where T : new() => new T(); }

    public class Component : Object
    {
        public GameObject gameObject;
        public T[] GetComponentsInChildren<T>(bool includeInactive) => new T[0];
    }

    public class Transform : Component
    {
        readonly List<Transform> _children = new List<Transform>();
        public new string name => gameObject.name;
        public Transform parent { get; private set; }
        public int childCount => _children.Count;
        public Transform GetChild(int i) => _children[i];
        public int GetSiblingIndex() => parent == null ? 0 : parent._children.IndexOf(this);
        public string position = "(0.00, 0.00, 0.00)";
        public void SetParent(Transform p) { parent = p; p._children.Add(this); }
    }

    public class GameObject : Object
    {
        public static readonly List<GameObject> All = new List<GameObject>();
        public readonly Transform transform;
        public SceneManagement.Scene scene = SceneManagement.SceneManager.Active;
        public bool activeInHierarchy = true;
        public GameObject(string n, GameObject parent = null)
        {
            name = n;
            transform = new Transform { gameObject = this };
            if (parent != null) transform.SetParent(parent.transform);
            All.Add(this);
        }
        public T[] GetComponents<T>() => new T[0];
        public T[] GetComponentsInChildren<T>(bool includeInactive) => new T[0];
    }

    public static class Resources
    {
        public static T[] FindObjectsOfTypeAll<T>() => GameObject.All.OfType<T>().ToArray();
    }

    public static class Editor // what a test can see or set of the pretend Editor
    {
        public static Thread MainThread;
        public static string DataPath;
        public static readonly string Process = Environment.GetEnvironmentVariable("UVIBE_TEST_PROCESS");
        public static readonly List<string> Console = new List<string>();
        public static void Log(string kind, object m) { lock (Console) Console.Add(kind + ": " + m); }
        public static string[] Problems() { lock (Console) return Console.Where(l => !l.StartsWith("log:")).ToArray(); }

        /// <summary>What Unity does in every member that is not marked as thread-safe.</summary>
        public static T OnMainThread<T>(T value) => Thread.CurrentThread == MainThread
            ? value
            : throw new InvalidOperationException("can only be called from the main thread.");
    }

    public static class Debug
    {
        public static void Log(object m) => Editor.Log("log", m);
        public static void LogWarning(object m) => Editor.Log("warning", m);
        public static void LogError(object m) => Editor.Log("error", m);
    }

    public enum LogType { Error, Assert, Warning, Log, Exception }

    public static class Application
    {
        public static string unityVersion => "2021.3.0f1";
        public static string identifier => "stub";
        public static bool runInBackground { get; set; }
        public static string dataPath => Editor.OnMainThread(Editor.DataPath); // thread-safe since 2022.1
        public delegate void LogCallback(string condition, string stackTrace, LogType type);
        public static event LogCallback logMessageReceivedThreaded;
        public static void Receive(LogType type, string message) => logMessageReceivedThreaded?.Invoke(message, "", type);
    }

    public static class Time { public static int frameCount => 1; }
    public static class Random { }
}

namespace UnityEngine.SceneManagement
{
    public struct Scene
    {
        public string path, name;
        public bool isLoaded, isDirty;
        public int buildIndex;
        public int rootCount => GetRootGameObjects().Length;
        public bool IsValid() => isLoaded;
        public GameObject[] GetRootGameObjects() { var scene = this; return GameObject.All.Where(g => g.scene == scene && g.transform.parent == null).ToArray(); }
        public static bool operator ==(Scene a, Scene b) => a.path == b.path;
        public static bool operator !=(Scene a, Scene b) => a.path != b.path;
        public override bool Equals(object o) => o is Scene s && s == this;
        public override int GetHashCode() => (path ?? "").GetHashCode();
    }

    public static class SceneManager
    {
        public static readonly Scene Active = new Scene { path = "Assets/Main.unity", name = "Main", isLoaded = true };
        public static int sceneCount => 1;
        public static Scene GetSceneAt(int i) => Active;
        public static Scene GetActiveScene() => Active;
    }
}

namespace UnityEngine.Rendering
{
    public static class GraphicsSettings { public static object currentRenderPipeline => null; }
}

namespace UnityEditorInternal
{
    public static class InternalEditorUtility
    {
        public static bool Active;
        public static bool isApplicationActive => UnityEngine.Editor.OnMainThread(Active);
        public static void RepaintAllViews() { }
    }
}

namespace UnityEditor.SceneManagement
{
    public class PrefabStage
    {
        public UnityEngine.GameObject prefabContentsRoot;
        public string assetPath => prefabContentsRoot.scene.path;
    }

    public static class EditorSceneManager
    {
        public static bool IsPreviewSceneObject(UnityEngine.Object o) => o is UnityEngine.GameObject go && go.scene.path.EndsWith(".prefab");
    }

    public static class PrefabStageUtility
    {
        public static PrefabStage Current;
        public static PrefabStage GetCurrentPrefabStage() => Current;
    }
}

namespace UnityEditor.MPE
{
    public enum ProcessLevel { Main, Secondary }
    public static class ProcessService { public static ProcessLevel level => UnityEngine.Editor.Process == "profiler" ? ProcessLevel.Secondary : ProcessLevel.Main; }
}

namespace UnityEditor.Compilation
{
    public static class CompilationPipeline
    {
        public static event Action<object> compilationStarted;
        public static void StartCompilation() => compilationStarted?.Invoke(null);
    }
}

namespace UnityEditor
{
    using UnityEngine;
    using Object = UnityEngine.Object;

    [AttributeUsage(AttributeTargets.Class)] public class InitializeOnLoadAttribute : Attribute { }
    public enum PlayModeStateChange { EnteredEditMode, ExitingEditMode, EnteredPlayMode, ExitingPlayMode }
    public enum BuildTarget { StandaloneOSX }
    public enum BuildTargetGroup { Standalone }

    public static class EditorApplication
    {
        public delegate void CallbackFunction();
        public static CallbackFunction update, delayCall;
        public static event Action quitting;
        public static event Action<PlayModeStateChange> playModeStateChanged;
        public static bool isCompiling { get => Editor.OnMainThread(_isCompiling); set => _isCompiling = value; }
        static bool _isCompiling;
        public static bool isPlaying { get => Editor.OnMainThread(_isPlaying); set => _isPlaying = value; }
        static bool _isPlaying;
        public static bool isPaused => Editor.OnMainThread(false);
        public static bool isPlayingOrWillChangePlaymode => isPlaying;
        public static int Ticks;
        public static void QueuePlayerLoopUpdate() { }
        public static void Quit() => quitting?.Invoke();
        public static void Tick()
        {
            Ticks++;
            var once = delayCall;
            delayCall = null;
            once?.Invoke();
            update?.Invoke();
        }
    }

    public static class AssemblyReloadEvents
    {
        public delegate void AssemblyReloadCallback();
        public static event AssemblyReloadCallback beforeAssemblyReload;
        public static void Reload() => beforeAssemblyReload?.Invoke();
    }

    public static class SessionState
    {
        static readonly Dictionary<string, string> Values = new Dictionary<string, string>();
        public static string GetString(string key, string fallback) => Values.TryGetValue(key, out var value) ? value : fallback;
        public static void SetString(string key, string value) => Values[key] = value;
        public static void EraseString(string key) => Values.Remove(key);
    }

    public static class EditorPrefs
    {
        public static bool GetBool(string key, bool fallback) => Editor.OnMainThread(fallback);
        public static void SetBool(string key, bool value) { }
    }

    public class SceneAsset : Object { }
    public enum ImportAssetOptions { ForceUpdate }
    public class AssetPostprocessor { }

    public static class AssetDatabase
    {
        public static readonly Dictionary<string, string[]> Dependencies = new Dictionary<string, string[]>();
        public static int DependencyQueries;

        public static bool IsAssetImportWorkerProcess() => Editor.OnMainThread(Editor.Process == "import");

        public static string[] GetAllAssetPaths() => Dependencies.Keys.ToArray();
        public static string[] GetDependencies(string path, bool recursive) { DependencyQueries++; return Dependencies[path]; }
        public static string AssetPathToGUID(string path) => Dependencies.ContainsKey(path) ? path : "";
        public static string GUIDToAssetPath(string guid) => guid;
        public static Type GetMainAssetTypeAtPath(string path) => typeof(Object);
        public static string[] FindAssets(string filter) => new string[0];
        public static T LoadAssetAtPath<T>(string path) where T : Object => null;
        public static void ImportAsset(string path, ImportAssetOptions options) { }
        public static void Refresh() { }

        /// <summary>Calls the listeners the way AssetPostprocessingInternal finds them.</summary>
        public static void FinishImport()
        {
            var args = Enumerable.Repeat(typeof(string[]), 4).ToArray();
            foreach (var type in typeof(AssetDatabase).Assembly.GetTypes().Where(t => t.IsSubclassOf(typeof(AssetPostprocessor))))
                type.GetMethod("OnPostprocessAllAssets", BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static, null, args, null)
                    .Invoke(null, new object[] { new string[0], new string[0], new string[0], new string[0] });
        }
    }

    /// <summary>The documented group rules of Unity's undo stack.</summary>
    public static class Undo
    {
        static readonly List<(int group, Action revert)> Stack = new List<(int, Action)>();
        static readonly List<Action> Recorded = new List<Action>();
        static int _group;

        public static void Record(Action revert) => Recorded.Add(revert);
        public static void FlushUndoRecordObjects() { foreach (var r in Recorded) Stack.Add((_group, r)); Recorded.Clear(); }
        public static void IncrementCurrentGroup() => _group++;
        public static int GetCurrentGroup() => _group;
        public static void CollapseUndoOperations(int group)
        {
            for (int i = 0; i < Stack.Count; i++) if (Stack[i].group > group) Stack[i] = (group, Stack[i].revert);
        }
        public static void RevertAllDownToGroup(int group)
        {
            while (Stack.Count > 0 && Stack[Stack.Count - 1].group >= group) { Stack[Stack.Count - 1].revert(); Stack.RemoveAt(Stack.Count - 1); }
        }
        public static void PerformUndo() { FlushUndoRecordObjects(); if (Stack.Count > 0) RevertAllDownToGroup(Stack[Stack.Count - 1].group); }
    }

    public static class GameObjectUtility { public static int GetMonoBehavioursWithMissingScriptCount(GameObject go) => 0; }
    public enum SerializedPropertyType { ObjectReference }
    public class SerializedProperty
    {
        public SerializedPropertyType propertyType;
        public Object objectReferenceValue;
        public int objectReferenceInstanceIDValue;
        public string propertyPath;
        public bool NextVisible(bool enterChildren) => false;
    }
    public class SerializedObject : IDisposable
    {
        public SerializedObject(Object target) { }
        public SerializedProperty GetIterator() => new SerializedProperty();
        public void Dispose() { }
    }

    public static class PlayerSettings { public static string productName => "p"; public static string companyName => "c"; public static bool runInBackground => false; }
    public static class EditorUserBuildSettings { public static BuildTarget activeBuildTarget => BuildTarget.StandaloneOSX; public static bool development => false; }
    public static class BuildPipeline
    {
        public static BuildTargetGroup GetBuildTargetGroup(BuildTarget t) => BuildTargetGroup.Standalone;
        public static bool IsBuildTargetSupported(BuildTargetGroup g, BuildTarget t) => true;
    }
    public struct GUID { }
    public class EditorBuildSettingsScene { public string path; public bool enabled; public GUID guid; }
    public static class EditorBuildSettings { public static EditorBuildSettingsScene[] scenes => new EditorBuildSettingsScene[0]; }
}

namespace UnityVibeOS
{
    public static class PlayModeControl { public static int StepsRemaining => 0; }
    public static class FrameCapture { public static bool IsCapturing => false; }
    public static class InputSimulator { public static bool IsSettled(IDictionary<string, object> p) => true; }
    public static class PrefabStageBridge { public static bool IsFramed => true; }
    public static class AutoSaveGuard { public static void SaveDirtyScenesIfAuto() { } }
    public static class SceneNavigator { public static Func<bool> TestsAreRunning; public static void RequireSavedScenes(string message) { } }
    public static class CompileWatcher
    {
        public static bool Failed;
        public static void RequireNoErrors(string consequence) { if (Failed) throw new BridgeRouter.HandlerError("INVALID_ARGUMENT", consequence); }
    }

    /// <summary>Stands in for the router, whose handlers need a real Editor.</summary>
    public static class BridgeRouter
    {
        public sealed class HandlerError : Exception
        {
            public string Code { get; }
            public IDictionary<string, object> Details { get; }
            public HandlerError(string code, string message, IDictionary<string, object> details = null) : base(message) { Code = code; Details = details; }
        }

        public static readonly Dictionary<string, Func<IDictionary<string, object>, object>> Registered = new Dictionary<string, Func<IDictionary<string, object>, object>>();
        public static void Register(string method, Func<IDictionary<string, object>, object> handler) => Registered[method] = handler;

        public static Func<string, IDictionary<string, object>, object> Handler;
        public static object Dispatch(string method, IDictionary<string, object> p) => Handler(method, p);
    }
}
