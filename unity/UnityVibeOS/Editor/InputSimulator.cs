using System;
using System.Collections.Generic;
using System.Reflection;
using Unity.Collections;
using UnityEditor;
using static UnityVibeOS.BridgeParams;

namespace UnityVibeOS
{
    /// <summary>
    /// Play-mode input simulation against the Input System package. The package is an optional
    /// dependency, so everything is reflective — the bridge still compiles when it is absent and
    /// returns FEATURE_UNAVAILABLE at call time. The control is changed by state events that are queued
    /// in the game's own input updates, and a press lasts a moment, so code that polls it, input actions
    /// and UI all see it like input from a real device.
    /// </summary>
    public static class InputSimulator
    {
        const double PressSeconds = 0.1;
        const int DefaultTimeoutMs = 5000;
        const int PlayerUpdates = 1 | 2 | 16; // InputUpdateType.Dynamic | Fixed | Manual

        sealed class Simulation
        {
            public string Control;
            public string Action;
            public object Target;
            public readonly Queue<float> Values = new Queue<float>();
            public double NextAt;
            public bool Started;
            public bool InFlight;
            public string Error;
            public volatile bool Done;
        }

        // One at a time: every event carries the state of the whole device, so two in one update would undo each other.
        static readonly List<Simulation> Queue = new List<Simulation>();
        static readonly List<object> AddedDevices = new List<object>();
        static object _backgroundBehavior;
        static object _gameViewBehavior;

        public static IDictionary<string, object> Begin(IDictionary<string, object> p)
        {
            if (!EditorApplication.isPlaying)
                throw new BridgeRouter.HandlerError("PLAY_MODE_REQUIRED", "Input simulation only affects a running game. Enter play mode first.");
            if (EditorApplication.isPaused)
                throw Invalid("The game is paused, and Unity gives a paused game no input, not even in single steps. Resume it with unity_configure_play_mode first.");

            string control = Str(p, "control");
            if (string.IsNullOrEmpty(control)) throw Invalid("Missing 'control' (e.g. '<Keyboard>/space').");
            if (!control.StartsWith("<")) control = "<Keyboard>/" + control; // bare key convenience

            if (InputSystem == null)
                throw new BridgeRouter.HandlerError("FEATURE_UNAVAILABLE",
                    "The Input System package (com.unity.inputsystem) is not present, so input cannot be simulated. Install it or drive gameplay another way.");

            var simulation = new Simulation { Control = control, Action = Str(p, "action") ?? "press" };
            if (simulation.Action != "up") simulation.Values.Enqueue(TryFloat(p, "value") ?? 1f);
            if (simulation.Action != "down") simulation.Values.Enqueue(0f);
            try
            {
                simulation.Target = FindControl(control);
                if (simulation.Target == null)
                    throw new BridgeRouter.HandlerError("OBJECT_NOT_FOUND", $"Could not resolve input control '{control}'.");
                var valueType = (Type)Get(simulation.Target, "valueType");
                if (valueType != typeof(float))
                    throw Invalid($"'{control}' holds a {valueType.Name}, not one number. Use one of its axes, such as '{control}/x'.");

                Queue.Add(simulation);
                if (Queue.Count == 1) Start();
            }
            catch (BridgeRouter.HandlerError) { throw; }
            catch (Exception e)
            {
                Queue.Remove(simulation);
                throw Failed(control, (e.InnerException ?? e).Message);
            }

            p["simulation"] = simulation;
            if (!p.ContainsKey("timeoutMs")) p["timeoutMs"] = DefaultTimeoutMs;
            return Describe(simulation);
        }

        /// <summary>Thread-safe: read by the bridge's long-poll probe.</summary>
        public static bool IsSettled(IDictionary<string, object> p) => ((Simulation)p["simulation"]).Done;

        public static IDictionary<string, object> Status(IDictionary<string, object> p)
        {
            var simulation = p.TryGetValue("simulation", out var started) ? started as Simulation : null;
            if (simulation == null) throw Invalid("Call input.simulate instead.");
            if (!simulation.Done)
            {
                // A key that is down already still has to come up, so only an untouched one is given up.
                if (!simulation.Started) Finish(simulation, null);
                throw Failed(simulation.Control, "it ran no input update in time. Either it was paused, or Active Input Handling in the Player settings leaves out the Input System Package");
            }
            if (simulation.Error != null) throw Failed(simulation.Control, simulation.Error);
            return Describe(simulation);
        }

        static IDictionary<string, object> Describe(Simulation simulation)
        {
            return new Dictionary<string, object>
            {
                { "simulated", true },
                { "control", simulation.Control },
                { "action", simulation.Action },
                { "backend", "InputSystem" },
                { "isPlaying", EditorApplication.isPlaying }
            };
        }

        // -------- feeding the game --------

        static void Start()
        {
            // Unity keeps the keyboard and the mouse from the game while the Game view has no focus, and
            // that is the usual case here. It restores these settings itself when play mode ends.
            _backgroundBehavior = SetSetting("backgroundBehavior", "IgnoreFocus");
            _gameViewBehavior = SetSetting("editorInputBehaviorInPlayMode", "AllDeviceInputAlwaysGoesToGameView");
            InputSystem.GetEvent("onBeforeUpdate").AddEventHandler(null, (Action)BeforeUpdate);
            InputSystem.GetEvent("onAfterUpdate").AddEventHandler(null, (Action)AfterUpdate);
            EditorApplication.playModeStateChanged -= OnPlayModeChanged;
            EditorApplication.playModeStateChanged += OnPlayModeChanged;
        }

        static void Finish(Simulation simulation, string error)
        {
            simulation.Error = error;
            simulation.Done = true;
            if (!Queue.Remove(simulation) || Queue.Count > 0) return;
            InputSystem.GetEvent("onBeforeUpdate").RemoveEventHandler(null, (Action)BeforeUpdate);
            InputSystem.GetEvent("onAfterUpdate").RemoveEventHandler(null, (Action)AfterUpdate);
            SetSetting("backgroundBehavior", _backgroundBehavior);
            SetSetting("editorInputBehaviorInPlayMode", _gameViewBehavior);
        }

        // The Editor has input updates of its own, with a separate copy of every device's state.
        static bool IsPlayerUpdate =>
            (Convert.ToInt32(LowLevel("InputState").GetProperty("currentUpdateType").GetValue(null)) & PlayerUpdates) != 0;

        static void BeforeUpdate()
        {
            if (Queue.Count == 0 || !IsPlayerUpdate) return;
            var simulation = Queue[0];
            if (simulation.InFlight || EditorApplication.timeSinceStartup < simulation.NextAt) return;
            try
            {
                if (simulation.Values.Count == 0)
                {
                    // The frame that saw the last value is over.
                    Finish(simulation, null);
                    return;
                }
                Send(simulation.Target, simulation.Values.Dequeue());
                simulation.Started = simulation.InFlight = true;
            }
            catch (Exception e)
            {
                Finish(simulation, (e.InnerException ?? e).Message);
            }
        }

        static void AfterUpdate()
        {
            if (Queue.Count == 0 || !Queue[0].InFlight || !IsPlayerUpdate) return;
            var simulation = Queue[0];
            // Fixed updates leave an event in the queue until its time has come.
            if (!(bool)Get(Get(simulation.Target, "device"), "wasUpdatedThisFrame")) return;
            simulation.InFlight = false;
            if (simulation.Values.Count > 0) simulation.NextAt = EditorApplication.timeSinceStartup + PressSeconds;
        }

        static void Send(object control, float value)
        {
            object device = Get(control, "device");
            // Unity disables devices when its window loses the focus.
            if (!(bool)Get(device, "enabled")) InputSystem.GetMethod("EnableDevice").Invoke(null, new[] { device });

            var eventPtr = LowLevel("InputEventPtr");
            var from = LowLevel("StateEvent").GetMethod("From",
                new[] { FindType("UnityEngine.InputSystem.InputDevice"), eventPtr.MakeByRefType(), typeof(Allocator) });
            var args = new object[] { device, null, Allocator.Temp };
            using ((IDisposable)from.Invoke(null, args))
            {
                FindType("UnityEngine.InputSystem.InputControlExtensions").GetMethod("WriteValueFromObjectIntoEvent")
                    .Invoke(null, new[] { control, args[1], value });
                InputSystem.GetMethod("QueueEvent", new[] { eventPtr }).Invoke(null, new[] { args[1] });
            }
        }

        // -------- devices --------

        static object FindControl(string path)
        {
            object Find(string what) => InputSystem.GetMethod("FindControl", new[] { typeof(string) }).Invoke(null, new object[] { what });

            var control = Find(path);
            int end = path.IndexOf('>');
            if (control != null || end < 2 || Find(path.Substring(0, end + 1)) != null) return control;

            // There is no such device, for example no gamepad: add one until play mode ends.
            string layout = path.Substring(1, end - 1);
            object device;
            try { device = InputSystem.GetMethod("AddDevice", new[] { typeof(string), typeof(string), typeof(string) }).Invoke(null, new object[] { layout, null, null }); }
            catch (TargetInvocationException) { return null; } // no such layout
            AddedDevices.Add(device);
            return Find(path);
        }

        static void OnPlayModeChanged(PlayModeStateChange change)
        {
            if (change != PlayModeStateChange.ExitingPlayMode) return;
            while (Queue.Count > 0) Finish(Queue[0], "play mode ended first");
            foreach (var device in AddedDevices) InputSystem.GetMethod("RemoveDevice").Invoke(null, new[] { device });
            AddedDevices.Clear();
        }

        // -------- reflection --------

        static Type InputSystem => FindType("UnityEngine.InputSystem.InputSystem");

        static Type LowLevel(string name) => FindType("UnityEngine.InputSystem.LowLevel." + name);

        static object Get(object target, string property) => target.GetType().GetProperty(property).GetValue(target);

        /// <summary>Sets an InputSettings enum by name or value and returns what it was; null if this package version has no such setting.</summary>
        static object SetSetting(string name, object value)
        {
            var settings = InputSystem.GetProperty("settings").GetValue(null);
            var property = settings.GetType().GetProperty(name);
            if (property == null) return null;
            var before = property.GetValue(settings);
            property.SetValue(settings, value is string text ? Enum.Parse(property.PropertyType, text) : value);
            return before;
        }

        static Type FindType(string fullName) => Type.GetType(fullName + ", Unity.InputSystem");

        static BridgeRouter.HandlerError Invalid(string msg) => new BridgeRouter.HandlerError("INVALID_ARGUMENT", msg);

        static BridgeRouter.HandlerError Failed(string control, string reason) =>
            new BridgeRouter.HandlerError("FEATURE_UNAVAILABLE", $"The game did not get the input for '{control}': {reason}.");
    }
}
