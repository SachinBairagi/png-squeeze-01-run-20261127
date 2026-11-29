// png-squeeze: lossless PNG re-encoder.
// Reads each /input/<id>/image.png (1280x720 RGBA), rewrites it as the smallest
// valid PNG it can: colour-type reduction (palette / grey / grey+alpha / RGB / RGBA),
// adaptive per-row filtering, zlib level 9. Deterministic: fixed candidate set,
// no clock reads, no environment-dependent choices.

import { inflateSync, deflateSync, constants as zc } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const INSTANCES = 8;

// ---- CRC32 (PNG chunk checksums) ----
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  dv.setUint32(8 + data.length, crc);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---- PNG decode (bit depth 8, colour types 0/2/3/4/6) ----
interface Decoded { width: number; height: number; rgba: Uint8Array }

function bytesPerPixel(colorType: number): number {
  if (colorType === 0) return 1;
  if (colorType === 2) return 3;
  if (colorType === 3) return 1;
  if (colorType === 4) return 2;
  return 4; // 6
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterRow(
  row: Uint8Array, prev: Uint8Array | null, bpp: number, filter: number,
): Uint8Array {
  const out = new Uint8Array(row.length);
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? out[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let v = row[i];
    if (filter === 1) v = (v + a) & 0xff;
    else if (filter === 2) v = (v + b) & 0xff;
    else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
    else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
    out[i] = v;
  }
  return out;
}

function decodePng(buf: Uint8Array): Decoded {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) throw new Error('bad PNG signature');
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (off + 8 <= buf.length) {
    const dv = new DataView(buf.buffer, buf.byteOffset + off, 8);
    const len = dv.getUint32(0);
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      const d = new DataView(data.buffer, data.byteOffset, data.length);
      width = d.getUint32(0);
      height = d.getUint32(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('unsupported bit depth ' + bitDepth);
  if (interlace !== 0) throw new Error('interlaced PNG unsupported');
  const bpp = bytesPerPixel(colorType);
  const stride = width * bpp;
  const raw = inflateSync(concat(idat));
  const rgba = new Uint8Array(width * height * 4);
  let prev: Uint8Array | null = null;
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = unfilterRow(raw.subarray(p, p + stride), prev, bpp, filter);
    p += stride;
    prev = row;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colorType === 6) {
        rgba[o] = row[x * 4];
        rgba[o + 1] = row[x * 4 + 1];
        rgba[o + 2] = row[x * 4 + 2];
        rgba[o + 3] = row[x * 4 + 3];
      } else if (colorType === 2) {
        rgba[o] = row[x * 3];
        rgba[o + 1] = row[x * 3 + 1];
        rgba[o + 2] = row[x * 3 + 2];
        rgba[o + 3] = 255;
      } else if (colorType === 0) {
        rgba[o] = row[x];
        rgba[o + 1] = row[x];
        rgba[o + 2] = row[x];
        rgba[o + 3] = 255;
      } else if (colorType === 4) {
        rgba[o] = row[x * 2];
        rgba[o + 1] = row[x * 2];
        rgba[o + 2] = row[x * 2];
        rgba[o + 3] = row[x * 2 + 1];
      } else if (colorType === 3) {
        const idx = row[x];
        rgba[o] = plte![idx * 3];
        rgba[o + 1] = plte![idx * 3 + 1];
        rgba[o + 2] = plte![idx * 3 + 2];
        rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---- Filtering: per row, pick the filter with the lowest sum of |signed byte| ----
function filterRow(
  row: Uint8Array, prev: Uint8Array | null, bpp: number, filter: number, out: Uint8Array,
): void {
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = a;
    else if (filter === 2) pred = b;
    else if (filter === 3) pred = (a + b) >> 1;
    else if (filter === 4) pred = paeth(a, b, c);
    out[i] = (row[i] - pred) & 0xff;
  }
}

function filterCost(filtered: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < filtered.length; i++) {
    const v = filtered[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Build the filtered scanline stream for one colour-type representation.
// `sample` holds one row-major sample plane: bpp bytes per pixel.
// mode 0: per row, the filter with the lowest sum of |signed byte|.
// mode 1: per row, the filter with the lowest byte-entropy estimate.
// fixed >= 0: use that one filter for every row.
function buildFiltered(
  sample: Uint8Array, width: number, height: number, bpp: number, mode: number,
  fixed: number,
): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride);
  const best = new Uint8Array(stride);
  const hist = new Uint32Array(256);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const row = sample.subarray(y * stride, (y + 1) * stride);
    let bestFilter = 0;
    if (fixed >= 0) {
      bestFilter = fixed;
      filterRow(row, prev, bpp, fixed, best);
    } else {
      let bestCost = Infinity;
      for (let f = 0; f <= 4; f++) {
        filterRow(row, prev, bpp, f, trial);
        let c: number;
        if (mode === 0) {
          c = filterCost(trial);
        } else {
          hist.fill(0);
          for (let i = 0; i < trial.length; i++) hist[trial[i]]++;
          c = 0;
          for (let i = 0; i < 256; i++) {
            const n = hist[i];
            if (n > 0) c -= n * Math.log2(n);
          }
        }
        if (c < bestCost) {
          bestCost = c;
          bestFilter = f;
          best.set(trial);
        }
      }
    }
    const o = y * (stride + 1);
    out[o] = bestFilter;
    out.set(best, o + 1);
    prev = row;
  }
  return out;
}

// ---- PNG encode ----
function buildPng(
  width: number, height: number, colorType: number,
  filtered: Uint8Array, plte: Uint8Array | null, trns: Uint8Array | null,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // not interlaced
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts: Uint8Array[] = [sig, chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  // One IDAT chunk holding one zlib stream; try a fixed set of zlib strategies.
  let best: Uint8Array | null = null;
  const strategies = [zc.Z_DEFAULT_STRATEGY, zc.Z_FILTERED, zc.Z_RLE];
  for (const strategy of strategies) {
    const z = deflateSync(filtered, { level: 9, memLevel: 9, strategy });
    if (best === null || z.length < best.length) best = z;
  }
  parts.push(chunk('IDAT', best!));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return concat(parts);
}

// Try the filter variants for one colour-type representation and keep the
// smallest PNG. Variants are first ranked by one level-9 default-strategy
// deflate; the winner is then re-deflated with every strategy.
function encodeSample(
  sample: Uint8Array, width: number, height: number, bpp: number,
  colorType: number, plte: Uint8Array | null, trns: Uint8Array | null,
): Uint8Array {
  const variants: { mode: number; fixed: number }[] = [
    { mode: 0, fixed: -1 },
    { mode: 1, fixed: -1 },
    { mode: 0, fixed: 0 },
    { mode: 0, fixed: 1 },
    { mode: 0, fixed: 2 },
    { mode: 0, fixed: 3 },
    { mode: 0, fixed: 4 },
  ];
  let bestFiltered: Uint8Array | null = null;
  let bestSize = Infinity;
  for (const v of variants) {
    const filtered = buildFiltered(sample, width, height, bpp, v.mode, v.fixed);
    const z = deflateSync(filtered, { level: 9, memLevel: 9, strategy: zc.Z_DEFAULT_STRATEGY });
    if (z.length < bestSize) {
      bestSize = z.length;
      bestFiltered = filtered;
    }
  }
  return buildPng(width, height, colorType, bestFiltered!, plte, trns);
}

// ---- Per-instance encode ----
function encodeImage(img: Decoded): Uint8Array {
  const { width, height, rgba } = img;
  const n = width * height;
  let allOpaque = true;
  let allGrey = true;
  const distinct = new Map<number, number>(); // rgba key -> first-occurrence order
  const counts = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    if (!distinct.has(key)) {
      distinct.set(key, distinct.size);
      counts.set(key, 1);
    } else {
      counts.set(key, counts.get(key)! + 1);
    }
    if (distinct.size > 256 && !allOpaque && !allGrey) {
      // Still need allOpaque/allGrey for later decisions; keep scanning cheaply.
      // (Loop continues; distinct map stays capped in usefulness but we only
      // need the >256 verdict, which we already have.)
    }
  }
  const paletteable = distinct.size <= 256;

  // Candidate 1: grey, 1 byte/px, no palette overhead.
  if (allGrey && allOpaque) {
    const sample = new Uint8Array(n);
    for (let i = 0; i < n; i++) sample[i] = rgba[i * 4];
    return encodeSample(sample, width, height, 1, 0, null, null);
  }

  // Candidate 2: palette, 1 byte/px. Try two palette orders, keep smaller.
  if (paletteable) {
    const keys = [...distinct.keys()];
    const byFirst = keys.slice().sort((x, y) => distinct.get(x)! - distinct.get(y)!);
    const byFreq = keys.slice().sort((x, y) => {
      const d = counts.get(y)! - counts.get(x)!;
      return d !== 0 ? d : distinct.get(x)! - distinct.get(y)!;
    });
    let best: Uint8Array | null = null;
    for (const order of [byFirst, byFreq]) {
      const indexOf = new Map<number, number>();
      const plte = new Uint8Array(order.length * 3);
      const alphas: number[] = [];
      order.forEach((key, idx) => {
        indexOf.set(key, idx);
        plte[idx * 3] = (key >>> 24) & 0xff;
        plte[idx * 3 + 1] = (key >>> 16) & 0xff;
        plte[idx * 3 + 2] = (key >>> 8) & 0xff;
        alphas.push(key & 0xff);
      });
      const sample = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const key =
          ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
        sample[i] = indexOf.get(key)!;
      }
      let trns: Uint8Array | null = null;
      if (!allOpaque) {
        let last = -1;
        for (let i = 0; i < alphas.length; i++) if (alphas[i] !== 255) last = i;
        if (last >= 0) trns = new Uint8Array(alphas.slice(0, last + 1));
      }
      const png = encodeSample(sample, width, height, 1, 3, plte, trns);
      if (best === null || png.length < best.length) best = png;
    }
    return best!;
  }

  // Candidate 3: grey+alpha, 2 bytes/px.
  if (allGrey) {
    const sample = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      sample[i * 2] = rgba[i * 4];
      sample[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return encodeSample(sample, width, height, 2, 4, null, null);
  }

  // Candidate 4: RGB, 3 bytes/px, when fully opaque.
  if (allOpaque) {
    const sample = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      sample[i * 3] = rgba[i * 4];
      sample[i * 3 + 1] = rgba[i * 4 + 1];
      sample[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return encodeSample(sample, width, height, 3, 2, null, null);
  }

  // Candidate 5: RGBA, 4 bytes/px.
  return encodeSample(rgba, width, height, 4, 6, null, null);
}

function idOf(k: number): string {
  return 'i' + String(k + 1).padStart(3, '0');
}

for (let k = 0; k < INSTANCES; k++) {
  const id = idOf(k);
  const inPath = join(INPUT_DIR, id, 'image.png');
  const outDir = join(OUTPUT_DIR, id);
  const outPath = join(outDir, 'image.png');
  try {
    const img = decodePng(new Uint8Array(readFileSync(inPath)));
    const png = encodeImage(img);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(outPath, png);
  } catch (e) {
    // Leave the instance unanswered rather than failing the whole set.
    // (A missing/corrupt input cannot be answered anyway.)
    process.stderr.write(id + ': ' + (e as Error).message + '\n');
  }
}
