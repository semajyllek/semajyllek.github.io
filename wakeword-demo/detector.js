// detector.js: the wake-word detector after the encoder, a port of c/kwspot.c. Per 80 ms chunk the encoder gives
// 4 hidden frames (D x 4) and 4 frames of phone log posteriors (4 x V); this file turns them into one probability
// per phrase and a "fired" flag. Works in a page or a worker (it only defines globals).

const KWD_INT8_HEAD = 0x100;
const REFRACTORY_STEPS = 18; // 1.5 s
const GATE_BACK = 12;
const GATE_FWD = 3;
const SCORE_TEMP = 10.0;
const LN_EPS = 1e-5;
const HIDDEN_FRAMES = 4;

// IEEE half -> number.
function halfToFloat(u) {
  const s = u & 0x8000 ? -1 : 1, e = (u >> 10) & 0x1f, m = u & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

// erf to about 1e-7 (Numerical Recipes' erfc), for the exact GELU.
function erf(x) {
  const z = Math.abs(x), t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 +
    t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 +
    t * 0.17087277)))))))));
  return x >= 0 ? 1 - r : r - 1;
}

const gelu = (x) => 0.5 * x * (1 + erf(x * Math.SQRT1_2));

// Little-endian reader over a .kwd file.
class Reader {
  constructor(buf) { this.v = new DataView(buf); this.p = 0; this.bytes = new Uint8Array(buf); }
  u32() { const x = this.v.getUint32(this.p, true); this.p += 4; return x; }
  i32() { const x = this.v.getInt32(this.p, true); this.p += 4; return x; }
  f64() { const x = this.v.getFloat64(this.p, true); this.p += 8; return x; }
  f32() { const x = this.v.getFloat32(this.p, true); this.p += 4; return x; }
  raw(n) { const b = this.bytes.subarray(this.p, this.p + n); this.p += n; return b; }
  halves(n) {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = halfToFloat(this.v.getUint16(this.p + 2 * i, true));
    this.p += 2 * n;
    return out;
  }
  // rows x cols int8 weights, then rows float32 scales.
  q8(rows, cols) {
    const n = rows * cols, out = new Float32Array(n), q = new Int8Array(this.bytes.buffer, this.p, n);
    for (let i = 0; i < rows; i++) {
      const scale = this.v.getFloat32(this.p + n + 4 * i, true);
      for (let j = 0; j < cols; j++) out[i * cols + j] = Math.fround(q[i * cols + j] * scale);
    }
    this.p += n + 4 * rows;
    return out;
  }
  f64s(n) { const out = new Float64Array(n); for (let i = 0; i < n; i++) out[i] = this.f64(); return out; }
  i32s(n) { const out = new Int32Array(n); for (let i = 0; i < n; i++) out[i] = this.i32(); return out; }
}

// The sound-alike veto: a segment-chain decoder over phone frames.
class Veto {
  constructor(r) {
    this.tauS = r.f64(); this.tauHi = r.f64(); this.alpha = r.f64(); this.blankBias = r.f64();
    const V = r.u32(); this.logPrior = r.f64s(V);
    const R = r.u32(), rows = r.i32s(R * 5);
    const N = r.u32(); this.last = r.i32s(N); this.bonus = r.f64s(N);
    this.V = V; this.R = R; this.N = N; this.W = 0;
    this.phone = new Int32Array(R); this.dmin = new Int32Array(R); this.dmax = new Int32Array(R);
    this.cap = new Int32Array(R); this.prev = new Int32Array(R);
    for (let i = 0; i < R; i++) {
      this.phone[i] = rows[5 * i]; this.dmin[i] = rows[5 * i + 1]; this.dmax[i] = rows[5 * i + 2];
      this.cap[i] = rows[5 * i + 3]; this.prev[i] = rows[5 * i + 4];
      if (this.dmax[i] > this.W) this.W = this.dmax[i];
    }
    const n = this.W + 1;
    this.E = new Float64Array(this.W * V); this.D = new Float64Array(R * n); this.Dn = new Float64Array(R);
    this.pk = new Float64Array(n); this.pb = new Float64Array(n); this.e = new Float64Array(V);
    this.pHist = new Float32Array(GATE_FWD + 1); this.sHist = new Float64Array(GATE_BACK + GATE_FWD + 1);
    this.reset();
  }

  reset() { this.E.fill(0); this.D.fill(-Infinity); this.seen = 1; this.nHist = 0; }

  // One frame of phone log posteriors (lp[off .. off + V)) -> the best log-ratio of the phrase ending at it.
  push(lp, off) {
    const V = this.V, W = this.W, n = W + 1, E = this.E, D = this.D, e = this.e, pk = this.pk, pb = this.pb;
    let mx = -Infinity;
    for (let c = 0; c < V; c++) {
      e[c] = lp[off + c] - this.alpha * this.logPrior[c] + (c === 0 ? this.blankBias : 0);
      if (e[c] > mx) mx = e[c];
    }
    if (W > 1) E.copyWithin(0, V, W * V);
    for (let c = 0; c < V; c++) E[(W - 1) * V + c] = e[c] - mx;
    if (this.seen < n) this.seen++;
    pb[0] = 0;
    for (let x = 0; x < W; x++) pb[x + 1] = pb[x] + E[x * V];
    for (let r = 0; r < this.R; r++) {
      const k = this.phone[r], dmin = this.dmin[r], dmax = this.dmax[r], prev = this.prev[r], cap = this.cap[r];
      pk[0] = 0;
      for (let x = 0; x < W; x++) pk[x + 1] = pk[x] + E[x * V + k];
      let run = -Infinity, best = -Infinity;
      for (let a = W; a >= 0; a--) {
        const lag = W - a;
        if (a < W && lag >= dmin && lag <= dmax && a >= n - this.seen) {
          const dp = prev < 0 ? 0 : D[prev * n + a + 1];
          const s = dp - pk[a] + pb[W] + run;
          if (s > best) best = s;
        }
        const g = pk[a] - pb[a];
        if (!(a === W && cap)) run = g > run ? g : run;
        if (lag >= dmax) break;
      }
      this.Dn[r] = best;
    }
    for (let r = 0; r < this.R; r++) {
      D.copyWithin(r * n, r * n + 1, r * n + 1 + W);
      D[r * n + W] = this.Dn[r];
    }
    let out = -Infinity;
    for (let i = 0; i < this.N; i++) {
      const s = this.Dn[this.last[i]] + this.bonus[i];
      if (s > out) out = s;
    }
    return out;
  }
}

function confidence(lr) {
  lr = Math.max(-700, Math.min(700, lr));
  return 1 / (1 + Math.exp(-lr / SCORE_TEMP));
}

// One .kwd detector file -> {phrase, threshold, frames, dim, hidden, w, veto}.
function parseKwd(buf) {
  const r = new Reader(buf);
  const magic = String.fromCharCode(...r.raw(4));
  let version = r.u32();
  const layout = version & 0xff;
  if (magic !== "KWD1" || layout < 1 || layout > 2) throw new Error("not a supported .kwd detector file");
  const q8 = (version & KWD_INT8_HEAD) !== 0;
  const frames = r.u32(), dim = r.u32(), hidden = r.u32(), threshold = r.f64();
  const sha = new TextDecoder().decode(r.raw(64));
  const phrase = new TextDecoder().decode(r.raw(r.u32()));
  const calibLen = r.u32();
  r.p += calibLen; // calibration record: informational
  const fd = frames * dim, w = {};
  w.lnW = r.halves(fd); w.lnB = r.halves(fd);
  w.w1 = q8 ? r.q8(hidden, fd) : r.halves(hidden * fd); w.b1 = r.halves(hidden);
  w.w2 = q8 ? r.q8(hidden, hidden) : r.halves(hidden * hidden); w.b2 = r.halves(hidden);
  w.w3 = q8 ? r.q8(1, hidden) : r.halves(hidden); w.b3 = r.halves(1)[0];
  const veto = layout >= 2 ? new Veto(r) : null;
  return { phrase, threshold, frames, dim, hidden, sha, w, veto, lastHit: -1 };
}

// Every phrase of one language after the shared encoder.
class Spotter {
  constructor(heads) {
    this.heads = heads;
    this.dim = heads[0].dim;
    this.L = Math.max(...heads.map((h) => h.frames));
    const maxFd = Math.max(...heads.map((h) => h.frames * h.dim)), maxH = Math.max(...heads.map((h) => h.hidden));
    this.ring = new Float32Array(this.L * this.dim);
    this.x = new Float64Array(maxFd); this.h1 = new Float64Array(maxH); this.h2 = new Float64Array(maxH);
    this.reset();
  }

  reset() {
    this.ring.fill(0); this.pos = 0; this.fill = 0; this.k = -1;
    for (const h of this.heads) { h.lastHit = -1; if (h.veto) h.veto.reset(); }
  }

  // Probability of head h for the last h.frames features (oldest first).
  forward(h) {
    const F = h.frames, D = h.dim, n = F * D, x = this.x, w = h.w;
    for (let t = 0; t < F; t++) {
      const slot = (this.pos - F + t + 2 * this.L) % this.L;
      for (let d = 0; d < D; d++) x[t * D + d] = this.ring[slot * D + d];
    }
    let mean = 0, v = 0;
    for (let i = 0; i < n; i++) mean += x[i];
    mean /= n;
    for (let i = 0; i < n; i++) v += (x[i] - mean) * (x[i] - mean);
    const inv = 1 / Math.sqrt(v / n + LN_EPS);
    for (let i = 0; i < n; i++) x[i] = (x[i] - mean) * inv * w.lnW[i] + w.lnB[i];
    const H = h.hidden;
    for (let o = 0; o < H; o++) {
      let s = w.b1[o]; const row = o * n;
      for (let i = 0; i < n; i++) s += w.w1[row + i] * x[i];
      this.h1[o] = gelu(s);
    }
    for (let o = 0; o < H; o++) {
      let s = w.b2[o]; const row = o * H;
      for (let i = 0; i < H; i++) s += w.w2[row + i] * this.h1[i];
      this.h2[o] = gelu(s);
    }
    let z = w.b3;
    for (let i = 0; i < H; i++) z += w.w3[i] * this.h2[i];
    return 1 / (1 + Math.exp(-z));
  }

  // One chunk's encoder outputs -> [{phrase, probability, fired}] in load order.
  step(hidden, logp) {
    const D = this.dim, slot = this.pos * D;
    for (let d = 0; d < D; d++) {
      let s = 0;
      for (let t = 0; t < HIDDEN_FRAMES; t++) s += hidden[d * HIDDEN_FRAMES + t];
      this.ring[slot + d] = s / HIDDEN_FRAMES;
    }
    this.pos = (this.pos + 1) % this.L;
    if (this.fill < this.L) this.fill++;
    this.k++;
    return this.heads.map((h) => {
      let p = this.fill >= h.frames ? this.forward(h) : 0, k = this.k;
      const v = h.veto;
      if (v) { // decide step k - GATE_FWD
        let s = 0;
        for (let t = 0; t < HIDDEN_FRAMES; t++) {
          const c = confidence(v.push(logp, t * v.V));
          if (t === 0 || c > s) s = c;
        }
        const total = GATE_BACK + GATE_FWD + 1, nh = Math.min(v.nHist + 1, total);
        v.pHist.copyWithin(0, 1); v.pHist[GATE_FWD] = p;
        v.sHist.copyWithin(0, 1); v.sHist[total - 1] = s;
        v.nHist = nh;
        k -= GATE_FWD;
        if (k < 0) p = 0;
        else {
          let smax = -Infinity;
          for (let j = total - nh; j < total; j++) if (v.sHist[j] > smax) smax = v.sHist[j];
          const p0 = v.pHist[0];
          p = smax >= v.tauS || p0 >= v.tauHi ? p0 : 0;
        }
      }
      let fired = false;
      if (k >= 0 && p >= h.threshold) {
        fired = h.lastHit < 0 || k - h.lastHit > REFRACTORY_STEPS;
        h.lastHit = k;
      }
      return { phrase: h.phrase, probability: p, fired };
    });
  }
}
