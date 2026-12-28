// A pretend Unity Test Framework. Like the real one it takes one step per Editor update.
using System;
using System.Collections;
using System.Collections.Generic;

namespace UnityEngine.TestTools
{
    public enum TestPlatform { EditMode }
    public class UnityOneTimeTearDownAttribute : Attribute { }
}

namespace UnityEditor
{
    public static class TypeCache
    {
        public static readonly List<Type> Used = new List<Type>();
        public static List<Type> GetMethodsWithAttribute(Type attribute) => Used.FindAll(attribute.Equals);
    }
}

namespace UnityEditor.TestTools.TestRunner.Api
{
    public enum TestMode { EditMode, PlayMode }
    public enum TestStatus { Passed, Failed }

    public interface ITestAdaptor { string Name { get; } string FullName { get; } bool IsSuite { get; } }

    public interface ITestResultAdaptor
    {
        ITestAdaptor Test { get; }
        string Name { get; }
        string Message { get; }
        string StackTrace { get; }
        double Duration { get; }
        TestStatus TestStatus { get; }
        bool HasChildren { get; }
        IEnumerable<ITestResultAdaptor> Children { get; }
    }

    public interface ICallbacks
    {
        void RunStarted(ITestAdaptor testsToRun);
        void RunFinished(ITestResultAdaptor result);
        void TestStarted(ITestAdaptor test);
        void TestFinished(ITestResultAdaptor result);
    }

    public class Filter { public TestMode testMode; public string[] testNames; }
    public class ExecutionSettings { public readonly TestMode Mode; public ExecutionSettings(Filter filter) { Mode = filter.testMode; } }

    public class TestRunnerApi : UnityEngine.Object
    {
        public static readonly List<ICallbacks> Callbacks = new List<ICallbacks>();
        public static TestNode Tests;
        public void RegisterCallbacks(ICallbacks callbacks) => Callbacks.Add(callbacks);
        public string Execute(ExecutionSettings settings) => new TestRun.TestJobRunner(Tests, settings.Mode).Id;
    }

    /// <summary>
    /// A suite (with nodes) or a test, and its result. Waits like a [UnityTest] or a one-time setup, and
    /// after its nodes like a one-time teardown. Rushed counts the waits that ended within the same update.
    /// A test that reloads leaves the Editor's callbacks in another order.
    /// </summary>
    public class TestNode : ITestAdaptor, ITestResultAdaptor
    {
        public readonly TestNode[] Nodes;
        public int Waits, WaitsAfter, Rushed, TakesMs;
        public bool Reloads;

        public TestNode(string name, params TestNode[] nodes) { Name = name; Nodes = nodes; }
        public string Name { get; }
        public string FullName => Name;
        public bool IsSuite => char.IsUpper(Name[0]);
        public ITestAdaptor Test => this;
        public string Message => "";
        public string StackTrace => "";
        public double Duration => 0;
        public TestStatus TestStatus => TestStatus.Passed;
        public bool HasChildren => Nodes.Length > 0;
        public IEnumerable<ITestResultAdaptor> Children => Nodes;
    }
}

namespace UnityEditor.TestTools.TestRunner.TestRun
{
    using Api;

    class TestJobData { public string guid = Guid.NewGuid().ToString(); public bool isRunning = true; }

    class TestJobDataHolder
    {
        public static TestJobDataHolder instance { get; } = new TestJobDataHolder();
        public readonly List<TestJobData> TestRuns = new List<TestJobData>();
    }

    class TestJobRunner
    {
        /// <summary>As in version 1.1, where the tests are a callback of their own that is added when they begin.</summary>
        public static bool TestsOnTheirOwn;
        public static Func<bool> Blocked = () => false;
        public static int Steps, Updates, Finished;
        readonly TestJobData _job = new TestJobData();
        static EditorApplication.CallbackFunction _step;
        readonly IEnumerator _steps;
        int _lastUpdate;

        public TestJobRunner(TestNode tests, TestMode mode)
        {
            Steps = Updates = Finished = 0;
            _steps = (mode == TestMode.PlayMode ? Play(tests) : Run(tests)).GetEnumerator();
            TestJobDataHolder.instance.TestRuns.Add(_job);
            EditorApplication.update += _step = ExecuteStep;
        }

        public string Id => _job.guid;

        void ExecuteStep()
        {
            Steps++;
            if (_lastUpdate != EditorApplication.Ticks) Updates++;
            _lastUpdate = EditorApplication.Ticks;
            if (_steps.MoveNext()) return;
            EditorApplication.update -= ExecuteStep;
            _job.isRunning = false;
            TestJobDataHolder.instance.TestRuns.Remove(_job);
        }

        static IEnumerable Run(TestNode tests)
        {
            for (int i = 0; i < 20 || Blocked(); i++) yield return null;
            if (TestsOnTheirOwn)
            {
                var steps = RunTests(tests).GetEnumerator();
                void TestConsumer()
                {
                    if (steps.MoveNext()) return;
                    Finished++;
                    EditorApplication.update -= TestConsumer;
                }
                EditorApplication.update += _step = TestConsumer;
                while (Finished == 0) yield return null;
            }
            else
            {
                foreach (var step in RunTests(tests)) yield return step;
                Finished++;
            }
            for (int i = 0; i < 10; i++) yield return null;
        }

        // As in version 1.1, which forgets the run in the domain reload that enters play mode.
        IEnumerable Play(TestNode tests)
        {
            for (int i = 0; i < 5; i++) yield return null;
            EditorApplication.isPlaying = true;
            TestJobDataHolder.instance.TestRuns.Remove(_job);
            for (int i = 0; i < 5; i++) yield return null;
            foreach (var step in RunTests(tests)) yield return step;
            Finished++;
            for (int i = 0; i < 5; i++) yield return null;
            EditorApplication.isPlaying = false;
        }

        static IEnumerable RunTests(TestNode tests)
        {
            foreach (var c in TestRunnerApi.Callbacks) c.RunStarted(tests);
            foreach (var step in RunNode(tests)) yield return step;
            foreach (var c in TestRunnerApi.Callbacks) c.RunFinished(tests);
        }

        static IEnumerable RunNode(TestNode node)
        {
            foreach (var c in TestRunnerApi.Callbacks) c.TestStarted(node);
            if (node.IsSuite) yield return null;
            System.Threading.Thread.Sleep(node.TakesMs);
            foreach (var step in Wait(node, node.Waits)) yield return step;
            foreach (var child in node.Nodes) foreach (var step in RunNode(child)) yield return step;
            foreach (var step in Wait(node, node.WaitsAfter)) yield return step;
            foreach (var c in TestRunnerApi.Callbacks) c.TestFinished(node);
        }

        static IEnumerable Wait(TestNode node, int times)
        {
            for (int i = 0; i < times; i++)
            {
                int update = EditorApplication.Ticks;
                yield return null;
                if (EditorApplication.Ticks == update) node.Rushed++;
            }
            if (!node.Reloads) yield break;
            EditorApplication.update -= _step;
            EditorApplication.update += _step;
            yield return null;
        }
    }
}
