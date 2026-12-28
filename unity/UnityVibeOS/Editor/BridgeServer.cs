using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Runtime.CompilerServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using UnityEditor;
using UnityEditor.MPE;
using UnityEngine;
using static UnityVibeOS.BridgeParams;

namespace UnityVibeOS
{
    /// <summary>
    /// HTTP JSON-RPC bridge server. Bound to 127.0.0.1 only.
    /// Routes are:
    ///   POST /rpc      - JSON-RPC envelope (see protocol)
    ///   GET  /health   - returns {"status":"ok"} for cheap reachability probes
    /// Auto-starts on editor load.
    /// </summary>
    [InitializeOnLoad]
    public static class BridgeServer
    {
        public const string ProtocolVersion = "1.0";
        public const string DefaultHost = "127.0.0.1";
        public const int DefaultPort = 38578;

        static HttpListener Listener;
        static CancellationTokenSource Cts;
        static Task ServeTask;
        static long StartedAt;

        public static int Port { get; private set; } = DefaultPort;
        public static string Host { get; private set; } = DefaultHost;
        public static bool IsRunning => Listener != null && Listener.IsListening;
        public static long UptimeMs => StartedAt == 0 ? 0 : DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - StartedAt;

        static BridgeServer()
        {
            if (IsHelperProcess) return;

            // Built-in long-poll waits. These settle against EditorStateMirror (thread-safe),
            // so the HTTP thread never touches Unity APIs while waiting.
            RegisterAwait("compile.await", _ => !EditorStateMirror.IsCompiling, "compile.status");
            RegisterAwait("playmode.await", p =>
            {
                bool wantPlaying = !string.Equals(Str(p, "until", "playing"), "stopped", StringComparison.OrdinalIgnoreCase);
                if (EditorStateMirror.IsTransitioning) return false;
                return EditorStateMirror.IsPlaying == wantPlaying;
            }, "playmode.status");
            RegisterAwait("playmode.step", _ => PlayModeControl.StepsRemaining == 0, "playmode.stepStatus", beginMethod: "playmode.beginStep");
            RegisterAwait("capture.frames", _ => !FrameCapture.IsCapturing, "capture.framesStatus", beginMethod: "capture.beginFrames");
            RegisterAwait("input.simulate", InputSimulator.IsSettled, "input.simulateStatus", beginMethod: "input.beginSimulate");
            RegisterAwait("prefab.open", _ => PrefabStageBridge.IsFramed, "prefab.openStatus", beginMethod: "prefab.beginOpen");

            // On domain reload we only tear down the socket — the discovery file stays so the
            // client knows a bridge exists here and treats the gap as UNITY_RELOADING, not a
            // missing Editor. On quit we also remove the discovery file.
            AssemblyReloadEvents.beforeAssemblyReload -= StopForReload;
            AssemblyReloadEvents.beforeAssemblyReload += StopForReload;
            EditorApplication.quitting -= OnQuit;
            EditorApplication.quitting += OnQuit;

            // Start immediately: an unfocused Editor may not deliver the delayCall tick after a
            // domain reload. Keep the delayed call as a retry for transient bind/startup failures.
            TryStart();
            EditorApplication.delayCall += TryStart;
        }

        // Unity imports assets and runs the standalone profiler in processes of their own, which load this
        // package as well. A bridge in there would take the Editor's port or discovery file, and tool calls
        // would reach a process that has no scenes open.
        static bool IsHelperProcess => AssetDatabase.IsAssetImportWorkerProcess() || ProcessService.level == ProcessLevel.Secondary;

        static void TryStart()
        {
            try { Start(); }
            catch (Exception e) { Debug.LogError($"[UnityVibeOS] bridge auto-start failed: {e}"); }
        }

        public static void Start()
        {
            if (IsRunning) return;
            // HTTP threads use these classes, and the first thread to use a class runs its static constructor.
            // Theirs call Unity, so that has to be the main thread: anywhere else they throw, and the class
            // stays broken until the next reload.
            RuntimeHelpers.RunClassConstructor(typeof(EditorStateMirror).TypeHandle);
            RuntimeHelpers.RunClassConstructor(typeof(MainThreadDispatcher).TypeHandle);
            RuntimeHelpers.RunClassConstructor(typeof(BackgroundKeepAlive).TypeHandle);
            string projectPath = ProjectInfo.ProjectPath;
            // Resolve the port: explicit override (env) first, then probe upward from the
            // default so a second Editor instance falls back cleanly instead of colliding.
            int requested = ResolvePreferredPort();
            for (int candidate = requested; candidate < requested + 16; candidate++)
            {
                HttpListener listener = null;
                CancellationTokenSource cts = null;
                try
                {
                    listener = new HttpListener();
                    var prefix = $"http://{DefaultHost}:{candidate}/";
                    listener.Prefixes.Add(prefix);
                    listener.Start();
                    Listener = listener;
                    Port = candidate;
                    cts = new CancellationTokenSource();
                    Cts = cts;
                    StartedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    ServeTask = Task.Run(() => AcceptLoop(listener, cts.Token));
                    WriteDiscovery();
                    Debug.Log($"[UnityVibeOS] bridge listening on {prefix} (project {projectPath})");
                    return;
                }
                catch (Exception e) when (e is HttpListenerException || e is System.Net.Sockets.SocketException)
                {
                    // Port busy (another Editor / leftover socket) — try the next one. Unity's Mono
                    // reports it as a SocketException.
                    ReleaseAttempt(listener, cts);
                    continue;
                }
                catch (Exception e)
                {
                    ReleaseAttempt(listener, cts);
                    Debug.LogError($"[UnityVibeOS] failed to start bridge on {DefaultHost}:{candidate}: {e.Message}");
                    return;
                }
            }
            Debug.LogError($"[UnityVibeOS] could not bind any port in [{requested}, {requested + 16}); bridge not started.");
        }

        static int ResolvePreferredPort()
        {
            var env = Environment.GetEnvironmentVariable("UVIBE_BRIDGE_PORT");
            if (!string.IsNullOrEmpty(env) && int.TryParse(env, out var p) && p > 0 && p < 65536) return p;
            return DefaultPort;
        }

        /// <summary>
        /// Discovery file lets the MCP server find the actual bound port and verify it is
        /// talking to the right project, even when the port was auto-selected.
        /// </summary>
        static void WriteDiscovery()
        {
            try
            {
                var dir = Path.Combine(ProjectInfo.ProjectPath, "Library", "UnityVibeOS");
                Directory.CreateDirectory(dir);
                var payload = new Dictionary<string, object>
                {
                    { "port", Port },
                    { "host", DefaultHost },
                    { "projectPath", ProjectInfo.ProjectPath },
                    { "unityVersion", ProjectInfo.UnityVersion },
                    { "pid", System.Diagnostics.Process.GetCurrentProcess().Id },
                    { "protocolVersion", ProtocolVersion },
                    { "startedAt", StartedAt }
                };
                File.WriteAllText(Path.Combine(dir, "bridge.json"), MiniJson.Serialize(payload));
            }
            catch (Exception e)
            {
                Debug.LogWarning($"[UnityVibeOS] failed to write discovery file: {e.Message}");
            }
        }

        static void DeleteDiscovery()
        {
            try
            {
                var file = Path.Combine(ProjectInfo.ProjectPath, "Library", "UnityVibeOS", "bridge.json");
                if (File.Exists(file)) File.Delete(file);
            }
            catch (Exception e)
            {
                // A stale bridge.json makes clients dial a dead port, so surface the failure.
                Debug.LogWarning($"[UnityVibeOS] failed to delete discovery file: {e.Message}");
            }
        }

        public static void Stop()
        {
            StopCore(true);
        }

        static void StopForReload()
        {
            // Let the answers of calls that already ran get out first. A cut one arrives empty or not at
            // all, so a write that was applied would be reported as failed and then be repeated.
            SpinWait.SpinUntil(() => Volatile.Read(ref UnansweredCalls) == 0, 1000);
            StopCore(false);
        }

        static void StopCore(bool deleteDiscovery)
        {
            var cts = Cts;
            var listener = Listener;
            Listener = null;
            Cts = null;
            ServeTask = null;
            StartedAt = 0;
            try { cts?.Cancel(); } catch (ObjectDisposedException) { /* already stopping */ }
            if (listener != null)
            {
                try { listener.Stop(); } catch { /* ignore */ }
                try { listener.Close(); } catch { /* ignore */ }
            }
            try { cts?.Dispose(); } catch { /* ignore */ }
            if (deleteDiscovery) DeleteDiscovery();
        }

        static void OnQuit()
        {
            Stop();
        }

        static void ReleaseAttempt(HttpListener listener, CancellationTokenSource cts)
        {
            if (ReferenceEquals(Listener, listener))
            {
                Listener = null;
                Cts = null;
                ServeTask = null;
                StartedAt = 0;
            }
            try { cts?.Cancel(); } catch { /* ignore */ }
            if (listener != null)
            {
                try { listener.Stop(); } catch { /* ignore */ }
                try { listener.Close(); } catch { /* ignore */ }
            }
            try { cts?.Dispose(); } catch { /* ignore */ }
        }

        /// <summary>
        /// Per-method main-thread budget. Most reads are sub-second, but test runs,
        /// play-mode transitions, and asset graph scans can legitimately take longer.
        /// Each is 5 s below the client's own timeout (timeoutForMethod in httpClient.ts).
        /// </summary>
        static TimeSpan TimeoutFor(string method)
        {
            switch (method)
            {
                case "playmode.enter":
                case "playmode.exit":
                    return TimeSpan.FromSeconds(60);
                case "asset.findReferences":
                case "asset.findDependencies":
                case "asset.findMissingScripts":
                case "asset.findMissingReferences":
                case "asset.refresh":
                    return TimeSpan.FromSeconds(120);
                case "test.run":
                case "test.status":
                    return TimeSpan.FromSeconds(30);
                case "script.create":
                case "script.applyEdits":
                case "script.applyStructuredEdits":
                    return TimeSpan.FromSeconds(35);
                case "code.execute":
                    return TimeSpan.FromSeconds(55);
                default:
                    return TimeSpan.FromSeconds(15);
            }
        }

        static async Task AcceptLoop(HttpListener listener, CancellationToken token)
        {
            while (!token.IsCancellationRequested && listener.IsListening)
            {
                HttpListenerContext ctx;
                try
                {
                    ctx = await listener.GetContextAsync().ConfigureAwait(false);
                }
                catch (ObjectDisposedException) { break; }
                catch (HttpListenerException) { break; }
                catch (Exception e)
                {
                    Debug.LogWarning($"[UnityVibeOS] bridge accept error: {e.Message}");
                    continue;
                }

                _ = Task.Run(() => HandleRequest(ctx));
            }
        }

        static async Task HandleRequest(HttpListenerContext ctx)
        {
            try
            {
                var path = ctx.Request.Url?.AbsolutePath ?? "/";
                // Our clients never send Origin, browsers always do on cross-site requests. Without this
                // check any web page the user visits could POST code.execute to this port.
                var origin = ctx.Request.Headers["Origin"];
                if (!string.IsNullOrEmpty(origin) && !(Uri.TryCreate(origin, UriKind.Absolute, out var from) && from.IsLoopback))
                {
                    WriteResponse(ctx, 403, MakeErrorEnvelope(null, "INVALID_ARGUMENT", "Requests from web pages are not accepted."));
                    return;
                }
                if (ctx.Request.HttpMethod == "GET" && path == "/health")
                {
                    // Served entirely off the HTTP thread from mirrored state, so it answers even
                    // when the editor main thread is frozen (unfocused with keep-awake off). That
                    // makes it the client's probe for "is Unity stalled or just busy".
                    var healthBody = MiniJson.Serialize(new Dictionary<string, object>
                    {
                        { "status", "ok" },
                        { "unityVersion", ProjectInfo.UnityVersion },
                        { "projectPath", ProjectInfo.ProjectPath },
                        { "uptimeMs", UptimeMs },
                        // A loop that is held up by one of our own calls is busy, not frozen.
                        { "editorTickAgeMs", RunningCall != null ? 0 : EditorStateMirror.TickAgeMs },
                        { "keepAwakeEnabled", BackgroundKeepAlive.EnabledCached },
                        { "wasFocused", EditorStateMirror.WasFocused },
                        { "isCompiling", EditorStateMirror.IsCompiling },
                        { "isPlaying", EditorStateMirror.IsPlaying }
                    });
                    WriteResponse(ctx, 200, healthBody);
                    return;
                }
                if (ctx.Request.HttpMethod == "OPTIONS")
                {
                    ctx.Response.AddHeader("Access-Control-Allow-Origin", "http://127.0.0.1");
                    ctx.Response.AddHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
                    ctx.Response.AddHeader("Access-Control-Allow-Headers", "Content-Type");
                    WriteResponse(ctx, 204, "");
                    return;
                }
                if (ctx.Request.HttpMethod != "POST" || path != "/rpc")
                {
                    WriteResponse(ctx, 404, MiniJson.Serialize(new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "error", new Dictionary<string, object> {
                            { "code", "INVALID_ARGUMENT" },
                            { "message", $"Unknown route: {ctx.Request.HttpMethod} {path}" } } }
                    }));
                    return;
                }

                string body = await ReadBody(ctx.Request).ConfigureAwait(false);
                if (body == null)
                {
                    WriteResponse(ctx, 413, MakeErrorEnvelope(null, "INVALID_ARGUMENT", $"Request body exceeds {MaxBodyBytes / (1024 * 1024)} MB."));
                    return;
                }

                Dictionary<string, object> req;
                try
                {
                    req = MiniJson.Deserialize(body) as Dictionary<string, object>;
                }
                catch (Exception e)
                {
                    WriteResponse(ctx, 400, MakeErrorEnvelope(null, "MALFORMED_BRIDGE_RESPONSE", $"Bad request JSON: {e.Message}"));
                    return;
                }
                if (req == null)
                {
                    WriteResponse(ctx, 400, MakeErrorEnvelope(null, "MALFORMED_BRIDGE_RESPONSE", "Bad request JSON: not an object."));
                    return;
                }

                string id = TryGetString(req, "id");
                string method = TryGetString(req, "method");
                Dictionary<string, object> p = req.TryGetValue("params", out var pObj) ? pObj as Dictionary<string, object> : new Dictionary<string, object>();

                if (string.IsNullOrEmpty(method))
                {
                    WriteResponse(ctx, 400, MakeErrorEnvelope(id, "INVALID_ARGUMENT", "missing 'method'"));
                    return;
                }

                long start = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

                if (AwaitSpecs.TryGetValue(method, out var awaitSpec))
                {
                    await HandleAwaitRequest(ctx, id, p, awaitSpec, start).ConfigureAwait(false);
                    return;
                }

                if (method == "reflect.query")
                {
                    // Pure System.Reflection, no Unity API: scanning every type here keeps it off the main
                    // thread, and it answers even while Unity is busy.
                    var query = new PendingCall(method, () => ReflectionBridge.Handle(p));
                    query.Run();
                    Respond(ctx, id, query, start, null);
                    return;
                }

                await DispatchAndRespond(ctx, id, method, p, start, null).ConfigureAwait(false);
            }
            catch (ThreadAbortException)
            {
                // Expected when Unity tears down the AppDomain while an RPC is in flight.
            }
            catch (Exception e)
            {
                Debug.LogError($"[UnityVibeOS] request handling failure: {e}");
                try
                {
                    WriteResponse(ctx, 500, MakeErrorEnvelope(null, "INTERNAL_ERROR", e.Message));
                }
                catch { /* ignore */ }
            }
        }

        const int MaxBodyBytes = 16 * 1024 * 1024;

        /// <summary>The request body as text, or null when it exceeds <see cref="MaxBodyBytes"/>.</summary>
        static async Task<string> ReadBody(HttpListenerRequest request)
        {
            using (var buffered = new MemoryStream())
            {
                var chunk = new byte[16 * 1024];
                bool tooLarge = false;
                int read;
                while ((read = await request.InputStream.ReadAsync(chunk, 0, chunk.Length).ConfigureAwait(false)) > 0)
                {
                    // Read on without keeping it: a client that is still sending would only see a cut connection.
                    tooLarge |= buffered.Length + read > MaxBodyBytes;
                    if (!tooLarge) buffered.Write(chunk, 0, read);
                }
                if (tooLarge) return null;
                buffered.Position = 0;
                // JSON is UTF-8. Mono's ContentEncoding ignores the charset and returns the OS default, which
                // is ASCII when macOS starts the Editor outside a UTF-8 shell and an ANSI page on Windows.
                using (var sr = new StreamReader(buffered, Encoding.UTF8)) return sr.ReadToEnd();
            }
        }

        // -------- long-poll awaits --------

        /// <summary>
        /// A method that waits server-side instead of making the client poll. The probe runs on
        /// the HTTP thread against thread-safe state only; once it settles (or the long-poll
        /// window closes) the authoritative status payload is fetched on the main thread and
        /// returned with a "settled" flag. An optional begin method (main thread) kicks off the
        /// work first — e.g. starting a multi-frame step.
        /// </summary>
        sealed class AwaitSpec
        {
            public Func<IDictionary<string, object>, bool> IsSettled;
            public string StatusMethod;
            public string BeginMethod;
        }

        static readonly ConcurrentDictionary<string, AwaitSpec> AwaitSpecs =
            new ConcurrentDictionary<string, AwaitSpec>();

        /// <summary>
        /// Cap on a single long-poll request. Clients re-issue if their own deadline is longer,
        /// so individual HTTP requests stay comfortably under client/network timeouts.
        /// </summary>
        const int MaxAwaitMs = 25_000;
        const int AwaitProbeMs = 50;

        /// <summary>
        /// Registers a long-poll method. Optional modules (e.g. the Test Framework integration)
        /// use this to expose their own awaits; the probe must be thread-safe.
        /// </summary>
        public static void RegisterAwait(string method, Func<IDictionary<string, object>, bool> isSettled, string statusMethod, string beginMethod = null)
        {
            if (string.IsNullOrEmpty(method) || isSettled == null || string.IsNullOrEmpty(statusMethod)) return;
            AwaitSpecs[method] = new AwaitSpec { IsSettled = isSettled, StatusMethod = statusMethod, BeginMethod = beginMethod };
        }

        static async Task HandleAwaitRequest(HttpListenerContext ctx, string id, Dictionary<string, object> p, AwaitSpec spec, long start)
        {
            if (spec.BeginMethod != null)
            {
                // Begin failures (e.g. PLAY_MODE_REQUIRED) short-circuit the wait.
                var begin = await RunOnMainThread(spec.BeginMethod, p).ConfigureAwait(false);
                if (!begin.IsFinished || begin.Error != null)
                {
                    Respond(ctx, id, begin, start, null);
                    return;
                }
                begin.MarkAnswered(); // answered only after the wait, which a reload must not sit out
            }

            int requested = GetInt(p, "timeoutMs", MaxAwaitMs);
            long deadline = start + Math.Min(Math.Max(requested, AwaitProbeMs), MaxAwaitMs);
            bool settled = Probe(spec, p);
            while (!settled && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() < deadline)
            {
                await Task.Delay(AwaitProbeMs).ConfigureAwait(false);
                BackgroundPower.WakePump(); // what is waited for needs Editor updates to get anywhere
                settled = Probe(spec, p);
            }

            await DispatchAndRespond(ctx, id, spec.StatusMethod, p, start, settled).ConfigureAwait(false);
        }

        /// <summary>
        /// Explains a main-thread timeout when the editor loop is demonstrably frozen (vs merely
        /// busy). Built from mirrored state only, so it is safe to call on the HTTP thread.
        /// </summary>
        static string StallHint()
        {
            var running = RunningCall;
            if (running != null) return $" Unity's main thread has been busy with '{running.Method}' for {(NowMs() - Interlocked.Read(ref RunningSince)) / 1000}s.";
            long ageMs = EditorStateMirror.TickAgeMs;
            if (ageMs < 5000) return "";
            if (!EditorStateMirror.WasFocused)
            {
                string keepAwake = BackgroundKeepAlive.EnabledCached
                    ? "'Keep Unity awake (background)' is on but the loop is not ticking"
                    : "'Keep Unity awake (background)' is OFF";
                return $" Unity's editor loop has not ticked for {ageMs / 1000}s and the window is unfocused — {keepAwake}. Focus the Unity window, or enable Window ▸ Unity Vibe OS ▸ Keep Unity awake (background).";
            }
            return $" Unity's editor loop has not ticked for {ageMs / 1000}s while focused — likely a blocking import/compile; it should recover when that finishes.";
        }

        static bool Probe(AwaitSpec spec, IDictionary<string, object> p)
        {
            // A throwing probe settles immediately; the status payload reflects reality.
            try { return spec.IsSettled(p); }
            catch { return true; }
        }

        // -------- main-thread dispatch + response --------

        /// <summary>Extra time for a call that is already running when its budget ends. The client waits 5 s past the budget.</summary>
        static readonly TimeSpan RunningGrace = TimeSpan.FromSeconds(4);

        static int UnansweredCalls;
        static volatile PendingCall RunningCall;
        static long RunningSince;

        /// <summary>
        /// One handler call. Whoever stops waiting for it either withdraws it before it starts, so it
        /// never runs, or knows that it is running and will still take effect.
        /// </summary>
        sealed class PendingCall
        {
            const int Queued = 0, Running = 1, Finished = 2, Withdrawn = 3, Abandoned = 4;

            readonly Func<object> _handler;
            readonly TaskCompletionSource<bool> _done =
                new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            int _state;

            public PendingCall(string method, Func<object> handler)
            {
                Method = method;
                _handler = handler;
            }

            public string Method { get; }
            public object Result { get; private set; }
            public Exception Error { get; private set; }
            public Task Done => _done.Task;
            public bool IsFinished => Volatile.Read(ref _state) == Finished;
            public bool IsWithdrawn => Volatile.Read(ref _state) == Withdrawn;

            bool Move(int from, int to) => Interlocked.CompareExchange(ref _state, to, from) == from;

            public void Run()
            {
                if (!Move(Queued, Running)) return;
                try { Result = _handler(); }
                catch (Exception e) { Error = e; }
                finally
                {
                    // Counted before the result is visible, so a reload in this very tick waits for the answer.
                    Interlocked.Increment(ref UnansweredCalls);
                    if (!Move(Running, Finished)) Interlocked.Decrement(ref UnansweredCalls);
                    _done.TrySetResult(true);
                }
            }

            public bool Withdraw() => Move(Queued, Withdrawn);
            public void Abandon() => Move(Running, Abandoned);

            /// <summary>Must follow every call exactly once, when its answer is out or no longer matters.</summary>
            public void MarkAnswered()
            {
                if (IsFinished) Interlocked.Decrement(ref UnansweredCalls);
            }
        }

        /// <summary>
        /// Runs a router method on the main thread without blocking an HTTP thread. The returned call
        /// is finished, withdrawn (it never ran) or still running.
        /// </summary>
        static async Task<PendingCall> RunOnMainThread(string method, Dictionary<string, object> p)
        {
            var call = new PendingCall(method, () => BridgeRouter.Dispatch(method, p));
            MainThreadDispatcher.Enqueue(() =>
            {
                Interlocked.Exchange(ref RunningSince, NowMs());
                RunningCall = call;
                try { call.Run(); }
                finally { RunningCall = null; }
            });
            if (!await FinishesWithin(call, TimeoutFor(method)).ConfigureAwait(false)
                && !call.Withdraw()
                && !await FinishesWithin(call, RunningGrace).ConfigureAwait(false))
            {
                call.Abandon();
            }
            return call;
        }

        static async Task<bool> FinishesWithin(PendingCall call, TimeSpan timeout)
        {
            using (var cts = new CancellationTokenSource())
            {
                var first = await Task.WhenAny(call.Done, Task.Delay(timeout, cts.Token)).ConfigureAwait(false);
                cts.Cancel();
                return first == call.Done;
            }
        }

        static async Task DispatchAndRespond(HttpListenerContext ctx, string id, string method, Dictionary<string, object> p, long start, bool? settled)
        {
            var call = await RunOnMainThread(method, p).ConfigureAwait(false);
            Respond(ctx, id, call, start, settled);
        }

        static void Respond(HttpListenerContext ctx, string id, PendingCall call, long start, bool? settled)
        {
            try { WriteResponse(ctx, call.IsFinished ? 200 : 504, MakeResponse(id, call, start, settled)); }
            finally { call.MarkAnswered(); }
        }

        static string MakeResponse(string id, PendingCall call, long start, bool? settled)
        {
            string method = call.Method;
            if (!call.IsFinished)
            {
                double budget = TimeoutFor(method).TotalSeconds;
                return MakeErrorEnvelope(id, "BRIDGE_TIMEOUT", call.IsWithdrawn
                    ? $"Main-thread handler for '{method}' did not start within {budget:0}s and was withdrawn, so it changed nothing.{StallHint()}"
                    : $"Main-thread handler for '{method}' did not complete within {budget + RunningGrace.TotalSeconds:0}s and is still running. It cannot be cancelled and takes effect when it finishes, so check the current state before repeating it.");
            }

            long durationMs = NowMs() - start;
            if (call.Error != null) return MakeFailure(id, call.Error, durationMs);

            var result = call.Result;
            if (settled.HasValue && result is IDictionary<string, object> dict)
            {
                bool authoritativeSettled = settled.Value;
                if (authoritativeSettled
                    && method == "compile.status"
                    && dict.TryGetValue("isCompiling", out var isCompiling)
                    && isCompiling is bool compiling
                    && compiling)
                {
                    authoritativeSettled = false;
                }
                dict["settled"] = authoritativeSettled;
            }

            var ok = new Dictionary<string, object>
            {
                { "id", id ?? "" },
                { "ok", true },
                { "result", result },
                { "error", null },
                { "meta", new Dictionary<string, object> {
                    { "unityVersion", ProjectInfo.UnityVersion },
                    { "projectPath", ProjectInfo.ProjectPath },
                    { "durationMs", durationMs }
                }}
            };
            return MiniJson.Serialize(ok);
        }

        static string MakeFailure(string id, Exception captured, long durationMs)
        {
            string code = "INTERNAL_ERROR";
            IDictionary<string, object> details = null;
            if (captured is BridgeRouter.HandlerError he)
            {
                code = he.Code;
                details = he.Details;
            }
            var envelope = new Dictionary<string, object>
            {
                { "id", id ?? "" },
                { "ok", false },
                { "result", null },
                { "error", new Dictionary<string, object> {
                    { "code", code },
                    { "message", captured.Message ?? "" },
                    { "details", details ?? new Dictionary<string, object>() }
                }},
                { "meta", new Dictionary<string, object> {
                    { "unityVersion", ProjectInfo.UnityVersion },
                    { "projectPath", ProjectInfo.ProjectPath },
                    { "durationMs", durationMs }
                }}
            };
            return MiniJson.Serialize(envelope);
        }

        static string MakeErrorEnvelope(string id, string code, string message)
        {
            var d = new Dictionary<string, object>
            {
                { "id", id ?? "" },
                { "ok", false },
                { "result", null },
                { "error", new Dictionary<string, object> {
                    { "code", code },
                    { "message", message },
                    { "details", new Dictionary<string, object>() }
                }},
                { "meta", new Dictionary<string, object> {
                    { "unityVersion", ProjectInfo.UnityVersion },
                    { "projectPath", ProjectInfo.ProjectPath },
                    { "durationMs", 0 }
                }}
            };
            return MiniJson.Serialize(d);
        }

        static void WriteResponse(HttpListenerContext ctx, int status, string body)
        {
            try
            {
                ctx.Response.StatusCode = status;
                ctx.Response.ContentType = "application/json; charset=utf-8";
                if (!string.IsNullOrEmpty(body))
                {
                    var bytes = Encoding.UTF8.GetBytes(body);
                    ctx.Response.ContentLength64 = bytes.Length;
                    ctx.Response.OutputStream.Write(bytes, 0, bytes.Length);
                }
            }
            catch (Exception e) when (e is IOException || e is HttpListenerException || e is ObjectDisposedException)
            {
                // The client hung up, usually on its own timeout while the main thread was busy.
            }
            catch (Exception e)
            {
                Debug.LogWarning($"[UnityVibeOS] failed to write response: {e.Message}");
            }
            finally
            {
                try { ctx.Response.OutputStream.Close(); } catch { /* ignore */ }
                try { ctx.Response.Close(); } catch { /* ignore */ }
            }
        }

        static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        static string TryGetString(IDictionary<string, object> d, string k)
        {
            return d != null && d.TryGetValue(k, out var v) && v != null ? v.ToString() : null;
        }
    }
}
