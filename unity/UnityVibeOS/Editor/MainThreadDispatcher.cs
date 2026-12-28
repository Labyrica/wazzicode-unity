using System;
using System.Collections.Concurrent;
using System.Threading;
using UnityEditor;
using UnityEditorInternal;

namespace UnityVibeOS
{
    /// <summary>
    /// Drains a queue of actions on the Editor main thread via EditorApplication.update.
    /// HttpListener callbacks run on the threadpool; Unity Editor APIs (Selection, SceneManager, etc.)
    /// must be called on the main thread, so all bridge handlers go through here.
    /// </summary>
    [InitializeOnLoad]
    public static class MainThreadDispatcher
    {
        const int FollowUpMs = 10;
        static readonly ConcurrentQueue<Action> Queue = new ConcurrentQueue<Action>();
        static readonly AutoResetEvent Arrived = new AutoResetEvent(false);

        static MainThreadDispatcher()
        {
            EditorApplication.update -= Pump;
            EditorApplication.update += Pump;
        }

        public static void Enqueue(Action action)
        {
            if (action == null) return;
            Queue.Enqueue(action);
            Arrived.Set();
            // Wake the editor immediately so this work runs even if the window is unfocused/minimised
            // and its loop is slow or frozen. The threadpool timer in BackgroundKeepAlive is the
            // always-on backstop on Windows.
            BackgroundPower.WakePump();
        }

        /// <summary>
        /// True when bridge work is waiting for a main-thread tick. <see cref="BackgroundKeepAlive"/>
        /// reads this to pump the editor loop aggressively while the window is unfocused, so a tool
        /// call doesn't sit in the queue until the user clicks back into Unity.
        /// </summary>
        public static bool HasPending => !Queue.IsEmpty;

        static readonly System.Diagnostics.Stopwatch PumpWatch = new System.Diagnostics.Stopwatch();

        static void Pump()
        {
            // Time-budget the work-per-tick (rather than a fixed action count) so cheap bursts
            // — e.g. a unity_batch of many small edits — drain in one tick, while a run of slow
            // actions still yields to keep the editor responsive.
            if (Queue.IsEmpty) return;
            PumpWatch.Restart();
            // An Editor in the background ticks only every 100 to 200 ms, so stay a moment for the request
            // that usually follows an answer. While a game runs the next tick is close anyway.
            bool away = !InternalEditorUtility.isApplicationActive && !EditorApplication.isPlaying;
            int budgetMs = away ? 100 : 8;
            do
            {
                while (PumpWatch.ElapsedMilliseconds < budgetMs && Queue.TryDequeue(out var action))
                {
                    try
                    {
                        action();
                    }
                    catch (Exception e)
                    {
                        UnityEngine.Debug.LogError($"[UnityVibeOS] Main-thread action threw: {e}");
                    }
                }
            }
            while (away && PumpWatch.ElapsedMilliseconds < budgetMs && Arrived.WaitOne(FollowUpMs));
            // Out of time with work left: an unfocused Editor needs another nudge to come back for it.
            if (!Queue.IsEmpty) BackgroundPower.WakePump();
        }
    }
}
