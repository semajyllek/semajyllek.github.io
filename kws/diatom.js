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
// Now and then a fine crack, routed by an A* search, runs between two of them.
// ---------------------------------------------------------------------------------------------------------------
const sky = $("sky"), g = sky.getContext("2d");
const floaters = [];
const bolts = [];
const unused = { small: [], medium: [], large: [] };
let W = 0, H = 0, DPR = 1;
let nextStrike = performance.now() + 6000;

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
    born: performance.now(), entered: false, dying: null, flash: 0,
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
  f.flash *= Math.exp(-dt * 2.5);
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

// ---------------------------------------------------------------------------------------------------------------
// Cracks: now and then a fine electrical crack runs from one diatom to another. Its route is an A* search over a
// grid of random costs, kept to open water (other diatoms are in the way). Near each end it splinters: short forks
// leave the crack and run on into the diatom beside the main point of contact.
// ---------------------------------------------------------------------------------------------------------------
const CELL = 5;          // grid cell, CSS px
const GREED = 1.6;       // heuristic weight: higher runs straighter
const SPLINTER = 40;     // px: how far back from each end the crack starts to fork
const RUN = 0.8, HOLD = 0.4, FADE = 1.1; // seconds: crack running across, staying, fading

const onScreen = (f) => f.entered && !f.dying && f.x > 0 && f.x < W && f.y > 0 && f.y < H;

// The point just outside f's outline, facing p.
function facing(f, p) {
  let best = f.wc[0], bd = Infinity;
  for (const c of f.wc) { const d = Math.hypot(p.x - c.x, p.y - c.y) - c.r; if (d < bd) { bd = d; best = c; } }
  const dx = p.x - best.x, dy = p.y - best.y, l = Math.hypot(dx, dy) || 1;
  return { x: best.x + (dx / l) * (best.r + 2), y: best.y + (dy / l) * (best.r + 2) };
}

// A tiny binary min-heap of [priority, node].
function heap() {
  const k = [], v = [];
  return {
    size: () => k.length,
    push(p, n) {
      let i = k.length; k.push(p); v.push(n);
      while (i > 0) { const q = (i - 1) >> 1; if (k[q] <= p) break; k[i] = k[q]; v[i] = v[q]; i = q; }
      k[i] = p; v[i] = n;
    },
    pop() {
      const top = v[0], lk = k.pop(), lv = v.pop();
      if (k.length) {
        let i = 0;
        for (;;) {
          let c = 2 * i + 1;
          if (c >= k.length) break;
          if (c + 1 < k.length && k[c + 1] < k[c]) c++;
          if (k[c] >= lk) break;
          k[i] = k[c]; v[i] = v[c]; i = c;
        }
        k[i] = lk; v[i] = lv;
      }
      return top;
    },
  };
}

// Best-first search on the grid from s. With a goal t it is A* and stops there; without one it is a plain
// cheapest-first spread that stops after `limit` cells. Returns the parents and the order cells were settled.
function search(cost, gw, gh, s, t, limit, greed) {
  const n = gw * gh, gs = new Float32Array(n).fill(Infinity), parent = new Int32Array(n).fill(-1), closed = new Uint8Array(n);
  const tx = t % gw, ty = (t / gw) | 0;
  const h = t < 0 ? () => 0 : (i) => { const dx = Math.abs((i % gw) - tx), dy = Math.abs(((i / gw) | 0) - ty); return greed * (Math.max(dx, dy) + 0.414 * Math.min(dx, dy)); };
  const order = [], open = heap();
  gs[s] = 0; open.push(h(s), s);
  while (open.size() && order.length < limit) {
    const i = open.pop();
    if (closed[i]) continue;
    closed[i] = 1; order.push(i);
    if (i === t) break;
    const x = i % gw, y = (i / gw) | 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const X = x + dx, Y = y + dy;
      if (X < 0 || Y < 0 || X >= gw || Y >= gh) continue;
      const j = Y * gw + X;
      if (closed[j] || cost[j] === Infinity) continue;
      const ng = gs[i] + (dx && dy ? 1.414 : 1) * (cost[i] + cost[j]) / 2;
      if (ng < gs[j]) { gs[j] = ng; parent[j] = i; open.push(ng + h(j), j); }
    }
  }
  return { parent, order, closed };
}

function strike(a, b) {
  const gw = Math.ceil(W / CELL), gh = Math.ceil(H / CELL), n = gw * gh;
  const cost = new Float32Array(n);
  for (let i = 0; i < n; i++) { const r = Math.random(); cost[i] = 1 + 6 * r * r * r; }
  for (const f of floaters) {
    if (f.dying) continue;
    for (const c of f.wc) {
      const x0 = Math.max(0, Math.floor((c.x - c.r) / CELL)), x1 = Math.min(gw - 1, Math.floor((c.x + c.r) / CELL));
      const y0 = Math.max(0, Math.floor((c.y - c.r) / CELL)), y1 = Math.min(gh - 1, Math.floor((c.y + c.r) / CELL));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++)
        if (Math.hypot((x + 0.5) * CELL - c.x, (y + 0.5) * CELL - c.y) < c.r) cost[y * gw + x] = Infinity;
    }
  }
  const cell = (p) => Math.min(gh - 1, Math.max(0, Math.floor(p.y / CELL))) * gw + Math.min(gw - 1, Math.max(0, Math.floor(p.x / CELL)));
  const s = cell(facing(a, b)), t = cell(facing(b, a));
  if (s === t) return false;
  cost[s] = cost[t] = 1;

  const main = search(cost, gw, gh, s, t, 12000, GREED);
  if (!main.closed[t]) return false;
  const route = [];
  for (let i = t; i >= 0; i = main.parent[i]) route.push(i);
  route.reverse();

  // Points jittered off the grid so the crack never looks stepped.
  const pos = new Map();
  const at = (i) => {
    if (!pos.has(i)) pos.set(i, [((i % gw) + 0.5 + (Math.random() - 0.5) * 0.8) * CELL, (((i / gw) | 0) + 0.5 + (Math.random() - 0.5) * 0.8) * CELL]);
    return pos.get(i);
  };
  const path = route.map(at);

  // Splinters: near each end the crack forks, and the forks run on into the diatom beside the main contact.
  const N = route.length - 1;
  const splinters = (end, f) => {
    const back = end === 0 ? 1 : -1, c = path[end];
    const prev = path[Math.max(0, Math.min(N, end + back * 4))];
    const dl = Math.hypot(c[0] - prev[0], c[1] - prev[1]) || 1, d = [(c[0] - prev[0]) / dl, (c[1] - prev[1]) / dl], nrm = [-d[1], d[0]];
    const near = [];
    for (let k = end + back * 2; k >= 0 && k <= N && Math.hypot(path[k][0] - c[0], path[k][1] - c[1]) < SPLINTER; k += back) near.push(k);
    const out = [];
    const fork = (fromCell, fromIdx, along, spread, depth) => {
      const p = facing(f, { x: c[0] + nrm[0] * spread + d[0] * 8, y: c[1] + nrm[1] * spread + d[1] * 8 });
      const goal = cell(p);
      if (goal === fromCell) return;
      const keep = cost[goal]; cost[goal] = 1;
      const r = search(cost, gw, gh, fromCell, goal, 600, 2.2);
      cost[goal] = keep;
      if (!r.closed[goal]) return;
      const cells = [];
      for (let i = goal; i >= 0 && i !== fromCell; i = r.parent[i]) cells.push(i);
      cells.push(fromCell);
      cells.reverse();
      if (cells.length < 3) return;
      out.push({ k: fromIdx, along, depth, pts: cells.map(at) });
      // Sometimes a splinter splits again partway along.
      if (depth === 0 && Math.random() < 0.55) {
        const m = Math.floor(cells.length * (0.3 + Math.random() * 0.4));
        fork(cells[m], fromIdx, along + m, spread + (Math.random() - 0.5) * 22, 1);
      }
    };
    const count = Math.min(near.length, 3 + Math.floor(Math.random() * 3));
    for (let j = 0; j < count; j++) {
      const k = near[Math.floor(Math.random() * near.length)];
      const far = Math.hypot(path[k][0] - c[0], path[k][1] - c[1]);
      fork(route[k], k, 0, (Math.random() < 0.5 ? -1 : 1) * (6 + Math.random() * (10 + 0.8 * far)), 0);
    }
    return out;
  };
  bolts.push({
    born: performance.now(), path, a, b, from: splinters(0, a), to: splinters(N, b),
    a0: [a.x, a.y], b0: [b.x, b.y],
  });
  return true;
}

// Start a crack between two diatoms on screen that are neither touching nor too far apart.
function tryStrike() {
  const live = floaters.filter(onScreen);
  const pairs = [];
  for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) {
    const d = Math.hypot(live[i].x - live[j].x, live[i].y - live[j].y) - live[i].R - live[j].R;
    if (d > 20 && d < Math.min(W, H) * 0.35) pairs.push([live[i], live[j]]);
  }
  for (let k = 0; k < 3 && pairs.length; k++) {
    const [a, b] = pairs.splice(Math.floor(Math.random() * pairs.length), 1)[0];
    if (Math.random() < 0.5 ? strike(a, b) : strike(b, a)) return true;
  }
  return false;
}

// Draw one crack; false once it has faded or lost a diatom. Its ends travel with the diatoms they join.
function drawBolt(bolt, now) {
  const { a, b } = bolt;
  if (!floaters.includes(a) || !floaters.includes(b) || a.dying || b.dying) return false;
  const t = (now - bolt.born) / 1000;
  const da = [a.x - bolt.a0[0], a.y - bolt.a0[1]], db = [b.x - bolt.b0[0], b.y - bolt.b0[1]];
  const N = bolt.path.length - 1 || 1;
  const shift = (p, u) => [p[0] + da[0] * (1 - u) + db[0] * u, p[1] + da[1] * (1 - u) + db[1] * u];
  const alpha = t < RUN + HOLD ? 1 : Math.max(0, 1 - (t - RUN - HOLD) / FADE);
  const run = Math.min(1, t / RUN), ran = 1 - Math.pow(1 - run, 2); // eases out as it arrives

  g.save();
  g.lineCap = "round"; g.lineJoin = "round";
  g.globalCompositeOperation = "lighter"; // light adds up on the dark water
  const hum = alpha * (0.85 + 0.15 * Math.sin(t * 6.5) * Math.sin(t * 2.3 + 1)); // a faint, uneven shimmer
  // The crack, running from a to b.
  const upto = ran * N;
  const trace = () => {
    g.beginPath();
    for (let i = 0; i <= upto; i++) { const p = shift(bolt.path[i], i / N); i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]); }
  };
  // Soft halo, then a tighter glow, then the bright hairline.
  g.shadowColor = `rgba(140, 175, 255, ${0.7 * hum})`; g.shadowBlur = 16;
  trace(); g.strokeStyle = `rgba(120, 155, 255, ${0.08 * hum})`; g.lineWidth = 7; g.stroke();
  g.shadowBlur = 6;
  trace(); g.strokeStyle = `rgba(170, 195, 255, ${0.22 * hum})`; g.lineWidth = 2.2; g.stroke();
  g.shadowBlur = 0;
  trace(); g.strokeStyle = `rgba(240, 245, 255, ${0.9 * alpha})`; g.lineWidth = 0.7; g.stroke();
  // Splinters grow toward their diatom once the crack has passed the point where they fork off.
  const passed = (k) => RUN * (1 - Math.sqrt(Math.max(0, 1 - k / N))); // when the crack's head reaches index k
  const splinter = (sp) => {
    const start = passed(sp.k) + sp.along * 0.012, u = sp.k / N;
    const grow = Math.min(1, Math.max(0, (t - start) / 0.35));
    if (!grow) return;
    const upto = grow * (sp.pts.length - 1);
    g.beginPath();
    for (let i = 0; i <= upto; i++) { const p = shift(sp.pts[i], u); i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]); }
    g.shadowColor = `rgba(140, 175, 255, ${0.6 * hum})`; g.shadowBlur = 8;
    g.strokeStyle = `rgba(160, 190, 255, ${(sp.depth ? 0.12 : 0.18) * hum})`; g.lineWidth = 2; g.stroke();
    g.shadowBlur = 0;
    g.strokeStyle = `rgba(232, 238, 255, ${(sp.depth ? 0.5 : 0.7) * alpha})`; g.lineWidth = sp.depth ? 0.4 : 0.55; g.stroke();
  };
  bolt.from.forEach(splinter);
  bolt.to.forEach(splinter);
  g.restore();
  return t < RUN + HOLD + FADE;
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
    if (f.glow) { // darkfield: light adds up; a strike lights the diatom itself up for a moment
      g.globalCompositeOperation = "screen";
      g.drawImage(f.img, -f.w / 2, -f.h / 2, f.w, f.h);
      if (f.flash > 0.02) {
        g.globalCompositeOperation = "lighter";
        g.globalAlpha = 0.9 * fade * f.flash;
        g.drawImage(f.img, -f.w / 2, -f.h / 2, f.w, f.h);
      }
    } else {
      g.shadowColor = `rgba(200, 215, 255, ${0.35 + 0.6 * f.flash})`; g.shadowBlur = 18 + 40 * f.flash;
      g.drawImage(f.img, -f.w / 2, -f.h / 2, f.w, f.h);
    }
    g.restore();
  }

  if (now > nextStrike) nextStrike = now + (tryStrike() ? 6000 + Math.random() * 8000 : 1000);
  for (let i = bolts.length - 1; i >= 0; i--) if (!drawBolt(bolts[i], now)) bolts.splice(i, 1);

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
// Keys for trying the page without a microphone: s, m, l for a diatom, z for a crack.
addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const size = { s: "small", m: "medium", l: "large" }[e.key];
  if (size) makeDiatom(size);
  if (e.key === "z") tryStrike();
});
addEventListener("resize", resize);
resize();
requestAnimationFrame(frame);
