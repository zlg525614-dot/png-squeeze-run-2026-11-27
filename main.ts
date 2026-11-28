// Lossless PNG squeezer: re-encodes 1280x720 RGBA screenshots as the smallest
// valid PNG it can, within a fixed work budget (no clock reads, deterministic).
//
// Strategy per image:
//  1. Reduce the colour form: palette (<=256 colours, two orderings), grey,
//     grey+alpha, RGB, RGBA, or a tRNS-keyed form when every non-opaque pixel
//     is one transparent value.
//  2. Pick a per-row filter strategy per form (fixed None/Paeth, or adaptive
//     min-sum / fewest-distinct-pairs), screened by zlib level 6.
//  3. Compress the winner with a custom optimal-parsing deflate (hash-chain
//     LZ77 + cost-based lazy matching + dynamic Huffman, block-split), and
//     keep whichever of it and zlib level 9 is smaller.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC / Adler
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG decode
// Reads the input PNG (a stored type-6 PNG per the rules, but handles colour
// types 0/2/4/6 generally) into { width, height, rgba }.
function decodePng(buf) {
  if (buf.length < 8 || buf[0] !== 137 || buf[1] !== 80 || buf[2] !== 78 || buf[3] !== 71) {
    throw new Error('not a PNG');
  }
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0, interlace = 0;
  let plte = null;
  const idat = [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  while (off + 8 <= buf.length) {
    const len = view.getUint32(off);
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(off + 8); height = view.getUint32(off + 12);
      bitDepth = data[8]; colourType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (channels === undefined) throw new Error('unsupported colour type');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    const cur = new Uint8Array(stride);
    const bpp = channels;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        v = (v + pr) & 0xff;
      }
      cur[i] = v;
    }
    prev.set(cur);
    // Expand the row's samples to RGBA.
    const d0 = y * width * 4;
    if (colourType === 6) {
      rgba.set(cur, d0);
    } else if (colourType === 2) {
      for (let x = 0, s = 0, d = d0; x < width; x++, s += 3, d += 4) {
        rgba[d] = cur[s]; rgba[d + 1] = cur[s + 1]; rgba[d + 2] = cur[s + 2]; rgba[d + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0, d = d0; x < width; x++, d += 4) {
        const g = cur[x]; rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0, d = d0; x < width; x++, s += 2, d += 4) {
        const g = cur[s]; rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = cur[s + 1];
      }
    } else if (colourType === 3) {
      if (plte === null) throw new Error('palette PNG without PLTE');
      for (let x = 0, d = d0; x < width; x++, d += 4) {
        const idx = cur[x] * 3;
        rgba[d] = plte[idx]; rgba[d + 1] = plte[idx + 1]; rgba[d + 2] = plte[idx + 2]; rgba[d + 3] = 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- PNG encode
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = colourType;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (plte !== null) parts.push(chunk('PLTE', plte));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---------------------------------------------------------------- Filters
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// Filter one row (cur, prev may be null) with filter type t into out.
function filterRow(t, cur, prev, bpp, out) {
  const n = cur.length;
  if (t === 0) { out.set(cur); return; }
  if (t === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (t === 2) {
    if (prev === null) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = (cur[i] - prev[i]) & 0xff;
  } else if (t === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = (cur[i] - ((a + b) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = i >= bpp && prev !== null ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const b = row[i];
    s += b < 128 ? b : 256 - b;
  }
  return s;
}

// ---------------------------------------------------------------- Analysis
// Words are built from bytes directly (r<<24 | g<<16 | b<<8 | a) so the key
// is independent of platform byte order.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const c = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      colours.push({
        r: (word >>> 24) & 0xff, g: (word >>> 16) & 0xff,
        b: (word >>> 8) & 0xff, a: word & 0xff, word, count,
      });
    }
  }
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const w = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(w);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// The candidate colour forms for an image, each {colourType, bpp, samples,
// plte, trns, strategies}: filter strategies tried for that form.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    const pc = paletteForm(rgba, colours, 'count');
    forms.push({ ...pc, strategies: [0] });
    const pl = paletteForm(rgba, colours, 'luminance');
    forms.push({ ...pl, strategies: [0] });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    strategies: [0, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------- Filtering
// Filter every row of `samples` by `strategy`: a fixed filter type (0..4),
// 'minsum' / 'pairs' adaptive per row, or 'brute' (each row's filter is the
// one whose level-4 deflate, after the preceding 32 KiB, is smallest).
// Returns the filtered stream (one filter byte per row).
function filterImage(samples, width, height, bpp, strategy) {
  if (strategy === 'brute') return filterImageBrute(samples, width, height, bpp);
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof strategy === 'number') {
      raw[at] = strategy;
      filterRow(strategy, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t].subarray(1));
      let cost;
      if (strategy === 'minsum') {
        cost = signedSum(trials[t].subarray(1));
      } else {
        // 'pairs': fewest distinct neighbouring byte pairs in the row.
        cost = 0;
        stamp++;
        const row = trials[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; cost++; }
        }
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

// Brute-force per-row filter choice by actual deflate cost.
function filterImageBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
  const CONTEXT = 32768;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t].subarray(1));
      const opts = before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before };
      const cost = deflateSync(trials[t], opts).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- Deflate
// A zopfli-style optimal-parsing deflate: hash-chain LZ77, cost-based lazy
// matching, dynamic Huffman codes (length-limited), block splitting.
// All budgets are by work (fixed chain limits, fixed pass counts), never by
// the clock, so two runs produce identical bytes.

// Length code tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// LEN_SYM[len], LEN_EXTB[len]: symbol and extra bits for a match length.
// (Uint16Array: symbols run to 285, past a byte's range.)
const LEN_SYM = new Uint16Array(259);
const LEN_EXTB = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  for (let len = LEN_BASE[s]; len < (s === 28 ? 259 : LEN_BASE[s + 1]); len++) {
    LEN_SYM[len] = 257 + s;
    LEN_EXTB[len] = LEN_EXT[s];
  }
}
// DIST_SYM[d], DIST_EXTB[d]: symbol and extra bits for a distance.
const DIST_SYM = new Uint16Array(32769);
const DIST_EXTB = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const end = s === 29 ? 32769 : DIST_BASE[s + 1];
  for (let d = DIST_BASE[s]; d < end; d++) {
    DIST_SYM[d] = s;
    DIST_EXTB[d] = DIST_EXT[s];
  }
}

// Fixed Huffman code lengths.
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// Bit writer: bits go in least-significant-bit first.
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(code, len) {
    this.acc |= (code << this.nbits) >>> 0;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0; this.nbits = 0;
    }
  }
  result() { return new Uint8Array(this.bytes); }
}

// Canonical Huffman codes from code lengths. Returns { codes, lengths } with
// codes[sym] the code bits (already in the order they are written, LSB first
// as the bit writer consumes them: canonical codes are emitted MSB first, so
// reverse the bits).
function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 2);
  let code = 0;
  for (let l = 1; l <= maxLen; l++) {
    code = (code + blCount[l - 1]) << 1;
    nextCode[l] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    let c = nextCode[l]++;
    // Reverse the bits: canonical codes are written most-significant first.
    let rev = 0;
    for (let k = 0; k < l; k++) { rev = (rev << 1) | (c & 1); c >>>= 1; }
    codes[s] = rev;
  }
  return codes;
}

// Huffman code lengths from symbol frequencies, limited to maxBits, by the
// textbook heap construction plus zlib's overflow fix. Returns null when the
// result would be invalid (caller falls back to fixed codes).
function buildLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  // Min-heap of node indices; nodes are [freq, left, right] in arrays.
  const nf = [];
  const nl = [];
  const nr = [];
  const heap = [];
  const cmp = (a, b) => nf[a] - nf[b] || a - b;
  const push = (x) => {
    heap.push(x);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (cmp(heap[p], heap[i]) <= 0) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && cmp(heap[l], heap[m]) < 0) m = l;
        if (r < heap.length && cmp(heap[r], heap[m]) < 0) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) { nf.push(freqs[s]); nl.push(-1); nr.push(-1); push(nf.length - 1); }
  while (heap.length > 1) {
    const a = pop(), b = pop();
    nf.push(nf[a] + nf[b]); nl.push(a); nr.push(b);
    push(nf.length - 1);
  }
  const root = heap[0];
  // Depths by traversal.
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop();
    if (nl[node] === -1) {
      lengths[syms[node]] = depth;
    } else {
      stack.push([nl[node], depth + 1]);
      stack.push([nr[node], depth + 1]);
    }
  }
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  if (maxLen <= maxBits) return lengths;
  // zlib's overflow fix on the length counts.
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    let l = lengths[i];
    if (l > maxBits) { l = maxBits; overflow++; }
    if (l > 0) blCount[l]++;
  }
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0 || blCount[maxBits] === 0) return null;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  // Reassign: least frequent symbols get the longest lengths.
  const order = [...syms].sort((a, b) => freqs[a] - freqs[b] || a - b);
  let idx = 0;
  for (let l = maxBits; l >= 1; l--) {
    for (let k = 0; k < blCount[l]; k++) {
      if (idx >= order.length) return null;
      lengths[order[idx++]] = l;
    }
  }
  if (idx !== order.length) return null;
  // Validate Kraft's inequality.
  let kraft = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > 0) kraft += 1 / (1 << lengths[i]);
  if (kraft > 1.000001) return null;
  return lengths;
}

// ---------------------------------------------------------------- LZ77
const WSIZE = 32768;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 512;
const GOOD_LEN = 32;
const NICE_LEN = 128;
// Lengths the optimal parse also tries for the longest match: the symbol
// boundaries (where the length code's cost changes) and the full length, so
// a match can end early to align the next one. Set to 0 to disable.
const DP_BOUNDARY = 1;
const BOUNDARY_LENS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227];

// One pass over the data: for every position, the longest match and the
// cheapest match (by fixed Huffman costs) found by a hash chain. The DP
// tries both: a slightly shorter match at a near distance often beats a
// slightly longer one far away. Returns matchLen/matchDist (longest) and
// matchLen2/matchDist2 (cheapest).
function findMatches(data) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const matchLen = new Uint16Array(n);
  const matchDist = new Uint16Array(n);
  const matchLen2 = new Uint16Array(n);
  const matchDist2 = new Uint16Array(n);
  const limit = n - MIN_MATCH;
  const { lenCost, distCost } = FIXED_COSTS;
  for (let i = 0; i <= limit; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK;
    const cand0 = head[h];
    prev[i] = cand0;
    head[h] = i;
    const maxLen = Math.min(MAX_MATCH, n - i);
    let bestLen = 0;
    let bestDist = 0;
    let cheapLen = 0;
    let cheapDist = 0;
    let cheapCost = Infinity;
    let chain = MAX_CHAIN;
    let c = cand0;
    let seen = 0;
    while (c >= 0 && chain-- > 0) {
      if (i - c > WSIZE) break;
      seen++;
      // Full length is computed when the candidate can beat the longest, or
      // while it is among the nearest few (those are the cheap ones).
      if (data[c] === data[i] && (bestLen === 0 || bestLen >= maxLen || data[c + bestLen] === data[i + bestLen] || seen <= 4)) {
        let len = 0;
        while (len < maxLen && data[c + len] === data[i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = i - c;
          if (len >= maxLen) break;
          if (len >= NICE_LEN) break;
          if (len >= GOOD_LEN && chain > 32) chain = 32;
        }
        if (len >= MIN_MATCH) {
          const cost = lenCost[len] + distCost[i - c];
          if (cost < cheapCost) {
            cheapCost = cost;
            cheapLen = len;
            cheapDist = i - c;
          }
        }
      }
      c = prev[c];
    }
    if (bestLen >= MIN_MATCH) {
      matchLen[i] = bestLen;
      matchDist[i] = bestDist;
    }
    if (cheapLen >= MIN_MATCH) {
      matchLen2[i] = cheapLen;
      matchDist2[i] = cheapDist;
    }
  }
  return { matchLen, matchDist, matchLen2, matchDist2 };
}

// Cost tables from code lengths: litCost[sym], lenCost[len], distCost[dist].
function costTables(litLen, distLen) {
  const lenCost = new Float64Array(259);
  for (let len = MIN_MATCH; len <= MAX_MATCH; len++) {
    lenCost[len] = litLen[LEN_SYM[len]] + LEN_EXTB[len];
  }
  const distCost = new Float64Array(WSIZE + 1);
  for (let d = 1; d <= WSIZE; d++) {
    distCost[d] = distLen[DIST_SYM[d]] + DIST_EXTB[d];
  }
  return { litCost: litLen, lenCost, distCost };
}

// Fixed-Huffman costs, used to pick the cheapest match while searching.
const FIXED_COSTS = costTables(FIXED_LIT_LEN, FIXED_DIST_LEN);

// Optimal parse (shortest path) over the stored matches: at each position the
// options are a literal, the longest match, or the cheapest match there. A
// shortest-path parse compares whole spans, so unlike a one-step lazy rule it
// cannot be fooled into refusing a long match by a cheap literal. For the
// longest match, short lengths are tried too: ending a match early can align
// the next match better. Emits tokens into fresh arrays; returns
// { tSym, tDist, tLen, count }.
function parseTokens(data, matches, costs) {
  const n = data.length;
  const { matchLen, matchDist, matchLen2, matchDist2 } = matches;
  const { litCost, lenCost, distCost } = costs;
  const total = new Float64Array(n + 1);
  total.fill(Infinity);
  total[0] = 0;
  const chSym = new Uint16Array(n + 1);
  const chDist = new Uint16Array(n + 1);
  const chLen = new Uint16Array(n + 1);
  for (let i = 0; i < n; i++) {
    const base = total[i];
    if (base === Infinity) continue;
    // Literal.
    const cL = base + litCost[data[i]];
    if (cL < total[i + 1]) {
      total[i + 1] = cL;
      chSym[i + 1] = data[i]; chDist[i + 1] = 0; chLen[i + 1] = 1;
    }
    // Longest match, then cheapest match (when it differs).
    for (let m = 0; m < 2; m++) {
      const len = m === 0 ? matchLen[i] : matchLen2[i];
      if (len < MIN_MATCH) continue;
      const dist = m === 0 ? matchDist[i] : matchDist2[i];
      if (m === 1 && len === matchLen[i] && dist === matchDist[i]) continue;
      const cM = base + lenCost[len] + distCost[dist];
      const j = i + len;
      if (cM < total[j]) {
        total[j] = cM;
        chSym[j] = LEN_SYM[len]; chDist[j] = dist; chLen[j] = len;
      }
      // Symbol-boundary lengths of the longest match, for alignment.
      if (DP_BOUNDARY && m === 0) {
        const dc = distCost[dist];
        for (let b = 0; b < BOUNDARY_LENS.length; b++) {
          const l = BOUNDARY_LENS[b];
          if (l >= len) break;
          const cS = base + lenCost[l] + dc;
          const js = i + l;
          if (cS < total[js]) {
            total[js] = cS;
            chSym[js] = LEN_SYM[l]; chDist[js] = dist; chLen[js] = l;
          }
        }
      }
    }
  }
  // Reconstruct the tokens by walking back from the end.
  let count = 0;
  for (let j = n; j > 0; j -= chLen[j]) count++;
  const tSym = new Uint16Array(count);
  const tDist = new Uint16Array(count);
  const tLen = new Uint16Array(count);
  let k = count;
  for (let j = n; j > 0; j -= chLen[j]) {
    k--;
    tSym[k] = chSym[j]; tDist[k] = chDist[j]; tLen[k] = chLen[j];
  }
  return { tSym, tDist, tLen, count };
}

function tokenFrequencies(tSym, tDist, from, to) {
  const freqLit = new Uint32Array(286);
  const freqDist = new Uint32Array(30);
  for (let k = from; k < to; k++) {
    const s = tSym[k];
    freqLit[s]++;
    if (s >= 257) freqDist[DIST_SYM[tDist[k]]]++;
  }
  return { freqLit, freqDist };
}

// ---------------------------------------------------------------- Emit
const BLOCK_TARGET = 131072; // uncompressed bytes per dynamic block (target)
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Length of a match token from its symbol and extra bits is recovered from
// the token stream differently: we store match lengths alongside. To keep the
// emitter simple, emitTokens takes a parallel match-length array.
function emitTokens(w, tSym, tDist, tLen, from, to, litCodes, litLen, distCodes, distLen) {
  for (let k = from; k < to; k++) {
    const s = tSym[k];
    w.write(litCodes[s], litLen[s]);
    if (s >= 257) {
      const len = tLen[k];
      const extra = len - LEN_BASE[s - 257];
      const eb = LEN_EXT[s - 257];
      if (eb > 0) w.write(extra, eb);
      const d = tDist[k];
      const ds = DIST_SYM[d];
      w.write(distCodes[ds], distLen[ds]);
      const deb = DIST_EXTB[d];
      if (deb > 0) w.write(d - DIST_BASE[ds], deb);
    }
  }
  w.write(litCodes[256], litLen[256]);
}

// Bit cost of a block's tokens under the given lengths (data bits only).
function blockDataBits(tSym, tDist, tLen, from, to, litLen, distLen) {
  let bits = litLen[256];
  for (let k = from; k < to; k++) {
    const s = tSym[k];
    bits += litLen[s];
    if (s >= 257) {
      bits += LEN_EXT[s - 257];
      const ds = DIST_SYM[tDist[k]];
      bits += distLen[ds] + DIST_EXTB[tDist[k]];
    }
  }
  return bits;
}

// Plan the dynamic header for litLen/distLen: returns the header bit count
// and everything needed to write it, or null when no valid code-length code
// can be built (caller then uses a fixed block).
function planDynamicHeader(litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const total = hlit + hdist;
  const lens = new Uint8Array(total);
  lens.set(litLen.subarray(0, hlit), 0);
  lens.set(distLen.subarray(0, hdist), hlit);
  // RLE-encode the lengths with symbols 0..18; count cl frequencies.
  const clFreq = new Uint32Array(19);
  const ops = []; // [sym, extraValue, extraBits]
  let i = 0;
  while (i < total) {
    const v = lens[i];
    if (v === 0) {
      let run = 1;
      while (i + run < total && lens[i + run] === 0) run++;
      while (run >= 11) {
        const take = Math.min(run, 138);
        ops.push([18, take - 11, 7]); clFreq[18]++;
        i += take; run -= take;
      }
      if (run >= 3) { ops.push([17, run - 3, 3]); clFreq[17]++; i += run; run = 0; }
      while (run > 0) { ops.push([0, 0, 0]); clFreq[0]++; i++; run--; }
    } else {
      ops.push([v, 0, 0]); clFreq[v]++;
      i++;
      let run = 0;
      while (i + run < total && lens[i + run] === v) run++;
      while (run >= 3) {
        const take = Math.min(run, 6);
        ops.push([16, take - 3, 2]); clFreq[16]++;
        i += take; run -= take;
      }
    }
  }
  const clLen = buildLengths(clFreq, 7);
  if (clLen === null) return null;
  const clCodes = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + hclen * 3;
  for (const [s, ev, eb] of ops) bits += clLen[s] + eb;
  return { hlit, hdist, hclen, clLen, clCodes, ops, bits };
}

function writeDynamicHeader(w, plan) {
  w.write(plan.hlit - 257, 5);
  w.write(plan.hdist - 1, 5);
  w.write(plan.hclen - 4, 4);
  for (let k = 0; k < plan.hclen; k++) w.write(plan.clLen[CL_ORDER[k]], 3);
  for (const [s, ev, eb] of plan.ops) {
    w.write(plan.clCodes[s], plan.clLen[s]);
    if (eb > 0) w.write(ev, eb);
  }
}

// Bit cost of one block's tokens (dynamic header included when dynamic wins;
// 3 bits for BFINAL+BTYPE included), used to decide block splits.
function blockCost(tSym, tDist, tLen, from, to) {
  const { freqLit, freqDist } = tokenFrequencies(tSym, tDist, from, to);
  freqLit[256]++;
  const litLen = buildLengths(freqLit, 15);
  let distLen = buildLengths(freqDist, 15);
  if (litLen === null || distLen === null) {
    return blockDataBits(tSym, tDist, tLen, from, to, FIXED_LIT_LEN, FIXED_DIST_LEN) + 3;
  }
  if (freqDist.every((x) => x === 0)) { distLen = new Uint8Array(30); distLen[0] = 1; }
  const dyn = blockDataBits(tSym, tDist, tLen, from, to, litLen, distLen);
  const plan = planDynamicHeader(litLen, distLen);
  const fixed = blockDataBits(tSym, tDist, tLen, from, to, FIXED_LIT_LEN, FIXED_DIST_LEN);
  const dynTotal = plan === null ? Infinity : dyn + plan.bits;
  return Math.min(dynTotal, fixed) + 3;
}

// Refine the fixed block boundaries: split a block at its byte midpoint when
// the two halves together cost fewer bits than the whole (recursively, down
// to a minimum block size). Returns the sorted token-index boundaries.
function refineBounds(tSym, tDist, tLen, count) {
  const bounds = [0];
  let acc = 0;
  for (let k = 0; k < count; k++) {
    acc += tLen[k];
    if (acc >= BLOCK_TARGET && k + 1 < count) { bounds.push(k + 1); acc = 0; }
  }
  bounds.push(count);
  const out = [0];
  const MIN_SPLIT_BYTES = 16384;
  const splitRange = (from, to) => {
    let bytes = 0;
    for (let k = from; k < to; k++) bytes += tLen[k];
    if (bytes < 2 * MIN_SPLIT_BYTES || to - from < 2) { out.push(to); return; }
    // Midpoint token by uncompressed bytes.
    let half = 0;
    let mid = from;
    while (mid < to - 1 && half < bytes / 2) { half += tLen[mid]; mid++; }
    if (mid <= from || mid >= to) { out.push(to); return; }
    const whole = blockCost(tSym, tDist, tLen, from, to);
    const halves = blockCost(tSym, tDist, tLen, from, mid) + blockCost(tSym, tDist, tLen, mid, to);
    if (halves < whole) {
      splitRange(from, mid);
      splitRange(mid, to);
    } else {
      out.push(to);
    }
  };
  for (let b = 0; b + 1 < bounds.length; b++) splitRange(bounds[b], bounds[b + 1]);
  return out;
}

// Emit the whole token stream as a raw deflate stream (blocks split at
// BLOCK_TARGET uncompressed bytes, refined by cost), choosing dynamic vs
// fixed per block.
function emitDeflate(tSym, tDist, tLen, count) {
  const w = new BitWriter();
  const bounds = refineBounds(tSym, tDist, tLen, count);
  for (let b = 0; b + 1 < bounds.length; b++) {
    const from = bounds[b], to = bounds[b + 1];
    const last = b + 2 === bounds.length;
    const { freqLit, freqDist } = tokenFrequencies(tSym, tDist, from, to);
    freqLit[256]++;
    let litLen = buildLengths(freqLit, 15);
    let distLen = buildLengths(freqDist, 15);
    if (distLen !== null && freqDist.every((x) => x === 0)) {
      distLen = new Uint8Array(30); distLen[0] = 1;
    }
    let useDynamic = false;
    let plan = null;
    if (litLen !== null && distLen !== null) {
      const dynDataBits = blockDataBits(tSym, tDist, tLen, from, to, litLen, distLen);
      plan = planDynamicHeader(litLen, distLen);
      if (plan !== null) {
        const fixedBits = blockDataBits(tSym, tDist, tLen, from, to, FIXED_LIT_LEN, FIXED_DIST_LEN);
        useDynamic = dynDataBits + plan.bits < fixedBits;
      }
    }
    w.write(last ? 1 : 0, 1);
    if (useDynamic) {
      w.write(2, 2);
      writeDynamicHeader(w, plan);
      const litCodes = canonicalCodes(litLen);
      const distCodes = canonicalCodes(distLen);
      emitTokens(w, tSym, tDist, tLen, from, to, litCodes, litLen, distCodes, distLen);
    } else {
      w.write(1, 2);
      const litCodes = canonicalCodes(FIXED_LIT_LEN);
      const distCodes = canonicalCodes(FIXED_DIST_LEN);
      emitTokens(w, tSym, tDist, tLen, from, to, litCodes, FIXED_LIT_LEN, distCodes, FIXED_DIST_LEN);
    }
  }
  w.align();
  return w.result();
}

// Wrap a raw deflate stream in a zlib stream; the trailer is the Adler-32
// of the uncompressed data.
function zlibWrap(raw, original) {
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(raw, 2);
  const view = new DataView(out.buffer);
  view.setUint32(2 + raw.length, adler32(original));
  return out;
}

// ---------------------------------------------------------------- Top level
// Compress `data` with the custom deflate: one match-finding pass, then lazy
// parses under fixed costs and then under dynamic costs (a third parse for
// smaller inputs), each rebuilding the Huffman lengths from the parse it
// produced. Returns the raw deflate stream.
function deflateCustom(data) {
  const matches = findMatches(data);
  const fixedCosts = costTables(FIXED_LIT_LEN, FIXED_DIST_LEN);
  let parsed = parseTokens(data, matches, fixedCosts);
  let { freqLit, freqDist } = tokenFrequencies(parsed.tSym, parsed.tDist, 0, parsed.count);
  freqLit[256]++;
  let litLen = buildLengths(freqLit, 15) ?? FIXED_LIT_LEN;
  let distLen = buildLengths(freqDist, 15) ?? FIXED_DIST_LEN;
  if (freqDist.every((x) => x === 0)) { distLen = new Uint8Array(30); distLen[0] = 1; }
  parsed = parseTokens(data, matches, costTables(litLen, distLen));
  ({ freqLit, freqDist } = tokenFrequencies(parsed.tSym, parsed.tDist, 0, parsed.count));
  freqLit[256]++;
  litLen = buildLengths(freqLit, 15) ?? FIXED_LIT_LEN;
  distLen = buildLengths(freqDist, 15) ?? FIXED_DIST_LEN;
  if (freqDist.every((x) => x === 0)) { distLen = new Uint8Array(30); distLen[0] = 1; }
  // A third parse under the refined costs for smaller inputs (work budget by
  // size, never by the clock).
  if (data.length <= 2000000) {
    parsed = parseTokens(data, matches, costTables(litLen, distLen));
    ({ freqLit, freqDist } = tokenFrequencies(parsed.tSym, parsed.tDist, 0, parsed.count));
    freqLit[256]++;
    litLen = buildLengths(freqLit, 15) ?? FIXED_LIT_LEN;
    distLen = buildLengths(freqDist, 15) ?? FIXED_DIST_LEN;
    if (freqDist.every((x) => x === 0)) { distLen = new Uint8Array(30); distLen[0] = 1; }
  }
  return emitDeflate(parsed.tSym, parsed.tDist, parsed.tLen, parsed.count);
}

// Compress one image's RGBA pixels into the smallest PNG found: screen every
// colour form and filter strategy with zlib level 6, then compress the winner
// with the custom deflate and keep the smaller of it and zlib level 9.
function compressImage(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = (form.plte !== null ? 12 + form.plte.length : 0) + (form.trns !== null ? 12 + form.trns.length : 0);
    for (const strategy of form.strategies) {
      const data = filterImage(form.samples, width, height, form.bpp, strategy);
      const z = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = z.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, data, bytes };
      }
    }
  }
  const customRaw = deflateCustom(best.data);
  const customZlib = zlibWrap(customRaw, best.data);
  const zlib9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  const idat = customZlib.length <= zlib9.length ? customZlib : zlib9;
  return pngOf(width, height, best.form.colourType, best.form.plte, best.form.trns, idat);
}

// ---------------------------------------------------------------- Main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const png = compressImage(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
