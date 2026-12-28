using System;
using System.Collections.Generic;
using System.Linq;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using static UnityVibeOS.BridgeParams;

namespace UnityVibeOS
{
    /// <summary>
    /// Prefab-mode editing. OpenPrefab enters isolation mode (the scene-edit tools then operate on
    /// the prefab's own contents); SavePrefab writes the stage back to the asset; ApplyInstance
    /// pushes a scene instance's overrides up to its source prefab. Save/Apply are gated as prefab
    /// writes at the MCP layer.
    /// </summary>
    public static class PrefabStageBridge
    {
        // Unity frames a prefab two Editor updates after it was opened, and throws if it is closed by then.
        const int UpdatesUntilFramed = 3;
        static volatile int _updatesLeft;

        /// <summary>Thread-safe: read by the bridge's long-poll probe.</summary>
        public static bool IsFramed => _updatesLeft == 0;

        public static IDictionary<string, object> BeginOpen(IDictionary<string, object> p)
        {
            string assetPath = ResolvePrefabPath(p);
            var prefab = AssetDatabase.LoadAssetAtPath<GameObject>(assetPath);
            if (prefab == null) throw new BridgeRouter.HandlerError("ASSET_NOT_FOUND", $"No prefab at '{assetPath}'.");

            var current = PrefabStageUtility.GetCurrentPrefabStage();
            if (current != null && current.assetPath == assetPath) return Status();
            SceneNavigator.RequireNoTestRun();
            // Unity would ask about the changes in a modal dialog, which blocks the Editor until someone answers it.
            if (current != null && current.scene.isDirty)
                throw new BridgeRouter.HandlerError("UNSAVED_CHANGES", $"'{current.assetPath}' is open in prefab mode with unsaved changes. Save it with unity_save_prefab first.");
            if (EditorApplication.isPlaying) RequirePlayModeSupport(assetPath, "Leave play mode first.");

            if (PrefabStageUtility.OpenPrefab(assetPath) == null)
                throw new BridgeRouter.HandlerError("INTERNAL_ERROR", $"Failed to open prefab '{assetPath}' in prefab mode.");
            _updatesLeft = UpdatesUntilFramed;
            EditorApplication.update -= CountUpdate;
            EditorApplication.update += CountUpdate;
            return Status();
        }

        /// <summary>
        /// With a script that has [ExecuteInEditMode] and not [ExecuteAlways], Unity asks in a modal dialog
        /// whether to close the prefab as soon as it is open in play mode.
        /// </summary>
        public static void RequirePlayModeSupport(string assetPath, string advice)
        {
            var prefab = AssetDatabase.LoadAssetAtPath<GameObject>(assetPath);
            if (prefab == null) return;
            var scripts = prefab.GetComponentsInChildren<MonoBehaviour>(true).Where(m => m != null).Select(m => m.GetType()).Distinct()
                .Where(t => Attribute.IsDefined(t, typeof(ExecuteInEditMode)) && !Attribute.IsDefined(t, typeof(ExecuteAlways))).Select(t => t.Name).ToList();
            if (scripts.Count > 0)
                throw new BridgeRouter.HandlerError("INVALID_ARGUMENT", $"'{assetPath}' cannot be open in prefab mode while the game runs, because {string.Join(", ", scripts)} has [ExecuteInEditMode]. {advice}");
        }

        static void CountUpdate()
        {
            if (_updatesLeft > 0) _updatesLeft--;
            if (_updatesLeft == 0) EditorApplication.update -= CountUpdate;
        }

        public static IDictionary<string, object> Status()
        {
            var stage = PrefabStageUtility.GetCurrentPrefabStage();
            if (stage == null) throw new BridgeRouter.HandlerError("INTERNAL_ERROR", "The prefab was closed again.");
            return new Dictionary<string, object>
            {
                { "opened", true },
                { "assetPath", stage.assetPath },
                { "rootPath", SceneInspector.PathOf(SceneInspector.OpenPrefabRoot()) },
                { "inPrefabMode", true }
            };
        }

        public static IDictionary<string, object> SavePrefab(IDictionary<string, object> p)
        {
            var stage = PrefabStageUtility.GetCurrentPrefabStage();
            if (stage == null)
                throw new BridgeRouter.HandlerError("OBJECT_NOT_FOUND", "No prefab is open in prefab mode. Call unity_open_prefab first.");

            string assetPath = stage.assetPath; // gone once the stage is closed
            PrefabUtility.SaveAsPrefabAsset(stage.prefabContentsRoot, assetPath, out bool success);
            if (!success)
                throw new BridgeRouter.HandlerError("INTERNAL_ERROR", $"Failed to save prefab '{assetPath}'.");
            // The stage does not notice a save made through PrefabUtility. Left dirty, it would ask the
            // user whether to save in a modal dialog as soon as it closes.
            stage.ClearDirtiness();

            bool closeAfter = p != null && p.TryGetValue("closeAfter", out var c) && c != null && Convert.ToBoolean(c);
            if (closeAfter) StageUtility.GoBackToPreviousStage();

            return new Dictionary<string, object>
            {
                { "applied", true },
                { "summary", $"Saved prefab {assetPath}{(closeAfter ? "" : ". It stays open, so paths still mean its objects first; closeAfter:true returns to the scene")}" },
                { "target", assetPath },
                { "closed", closeAfter },
                { "undoable", false }
            };
        }

        public static IDictionary<string, object> ApplyInstance(IDictionary<string, object> p)
        {
            var go = ResolveTarget(p);
            var root = PrefabUtility.GetOutermostPrefabInstanceRoot(go);
            if (root == null)
                throw new BridgeRouter.HandlerError("INVALID_ARGUMENT", $"'{go.name}' is not part of a prefab instance.");
            // The root of an open variant is an instance of its base prefab.
            if (root == SceneInspector.OpenPrefabRoot())
                throw new BridgeRouter.HandlerError("INVALID_ARGUMENT", $"'{SceneInspector.PathOf(go)}' belongs to the prefab variant that is open in prefab mode, so this would change its base prefab. To apply an instance in the scene, close the variant with unity_save_prefab and closeAfter:true, or pass the instanceId.");

            SceneNavigator.RequireSavedPrefab("Applying an instance can change the open prefab");
            string assetPath = PrefabUtility.GetPrefabAssetPathOfNearestInstanceRoot(root);
            PrefabUtility.ApplyPrefabInstance(root, InteractionMode.AutomatedAction);

            return new Dictionary<string, object>
            {
                { "applied", true },
                { "summary", $"Applied overrides on {SceneInspector.PathOf(root)} to {assetPath}" },
                { "target", assetPath },
                { "undoable", false }
            };
        }

        // ---- helpers ----

        static string ResolvePrefabPath(IDictionary<string, object> p)
        {
            string path = Str(p, "prefabPath");
            string guid = Str(p, "prefabGuid");
            if (string.IsNullOrEmpty(path) && !string.IsNullOrEmpty(guid)) path = AssetDatabase.GUIDToAssetPath(guid);
            if (string.IsNullOrEmpty(path)) throw new BridgeRouter.HandlerError("INVALID_ARGUMENT", "Missing 'prefabPath' (or 'prefabGuid').");
            return path.Replace('\\', '/');
        }

        static GameObject ResolveTarget(IDictionary<string, object> p)
        {
            int instanceId = Int(p, "instanceId", 0);
            string path = Str(p, "path");
            GameObject go = null;
            if (instanceId != 0) go = EditorCompat.IdToObject(instanceId) as GameObject;
            if (go == null && !string.IsNullOrEmpty(path)) go = SceneInspector.FindByPath(path);
            if (go == null && instanceId == 0 && string.IsNullOrEmpty(path)) go = Selection.activeGameObject;
            if (go == null)
                throw new BridgeRouter.HandlerError("OBJECT_NOT_FOUND", "Target GameObject not found (provide instanceId or path, or select one).");
            return go;
        }

    }
}
