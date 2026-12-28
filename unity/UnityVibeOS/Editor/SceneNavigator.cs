using System;
using System.Collections.Generic;
using System.IO;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine.SceneManagement;

namespace UnityVibeOS
{
    /// <summary>
    /// Scene navigation: open a scene (single) or load one additively, so Claude can traverse the
    /// project without the user switching scenes by hand. These are not gated as writes, but
    /// single-open refuses to silently discard unsaved changes (it surfaces UNSAVED_CHANGES with
    /// the dirty scene list unless discardUnsavedChanges is set).
    /// </summary>
    public static class SceneNavigator
    {
        /// <summary>Set by the optional Test Framework integration. Also true for a run that the user started.</summary>
        public static Func<bool> TestsAreRunning = () => false;

        /// <summary>Tests run in a temporary scene, and afterwards Unity opens the scenes from before again.</summary>
        public static void RequireNoTestRun()
        {
            if (TestsAreRunning())
                throw new BridgeRouter.HandlerError("INVALID_ARGUMENT", "Unity is running tests in a temporary scene, so this would be lost afterwards. Try again when they have finished.");
        }

        public static IDictionary<string, object> OpenScene(IDictionary<string, object> p)
        {
            string scenePath = RequireScenePath(p);
            RequireNoTestRun();
            bool discard = p.TryGetValue("discardUnsavedChanges", out var dv) && dv != null && Convert.ToBoolean(dv);

            if (!discard) RequireSavedScenes("Opening a scene would discard unsaved changes. Save first or pass discardUnsavedChanges:true.");
            else if (PrefabStageUtility.GetCurrentPrefabStage() is PrefabStage stage) stage.ClearDirtiness(); // or Unity asks in a modal dialog

            EditorSceneManager.OpenScene(scenePath, OpenSceneMode.Single);
            return Result(scenePath);
        }

        public static void RequireSavedScenes(string message)
        {
            var dirty = new List<object>();
            for (int i = 0; i < SceneManager.sceneCount; i++)
            {
                var s = SceneManager.GetSceneAt(i);
                if (s.isDirty) dirty.Add(string.IsNullOrEmpty(s.path) ? (s.name + " (unsaved)") : s.path);
            }
            var openPrefab = PrefabStageUtility.GetCurrentPrefabStage();
            if (openPrefab != null && openPrefab.scene.isDirty) dirty.Add(openPrefab.assetPath + " (open in prefab mode, save it with unity_save_prefab)");
            if (dirty.Count > 0)
                throw new BridgeRouter.HandlerError("UNSAVED_CHANGES", $"{message} Unsaved: {string.Join(", ", dirty)}.", new Dictionary<string, object> { { "dirtyScenes", dirty } });
        }

        /// <summary>For actions that close or reload an open prefab: Unity would ask about its changes in a modal dialog.</summary>
        public static void RequireSavedPrefab(string reason)
        {
            var stage = PrefabStageUtility.GetCurrentPrefabStage();
            if (stage != null && stage.scene.isDirty)
                throw new BridgeRouter.HandlerError("UNSAVED_CHANGES", $"{reason}, and '{stage.assetPath}' has unsaved changes. Save it with unity_save_prefab first.");
        }

        public static IDictionary<string, object> LoadSceneAdditive(IDictionary<string, object> p)
        {
            string scenePath = RequireScenePath(p);
            RequireNoTestRun();
            // Additive load preserves existing scenes (and their unsaved edits), so they need no guard.
            RequireSavedPrefab("Loading a scene closes the open prefab");
            EditorSceneManager.OpenScene(scenePath, OpenSceneMode.Additive);
            return Result(scenePath);
        }

        static IDictionary<string, object> Result(string opened)
        {
            var summary = SceneInspector.GetOpenScenes();
            summary["opened"] = opened;
            return summary;
        }

        static string RequireScenePath(IDictionary<string, object> p)
        {
            string path = p != null && p.TryGetValue("scenePath", out var v) && v != null ? v.ToString() : null;
            if (string.IsNullOrEmpty(path))
                throw new BridgeRouter.HandlerError("INVALID_ARGUMENT", "Missing 'scenePath'.");
            path = path.Replace('\\', '/');
            if (!File.Exists(path))
                throw new BridgeRouter.HandlerError("ASSET_NOT_FOUND", $"No scene file at '{path}'.");
            return path;
        }
    }
}
