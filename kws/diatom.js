// diatom.js: say "diatom" and a diatom floats in from the side; "diatom small" or "diatom large" picks its size.
// Listening uses the wake word demo's worker (../wakeword-demo/): the encoder and four detectors per language,
// "diatom", "diatom small", "diatom medium" and "diatom large". "diatom" alone, or followed by anything else, gives a
// medium one once SIZE_WINDOW passes without a size.
const DEMO = "../wakeword-demo/";
const LOOK = "darkfield"; // or "brightfield": which set of images in ../diatoms/ to use
const DIATOMS = `../diatoms/${LOOK}/`;
const BACKGROUND = "#0b0c0f"; // as the page's CSS
const PER_SIZE = 50;
const SIZE_WINDOW = 1.2; // seconds after "diatom" to wait for a size before settling on medium
const SIZE_HOLD = 1.5;   // seconds after a sized wake during which "diatom" on its own is the same utterance
const MAX_DIATOMS = 48;  // beyond this the oldest fade away
const LANGS = {
  en: { word: "diatom", sizes: { small: "small", medium: "medium", large: "large" } },
  es: { word: "diatomea", sizes: { small: "pequeña", medium: "mediana", large: "grande" } },
  zh: { word: "硅藻", sizes: { small: "小号", medium: "中号", large: "大号" } },
};

const $ = (id) => document.getElementById(id);
let lang = "en", worker = null, roles = [], listening = false, audio = null;
let pendingAt = null, lastSizedAt = -1e9, captionTimer = 0;

// ---------------------------------------------------------------------------------------------------------------
// The sky: cut-out diatoms float in from the sides, knock into each other, and leave when they drift off screen.
// ---------------------------------------------------------------------------------------------------------------
const sky = $("sky"), g = sky.getContext("2d");
const floaters = [];
const unused = { small: [], medium: [], large: [] };
let W = 0, H = 0, DPR = 1;

function resize() {
  DPR = Math.min(2, window.devicePixelRatio || 1);
  W = innerWidth; H = innerHeight;
  sky.width = Math.round(W * DPR); sky.height = Math.round(H * DPR);
}

// The next image of a size, cycling through all 50 in a shuffled order before repeating.
function nextFile(size) {
  if (!unused[size].length) {
    unused[size] = Array.from({ length: PER_SIZE }, (_, i) => i).sort(() => Math.random() - 0.5);
  }
  return `${DIATOMS}${size}/${String(unused[size].pop()).padStart(2, "0")}.webp`;
}

// On-screen length of the diatom's long side, in CSS pixels.
function targetLength(size) {
  const base = Math.min(W, H), jitter = 0.9 + Math.random() * 0.2;
  return base * { small: 0.1, medium: 0.19, large: 0.34 }[size] * jitter;
}

// The diatom's shape for collisions: a chain of circles along its main axis, fitted to the opaque pixels.
// Returned in image pixels, relative to the image's centre.
function outline(img) {
  const s = 64 / Math.max(img.width, img.height);
  const w = Math.max(1, Math.round(img.width * s)), h = Math.max(1, Math.round(img.height * s));
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const cg = c.getContext("2d", { willReadFrequently: true });
  cg.drawImage(img, 0, 0, w, h);
  const a = cg.getImageData(0, 0, w, h).data, pts = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (a[4 * (y * w + x) + 3] > 110) pts.push([x + 0.5 - w / 2, y + 0.5 - h / 2]);
  if (pts.length < 4) return [{ x: 0, y: 0, r: Math.min(img.width, img.height) / 2 }];
  // Main axis from the pixels' covariance.
  let mx = 0, my = 0;
  for (const [x, y] of pts) { mx += x; my += y; }
  mx /= pts.length; my /= pts.length;
  let sxx = 0, sxy = 0, syy = 0;
  for (const [x, y] of pts) { sxx += (x - mx) ** 2; sxy += (x - mx) * (y - my); syy += (y - my) ** 2; }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy), u = [Math.cos(th), Math.sin(th)], v = [-u[1], u[0]];
  let t0 = Infinity, t1 = -Infinity, n0 = Infinity, n1 = -Infinity;
  const proj = pts.map(([x, y]) => {
    const t = x * u[0] + y * u[1], n = x * v[0] + y * v[1];
    t0 = Math.min(t0, t); t1 = Math.max(t1, t); n0 = Math.min(n0, n); n1 = Math.max(n1, n);
    return [t, n];
  });
  const L = t1 - t0, k = Math.max(1, Math.min(9, Math.round((L / Math.max(1, n1 - n0)) * 1.3)));
  const circles = [];
  for (let i = 0; i < k; i++) {
    const a0 = t0 + (i * L) / k, a1 = a0 + L / k;
    let lo = Infinity, hi = -Infinity;
    for (const [t, n] of proj) if (t >= a0 && t <= a1) { lo = Math.min(lo, n); hi = Math.max(hi, n); }
    if (lo > hi) continue;
    // Wide enough to close the chain, but never past the diatom's ends (round ones get a single circle).
    const tc = (a0 + a1) / 2, nc = (lo + hi) / 2, r = Math.min(Math.max((hi - lo) / 2, L / k / 2 * 0.8), tc - t0, t1 - tc);
    circles.push({ x: (u[0] * tc + v[0] * nc) / s, y: (u[1] * tc + v[1] * nc) / s, r: r / s });
  }
  return circles;
}

// The next diatom of a size as {img, mask, glow}: mask is opaque on the diatom (for collisions); glow says the image is
// darkfield, drawn in screen blend, rather than a cut-out drawn with a soft halo.
async function lift(size) {
  if (LOOK === "darkfield") return { ...(await liftDark(nextFile(size))), glow: true };
  const img = await cutOut(nextFile(size));
  return { img, mask: img, glow: false };
}

// Load a new diatom of this size and float it in from the left or right edge.
async function spawn(size) {
  let img, mask, glow;
  try { ({ img, mask, glow } = await lift(size)); } catch (e) { return say(`couldn't load a diatom: ${e.message}`, true); }
  const len = targetLength(size), scale = len / Math.max(img.width, img.height);
  const w = img.width * scale, h = img.height * scale, R = Math.hypot(w, h) / 2;
  const circles = outline(mask).map((c) => ({ x: c.x * scale, y: c.y * scale, r: c.r * scale }));
  const fromLeft = Math.random() < 0.5, x = fromLeft ? -R : W + R;
  // Enter at the height with the most room among a few tries.
  let y = H / 2, room = -Infinity;
  for (let i = 0; i < 10; i++) {
    const cy = H * (0.1 + 0.8 * Math.random());
    const gap = Math.min(Infinity, ...floaters.map((f) => Math.hypot(f.x - x, f.y - cy) - f.R));
    if (gap > room) { room = gap; y = cy; }
  }
  const cruise = (11 + Math.random() * 12) * { small: 1.3, medium: 1, large: 0.75 }[size];
  const heading = (fromLeft ? 0 : Math.PI) + (Math.random() - 0.5) * 0.6;
  const spin = (Math.random() - 0.5) * 0.12, m = w * h;
  floaters.push({
    img, glow, w, h, R, circles, wc: [], x, y, cruise, spin, av: spin, rot: Math.random() * Math.PI * 2,
    vx: Math.cos(heading) * cruise, vy: Math.sin(heading) * cruise, m, I: (m * (w * w + h * h)) / 12,
    born: performance.now(), entered: false, dying: null,
  });
  const alive = floaters.filter((f) => !f.dying);
  if (alive.length > MAX_DIATOMS) alive[0].dying = performance.now();
}

// Move one diatom by dt seconds. Its speed and spin relax back toward a gentle drift after a knock.
function move(f, dt) {
  const speed = Math.hypot(f.vx, f.vy) || 1, relax = 1 - Math.exp(-dt * 0.25);
  const k = (speed + (f.cruise - speed) * relax) / speed;
  f.vx *= k; f.vy *= k;
  f.av += (f.spin - f.av) * relax;
  f.av = Math.max(-1.2, Math.min(1.2, f.av));
  f.x += f.vx * dt; f.y += f.vy * dt; f.rot += f.av * dt;
}

// The collision circles in screen space.
function place(f) {
  const c = Math.cos(f.rot), s = Math.sin(f.rot);
  f.wc = f.circles.map((k) => ({ x: f.x + k.x * c - k.y * s, y: f.y + k.x * s + k.y * c, r: k.r }));
}

// Push two touching diatoms apart and exchange momentum and spin at the deepest point of contact.
function collide(a, b) {
  if (Math.hypot(b.x - a.x, b.y - a.y) > a.R + b.R) return;
  let pen = 0, nx = 0, ny = 0, px = 0, py = 0;
  for (const ca of a.wc) for (const cb of b.wc) {
    const dx = cb.x - ca.x, dy = cb.y - ca.y, d = Math.hypot(dx, dy), p = ca.r + cb.r - d;
    if (p > pen) {
      pen = p;
      [nx, ny] = d > 1e-6 ? [dx / d, dy / d] : [1, 0];
      px = ca.x + nx * (ca.r - p / 2); py = ca.y + ny * (ca.r - p / 2);
    }
  }
  if (pen <= 0) return;
  const ia = 1 / a.m, ib = 1 / b.m, push = (pen * 0.6) / (ia + ib);
  a.x -= nx * push * ia; a.y -= ny * push * ia;
  b.x += nx * push * ib; b.y += ny * push * ib;
  const rax = px - a.x, ray = py - a.y, rbx = px - b.x, rby = py - b.y;
  const rel = (b.vx - b.av * rby - (a.vx - a.av * ray)) * nx + (b.vy + b.av * rbx - (a.vy + a.av * rax)) * ny;
  if (rel > 0) return; // already separating
  const ran = rax * ny - ray * nx, rbn = rbx * ny - rby * nx;
  const j = (-(1 + 0.55) * rel) / (ia + ib + (ran * ran) / a.I + (rbn * rbn) / b.I);
  a.vx -= j * nx * ia; a.vy -= j * ny * ia; a.av -= (ran * j) / a.I;
  b.vx += j * nx * ib; b.vy += j * ny * ib; b.av += (rbn * j) / b.I;
}

let last = performance.now();
function frame(now) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  g.setTransform(DPR, 0, 0, DPR, 0, 0);
  g.fillStyle = BACKGROUND; // painted, not cleared: screen blend needs something to blend with
  g.fillRect(0, 0, W, H);

  for (const f of floaters) { move(f, dt); place(f); }
  for (let i = 0; i < floaters.length; i++) for (let j = i + 1; j < floaters.length; j++)
    if (!floaters[i].dying && !floaters[j].dying) collide(floaters[i], floaters[j]);

  // Retire diatoms that have faded out or drifted off screen.
  for (let i = floaters.length - 1; i >= 0; i--) {
    const f = floaters[i];
    const visible = f.x + f.R > 0 && f.x - f.R < W && f.y + f.R > 0 && f.y - f.R < H;
    if (!f.entered && f.x > 0 && f.x < W && f.y > 0 && f.y < H) f.entered = true;
    if ((f.dying && now - f.dying > 2000) || (!visible && (f.entered || now - f.born > 20000))) floaters.splice(i, 1);
  }

  for (const f of floaters) {
    const fade = f.dying ? Math.max(0, 1 - (now - f.dying) / 2000) : 1;
    g.save();
    g.globalAlpha = 0.92 * fade;
    g.translate(f.x, f.y); g.rotate(f.rot);
    if (f.glow) { // darkfield: light adds up
      g.globalCompositeOperation = "screen";
      g.drawImage(f.img, -f.w / 2, -f.h / 2, f.w, f.h);
    } else {
      g.shadowColor = "rgba(200, 215, 255, 0.35)"; g.shadowBlur = 18;
      g.drawImage(f.img, -f.w / 2, -f.h / 2, f.w, f.h);
    }
    g.restore();
  }

  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------------------------------------------------------
// The words on the page.
// ---------------------------------------------------------------------------------------------------------------
function say(text, error = false) {
  $("hint").textContent = text;
  $("hint").classList.toggle("error", error);
}

// Briefly show what was heard above the word.
function showCaption(size) {
  const L = LANGS[lang];
  $("caption").textContent = `${L.word} · ${L.sizes[size]}`;
  $("caption").classList.add("show");
  clearTimeout(captionTimer);
  captionTimer = setTimeout(() => $("caption").classList.remove("show"), 1800);
}

// Brighten the word's glow for a moment.
function flare() {
  document.documentElement.style.setProperty("--glow", "1");
  setTimeout(() => document.documentElement.style.setProperty("--glow", listening ? "0.55" : "0.35"), 500);
}

function makeDiatom(size) {
  showCaption(size);
  flare();
  spawn(size);
}

// ---------------------------------------------------------------------------------------------------------------
// Listening: which detector fired decides the size.
// ---------------------------------------------------------------------------------------------------------------
// One 80 ms step of detector results at audio time t (seconds).
function onStep(t, results) {
  results.forEach((r, i) => {
    if (!r.fired) return;
    const role = roles[i];
    if (role === "small" || role === "medium" || role === "large") {
      pendingAt = null;
      lastSizedAt = t;
      makeDiatom(role);
    } else if (role === "plain" && t - lastSizedAt > SIZE_HOLD && pendingAt === null) {
      pendingAt = t; // wait a moment: a size may follow
      flare();
    }
  });
  if (pendingAt !== null && t - pendingAt >= SIZE_WINDOW) {
    pendingAt = null;
    makeDiatom("medium");
  }
}

// Start the language's worker with its diatom detectors; resolves once they're loaded.
function loadWorker() {
  if (worker) worker.terminate();
  worker = new Worker(`${DEMO}worker.js`);
  return new Promise((resolve, reject) => {
    worker.onerror = (e) => reject(new Error(e.message || "the listener failed to start"));
    worker.onmessage = (ev) => {
      const m = ev.data;
      if (m.type === "progress") say(`listening needs a model: ${(m.loaded / 1e6).toFixed(0)} of ${(m.total / 1e6).toFixed(0)} MB`);
      else if (m.type === "ready") { roles = m.phrases.map((p) => p.role); resolve(); }
      else if (m.type === "step" && listening) onStep(m.t, m.results);
      else if (m.type === "error") reject(new Error(m.message));
    };
    worker.postMessage({ type: "load", base: `models/${lang}/`, set: "diatom" });
  });
}

// True if this language has its diatom detectors yet.
async function hasDetectors() {
  try {
    const manifest = await (await fetch(`${DEMO}models/${lang}/manifest.json`, { cache: "no-cache" })).json();
    return Boolean(manifest.sets && manifest.sets.diatom && manifest.sets.diatom.length);
  } catch (e) {
    return false;
  }
}

// The microphone as 16 kHz pieces posted to the worker (the demo's capture worklet).
async function openMic() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  let ctx, source;
  try {
    ctx = new AudioContext({ sampleRate: 16000 });
    source = ctx.createMediaStreamSource(stream);
  } catch (e) {
    if (ctx) ctx.close();
    ctx = new AudioContext();
    source = ctx.createMediaStreamSource(stream);
  }
  await ctx.audioWorklet.addModule(`${DEMO}capture.js`);
  const node = new AudioWorkletNode(ctx, "capture");
  node.port.onmessage = (ev) => {
    $("level").style.width = `${Math.min(100, Math.sqrt(ev.data.peak) * 100).toFixed(0)}%`;
    if (listening && worker) worker.postMessage({ type: "audio", samples: ev.data.samples }, [ev.data.samples.buffer]);
  };
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(node).connect(mute).connect(ctx.destination);
  await ctx.resume();
  return { ctx, stream };
}

function closeMic() {
  if (!audio) return;
  audio.stream.getTracks().forEach((t) => t.stop());
  audio.ctx.close();
  audio = null;
  $("level").style.width = "0";
}

function setListening(on) {
  listening = on;
  pendingAt = null;
  document.body.classList.toggle("listening", on);
  document.documentElement.style.setProperty("--glow", on ? "0.55" : "0.35");
  $("word").setAttribute("aria-label", on ? "Stop listening" : "Start listening");
}

async function start() {
  if (!(await hasDetectors())) return say(`not listening for “${LANGS[lang].word}” yet`, true);
  try {
    say("loading…");
    await loadWorker();
    say("allow the microphone");
    audio = await openMic();
    worker.postMessage({ type: "reset" });
    setListening(true);
    say(`say “${LANGS[lang].word}”`);
  } catch (e) {
    stop();
    const denied = e && (e.name === "NotAllowedError" || e.name === "SecurityError");
    say(denied ? "the microphone is blocked for this page" : `couldn't start: ${e.message}`, true);
  }
}

function stop() {
  setListening(false);
  closeMic();
  if (worker) { worker.terminate(); worker = null; }
}

function switchLanguage(next) {
  if (next === lang) return;
  const was = listening;
  stop();
  lang = next;
  document.querySelectorAll("nav.langs button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.lang === lang)));
  $("word").textContent = LANGS[lang].word;
  document.documentElement.lang = lang === "zh" ? "zh-Hans" : lang;
  if (was) start(); else say("touch the word, then say it");
}

$("word").addEventListener("click", () => {
  if (listening) { stop(); say("touch the word, then say it"); } else start();
});
document.querySelectorAll("nav.langs button").forEach((b) => b.addEventListener("click", () => switchLanguage(b.dataset.lang)));
// Keys for trying the page without a microphone: s, m, l for a diatom.
addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const size = { s: "small", m: "medium", l: "large" }[e.key];
  if (size) makeDiatom(size);
});
addEventListener("resize", resize);
resize();
requestAnimationFrame(frame);
