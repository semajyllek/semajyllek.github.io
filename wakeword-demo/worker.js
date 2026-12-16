// worker.js: loads one language's encoder (onnxruntime-web, single-threaded WebAssembly) and detectors, then turns
// 16 kHz audio into per-phrase probabilities, 80 ms at a time, off the page's main thread.
//   in:  {type: "load", base, set}     base: the language's model folder, holding manifest.json; set: optional name
//                                      of a detector set in manifest.sets to load instead of manifest.detectors
//        {type: "audio", samples}      Float32Array of 16 kHz mono audio, any length
//        {type: "reset"}               forget all audio heard so far
//   out: {type: "progress", loaded, total} while the encoder downloads
//        {type: "ready", phrases: [{phrase, threshold, hint, role}]}
//        {type: "step", t, results: [{phrase, probability, fired}], ms}   once per 80 ms chunk
//        {type: "error", message}
const ORT_VERSION = "1.22.0";
const ORT_CDN = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
importScripts(ORT_CDN + "ort.wasm.min.js", "detector.js");
ort.env.wasm.wasmPaths = ORT_CDN;
ort.env.wasm.numThreads = 1;

const CHUNK = 1280;
let session = null, spotter = null, inputs = null, state = null;
let queue = [], queued = 0, busy = false, steps = 0; // audio waiting to be cut into chunks

// Fetch url as an ArrayBuffer, reporting download progress against total bytes.
async function fetchWithProgress(url, total) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const reader = res.body.getReader(), parts = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.length;
    postMessage({ type: "progress", loaded, total });
  }
  const out = new Uint8Array(loaded);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out.buffer;
}

// Zeroed encoder caches: every input but the audio chunk.
function freshState() {
  const s = {};
  for (const [name, shape] of inputs.slice(1)) s[name] = new ort.Tensor("float32", new Float32Array(shape.reduce((a, b) => a * b, 1)), shape);
  return s;
}

async function load(base, set) {
  const manifest = await (await fetch(base + "manifest.json", { cache: "no-cache" })).json(); // small; always revalidated
  const model = await fetchWithProgress(base + manifest.encoder, manifest.encoder_bytes);
  session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
  inputs = manifest.inputs;
  const heads = [];
  const list = set ? (manifest.sets || {})[set] : manifest.detectors;
  if (!list || !list.length) throw new Error(`no detectors for "${set || "default"}" in ${base}manifest.json`);
  for (const d of list) {
    const h = parseKwd(await (await fetch(base + d.file)).arrayBuffer());
    h.hint = d.hint || "";
    h.role = d.role || "";
    heads.push(h);
  }
  spotter = new Spotter(heads);
  state = freshState();
  steps = 0;
  postMessage({ type: "ready", phrases: heads.map((h) => ({ phrase: h.phrase, threshold: h.threshold, hint: h.hint, role: h.role })) });
}

// The oldest CHUNK samples of the queue, removed from it.
function takeChunk() {
  const out = new Float32Array(CHUNK);
  let n = 0;
  while (n < CHUNK) {
    const head = queue[0], k = Math.min(CHUNK - n, head.length);
    out.set(head.subarray(0, k), n);
    n += k;
    if (k === head.length) queue.shift(); else queue[0] = head.subarray(k);
  }
  queued -= CHUNK;
  return out;
}

// Run every whole chunk waiting in the queue, one at a time.
async function drain() {
  if (busy || !session) return;
  busy = true;
  try {
    while (queued >= CHUNK) {
      const chunk = takeChunk();
      const t0 = performance.now();
      const out = await session.run({ chunk: new ort.Tensor("float32", chunk, [1, CHUNK]), ...state });
      for (const name of Object.keys(state)) state[name] = out[name + "_out"];
      const results = spotter.step(out.hidden.data, out.logp.data);
      steps++;
      postMessage({ type: "step", t: steps * 0.08, results, ms: performance.now() - t0 });
    }
  } catch (e) {
    postMessage({ type: "error", message: String(e && e.message || e) });
  }
  busy = false;
}

onmessage = async (ev) => {
  const m = ev.data;
  try {
    if (m.type === "load") await load(m.base, m.set);
    else if (m.type === "reset") { queue = []; queued = 0; if (spotter) { spotter.reset(); state = freshState(); steps = 0; } }
    else if (m.type === "audio") {
      queue.push(m.samples);
      queued += m.samples.length;
      drain();
    }
  } catch (e) {
    postMessage({ type: "error", message: String(e && e.message || e) });
  }
};
