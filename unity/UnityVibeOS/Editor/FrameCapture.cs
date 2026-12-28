using System;
using System.Collections;
using System.Collections.Generic;
using UnityEditor;
using UnityEngine;
using UnityEngine.Rendering;

namespace UnityVibeOS
{
    /// <summary>
    /// Temporal capture: a short burst of Game-view frames so the agent can see motion rather than
    /// a single instant. Driven as a session (begin + long-poll, like multi-frame stepping) because
    /// frames arrive over wall-clock time and the editor loop must stay responsive throughout.
    ///
    /// Two acquisition paths, both writing into one persistent capture-sized RenderTexture:
    /// - Play mode: a coroutine on a HideAndDontSave object yields WaitForEndOfFrame, then
    ///   ScreenCapture.CaptureScreenshotIntoRenderTexture grabs the composited Game view
    ///   (post-processing and UI included) and Graphics.Blit downscales it.
    /// - Edit mode: there is no player loop and no coroutines, so EditorApplication.update renders
    ///   the resolved camera off-screen — the same approach as <see cref="ScreenshotCapture"/>.
    ///
    /// Encoding runs on the main thread via ImageConversion (Texture2D.EncodeToJPG/PNG). Frames are
    /// small (~480x270), so this costs about a millisecond each and needs no off-thread work.
    /// </summary>
    public static class FrameCapture
    {
        const int MaxFrames = 16;
        /// <summary>Hard stop so a session can never wedge the long-poll if readbacks stop landing.</summary>
        const int GraceMs = 10_000;

        sealed class Frame
        {
            public int Index;
            public long TMs;
            public bool Changed;
            public string ImageBase64;
        }

        static volatile bool _capturing;
        static readonly List<Frame> Frames = new List<Frame>();

        static int _targetFrames;
        static int _intervalMs;
        static string _format;
        static int _quality;
        static string _cameraPath;
        static int _width;
        static int _height;
        static long _startedAtMs;
        static long _deadlineMs;
        static long _nextDueMs;
        static int _requested;
        static int _pending;
        static int _dropped;
        static bool _playMode;
        static bool _useAsyncReadback;

        static RenderTexture _fullRT;
        static RenderTexture _captureRT;
        static Texture2D _readbackTex;
        static byte[] _lastChanged;
        static GameObject _pumpGO;
        static bool _watchdogHooked;

        /// <summary>Thread-safe: read by the bridge's long-poll probe on the HTTP thread.</summary>
        public static bool IsCapturing => _capturing;

        /// <summary>
        /// Starts a capture session. Idempotent while one is running so the client can re-issue the
        /// long-poll for a sequence longer than a single await window without restarting it.
        /// </summary>
        public static IDictionary<string, object> Begin(IDictionary<string, object> p)
        {
            if (_capturing) return Status();

            _targetFrames = Mathf.Clamp(BridgeParams.GetInt(p, "frames", 8), 2, MaxFrames);
            _intervalMs = Mathf.Clamp(BridgeParams.GetInt(p, "intervalMs", 250), 50, 2000);
            _width = Mathf.Clamp(BridgeParams.GetInt(p, "width", 480), 160, 1280);
            _format = BridgeParams.Str(p, "format", "jpg");
            _quality = Mathf.Clamp(BridgeParams.GetInt(p, "quality", 70), 1, 100);
            _cameraPath = BridgeParams.Str(p, "cameraPath", null);
            _playMode = EditorApplication.isPlaying;
            if (_playMode && EditorApplication.isPaused)
            {
                throw new BridgeRouter.HandlerError(
                    "INVALID_ARGUMENT",
                    "The game is paused, so nothing moves. Resume it with unity_configure_play_mode, or take a single picture with unity_capture_game_view."
                );
            }

            var camera = ResolveCamera();
            if (camera == null && !_playMode)
            {
                throw new BridgeRouter.HandlerError(
                    "OBJECT_NOT_FOUND",
                    "No suitable Camera found for edit-mode capture. Ensure the active scene contains a Camera (preferably tagged 'MainCamera') or pass cameraPath."
                );
            }

            _height = Mathf.Max(8, Mathf.RoundToInt(_width / ResolveAspect(camera)));
            Frames.Clear();
            _requested = 0;
            _pending = 0;
            _dropped = 0;
            _startedAtMs = NowMs();
            _nextDueMs = _startedAtMs;
            _deadlineMs = _startedAtMs + (long)_targetFrames * _intervalMs + GraceMs;
            _useAsyncReadback = _playMode && SystemInfo.supportsAsyncGPUReadback;
            _lastChanged = null;

            // The pump object and the readback texture are DontSave, so nothing else frees them when a
            // reload in mid-capture drops these static references.
            AssemblyReloadEvents.beforeAssemblyReload -= Cleanup;
            AssemblyReloadEvents.beforeAssemblyReload += Cleanup;
            if (!_playMode)
            {
                try
                {
                    AllocateTargets();
                }
                catch (Exception)
                {
                    // Nothing has been marked in-flight yet, so the long-poll simply never starts.
                    Cleanup();
                    throw;
                }
            }
            _capturing = true;

            if (!_watchdogHooked)
            {
                EditorApplication.update += Watchdog;
                _watchdogHooked = true;
            }
            if (_playMode) StartPlayModePump();

            return Status();
        }

        /// <summary>
        /// Current session payload. While capturing it reports progress only; once the session has
        /// finished it carries every collected frame (base64 + timing + perceptual hash).
        /// </summary>
        public static IDictionary<string, object> Status()
        {
            var frames = new List<object>();
            if (!_capturing)
            {
                Frames.Sort((a, b) => a.Index.CompareTo(b.Index));
                foreach (var f in Frames)
                {
                    frames.Add(new Dictionary<string, object>
                    {
                        { "index", f.Index },
                        { "tMs", f.TMs },
                        { "changed", f.Changed },
                        { "imageBase64", f.ImageBase64 }
                    });
                }
            }
            return new Dictionary<string, object>
            {
                { "capturing", _capturing },
                // Reported while still capturing too, so the client can drive progress from it.
                { "capturedFrames", Frames.Count },
                { "playMode", _playMode },
                { "width", _width },
                { "height", _height },
                { "mimeType", IsJpg(_format) ? "image/jpeg" : "image/png" },
                { "droppedFrames", _dropped },
                { "avgIntervalMs", AverageIntervalMs() },
                { "frames", frames }
            };
        }

        // -------- acquisition --------

        static void AllocateTargets()
        {
            if (_playMode) _height = Mathf.Max(8, Mathf.RoundToInt(_width * (float)Screen.height / Screen.width));
            // Allocated once per session and reused for every frame; releasing per frame would
            // thrash the GPU allocator at capture rates. The depth buffer is what makes the
            // edit-mode Camera.Render path depth-test correctly (Graphics.Blit ignores it).
            _captureRT = new RenderTexture(_width, _height, 24, RenderTextureFormat.ARGB32)
            {
                name = "__UVibeFrameCapture__",
                antiAliasing = 1
            };
            _captureRT.Create();
            _readbackTex = new Texture2D(_width, _height, TextureFormat.RGBA32, false)
            {
                hideFlags = HideFlags.HideAndDontSave
            };
            if (_playMode)
            {
                // CaptureScreenshotIntoRenderTexture requires a screen-sized target; the downscale
                // to capture size happens in the Blit afterwards.
                _fullRT = new RenderTexture(Screen.width, Screen.height, 0, RenderTextureFormat.ARGB32)
                {
                    name = "__UVibeFrameCaptureFull__"
                };
                _fullRT.Create();
            }
        }

        static void StartPlayModePump()
        {
            _pumpGO = new GameObject("__UVibeFrameCapturePump__") { hideFlags = HideFlags.HideAndDontSave };
            _pumpGO.AddComponent<CoroutineHost>().StartCoroutine(PumpPlayMode());
        }

        static IEnumerator PumpPlayMode()
        {
            while (WantsMoreFrames)
            {
                yield return new WaitForEndOfFrame();
                long now = NowMs();
                if (now < _nextDueMs) continue;
                _nextDueMs = now + _intervalMs;
                GrabPlayModeFrame();
            }
        }

        /// <summary>
        /// Grabs one frame at the end of the current render. Play-mode only: WaitForEndOfFrame is
        /// what makes ScreenCapture read the fully composited Game view.
        /// </summary>
        static void GrabPlayModeFrame()
        {
            if (!_capturing || _requested >= _targetFrames) return;
            try
            {
                // Screen is the Game view only at the end of a frame. Anywhere else it is the window the
                // Editor works on, and the picture would fill just a part of the target.
                if (_fullRT == null) AllocateTargets();
                ScreenCapture.CaptureScreenshotIntoRenderTexture(_fullRT);
                Graphics.Blit(_fullRT, _captureRT);
            }
            catch (Exception e)
            {
                _requested++;
                _dropped++;
                Debug.LogWarning($"[UnityVibeOS] frame capture failed: {e.Message}");
                return;
            }
            Acquire();
        }

        /// <summary>Edit mode has no player loop, so render the resolved camera off-screen instead.</summary>
        static void GrabEditModeFrame()
        {
            var cam = ResolveCamera();
            if (cam == null)
            {
                _dropped++;
                _requested++;
                return;
            }
            var prevTarget = cam.targetTexture;
            try
            {
                cam.targetTexture = _captureRT;
                cam.Render();
            }
            catch (Exception e)
            {
                _requested++;
                _dropped++;
                Debug.LogWarning($"[UnityVibeOS] frame capture failed: {e.Message}");
                return;
            }
            finally
            {
                cam.targetTexture = prevTarget;
            }
            Acquire();
        }

        /// <summary>
        /// Reads _captureRT back to CPU, async when the platform supports it. Counts the attempt
        /// exactly once — callers must not also increment on the way in — and never throws, so a
        /// failed readback costs one dropped frame rather than stalling the session.
        /// </summary>
        static void Acquire()
        {
            int index = ++_requested;
            long tMs = NowMs() - _startedAtMs;
            try
            {
                AcquireCore(index, tMs);
            }
            catch (Exception e)
            {
                _dropped++;
                Debug.LogWarning($"[UnityVibeOS] frame readback failed: {e.Message}");
            }
        }

        static void AcquireCore(int index, long tMs)
        {
            if (_useAsyncReadback)
            {
                _pending++;
                AsyncGPUReadback.Request(_captureRT, 0, TextureFormat.RGBA32, request =>
                {
                    _pending--;
                    if (request.hasError)
                    {
                        _dropped++;
                        return;
                    }
                    var data = request.GetData<byte>();
                    var bytes = new byte[data.Length];
                    data.CopyTo(bytes);
                    StoreFrame(index, tMs, bytes);
                });
                return;
            }
            // Synchronous readback: a 480x270 ReadPixels costs well under a millisecond, and it is
            // the only path available where AsyncGPUReadback is unsupported.
            var prevActive = RenderTexture.active;
            try
            {
                RenderTexture.active = _captureRT;
                _readbackTex.ReadPixels(new Rect(0, 0, _width, _height), 0, 0);
                _readbackTex.Apply(false, false);
                StoreFrame(index, tMs, _readbackTex.GetRawTextureData());
            }
            finally
            {
                RenderTexture.active = prevActive;
            }
        }

        static void StoreFrame(int index, long tMs, byte[] rgba)
        {
            // An async readback can land after the session already finished on its deadline, by
            // which point the session's textures are gone.
            if (!_capturing || _readbackTex == null) return;
            if (rgba == null || rgba.Length != _width * _height * 4)
            {
                _dropped++;
                return;
            }
            // ReadPixels already returns bottom-up rows; an async readback of a render target on a
            // top-left-origin graphics API does not, so flip those to match what the encoder wants.
            if (_useAsyncReadback && SystemInfo.graphicsUVStartsAtTop) FlipRows(rgba, _width, _height);

            _readbackTex.LoadRawTextureData(rgba);
            _readbackTex.Apply(false, false);
            byte[] encoded = IsJpg(_format) ? _readbackTex.EncodeToJPG(_quality) : _readbackTex.EncodeToPNG();
            bool changed = _lastChanged == null || Differs(_lastChanged, rgba);
            if (changed) _lastChanged = rgba;
            Frames.Add(new Frame
            {
                Index = index,
                TMs = tMs,
                Changed = changed,
                ImageBase64 = Convert.ToBase64String(encoded ?? Array.Empty<byte>())
            });
        }

        // -------- session lifecycle --------

        /// <summary>
        /// Runs on every editor tick while a session is live: drives edit-mode grabs on the
        /// interval, and ends the session once every frame has landed or the deadline passes.
        /// Also the safety net for a play-mode pump destroyed by a domain reload or play-state exit.
        /// </summary>
        static void Watchdog()
        {
            if (!_capturing)
            {
                if (_watchdogHooked)
                {
                    EditorApplication.update -= Watchdog;
                    _watchdogHooked = false;
                }
                return;
            }

            long now = NowMs();
            if (!_playMode && _requested < _targetFrames && now >= _nextDueMs)
            {
                _nextDueMs = now + _intervalMs;
                GrabEditModeFrame();
            }
            // The play-mode pump dies with the play session; finish with what landed.
            if (_playMode && !EditorApplication.isPlaying && _requested < _targetFrames)
            {
                _dropped += _targetFrames - _requested;
                _requested = _targetFrames;
            }
            if ((_requested >= _targetFrames && _pending <= 0) || now >= _deadlineMs)
            {
                if (now >= _deadlineMs) _dropped += Mathf.Max(0, _targetFrames - Frames.Count - _dropped);
                Finish();
            }
        }

        static bool WantsMoreFrames => _capturing && _requested < _targetFrames;

        static void Finish()
        {
            _capturing = false;
            Cleanup();
        }

        static void Cleanup()
        {
            _lastChanged = null;
            if (_pumpGO != null)
            {
                UnityEngine.Object.DestroyImmediate(_pumpGO);
                _pumpGO = null;
            }
            if (_captureRT != null)
            {
                _captureRT.Release();
                UnityEngine.Object.DestroyImmediate(_captureRT);
                _captureRT = null;
            }
            if (_fullRT != null)
            {
                _fullRT.Release();
                UnityEngine.Object.DestroyImmediate(_fullRT);
                _fullRT = null;
            }
            if (_readbackTex != null)
            {
                UnityEngine.Object.DestroyImmediate(_readbackTex);
                _readbackTex = null;
            }
        }

        // -------- helpers --------

        static bool IsJpg(string format)
        {
            return string.Equals(format, "jpg", StringComparison.OrdinalIgnoreCase)
                || string.Equals(format, "jpeg", StringComparison.OrdinalIgnoreCase);
        }

        static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        static double AverageIntervalMs()
        {
            if (Frames.Count < 2) return 0;
            Frames.Sort((a, b) => a.Index.CompareTo(b.Index));
            return (double)(Frames[Frames.Count - 1].TMs - Frames[0].TMs) / (Frames.Count - 1);
        }

        static Camera ResolveCamera()
        {
            if (!string.IsNullOrEmpty(_cameraPath))
            {
                var go = GameObject.Find(_cameraPath);
                return go != null ? go.GetComponent<Camera>() : null;
            }
            if (Camera.main != null) return Camera.main;
            Camera best = null;
            float bestDepth = float.NegativeInfinity;
#if UNITY_2023_1_OR_NEWER
            var cams = UnityEngine.Object.FindObjectsByType<Camera>(FindObjectsSortMode.None);
#else
            var cams = UnityEngine.Object.FindObjectsOfType<Camera>();
#endif
            foreach (var c in cams)
            {
                if (c == null || !c.enabled || !c.gameObject.activeInHierarchy) continue;
                if (c.depth > bestDepth) { best = c; bestDepth = c.depth; }
            }
            return best;
        }

        static float ResolveAspect(Camera cam)
        {
            if (cam != null && cam.aspect > 0.01f) return cam.aspect;
            if (Screen.width > 0 && Screen.height > 0) return (float)Screen.width / Screen.height;
            return 16f / 9f;
        }

        static void FlipRows(byte[] rgba, int width, int height)
        {
            int stride = width * 4;
            var row = new byte[stride];
            for (int y = 0; y < height / 2; y++)
            {
                int top = y * stride;
                int bottom = (height - 1 - y) * stride;
                Buffer.BlockCopy(rgba, top, row, 0, stride);
                Buffer.BlockCopy(rgba, bottom, rgba, top, stride);
                Buffer.BlockCopy(row, 0, rgba, bottom, stride);
            }
        }

        /// <summary>
        /// Whether something visible moved. Rendering a still scene again gives nearly the same pixels, so a
        /// small patch of clearly different ones is enough. Compared with the last frame that differed, not
        /// the previous one, so that slow movement adds up.
        /// </summary>
        static bool Differs(byte[] a, byte[] b)
        {
            int count = 0, enough = Mathf.Max(8, a.Length / 4 / 4000);
            for (int i = 0; i < a.Length; i += 4)
            {
                int difference = Math.Abs(a[i] - b[i]) + Math.Abs(a[i + 1] - b[i + 1]) + Math.Abs(a[i + 2] - b[i + 2]);
                if (difference > 48 && ++count >= enough) return true;
            }
            return false;
        }
    }
}
