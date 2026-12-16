// capture.js: an AudioWorklet that turns the microphone into 16 kHz mono float audio and posts it to the page in
// 80 ms pieces (1280 samples), with the piece's peak level. If the audio context doesn't run at 16 kHz, it resamples
// with a windowed-sinc low-pass so nothing above 8 kHz folds back into the speech band.
const OUT_RATE = 16000;
const PIECE = 1280;
const PHASES = 256; // fractional positions tabulated for the resampler

// Blackman-windowed sinc at offset u (input samples), cutoff fc (cycles per input sample), half-width half.
function kernel(u, fc, half) {
  if (Math.abs(u) >= half) return 0;
  const x = Math.PI * fc * u * 2, s = u === 0 ? 1 : Math.sin(x) / x;
  const w = 0.42 + 0.5 * Math.cos(Math.PI * u / half) + 0.08 * Math.cos(2 * Math.PI * u / half);
  return 2 * fc * s * w;
}

class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / OUT_RATE; // input samples per output sample
    this.piece = new Float32Array(PIECE);
    this.n = 0;
    this.peak = 0;
    if (this.step !== 1) {
      this.fc = 0.47 / this.step; // just under 8 kHz
      this.half = Math.ceil(10 * this.step);
      this.hist = new Float32Array(0);
      this.t = this.half; // next output position, in hist's samples
      const taps = 2 * this.half;
      this.table = new Float32Array(PHASES * taps); // row p: weights of samples c-half+1 .. c+half at frac p/PHASES
      for (let p = 0; p < PHASES; p++)
        for (let j = 0; j < taps; j++) this.table[p * taps + j] = kernel(p / PHASES + this.half - 1 - j, this.fc, this.half);
    }
  }

  emit(v) {
    this.piece[this.n++] = v;
    const a = Math.abs(v);
    if (a > this.peak) this.peak = a;
    if (this.n === PIECE) {
      this.port.postMessage({ samples: this.piece, peak: this.peak }, [this.piece.buffer]);
      this.piece = new Float32Array(PIECE);
      this.n = 0;
      this.peak = 0;
    }
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    if (this.step === 1) {
      for (let i = 0; i < ch.length; i++) this.emit(ch[i]);
      return true;
    }
    const h = new Float32Array(this.hist.length + ch.length);
    h.set(this.hist);
    h.set(ch, this.hist.length);
    while (this.t + this.half < h.length) {
      const c = Math.floor(this.t), taps = 2 * this.half;
      const row = Math.min(PHASES - 1, Math.round((this.t - c) * PHASES)) * taps, k0 = c - this.half + 1;
      let y = 0;
      for (let j = 0; j < taps; j++) y += h[k0 + j] * this.table[row + j];
      this.emit(y);
      this.t += this.step;
    }
    const drop = Math.floor(this.t) - this.half;
    this.hist = drop > 0 ? h.slice(drop) : h;
    if (drop > 0) this.t -= drop;
    return true;
  }
}

registerProcessor("capture", Capture);
