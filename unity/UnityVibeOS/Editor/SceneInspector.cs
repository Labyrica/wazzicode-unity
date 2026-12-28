using System.Collections.Generic;
using System.Linq;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.SceneManagement;

namespace UnityVibeOS
{
    public static class SceneInspector
    {
        public static IDictionary<string, object> GetOpenScenes()
        {
            var scenes = new List<object>();
            string activePath = null;
            int count = SceneManager.sceneCount;
            for (int i = 0; i < count; i++)
            {
                var s = SceneManager.GetSceneAt(i);
                scenes.Add(new Dictionary<string, object>
                {
                    { "path", s.path ?? "" },
                    { "name", s.name ?? "" },
                    { "isLoaded", s.isLoaded },
                    { "isDirty", s.isDirty },
                    { "rootCount", s.isLoaded ? s.rootCount : 0 },
                    { "buildIndex", s.buildIndex }
                });
            }
            var active = SceneManager.GetActiveScene();
            if (active.IsValid()) activePath = active.path;
            var result = new Dictionary<string, object>
            {
                { "scenes", scenes },
                { "activeScene", activePath ?? "" }
            };
            var stage = PrefabStageUtility.GetCurrentPrefabStage();
            if (stage != null) result["openPrefab"] = stage.assetPath;
            return result;
        }

        public static IDictionary<string, object> GetHierarchy(string scenePath, int maxDepth, bool includeComponents, int maxNodes = 5000)
        {
            // An open prefab has no scene of its own in the list, but its path is reported as one.
            var stage = PrefabStageUtility.GetCurrentPrefabStage();
            if (stage != null && scenePath == stage.assetPath) scenePath = null;

            Scene target = default;
            int count = SceneManager.sceneCount;
            for (int i = 0; i < count; i++)
            {
                var s = SceneManager.GetSceneAt(i);
                if (string.IsNullOrEmpty(scenePath) ? i == 0 : s.path == scenePath)
                {
                    target = s;
                    break;
                }
            }
            if (string.IsNullOrEmpty(scenePath))
            {
                target = SceneManager.GetActiveScene();
            }

            if (!target.IsValid())
            {
                return new Dictionary<string, object>
                {
                    { "scene", scenePath ?? "" },
                    { "roots", new List<object>() },
                    { "totalObjects", 0 }
                };
            }

            var prefab = string.IsNullOrEmpty(scenePath) ? OpenPrefabRoot() : null;
            var roots = new List<object>();
            int total = 0;
            bool truncated = false;
            if (maxNodes <= 0) maxNodes = int.MaxValue;
            foreach (var root in prefab != null ? new[] { prefab } : target.GetRootGameObjects())
            {
                if (total >= maxNodes) { truncated = true; break; }
                roots.Add(BuildNode(root.transform, "", 0, maxDepth, includeComponents, maxNodes, ref total, ref truncated));
            }
            return new Dictionary<string, object>
            {
                { "scene", prefab != null ? stage.assetPath : target.path },
                { "roots", roots },
                { "totalObjects", total },
                { "truncated", truncated },
                { "nodeCap", maxNodes == int.MaxValue ? 0 : maxNodes }
            };
        }

        static IDictionary<string, object> BuildNode(Transform t, string parentPath, int depth, int maxDepth, bool includeComponents, int maxNodes, ref int total, ref bool truncated)
        {
            total++;
            var go = t.gameObject;
            string name = go.name;
            string path = parentPath + "/" + name;
            var node = new Dictionary<string, object>
            {
                { "name", name },
                { "path", path },
                { "active", go.activeInHierarchy },
                { "childCount", t.childCount }
            };
            if (includeComponents)
            {
                var components = new List<object>();
                foreach (var comp in go.GetComponents<Component>())
                {
                    components.Add(comp == null ? "<MissingScript>" : comp.GetType().Name);
                }
                node["components"] = components;
            }
            if (depth < maxDepth && t.childCount > 0)
            {
                var children = new List<object>();
                for (int i = 0; i < t.childCount; i++)
                {
                    if (total >= maxNodes) { truncated = true; break; }
                    children.Add(BuildNode(t.GetChild(i), path, depth + 1, maxDepth, includeComponents, maxNodes, ref total, ref truncated));
                }
                node["children"] = children;
            }
            else if (depth >= maxDepth && t.childCount > 0)
            {
                node["childrenOmitted"] = true; // depth cap reached; deeper nodes not expanded
            }
            return node;
        }

        /// <summary>The root of the prefab that is open in prefab mode, or null.</summary>
        public static GameObject OpenPrefabRoot()
        {
            var stage = PrefabStageUtility.GetCurrentPrefabStage();
            try { return stage != null ? stage.prefabContentsRoot : null; }
            catch (System.InvalidOperationException) { return null; } // Unity is still loading it
        }

        public static string PathOf(GameObject go)
        {
            if (go == null) return "";
            var prefab = OpenPrefabRoot();
            var sb = new System.Text.StringBuilder("/" + go.name);
            for (var t = ParentInPath(go.transform, prefab); t != null; t = ParentInPath(t, prefab)) sb.Insert(0, "/" + t.name);
            return sb.ToString();
        }

        // Unity puts the root of an open UI prefab under a canvas that is not part of the prefab.
        static Transform ParentInPath(Transform t, GameObject prefab) => prefab != null && t == prefab.transform ? null : t.parent;

        /// <summary>
        /// The object at a hierarchy path, or null. In play mode it is one of the running game, otherwise an
        /// open prefab comes before the scenes behind it.
        /// </summary>
        public static GameObject FindByPath(string path)
        {
            var prefab = OpenPrefabRoot();
            var places = AllAtPath(path).ToLookup(go => prefab != null && go.scene == prefab.scene);
            var found = (places[true].Any() && !EditorApplication.isPlaying ? places[true] : places[false]).ToList();
            if (found.Count < 2) return found.FirstOrDefault();
            bool severalScenes = found.Any(go => go.scene != found[0].scene);
            var ids = found.Take(20).Select(go => $"{go.GetInstanceID()} (child {go.transform.GetSiblingIndex()} at {go.transform.position}{(severalScenes ? $" in scene '{go.scene.name}'" : "")})");
            throw new BridgeRouter.HandlerError("INVALID_ARGUMENT", $"{found.Count} objects have the path '{path}'. Pass the instanceId of the one you mean: {string.Join(", ", ids)}{(found.Count > 20 ? ", ..." : ".")}");
        }

        /// <summary>Says for a message whether an object is in the scene or in the open prefab.</summary>
        public static string PlaceOf(GameObject go) => IsInOpenPrefab(go) ? $"the open prefab '{PrefabStageUtility.GetCurrentPrefabStage().assetPath}'" : "the scene";

        static bool IsInOpenPrefab(GameObject go)
        {
            var prefab = OpenPrefabRoot();
            return prefab != null && go.scene == prefab.scene;
        }

        /// <summary>
        /// Refuses to connect an object of the open prefab with one of the scene behind it. Unity closes the
        /// prefab when an object is moved out of it, and drops references to the scene when it saves.
        /// </summary>
        public static void RequireSamePlace(Object a, Object b)
        {
            GameObject one = InHierarchy(a), other = InHierarchy(b);
            if (one == null || other == null || IsInOpenPrefab(one) == IsInOpenPrefab(other)) return;
            throw new BridgeRouter.HandlerError("INVALID_ARGUMENT", $"'{PathOf(one)}' is in {PlaceOf(one)}, but '{PathOf(other)}' is in {PlaceOf(other)}. While a prefab is open, paths mean its objects first. To work in the scene, close it with unity_save_prefab and closeAfter:true.");
        }

        // Null for an asset, which belongs to neither place.
        static GameObject InHierarchy(Object o)
        {
            var go = o is Component c ? c.gameObject : o as GameObject;
            return go != null && go.scene.IsValid() ? go : null;
        }

        /// <summary>Every loaded scene object whose <see cref="PathOf"/> is <paramref name="path"/>.</summary>
        public static IEnumerable<GameObject> AllAtPath(string path)
        {
            var prefab = OpenPrefabRoot();
            foreach (var go in Resources.FindObjectsOfTypeAll<GameObject>())
            {
                if (go == null || !go.scene.IsValid()) continue;
                if ((go.hideFlags & HideFlags.HideAndDontSave) != 0) continue;
                if (!IsAtPath(go.transform, path, prefab)) continue;
                // Nobody sees the objects of other preview scenes, such as those behind an Inspector preview.
                if (prefab != null && go.scene == prefab.scene || !EditorSceneManager.IsPreviewSceneObject(go)) yield return go;
            }
        }

        // Compares from the leaf up, so nearly every object is ruled out by its own name. The path
        // cannot be split instead, because object names may contain '/'.
        static bool IsAtPath(Transform t, string path, GameObject prefab)
        {
            int start = path.Length;
            for (; t != null; t = ParentInPath(t, prefab))
            {
                string name = t.name;
                start -= name.Length + 1;
                if (start < 0 || path[start] != '/' || string.CompareOrdinal(path, start + 1, name, 0, name.Length) != 0) return false;
            }
            return start == 0;
        }
    }
}
