using System;
using System.Collections.Generic;
using UnityEditor;

namespace UnityVibeOS
{
    /// <summary>
    /// Runs one edit as one undo step of its own. Unity starts a new undo group on mouse and menu
    /// events only, so edits made from the update loop would otherwise share a step with each other
    /// and with the last thing the user did. An edit that throws is rolled back, because its caller
    /// is told that it was not applied.
    /// </summary>
    internal static class UndoStep
    {
        public static object Run(Func<IDictionary<string, object>, object> edit, IDictionary<string, object> p)
        {
            Undo.FlushUndoRecordObjects(); // changes the user has pending belong to the user's step
            Undo.IncrementCurrentGroup();
            int group = Undo.GetCurrentGroup();
            try
            {
                var result = edit(p);
                Undo.FlushUndoRecordObjects();
                Undo.CollapseUndoOperations(group);
                return result;
            }
            catch
            {
                Undo.FlushUndoRecordObjects();
                Undo.RevertAllDownToGroup(group);
                throw;
            }
            finally
            {
                Undo.IncrementCurrentGroup();
            }
        }
    }
}
