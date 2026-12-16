// cutout.js: lifts a diatom off its white background. The near-white pixels reachable from the image's border become
// transparent (the outline is closed, so the pores inside stay), the edge is feathered, and the result is cropped.
const BG_LIGHT = 236; // a pixel whose darkest channel is at least this is paper, if the border can reach it
const EDGE_PX = 2;    // width of the feathered band along the outline

// The darkest channel of pixel i.
const lightness = (px, i) => Math.min(px[4 * i], px[4 * i + 1], px[4 * i + 2]);

// 1 for every paper pixel connected to the border, else 0.
function floodBackground(px, w, h) {
  const bg = new Uint8Array(w * h), stack = new Int32Array(w * h);
  let sp = 0;
  const push = (i) => { if (!bg[i] && lightness(px, i) >= BG_LIGHT) { bg[i] = 1; stack[sp++] = i; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (sp) {
    const i = stack[--sp], x = i % w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < w * (h - 1)) push(i + w);
  }
  return bg;
}

// Distance in pixels (1..EDGE_PX) from each diatom pixel to the background, 0 if farther or background.
function edgeBand(bg, w, h) {
  const band = new Uint8Array(w * h);
  let front = [];
  for (let i = 0; i < w * h; i++) if (bg[i]) front.push(i);
  for (let d = 1; d <= EDGE_PX; d++) {
    const next = [];
    for (const i of front) {
      const x = i % w;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j >= 0 && j < w * h && !bg[j] && !band[j]) { band[j] = d; next.push(j); }
      }
    }
    front = next;
  }
  return band;
}

// Clear the background, soften the edge by un-mixing the paper white, and return the diatom's bounding box.
function applyAlpha(px, bg, band, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let i = 0; i < w * h; i++) {
    if (bg[i]) { px[4 * i + 3] = 0; continue; }
    if (band[i]) {
      const a = Math.min(1, Math.max(0.05, (255 - lightness(px, i)) / 90));
      for (let c = 0; c < 3; c++) px[4 * i + c] = Math.max(0, Math.min(255, (px[4 * i + c] - 255 * (1 - a)) / a));
      px[4 * i + 3] = Math.round(255 * a);
    }
    const x = i % w, y = (i - x) / w;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return x1 < 0 ? { x: 0, y: 0, w, h } : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// Load url and return a canvas holding just the diatom, transparent around it.
async function cutOut(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const w = img.naturalWidth, h = img.naturalHeight;
  const work = document.createElement("canvas");
  work.width = w; work.height = h;
  const g = work.getContext("2d", { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  const data = g.getImageData(0, 0, w, h);
  const bg = floodBackground(data.data, w, h);
  const box = applyAlpha(data.data, bg, edgeBand(bg, w, h), w, h);
  g.putImageData(data, 0, 0);
  const out = document.createElement("canvas");
  out.width = box.w; out.height = box.h;
  out.getContext("2d").drawImage(work, box.x, box.y, box.w, box.h, 0, 0, box.w, box.h);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Darkfield images: the diatom glows on pure black, so it's drawn in screen blend (black adds nothing) and needs no
// cut-out. It still needs a silhouette for collisions: lit pixels, closed over small gaps, with their holes filled.
// ---------------------------------------------------------------------------------------------------------------
const LIT = 18;        // a pixel brighter than this (darkest-to-brightest channel max) is part of the diatom
const MASK_SIZE = 160; // the silhouette is found at this size, then scaled up

// One step of dilation (1 where the pixel or any 4-neighbour is 1) or erosion (1 only where all of them are).
function morph(m, w, h, dilate) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, nb = [m[i], x > 0 ? m[i - 1] : 0, x < w - 1 ? m[i + 1] : 0, y > 0 ? m[i - w] : 0, y < h - 1 ? m[i + w] : 0];
    out[i] = dilate ? (nb.some((v) => v) ? 1 : 0) : (nb.every((v) => v) ? 1 : 0);
  }
  return out;
}

// The diatom's filled silhouette in a w x h grid of lit flags: closed by 2 pixels, holes filled.
function silhouette(lit, w, h) {
  let m = morph(morph(lit, w, h, true), w, h, true);
  const outside = new Uint8Array(w * h), stack = [];
  const push = (i) => { if (!m[i] && !outside[i]) { outside[i] = 1; stack.push(i); } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (stack.length) {
    const i = stack.pop(), x = i % w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < w * (h - 1)) push(i + w);
  }
  m = outside.map((v) => 1 - v);
  return morph(morph(m, w, h, false), w, h, false);
}

// Load a darkfield image: {img: the image cropped to the diatom, mask: a same-size canvas, opaque on the diatom}.
async function liftDark(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const W = img.naturalWidth, H = img.naturalHeight, s = MASK_SIZE / Math.max(W, H);
  const w = Math.max(1, Math.round(W * s)), h = Math.max(1, Math.round(H * s));
  const small = document.createElement("canvas");
  small.width = w; small.height = h;
  const sg = small.getContext("2d", { willReadFrequently: true });
  sg.drawImage(img, 0, 0, w, h);
  const px = sg.getImageData(0, 0, w, h);
  const lit = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) lit[i] = Math.max(px.data[4 * i], px.data[4 * i + 1], px.data[4 * i + 2]) > LIT ? 1 : 0;
  const sil = silhouette(lit, w, h);
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let i = 0; i < w * h; i++) {
    px.data[4 * i] = px.data[4 * i + 1] = px.data[4 * i + 2] = 255;
    px.data[4 * i + 3] = sil[i] ? 255 : 0;
    if (!sil[i]) continue;
    const x = i % w, y = (i - x) / w;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) { x0 = 0; y0 = 0; x1 = w - 1; y1 = h - 1; }
  sg.putImageData(px, 0, 0);
  const bx = Math.max(0, Math.floor((x0 - 1) / s)), by = Math.max(0, Math.floor((y0 - 1) / s));
  const bw = Math.min(W, Math.ceil((x1 + 2) / s)) - bx, bh = Math.min(H, Math.ceil((y1 + 2) / s)) - by;
  const crop = document.createElement("canvas"), mask = document.createElement("canvas");
  crop.width = mask.width = bw; crop.height = mask.height = bh;
  crop.getContext("2d").drawImage(img, bx, by, bw, bh, 0, 0, bw, bh);
  const mg = mask.getContext("2d");
  mg.imageSmoothingEnabled = true;
  mg.drawImage(small, bx * s, by * s, bw * s, bh * s, 0, 0, bw, bh);
  return { img: crop, mask };
}
