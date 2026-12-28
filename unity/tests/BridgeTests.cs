using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Text;
using System.Threading;
using UnityEditor;
using UnityEditor.Compilation;
using UnityEditor.TestTools.TestRunner.Api;
using UnityEditor.TestTools.TestRunner.TestRun;
using UnityEngine;
using UnityVibeOS;

/// <summary>Tests run on a second thread, like a client. The main thread ticks the pretend Editor.</summary>
static class BridgeTests
{
    static readonly ConcurrentQueue<Action> MainThreadWork = new ConcurrentQueue<Action>();
    static readonly ConcurrentQueue<string> Ran = new ConcurrentQueue<string>();
    const int HangMs = 300_000; // far beyond what an overloaded machine needs, so only real hangs reach it
    static string _filter;
    static int _passed, _failed, _earlyStatus, _takenPort;

    static int Main(string[] args)
    {
        Editor.MainThread = Thread.CurrentThread;
        Editor.DataPath = Path.Combine(args[0], "Assets");
        Directory.CreateDirectory(Editor.DataPath);
        _filter = args.Length > 1 ? args[1] : "";
        ResetHandler();
        if (Editor.Process != null) return HelperProcess();
        // Another Editor has the first port.
        _takenPort = int.Parse(Environment.GetEnvironmentVariable("UVIBE_BRIDGE_PORT"));
        new TcpListener(IPAddress.Loopback, _takenPort).Start();
        // Unity initializes these classes one by one in no fixed order. This one opens the port, so a client
        // that was waiting for a reload to end may get in before it is the turn of the others.
        RuntimeHelpers.RunClassConstructor(typeof(BridgeServer).TypeHandle);
        if (!BridgeServer.IsRunning)
        {
            // Stop here: BridgeServer.Port is still the default one, which belongs to a real Editor.
            Console.WriteLine("FAIL  the bridge did not start\n      " + string.Join("\n      ", Editor.Problems()));
            return 1;
        }
        InBackground(() => _earlyStatus = Send("GET", "/health").status)();
        foreach (var type in new[] { typeof(BackgroundKeepAlive), typeof(EditorStateMirror), typeof(MainThreadDispatcher), typeof(TestRunnerBridge) })
            RuntimeHelpers.RunClassConstructor(type.TypeHandle);

        var client = new Thread(RunAll) { IsBackground = true };
        client.Start();
        while (client.IsAlive)
        {
            while (MainThreadWork.TryDequeue(out var work)) work();
            EditorApplication.Tick();
            Thread.Sleep(1);
        }
        BridgeServer.Stop();
        Console.WriteLine($"{_passed} passed, {_failed} failed");
        return _failed == 0 && _passed > 0 ? 0 : 1;
    }

    static int HelperProcess()
    {
        string discovery = Path.Combine(Path.GetDirectoryName(Editor.DataPath), "Library", "UnityVibeOS", "bridge.json");
        Test($"a helper process of Unity ({Editor.Process}) starts no bridge and leaves the Editor's alone", () =>
        {
            Directory.CreateDirectory(Path.GetDirectoryName(discovery));
            File.WriteAllText(discovery, "the Editor's");
            RuntimeHelpers.RunClassConstructor(typeof(BridgeServer).TypeHandle);
            EditorApplication.Tick();
            Equal(false, BridgeServer.IsRunning);
            AssemblyReloadEvents.Reload();
            EditorApplication.Quit();
            Equal("the Editor's", File.ReadAllText(discovery));
        });
        return _failed;
    }

    static void RunAll()
    {
        Test("answers without touching a main-thread API on an HTTP thread", () =>
        {
            Equal(200, _earlyStatus);
            Equal(200, Send("GET", "/health").status);
            Equal(200, Call("system.health").status);
        });
        Test("takes the next port when another Editor has the first", () => Equal(_takenPort + 1, BridgeServer.Port));
        Test("request text is read as UTF-8", () =>
        {
            object seen = null;
            BridgeRouter.Handler = (m, p) => seen = p["text"];
            Call("edit.write", "\"text\":\"Tür 中 — é\"");
            Equal("Tür 中 — é", seen);
        });
        Test("refuses web pages and foreign host names", () =>
        {
            Equal(403, Call("code.execute", headers: "Origin: https://evil.example\r\n").status);
            Equal(403, Call("code.execute", headers: "Origin: null\r\n").status);
            Equal(400, Call("code.execute", host: "rebound.example").status);
            Equal(0, Ran.Count);
            Equal(200, Call("code.execute", headers: "Origin: http://localhost:1420\r\n").status);
        });
        Test("refuses an oversized body with an answer", () =>
        {
            Equal(413, Call("edit.write", $"\"x\":\"{new string('a', 17 * 1024 * 1024)}\"").status);
            Equal(0, Ran.Count);
        });
        Test("many waiting callers hold no pool threads, so /health still answers", () =>
        {
            using (BlockMainThread())
            {
                var callers = Enumerable.Range(0, 40).Select(_ => InBackground(() => Call("system.health").status)).ToList();
                WaitUntil(() => QueuedCalls == 40 && BusyPoolThreads() < 8);
                Equal(200, Send("GET", "/health").status);
                Release();
                foreach (var caller in callers) Equal(200, caller());
            }
        });
        Test("a call that never started is withdrawn, one that runs is waited for", () =>
        {
            using (var started = new ManualResetEventSlim())
            {
                BridgeRouter.Handler = (m, p) =>
                {
                    Ran.Enqueue((string)p["tag"]);
                    if ((string)p["tag"] == "slow") { started.Set(); Thread.Sleep(17_000); }
                    return new Dictionary<string, object>();
                };
                var slow = InBackground(() => Call("edit.write", "\"tag\":\"slow\"").status);
                started.Wait();
                var (status, body) = Call("edit.write", "\"tag\":\"queued\"");
                Equal(504, status);
                Contains("changed nothing", body);
                Equal(200, slow());
                Equal(200, Call("edit.write", "\"tag\":\"last\"").status);
                Equal("slow last", string.Join(" ", Ran));
            }
        });
        Test("in the background a call that follows an answer needs no second update", () =>
        {
            bool Together()
            {
                int first = 0, second = 0;
                using (var done = new ManualResetEventSlim())
                {
                    MainThreadDispatcher.Enqueue(() =>
                    {
                        first = EditorApplication.Ticks;
                        new Thread(() => { Thread.Sleep(2); MainThreadDispatcher.Enqueue(() => { second = EditorApplication.Ticks; done.Set(); }); }).Start();
                    });
                    Equal(true, done.Wait(HangMs));
                }
                return first == second;
            }
            // A busy machine may take longer than the Editor waits, but not every time.
            Equal(true, Enumerable.Range(0, 50).Any(_ => Together()));
        });
        Test("the test runner waits for Editor updates only in tests that span frames", () =>
        {
            Dictionary<string, object> RunTests(TestNode tests, string mode = "EditMode")
            {
                TestRunnerApi.Tests = tests;
                BridgeRouter.Handler = (m, p) => BridgeRouter.Registered[m](p);
                string id = (string)Result(Call("test.run", $"\"mode\":\"{mode}\"").body)["runId"];
                var state = Result(Call("test.await", $"\"runId\":\"{id}\"").body);
                Equal("completed", state["state"]);
                return state;
            }

            foreach (bool own in new[] { false, true })
            {
                TestJobRunner.TestsOnTheirOwn = own;
                var quick = new TestNode("All", Enumerable.Range(0, 20).Select(i => new TestNode("Suite" + i, new TestNode("a"), new TestNode("b"))).ToArray());
                Equal(40L, Convert.ToInt64(RunTests(quick)["passed"]));
                Equal(true, TestJobRunner.Steps > 50 && TestJobRunner.Updates < 10);
                Equal(1, TestJobRunner.Finished);

                var frames = new TestNode("frames") { Waits = 5 };
                var setup = new TestNode("Setup", new TestNode("a"), new TestNode("b")) { Waits = 5 };
                var first = new TestNode("First", new TestNode("frames") { Waits = 5 }, new TestNode("a"));
                Equal(6L, Convert.ToInt64(RunTests(new TestNode("All", first, new TestNode("Suite", frames, new TestNode("a")), setup))["passed"]));
                Equal("0 0 0 1", $"{first.Nodes[0].Rushed} {frames.Rushed} {setup.Rushed} {TestJobRunner.Finished}");
                RunTests(new TestNode("All", new TestNode("Suite", frames)));
                Equal("0 1", $"{frames.Rushed} {TestJobRunner.Finished}");

                UnityEditorInternal.InternalEditorUtility.Active = true; // less time for steps ahead than the slow test takes
                RunTests(new TestNode("All", new TestNode("Suite", new TestNode("slow") { TakesMs = 20 }), setup));
                UnityEditorInternal.InternalEditorUtility.Active = false;
                Equal("0 1", $"{setup.Rushed} {TestJobRunner.Finished}");
                RunTests(new TestNode("All", new TestNode("Suite", new TestNode("reload") { Waits = 3, Reloads = true }), new TestNode("Next", new TestNode("a")), setup));
                Equal("0 1", $"{setup.Rushed} {TestJobRunner.Finished}");

                TypeCache.Used.Add(typeof(UnityEngine.TestTools.UnityOneTimeTearDownAttribute));
                var tearDown = new TestNode("TearDown", new TestNode("a"), new TestNode("b")) { WaitsAfter = 5 };
                RunTests(new TestNode("All", tearDown, new TestNode("Suite", new TestNode("a"))));
                Equal("0 1", $"{tearDown.Rushed} {TestJobRunner.Finished}");
                TypeCache.Used.Clear();

                Equal(0L, Convert.ToInt64(RunTests(new TestNode("Nothing"))["total"]));
            }
            TestJobRunner.TestsOnTheirOwn = false;

            var played = RunTests(new TestNode("All", new TestNode("a"), new TestNode("b")), "PlayMode");
            Equal("2 0 1", $"{played["passed"]} {played["failed"]} {TestJobRunner.Finished}");
        });
        Test("a test run that cannot go on neither starts nor holds up the Editor", () =>
        {
            BridgeRouter.Handler = (m, p) => BridgeRouter.Registered[m](p);
            EditorApplication.isCompiling = true;
            Contains("UNITY_COMPILING", Call("test.run").body);
            EditorApplication.isCompiling = false;
            CompileWatcher.Failed = true;
            Contains("old code", Call("test.run").body);
            CompileWatcher.Failed = false;

            TestRunnerApi.Tests = new TestNode("All", new TestNode("a"));
            int updates = 0;
            bool running = false;
            TestJobRunner.Blocked = () => EditorApplication.Ticks < updates;
            OnMainThread(() => updates = EditorApplication.Ticks + 20)();
            string id = (string)Result(Call("test.run").body)["runId"];
            OnMainThread(() => running = SceneNavigator.TestsAreRunning())();
            Equal(true, running);
            Equal("completed", Result(Call("test.await", $"\"runId\":\"{id}\"").body)["state"]);
            Equal(true, TestJobRunner.Steps < 60 * TestJobRunner.Updates);
            OnMainThread(() => running = SceneNavigator.TestsAreRunning())();
            Equal(false, running);
        });
        Test("a reload lets the answer of an executed write out first", () =>
        {
            for (int i = 0; i < 40; i++)
            {
                using (var restarted = new ManualResetEventSlim())
                {
                    BridgeRouter.Handler = (m, p) =>
                    {
                        MainThreadDispatcher.Enqueue(() => { AssemblyReloadEvents.Reload(); BridgeServer.Start(); restarted.Set(); });
                        return new Dictionary<string, object> { { "blob", new string('x', 100_000) } };
                    };
                    // Not the status: a connection that is cut this way still reports 200, with nothing after it.
                    Contains("\"ok\":true", Call("edit.write").body);
                    restarted.Wait();
                }
            }
        });
        Test("a client that hangs up leaves nothing in the user's Console", () =>
        {
            int ran = 0;
            BridgeRouter.Handler = (m, p) => { ran++; return new Dictionary<string, object> { { "blob", new string('x', 500_000) } }; };
            using (BlockMainThread())
            {
                var clients = Enumerable.Range(0, 6).Select(_ => Connect("POST", "/rpc", Rpc("compile.status"), "127.0.0.1", "")).ToList();
                WaitUntil(() => QueuedCalls == clients.Count);
                for (int i = 0; i < clients.Count; i++)
                {
                    if (i % 2 == 0) clients[i].LingerState = new LingerOption(true, 0); // a reset instead of a regular close
                    clients[i].Close();
                }
            }
            WaitUntil(() => ran == 6);
            using (BlockMainThread()) { } // the last of them is counted as unanswered by now
            WaitUntil(() => UnansweredCalls == 0);
            Equal("", string.Join("\n", Editor.Problems()));
        });
        Test("a compile error leaves the console when the next compile starts, other messages stay", () =>
        {
            RuntimeHelpers.RunClassConstructor(typeof(ConsoleCapture).TypeHandle);
            Application.Receive(LogType.Error, "Assets/My Game/Player.cs(12,5): error CS0103: The name 'speed' does not exist");
            Application.Receive(LogType.Warning, "Assets/Player.cs(3,9): warning CS0414: The field 'x' is assigned but never used");
            Application.Receive(LogType.Error, "No path from (12,5): error in the level");
            CompilationPipeline.StartCompilation();
            Application.Receive(LogType.Error, "Assets/Enemy.cs(1,1): error CS1002: ; expected");
            var messages = ConsoleCapture.Read("all", 50, null, out bool truncated, out _).Select(l => ((Dictionary<string, object>)l)["message"].ToString().Split(':')[0]);
            Equal("No path from (12,5)|Assets/Enemy.cs(1,1)", string.Join("|", messages));
            Equal(false, truncated);
        });
        Test("reflection answers while Unity is busy and prefers Unity's types", () =>
        {
            using (BlockMainThread())
            {
                Contains("\"UnityEngine.Random\"", Call("reflect.query", "\"action\":\"get_type\",\"type\":\"Random\",\"limit\":0").body);
                var found = Result(Call("reflect.query", "\"action\":\"search\",\"query\":\"GameObject\",\"limit\":0").body);
                Equal("UnityEngine.GameObject", ((Dictionary<string, object>)((List<object>)found["types"])[0])["fullName"]);
            }
        });
        Test("a runaway regex is stopped", () =>
        {
            File.WriteAllText(Path.Combine(Editor.DataPath, "Slow.cs"), new string('a', 40) + "!");
            Contains("INVALID_ARGUMENT", Error(() => ScriptEditor.FindInFile(Params("path", "Assets/Slow.cs", "pattern", "(a+)+$"))));
            Equal(1, ScriptEditor.FindInFile(Params("path", "Assets/Slow.cs", "pattern", "a+"))["matchCount"]);
        });

        Test("text edits at the same position keep their given order", () =>
        {
            string file = Path.Combine(Editor.DataPath, "Order.cs");
            object Edit(string text, int endCol) => Params("startLine", 2, "endCol", endCol, "newText", text);
            object first = Edit("// first\n", 1), second = Edit("// second\n", 1), replace = Edit("int speed = 2;", 15);
            void Apply(params object[] edits) => ScriptEditor.ApplyTextEdits(Params("path", "Assets/Order.cs", "edits", edits.ToList()));
            foreach (var edits in new[] { new[] { first, second, replace }, new[] { first, replace, second }, new[] { replace, first, second } })
            {
                File.WriteAllText(file, "class A {\nint speed = 1;\n}\n");
                Apply(edits);
                Equal("class A {\n// first\n// second\nint speed = 2;\n}\n", File.ReadAllText(file));
            }
            Contains("overlap", Error(() => Apply(replace, replace)));
        });
        Test("structured edits each see the result of the one before", () =>
        {
            string file = Path.Combine(Editor.DataPath, "Anchor.cs");
            foreach (var (position, expected) in new[] { ("before", "12X"), ("after", "X21") })
            {
                File.WriteAllText(file, "X");
                object Insert(string text) => Params("op", "anchor_insert", "anchor", "X", "position", position, "newText", text);
                ScriptEditor.ApplyStructuredEdits(Params("path", "Assets/Anchor.cs", "edits", new List<object> { Insert("1"), Insert("2") }));
                Equal(expected, File.ReadAllText(file));
            }
        });

        Test("method edits touch only their method", () =>
        {
            const string head = "using UnityEngine;\n\npublic class Hero : MonoBehaviour\n{\n";
            const string field = "    public int speed = 3; // m/s\n";
            const string update = "    void Update()\n    {\n        Move(\"}\");\n    }\n";
            const string fire = "    /// <summary>Fires.</summary>\n    [ContextMenu(\"Fire\")]\n    [Tags(new[] { \"a\", \"b\" })]\n    public void Fire()\n    {\n        Debug.Log(\"fired\");\n    } // Fire\n";
            const string ammo = "#if UNITY_EDITOR\n    // Shown in the Inspector.\n    int Ammo() => Count(() => { Move(); return 1; });\n#endif\n";
            const string file = head + field + "\n" + update + "\n" + fire + "\n" + ammo + "}\n";
            string Edit(string text, params object[] edit) => EditScript("Hero.cs", text, edit);

            Equal(file.Replace("\"fired\"", "\"twice\""), Edit(file, "op", "replace_method", "name", "Fire", "newText", "    public void Fire()\n    {\n        Debug.Log(\"twice\");\n    }\n"));
            Equal(file.Replace("void Update", "void LateUpdate"), Edit(file, "op", "replace_method", "name", "Update", "className", "Hero", "newText", update.Replace("Update", "LateUpdate").Trim()));
            Equal(file.Replace(fire, "    [Command]\n    void Fire() { } // Fire\n").Replace("    [Command]", "    /// <summary>Fires.</summary>\n    [Command]"), Edit(file, "op", "replace_method", "name", "Fire", "newText", "\n    [Command]\n    void Fire() { }"));
            Equal(file.Replace(fire, "    // Shoots.\n    void Fire() { } // Fire\n"), Edit(file, "op", "replace_method", "name", "Fire", "newText", "    // Shoots.\n    void Fire() { }"));
            Equal(file.Replace("int Ammo() => Count(() => { Move(); return 1; });", "int Ammo() => 2;"), Edit(file, "op", "replace_method", "name", "Ammo", "newText", "int Ammo() => 2;"));

            Equal(file.Replace(update + "\n", ""), Edit(file, "op", "delete_method", "name", "Update"));
            Equal(file.Replace("\n" + fire, ""), Edit(file, "op", "delete_method", "name", "Fire"));
            Equal(file.Replace(ammo, "#if UNITY_EDITOR\n#endif\n"), Edit(file, "op", "delete_method", "name", "Ammo"));
            Equal(head + field + "}\n", Edit(head + field + "\n" + update + "}\n", "op", "delete_method", "name", "Update"));

            const string stop = "    void Stop() { }";
            Equal(file.Replace(fire, stop + "\n\n" + fire), Edit(file, "op", "insert_method", "position", "before", "name", "Fire", "newText", stop));
            Equal(file.Replace(fire, fire + "\n" + stop + "\n"), Edit(file, "op", "insert_method", "position", "after", "name", "Fire", "newText", stop + "\n"));
            Equal(head + field + "\n" + update + "\n" + stop + "\n}\n", Edit(head + field + "\n" + update + "}\n", "op", "insert_method", "newText", stop));
            Equal(head + stop + "\n}\n", Edit(head + "}\n", "op", "insert_method", "newText", "\n" + stop + "\n"));
            Equal("class A { void B() { } \n" + stop + "\n}", Edit("class A { void B() { } }", "op", "insert_method", "newText", stop));
            Equal("class A { void C() { } }", Edit("class A { void B() { } void C() { } }", "op", "delete_method", "name", "B").Replace("  ", " "));

            const string split = head + "#if UNITY_2018_1_OR_NEWER\n    [Preserve]\n#endif\n" + update + "\n#if A\n    void Build(int a)\n#else\n    void Build()\n#endif\n    { }\n}\n";
            foreach (string name in new[] { "Update", "Build" })
                Contains("#if", Error(() => Edit(split, "op", "delete_method", "name", name)));

            string broken = head + update.Replace("    }\n", "") + "\n" + fire + "}\n"; // everything below would count as part of Update
            Contains("braces", Error(() => Edit(broken, "op", "replace_method", "name", "Update", "newText", update)));
            Contains("braces", Error(() => Edit(broken, "op", "insert_method", "newText", stop)));
            Contains("newText", Error(() => Edit(file, "op", "replace_method", "name", "Fire")));
            Contains("position", Error(() => Edit(file, "op", "insert_method", "position", "top", "newText", stop)));
        });
        Test("strings with code in them hide no member next to them", () =>
        {
            foreach (string line in new[]
            {
                "string Tag(bool ok) => $\"<color={(ok ? \"#0f0\" : \"#f00\")}>HP</color>\";",
                "string Tag(bool ok) => $\"{(ok ? \"http://a\" : \"/*\")}\";",
                "string Tag(int n) => $\"{n:#,##0.00} {{{n}}} {(n > 1 ? $\"{n}s\" : \"}\")}\";",
                "string Tag(int n) => $\"{n:mm':'ss} {global::Game.Name} {map['}'] /* \" } */}\";",
                "string Tag(int n) => $@\"{map[\"a}\"]} \"\"{{\"\" \\\";",
                "string Tag(int n) => @$\"\n{n}\n}}\" + @\"\\\" + \"\\\\\";",
                "string Tag(char @char) => @char == '\"' || @char == '\\'' || @char == '{' ? \"\\\"\" : \"\";",
            })
            {
                string file = "class Hero\n{\n    " + line + "\n    void Update() { }\n    int armor = 5;\n}\n", tag = "string Tag() => \"\";", update = "void Update() { Run(); }";
                Equal(file.Replace("void Update() { }", update), EditScript("Hero.cs", file, "op", "replace_method", "name", "Update", "newText", update));
                Equal(file.Replace(line, tag), EditScript("Hero.cs", file, "op", "replace_method", "name", "Tag", "newText", tag));
            }
        });
        Test("constructors that call another one are found", () =>
        {
            const string file = "class Hit\n{\n    Hit() { }\n    public Hit(int a) : this(a, Get(1)) { }\n    public Hit(int a, object b)\n        : base(b)\n    {\n    }\n    static Hit Make() { return new Hit(2) { crit = true }; }\n}\n";
            Contains("3 methods", Error(() => EditScript("Hit.cs", file, "op", "delete_method", "name", "Hit")));
            Equal(file.Replace("    public Hit(int a) : this(a, Get(1)) { }\n", ""), EditScript("Hit.cs", file, "op", "delete_method", "name", "Hit", "index", 2));
            Equal(file.Replace("        : base(b)\n    {\n    }", "    { }"), EditScript("Hit.cs", file, "op", "replace_method", "name", "Hit", "index", 3, "newText", "public Hit(int a, object b)\n    { }"));
        });
        Test("a method is added to the class the file is about", () =>
        {
            const string nested = "class Hero\n{\n    struct Slot { public int A; }\n}\n", other = "class Other { }\n", stop = "    void Stop() { }";
            string Insert(string name, string text, string className = null) => EditScript(name, text, "op", "insert_method", "newText", stop, "className", className);
            string expected = nested.Replace("; }\n}", "; }\n\n" + stop + "\n}");
            Equal(expected, Insert("Any.cs", nested));
            Equal(expected.Replace("Hero", "@Hero"), Insert("Any.cs", nested.Replace("Hero", "@Hero"), "Hero"));
            Equal(other + expected + other, Insert("Hero.cs", other + nested + other));
            Equal(nested.Replace(" }\n}", " \n" + stop + "\n}\n}"), Insert("Hero.cs", nested, "Slot"));
            Contains("Other, Hero", Error(() => Insert("Any.cs", other + nested)));
        });
        Test("edits keep a file's line endings and byte order mark", () =>
        {
            string file = Path.Combine(Editor.DataPath, "Windows.cs");
            const string text = "\uFEFFclass A\r\n{\r\n    int a;\r\n}\r\n";
            File.WriteAllText(file, text, new UTF8Encoding(false));
            ScriptEditor.ApplyTextEdits(Params("path", "Assets/Windows.cs", "edits", new List<object> { Params("startLine", 3, "endCol", 99, "newText", "    int b;\n    int c;") }));
            ScriptEditor.ApplyStructuredEdits(Params("path", "Assets/Windows.cs", "edits", new List<object> { Params("op", "insert_method", "newText", "    void B()\n    {\n    }") }));
            Equal(text.Replace("int a;", "int b;\r\n    int c;\r\n\r\n    void B()\r\n    {\r\n    }"), Encoding.UTF8.GetString(File.ReadAllBytes(file)));
        });

        Test("a script in another encoding keeps its characters", () =>
        {
            string file = Path.Combine(Editor.DataPath, "Old.cs");
            const string text = "class A\n{\n    // Zur\u00FCck \u00A9\n    int a;\n}\n";
            var latin = Encoding.GetEncoding(28591);
            foreach (var encoding in new[] { latin, new UTF8Encoding(true), Encoding.Unicode, Encoding.BigEndianUnicode })
            {
                File.WriteAllText(file, text, encoding);
                Contains("Zur\u00FCck", (string)ScriptEditor.Read(Params("path", "Assets/Old.cs"))["contents"]);
                var edited = ScriptEditor.ApplyTextEdits(Params("path", "Assets/Old.cs", "edits", new List<object> { Params("startLine", 4, "endCol", 99, "newText", "    int b; // \u00E4") }));
                Equal(true, encoding.GetPreamble().Concat(encoding.GetBytes(text.Replace("int a;", "int b; // \u00E4"))).SequenceEqual(File.ReadAllBytes(file)));
                Equal(edited["sha256After"], ScriptEditor.Read(Params("path", "Assets/Old.cs"))["sha256"]);
            }
            File.WriteAllText(file, text, latin);
            Contains("UTF-8", Error(() => ScriptEditor.ApplyTextEdits(Params("path", "Assets/Old.cs", "edits", new List<object> { Params("startLine", 4, "newText", "// \u4F60") }))));
            Equal(text, File.ReadAllText(file, latin));
        });
        Test("JSON survives a round trip in any culture", () =>
        {
            Thread.CurrentThread.CurrentCulture = new CultureInfo("de-DE");
            var all = new string(Enumerable.Range(0, 0x3000).Select(i => (char)i).ToArray());
            var value = Params("text", all, "plain", "no escapes", "empty", "", "n", -1.5, "big", 1L << 40, "nothing", null, "yes", true,
                "list", new List<object> { 1, "\"", new Dictionary<string, object>() });
            string json = MiniJson.Serialize(value);
            Contains("\"n\":-1.5", json);
            var back = (Dictionary<string, object>)MiniJson.Deserialize(json);
            Equal(all, back["text"]);
            Equal(json, MiniJson.Serialize(back));
            Equal("ä/\n", MiniJson.Deserialize(" \"\\u00E4\\/\\n\" "));
        });
        Test("bad JSON is an error, never a crash", () =>
        {
            foreach (var bad in new[] { "{\"a\":1,", "{\"a\" 1}", "[1", "\"abc", "\"\\u12\"", "\"\\x\"", "tru", "nul", "{a:1}", "-" })
                Contains("", Error(() => MiniJson.Deserialize(bad)));
            MiniJson.Deserialize(new string('[', 256) + new string(']', 256));
            Contains("Nested deeper", Error(() => MiniJson.Deserialize(new string('[', 1_000_000))));
        });

        Test("objects are found by exactly the path that is reported for them", () =>
        {
            var random = new System.Random(1);
            string[] names = { "A", "B", "A/B", "", "Ä", "BA" };
            for (int i = 0; i < 400; i++)
            {
                var parent = i < 5 ? null : GameObject.All[random.Next(GameObject.All.Count)];
                new GameObject(names[random.Next(names.Length)], parent);
            }
            var byPath = GameObject.All.ToLookup(SceneInspector.PathOf);
            foreach (var group in byPath)
            {
                Equal(true, group.SequenceEqual(SceneInspector.AllAtPath(group.Key)));
                if (group.Count() == 1) Equal(group.First(), SceneInspector.FindByPath(group.Key));
                else Contains($"{group.Count()} objects", Error(() => SceneInspector.FindByPath(group.Key)));
            }
            foreach (var wrong in new[] { "A", "/", "/A/", "//A", "/A/B/none", "" }.Where(path => !byPath.Contains(path)))
                Equal(null, SceneInspector.FindByPath(wrong));

            var reported = new List<string>();
            void Collect(object node)
            {
                var n = (IDictionary<string, object>)node;
                reported.Add((string)n["path"]);
                if (n.TryGetValue("children", out var children)) foreach (var child in (List<object>)children) Collect(child);
            }
            foreach (var root in (List<object>)SceneInspector.GetHierarchy(null, 1000, false)["roots"]) Collect(root);
            Equal(true, reported.OrderBy(x => x, StringComparer.Ordinal).SequenceEqual(byPath.SelectMany(g => g.Select(_ => g.Key)).OrderBy(x => x, StringComparer.Ordinal)));

            var twins = new[] { new GameObject("Twin"), new GameObject("Twin") };
            foreach (var twin in twins) Contains($"{twin.GetInstanceID()} (child 0 at (0.00, 0.00, 0.00))", Error(() => SceneInspector.FindByPath("/Twin")));
            twins[1].scene = new UnityEngine.SceneManagement.Scene { path = "Assets/Copy.unity", name = "Copy", isLoaded = true };
            foreach (var twin in twins) Contains($"{twin.GetInstanceID()} (child 0 at (0.00, 0.00, 0.00) in scene '{twin.scene.name}')", Error(() => SceneInspector.FindByPath("/Twin")));
        });
        Test("an open prefab comes before the scenes behind it", OnMainThread(() =>
        {
            GameObject inScene = new GameObject("Gun", new GameObject("Hero")), onlyInScene = new GameObject("Level");
            var canvas = new GameObject("Canvas (Environment)") { scene = new UnityEngine.SceneManagement.Scene { path = "Assets/Hero.prefab", isLoaded = true } };
            var root = new GameObject("Hero", canvas) { scene = canvas.scene };
            var inPrefab = new GameObject("Gun", root) { scene = canvas.scene };
            new GameObject("Level") { scene = new UnityEngine.SceneManagement.Scene { path = "Assets/Shown in the Inspector.prefab", isLoaded = true } };
            Equal(inScene, SceneInspector.FindByPath("/Hero/Gun"));
            UnityEditor.SceneManagement.PrefabStageUtility.Current = new UnityEditor.SceneManagement.PrefabStage { prefabContentsRoot = root };
            try
            {
                Equal(inPrefab, SceneInspector.FindByPath("/Hero/Gun"));
                Equal("/Hero/Gun", SceneInspector.PathOf(inPrefab));
                Equal(onlyInScene, SceneInspector.FindByPath("/Level"));
                Equal("Assets/Hero.prefab", SceneInspector.GetOpenScenes()["openPrefab"]);
                var tree = SceneInspector.GetHierarchy(null, 10, false);
                Equal("Assets/Hero.prefab 2", $"{tree["scene"]} {tree["totalObjects"]}");
                Equal("/Hero", ((IDictionary<string, object>)((List<object>)tree["roots"])[0])["path"]);
                Equal(2, SceneInspector.GetHierarchy("Assets/Hero.prefab", 10, false)["totalObjects"]);
                Equal("Assets/Main.unity", SceneInspector.GetHierarchy("Assets/Main.unity", 10, false)["scene"]);

                SceneInspector.RequireSamePlace(inPrefab.transform, root);
                SceneInspector.RequireSamePlace(inScene, onlyInScene.transform);
                SceneInspector.RequireSamePlace(inPrefab, new ScriptableObject());
                foreach (var pair in new[] { (inPrefab, onlyInScene), (onlyInScene, inPrefab) })
                    Contains("closeAfter", Error(() => SceneInspector.RequireSamePlace(pair.Item1.transform, pair.Item2)));

                EditorApplication.isPlaying = true; // the running game is meant
                Equal(inScene, SceneInspector.FindByPath("/Hero/Gun"));
            }
            finally { UnityEditor.SceneManagement.PrefabStageUtility.Current = null; EditorApplication.isPlaying = false; }
            Equal(inScene, SceneInspector.FindByPath("/Hero/Gun"));
        }));
        Test("references are scanned once and again after a change", () =>
        {
            var random = new System.Random(2);
            var assets = Enumerable.Range(0, 60).Select(i => (i % 10 == 0 ? "Packages/p" : "Assets/a") + i).ToList();
            foreach (var a in assets) AssetDatabase.Dependencies[a] = assets.Where(_ => random.Next(12) == 0).ToArray();
            void Compare()
            {
                foreach (var target in assets)
                {
                    var expected = assets.Where(a => a.StartsWith("Assets/") && a != target && AssetDatabase.Dependencies[a].Contains(target));
                    var actual = ((List<object>)AssetGraph.FindReferences(target, 0)["assets"]).Select(a => ((IDictionary<string, object>)a)["path"]);
                    Equal(string.Join(" ", expected), string.Join(" ", actual));
                }
            }
            Compare();
            int inAssets = assets.Count(a => a.StartsWith("Assets/"));
            Equal(inAssets, AssetDatabase.DependencyQueries);
            AssetDatabase.Dependencies[assets[1]] = new[] { assets[2], assets[10] };
            AssetDatabase.FinishImport();
            Compare();
            Equal(2 * inAssets, AssetDatabase.DependencyQueries);
        });
        Test("every edit is one undo step of its own", () =>
        {
            var log = new List<string>();
            void Change(string what) { log.Add(what); Undo.Record(() => log.Remove(what)); }
            object Edit(string what) => UndoStep.Run(p => { Change(what + "1"); Undo.FlushUndoRecordObjects(); Undo.IncrementCurrentGroup(); Change(what + "2"); return what; }, null);

            Change("user"); // still pending when the first edit arrives
            Equal("a", Edit("a"));
            Edit("b");
            Contains("refused", Error(() => UndoStep.Run(p => { Change("c"); throw new InvalidOperationException("refused"); }, null)));
            Equal("user a1 a2 b1 b2", string.Join(" ", log));
            Change("later");
            foreach (var expected in new[] { "user a1 a2 b1 b2", "user a1 a2", "user", "" })
            {
                Undo.PerformUndo();
                Equal(expected, string.Join(" ", log));
            }
        });
    }

    // ---- client ----

    static string Rpc(string method, string parameters = "") => $"{{\"id\":\"1\",\"version\":\"1.0\",\"method\":\"{method}\",\"params\":{{{parameters}}}}}";

    static (int status, string body) Call(string method, string parameters = "", string host = "127.0.0.1", string headers = "")
        => Send("POST", "/rpc", Rpc(method, parameters), host, headers);

    static (int status, string body) Send(string method, string path, string body = "", string host = "127.0.0.1", string headers = "")
    {
        using (var client = Connect(method, path, body, host, headers))
        using (var reader = new StreamReader(client.GetStream(), Encoding.UTF8))
        {
            string answer = reader.ReadToEnd();
            return (int.Parse(answer.Split(' ')[1]), answer.Substring(answer.IndexOf("\r\n\r\n") + 4));
        }
    }

    static TcpClient Connect(string method, string path, string body, string host, string headers)
    {
        var client = new TcpClient("127.0.0.1", BridgeServer.Port) { ReceiveTimeout = HangMs };
        var bytes = Encoding.UTF8.GetBytes(body);
        var head = Encoding.ASCII.GetBytes($"{method} {path} HTTP/1.1\r\nHost: {host}:{BridgeServer.Port}\r\n{headers}Content-Length: {bytes.Length}\r\nConnection: close\r\n\r\n");
        client.GetStream().Write(head, 0, head.Length);
        client.GetStream().Write(bytes, 0, bytes.Length);
        return client;
    }

    static Dictionary<string, object> Result(string body) => (Dictionary<string, object>)((Dictionary<string, object>)MiniJson.Deserialize(body))["result"];

    // ---- pretend Editor ----

    static object Private(Type type, string field) => type.GetField(field, BindingFlags.NonPublic | BindingFlags.Static).GetValue(null);
    static int QueuedCalls => ((ICollection)Private(typeof(MainThreadDispatcher), "Queue")).Count;
    static int UnansweredCalls => (int)Private(typeof(BridgeServer), "UnansweredCalls");

    static ManualResetEventSlim _gate;
    sealed class Blocked : IDisposable { public void Dispose() => Release(); }

    static IDisposable BlockMainThread()
    {
        var gate = _gate = new ManualResetEventSlim();
        var blocked = new ManualResetEventSlim();
        MainThreadWork.Enqueue(() => { blocked.Set(); gate.Wait(); });
        blocked.Wait();
        return new Blocked();
    }

    static string EditScript(string name, string text, params object[] edit)
    {
        File.WriteAllText(Path.Combine(Editor.DataPath, name), text);
        ScriptEditor.ApplyStructuredEdits(Params("path", "Assets/" + name, "edits", new List<object> { Params(edit) }));
        return File.ReadAllText(Path.Combine(Editor.DataPath, name));
    }

    static void Release() => _gate.Set();

    static Action OnMainThread(Action body) => () =>
    {
        Exception thrown = null;
        var done = new ManualResetEventSlim();
        MainThreadWork.Enqueue(() => { try { body(); } catch (Exception e) { thrown = e; } done.Set(); });
        done.Wait();
        if (thrown != null) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(thrown).Throw();
    };

    static void ResetHandler() => BridgeRouter.Handler = (m, p) => { Ran.Enqueue(m); return new Dictionary<string, object>(); };

    // ---- harness ----

    static void Test(string name, Action body)
    {
        if (name.IndexOf(_filter, StringComparison.OrdinalIgnoreCase) < 0) return;
        ResetHandler();
        while (Ran.TryDequeue(out _)) { }
        lock (Editor.Console) Editor.Console.Clear();
        try { body(); _passed++; Console.WriteLine("ok    " + name); }
        catch (Exception e) { _failed++; Console.WriteLine($"FAIL  {name}\n      {e.Message.Replace("\n", "\n      ")}\n{e.StackTrace}"); }
    }

    static void Equal(object expected, object actual)
    {
        if (!Equals(expected, actual)) throw new Exception($"expected <{Short(expected)}> but got <{Short(actual)}>");
    }

    static void Contains(string part, string text)
    {
        if (!text.Contains(part)) throw new Exception($"expected \"{part}\" in <{Short(text)}>");
    }

    static string Short(object value) { string s = value?.ToString() ?? "null"; return s.Length > 300 ? s.Substring(0, 300) + "..." : s; }

    static string Error(Action action)
    {
        try { action(); }
        catch (BridgeRouter.HandlerError e) { return e.Code + " " + e.Message; }
        catch (Exception e) { return e.Message; }
        throw new Exception("expected an error");
    }

    static Dictionary<string, object> Params(params object[] pairs)
    {
        var p = new Dictionary<string, object>();
        for (int i = 0; i < pairs.Length; i += 2) p[(string)pairs[i]] = pairs[i + 1];
        return p;
    }

    static Func<T> InBackground<T>(Func<T> work)
    {
        T result = default;
        Exception error = null;
        var thread = new Thread(() => { try { result = work(); } catch (Exception e) { error = e; } }) { IsBackground = true };
        thread.Start();
        return () => { thread.Join(); return error == null ? result : throw new Exception("background call failed: " + error.Message, error); };
    }

    static int BusyPoolThreads()
    {
        ThreadPool.GetMaxThreads(out int max, out _);
        ThreadPool.GetAvailableThreads(out int available, out _);
        return max - available;
    }

    static void WaitUntil(Func<bool> condition)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(HangMs);
        while (!condition())
        {
            if (DateTime.UtcNow > deadline) throw new Exception("timed out waiting");
            Thread.Sleep(2);
        }
    }
}
