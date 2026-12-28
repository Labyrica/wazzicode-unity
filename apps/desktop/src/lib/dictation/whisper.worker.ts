/// <reference lib="webworker" />
//
// Whisper inference, off the main thread.
//
// Transcribing even a few seconds of speech pegs a core for ~1s; on the UI thread
// that would freeze the composer mid-keystroke. The worker also lets the model
// (~44MB) stay resident between dictations, so only the first one pays load cost.
//
// Everything is pinned to local assets — `allowRemoteModels: false` means a
// misconfiguration fails loudly here rather than silently phoning a CDN.

import { env, pipeline } from "@huggingface/transformers";
import { MODEL_BASE, MODEL_ID, ORT_BASE } from "./config";

env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = MODEL_BASE;
// The runtime ships with the app; a cached copy could outlive an update.
env.useWasmCache = false;

const wasmBackend = env.backends.onnx.wasm;
if (wasmBackend) {
  // Name both files. Given only the folder, ORT asks for its WebGPU runtime
  // (`.asyncify`), which isn't vendored and which `device: "wasm"` doesn't need.
  // Absolute, because Vite's dev server won't let code import `/ort/…` from
  // `public/`.
  const ort = new URL(ORT_BASE, self.location.href).href;
  wasmBackend.wasmPaths = {
    mjs: `${ort}ort-wasm-simd-threaded.mjs`,
    wasm: `${ort}ort-wasm-simd-threaded.wasm`,
  };
  // Multi-threaded ORT needs SharedArrayBuffer, which needs cross-origin
  // isolation (COOP/COEP) that a Tauri webview doesn't provide. Ask for one
  // thread rather than let ORT fail over noisily.
  wasmBackend.numThreads = 1;
}

export type WorkerRequest =
  | { type: "warmup"; id: number }
  | { type: "transcribe"; id: number; pcm: Float32Array };

export type WorkerResponse =
  | { type: "ready"; id: number }
  | { type: "result"; id: number; text: string }
  | { type: "error"; id: number; message: string };

type Asr = Awaited<ReturnType<typeof pipeline<"automatic-speech-recognition">>>;

let asrPromise: Promise<Asr> | null = null;

/** Load once, reuse for every later dictation. */
function load(): Promise<Asr> {
  if (!asrPromise) {
    asrPromise = pipeline("automatic-speech-recognition", MODEL_ID, {
      dtype: "q8",
      device: "wasm",
      // At its default level this ORT rejects the quantized decoder ("Missing
      // required scale", microsoft/onnxruntime#28306).
      session_options: { graphOptimizationLevel: "basic" },
    });
  }
  return asrPromise;
}

function reply(msg: WorkerResponse) {
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg);
}

self.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data;
  try {
    if (msg.type === "warmup") {
      await load();
      reply({ type: "ready", id: msg.id });
      return;
    }
    if (msg.type === "transcribe") {
      const asr = await load();
      // No `language`/`task` options: whisper-*.en is English-only and rejects
      // them outright.
      const out = (await asr(msg.pcm)) as { text?: string } | { text?: string }[];
      const text = Array.isArray(out) ? (out[0]?.text ?? "") : (out.text ?? "");
      reply({ type: "result", id: msg.id, text: text.trim() });
    }
  } catch (err) {
    reply({
      type: "error",
      id: msg.id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
