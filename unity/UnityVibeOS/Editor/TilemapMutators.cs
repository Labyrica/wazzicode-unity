using System;
using System.Collections.Generic;
using UnityEditor;
using UnityEngine;
using UnityEngine.Tilemaps;
using static UnityVibeOS.BridgeParams;

namespace UnityVibeOS
{
    /// <summary>
    /// Tilemap painting: stamp (or erase) a tile asset onto cells of a scene Tilemap. Undo-wrapped
    /// and gated as a scene write at the MCP layer. UnityEngine.Tilemaps is an engine module, so it
    /// is referenced directly.
    /// </summary>
    public static class TilemapMutators
    {
        public static IDictionary<string, object> PaintTilemap(IDictionary<string, object> p)
        {
            var go = RequireTarget(p);
            var tilemap = go.GetComponent<Tilemap>();
            if (tilemap == null)
                throw new BridgeRouter.HandlerError("OBJECT_NOT_FOUND", $"No Tilemap component on '{go.name}'.");

            bool erase = p.TryGetValue("erase", out var ev) && ev != null && Convert.ToBoolean(ev);
            TileBase tile = null;
            string tileAssetPath = Str(p, "tileAssetPath");
            if (!erase)
            {
                if (string.IsNullOrEmpty(tileAssetPath))
                    throw Invalid("Provide 'tileAssetPath' to paint, or set erase:true to clear cells.");
                tile = AssetDatabase.LoadAssetAtPath<TileBase>(tileAssetPath.Replace('\\', '/'));
                if (tile == null)
                    throw new BridgeRouter.HandlerError("ASSET_NOT_FOUND", $"No TileBase asset at '{tileAssetPath}'.");
            }

            var cells = CollectCells(p);
            if (cells.Count == 0) throw Invalid("No cells given. Provide 'cells' [{x,y,z?}] or a 'rect' {x,y,width,height}.");

            var tiles = new TileBase[cells.Count];
            for (int i = 0; i < tiles.Length; i++) tiles[i] = tile;

            // A complete copy, because RecordObject would diff the whole map property by property.
            Undo.RegisterCompleteObjectUndo(tilemap, erase ? "UnityVibeOS erase tiles" : "UnityVibeOS paint tiles");
            tilemap.SetTiles(cells.ToArray(), tiles);
            PrefabUtility.RecordPrefabInstancePropertyModifications(tilemap);
            EditorUtility.SetDirty(tilemap);
            string dirtied = go.scene.IsValid() ? go.scene.path : null;
            if (go.scene.IsValid()) UnityEditor.SceneManagement.EditorSceneManager.MarkSceneDirty(go.scene);

            return new Dictionary<string, object>
            {
                { "applied", true },
                { "summary", $"{(erase ? "Erased" : "Painted")} {cells.Count} cell(s) on {SceneInspector.PathOf(go)}{(erase ? "" : $" with {tile.name}")}" },
                { "target", SceneInspector.PathOf(go) },
                { "cellsAffected", cells.Count },
                { "sceneDirtied", dirtied },
                { "undoable", true }
            };
        }

        // Guards against a mistyped rect that would stall the Editor or exhaust its memory.
        const int MaxCells = 512 * 512;

        static List<Vector3Int> CollectCells(IDictionary<string, object> p)
        {
            var result = new List<Vector3Int>();
            if (p.TryGetValue("cells", out var raw) && raw is List<object> list)
            {
                foreach (var item in list)
                {
                    if (item is Dictionary<string, object> d)
                        result.Add(new Vector3Int(IntOf(d, "x", 0), IntOf(d, "y", 0), IntOf(d, "z", 0)));
                }
            }
            if (p.TryGetValue("rect", out var rraw) && rraw is Dictionary<string, object> rect)
            {
                int x = IntOf(rect, "x", 0), y = IntOf(rect, "y", 0), z = IntOf(rect, "z", 0);
                int w = IntOf(rect, "width", 0), h = IntOf(rect, "height", 0);
                if (w > 0 && h > 0 && (long)w * h > MaxCells)
                    throw Invalid($"'rect' covers {(long)w * h} cells; max is {MaxCells} per call. Split it into smaller blocks.");
                for (int dx = 0; dx < w; dx++)
                    for (int dy = 0; dy < h; dy++)
                        result.Add(new Vector3Int(x + dx, y + dy, z));
            }
            return result;
        }

        static GameObject RequireTarget(IDictionary<string, object> p)
        {
            int instanceId = Int(p, "tilemapInstanceId", 0);
            string path = Str(p, "tilemapPath");
            GameObject go = null;
            if (instanceId != 0) go = EditorCompat.IdToObject(instanceId) as GameObject;
            if (go == null && !string.IsNullOrEmpty(path)) go = SceneInspector.FindByPath(path);
            if (go == null && instanceId == 0 && string.IsNullOrEmpty(path)) go = Selection.activeGameObject;
            if (go == null)
                throw new BridgeRouter.HandlerError("OBJECT_NOT_FOUND", "Tilemap GameObject not found (provide tilemapInstanceId or tilemapPath, or select one).");
            if (go.scene.IsValid()) Mutators.RequireEditMode();
            return go;
        }

        static int IntOf(Dictionary<string, object> d, string key, int def)
        {
            if (d == null || !d.TryGetValue(key, out var v) || v == null) return def;
            try { return (int)Convert.ToInt64(v); } catch { return def; }
        }

        static BridgeRouter.HandlerError Invalid(string msg) => new BridgeRouter.HandlerError("INVALID_ARGUMENT", msg);
    }
}
