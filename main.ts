// png-squeeze-01 entry (account B): lossless PNG re-encoder.
// Reads stored RGBA screenshots from /input/<id>/image.png and writes a
// smaller lossless PNG to /output/<id>/image.png. Node 22, built-ins only.
// Deterministic: fixed effort per image, no clock, no randomness, no env.
//
// Strategy: decode the stored PNG, analyse the pixels (opaque / grey / colour
// count / transparent key), try colour forms (palette by count and by
// luminance, grey / grey+alpha, RGB / RGBA, tRNS key) with a small set of
// filter strategies (fixed filters, entropy-driven per-row choice, and the
// zlib-per-row brute force for grey), screen every candidate with zlib
// level 1, re-compress the best few with zlib level 9, and keep the
// smallest. A custom LZ77 + dynamic-Huffman DEFLATE encoder is included
// and used when it beats zlib level 9 on the chosen stream.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

const W = 1280;
const H = 720;
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG out
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG in
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('short file');
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at + 12 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!header) throw new Error('no IHDR');
  const bpp = CHANNELS[header.colourType];
  const stride = header.width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(header.height * stride);
  for (let y = 0; y < header.height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = header.width * header.height;
  const rgba = new Uint8Array(n * 4);
  const ct = header.colourType;
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e];
      rgba[d + 1] = palette[e + 1];
      rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { rgba, width: header.width, height: header.height };
}

// ---------------------------------------------------------------- analyse
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}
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

// ---------------------------------------------------------------- forms
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length >>> 2);
  const indices = new Uint8Array(rgba.length >>> 2);
  for (let i = 0; i < indices.length; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      forms.push({ ...paletteForm(rgba, colours, order), filters: ['fixed0', 'fixed1', 'fixed2', 'fixed4'] });
    }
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
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  // Grey: brute force helps (photo-like patches). RGBA: brute helps on the
  // soft-shadow alpha images. RGB: fixed/entropy cover it.
  const filters =
    ct === 0
      ? ['fixed0', 'fixed1', 'fixed2', 'fixed4', 'brute']
      : ct === 6
        ? ['fixed0', 'fixed1', 'fixed2', 'fixed4', 'entropy', 'brute']
        : ['fixed0', 'fixed1', 'fixed2', 'fixed4', 'entropy'];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters });
  return forms;
}

// ---------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) {
      out.set(cur);
      return;
    }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
const LOGF = new Float64Array(8192);
for (let i = 1; i < 8192; i++) LOGF[i] = i * Math.log2(i);
const _freq = new Int32Array(256);
function entScore(row) {
  _freq.fill(0);
  for (let i = 0; i < row.length; i++) _freq[row[i]]++;
  let s = 0;
  for (let v = 0; v < 256; v++) {
    const f = _freq[v];
    if (f > 1) s += LOGF[f];
  }
  return s;
}
function filtered(samples, bpp, choice) {
  const stride = W * bpp;
  const raw = new Uint8Array(H * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (choice.startsWith('fixed')) {
      const t = choice.charCodeAt(5) - 48;
      raw[at] = t;
      filterRow(t, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    } else if (choice === 'entropy') {
      let type = 0;
      let best = -1;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const s = entScore(trial[t]);
        if (s > best) {
          best = s;
          type = t;
        }
      }
      raw[at] = type;
      raw.set(trial[type], at + 1);
    } else if (choice === 'brute') {
      const before = raw.subarray(Math.max(0, at - 32768), at);
      const trow = new Uint8Array(stride + 1);
      let type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        trow[0] = t;
        filterRow(t, cur, prev, bpp, trow.subarray(1));
        const opts = { level: 4, memLevel: 9 };
        if (before.length) opts.dictionary = before;
        const len = deflateSync(trow, opts).length;
        if (len < best) {
          best = len;
          type = t;
        }
      }
      raw[at] = type;
      filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    }
  }
  return raw;
}

// ---------------------------------------------------------------- custom DEFLATE
// Lazy LZ77 (hash chains) + dynamic Huffman + block splitting. Returns a
// zlib stream, or null if it does not beat the given size bound.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenCode(len) {
  if (len === 258) return { sym: 285, extra: 0, ebits: 0 };
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return { sym: 257 + lo, extra: len - LEN_BASE[lo], ebits: LEN_EXTRA[lo] };
}
function distCode(d) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= d) lo = mid;
    else hi = mid - 1;
  }
  return { sym: lo, extra: d - DIST_BASE[lo], ebits: DIST_EXTRA[lo] };
}
function huffmanLengths(freq, maxBits = 15) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  let total = 0;
  for (let s = 0; s < n; s++) {
    if (freq[s] > 0) {
      syms.push(s);
      total += freq[s];
    }
  }
  if (syms.length === 0) return len;
  if (syms.length === 1) {
    len[syms[0]] = 1;
    return len;
  }
  let floor = 0;
  for (let attempt = 0; attempt < 20; attempt++) {
    const heap = syms.map((s) => ({ f: Math.max(freq[s], floor), syms: [s] }));
    const depth = new Uint8Array(n);
    for (let i = (heap.length >> 1) - 1; i >= 0; i--) {
      let j = i;
      for (;;) {
        const l = 2 * j + 1;
        const r = l + 1;
        let m = j;
        if (l < heap.length && heap[l].f < heap[m].f) m = l;
        if (r < heap.length && heap[r].f < heap[m].f) m = r;
        if (m === j) break;
        const t = heap[j];
        heap[j] = heap[m];
        heap[m] = t;
        j = m;
      }
    }
    const pop = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        let j = 0;
        for (;;) {
          const l = 2 * j + 1;
          const r = l + 1;
          let m = j;
          if (l < heap.length && heap[l].f < heap[m].f) m = l;
          if (r < heap.length && heap[r].f < heap[m].f) m = r;
          if (m === j) break;
          const t = heap[j];
          heap[j] = heap[m];
          heap[m] = t;
          j = m;
        }
      }
      return top;
    };
    const push = (node) => {
      heap.push(node);
      let j = heap.length - 1;
      while (j > 0) {
        const p = (j - 1) >> 1;
        if (heap[p].f <= heap[j].f) break;
        const t = heap[j];
        heap[j] = heap[p];
        heap[p] = t;
        j = p;
      }
    };
    while (heap.length > 1) {
      const a = pop();
      const b = pop();
      for (const s of a.syms) depth[s]++;
      for (const s of b.syms) depth[s]++;
      push({ f: a.f + b.f, syms: a.syms.concat(b.syms) });
    }
    let mx = 0;
    for (const s of syms) {
      len[s] = depth[s];
      if (depth[s] > mx) mx = depth[s];
    }
    if (mx <= maxBits) return len;
    floor = floor === 0 ? Math.max(1, total >>> 14) : floor * 2;
  }
  return len;
}
function canonicalCodes(len) {
  let maxLen = 0;
  for (let i = 0; i < len.length; i++) if (len[i] > maxLen) maxLen = len[i];
  const bl_count = new Array(maxLen + 1).fill(0);
  for (let i = 0; i < len.length; i++) if (len[i]) bl_count[len[i]]++;
  const codes = new Uint32Array(len.length);
  let code = 0;
  const next = new Array(maxLen + 1).fill(0);
  for (let b = 1; b <= maxLen; b++) {
    code = (code + bl_count[b - 1]) << 1;
    next[b] = code;
  }
  for (let i = 0; i < len.length; i++) if (len[i]) codes[i] = next[len[i]]++;
  return codes;
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>= 1;
  }
  return r;
}
class BitWriter {
  constructor() {
    this.bytes = [];
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  writeBits(code, len) {
    this.bitbuf |= code << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  finish() {
    if (this.bitcnt > 0) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
    return new Uint8Array(this.bytes);
  }
}
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
function encodeBlock(tokens, isFinal, useFixed) {
  const w = new BitWriter();
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (const t of tokens) {
    if (typeof t === 'number') litFreq[t]++;
    else {
      litFreq[lenCode(t.len).sym]++;
      distFreq[distCode(t.dist).sym]++;
    }
  }
  let litLen;
  let distLen;
  if (useFixed) {
    litLen = FIXED_LIT_LEN;
    distLen = FIXED_DIST_LEN;
    w.writeBits(isFinal ? 1 : 0, 1);
    w.writeBits(1, 2);
  } else {
    litLen = huffmanLengths(litFreq);
    distLen = huffmanLengths(distFreq);
    let hlit = 288;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    const clFreq = new Uint32Array(19);
    const clSeq = [];
    const seq = [];
    for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
    for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
    let i = 0;
    while (i < seq.length) {
      const v = seq[i];
      let run = 1;
      while (i + run < seq.length && seq[i + run] === v) run++;
      if (v === 0) {
        let left = run;
        while (left >= 11) {
          const c = Math.min(left, 138);
          clSeq.push([18, c - 11]);
          clFreq[18]++;
          left -= c;
        }
        if (left >= 3) {
          clSeq.push([17, left - 3]);
          clFreq[17]++;
          left = 0;
        }
        while (left > 0) {
          clSeq.push([0, 0]);
          clFreq[0]++;
          left--;
        }
      } else {
        clSeq.push([v, 0]);
        clFreq[v]++;
        let left = run - 1;
        while (left >= 3) {
          const c = Math.min(left, 6);
          clSeq.push([16, c - 3]);
          clFreq[16]++;
          left -= c;
        }
        while (left > 0) {
          clSeq.push([v, 0]);
          clFreq[v]++;
          left--;
        }
      }
      i += run;
    }
    const clLen = huffmanLengths(clFreq, 7);
    const clCode = canonicalCodes(clLen);
    const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    let hclen = 19;
    while (hclen > 4 && clLen[ORDER[hclen - 1]] === 0) hclen--;
    w.writeBits(isFinal ? 1 : 0, 1);
    w.writeBits(2, 2);
    w.writeBits(hlit - 257, 5);
    w.writeBits(hdist - 1, 5);
    w.writeBits(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.writeBits(clLen[ORDER[k]], 3);
    const clRev = new Uint32Array(19);
    for (let s = 0; s < 19; s++) if (clLen[s]) clRev[s] = reverseBits(clCode[s], clLen[s]);
    for (const [sym, extra] of clSeq) {
      w.writeBits(clRev[sym], clLen[sym]);
      if (sym === 16) w.writeBits(extra, 2);
      else if (sym === 17) w.writeBits(extra, 3);
      else if (sym === 18) w.writeBits(extra, 7);
    }
  }
  const lc = canonicalCodes(litLen);
  const dc = canonicalCodes(distLen);
  const litRev = new Uint32Array(288);
  for (let s = 0; s < 288; s++) if (litLen[s]) litRev[s] = reverseBits(lc[s], litLen[s]);
  const distRev = new Uint32Array(30);
  for (let s = 0; s < 30; s++) if (distLen[s]) distRev[s] = reverseBits(dc[s], distLen[s]);
  for (const t of tokens) {
    if (typeof t === 'number') {
      w.writeBits(litRev[t], litLen[t]);
    } else {
      const l = lenCode(t.len);
      w.writeBits(litRev[l.sym], litLen[l.sym]);
      if (l.ebits) w.writeBits(l.extra, l.ebits);
      const d = distCode(t.dist);
      w.writeBits(distRev[d.sym], distLen[d.sym]);
      if (d.ebits) w.writeBits(d.extra, d.ebits);
    }
  }
  return w.finish();
}
function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
function hash3(data, p) {
  return (((data[p] << 5) ^ (data[p + 1] << 2) ^ data[p + 2]) * 2654435761) >>> 17 & HASH_MASK;
}
function tokenize(data, maxChain) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const tokens = [];
  let p = 0;
  const findMatch = (pos) => {
    let bestLen = 0;
    let bestDist = 0;
    if (pos + 3 > n) return null;
    const h = hash3(data, pos);
    let cand = head[h];
    let chain = 0;
    const maxLen = Math.min(258, n - pos);
    const cur0 = data[pos];
    const cur1 = data[pos + 1];
    while (cand >= 0 && chain < maxChain) {
      const dist = pos - cand;
      if (dist > 32768) break;
      if (data[cand] === cur0 && data[cand + 1] === cur1) {
        let l = 2;
        while (l < maxLen && data[cand + l] === data[pos + l]) l++;
        if (l >= 3 && l > bestLen) {
          bestLen = l;
          bestDist = dist;
          if (l === maxLen) break;
        }
      }
      cand = prev[cand];
      chain++;
    }
    return bestLen >= 3 ? { len: bestLen, dist: bestDist } : null;
  };
  const insert = (pos) => {
    if (pos + 3 > n) return;
    const h = hash3(data, pos);
    prev[pos] = head[h];
    head[h] = pos;
  };
  while (p < n) {
    const m = findMatch(p);
    if (!m) {
      tokens.push(data[p]);
      insert(p);
      p++;
      continue;
    }
    if (p + 1 < n) {
      const m2 = findMatch(p + 1);
      if (m2 && m2.len > m.len) {
        tokens.push(data[p]);
        insert(p);
        p++;
        continue;
      }
    }
    tokens.push(m);
    for (let k = 0; k < m.len; k++) insert(p + k);
    p += m.len;
  }
  tokens.push(256);
  return tokens;
}
function deflateCustom(data, maxChain, blockTokens) {
  const tokens = tokenize(data, maxChain);
  if (tokens.length && tokens[tokens.length - 1] === 256) tokens.pop();
  const blocks = [];
  for (let i = 0; i < tokens.length; i += blockTokens) {
    const chunk = tokens.slice(i, i + blockTokens);
    chunk.push(256);
    blocks.push(chunk);
  }
  const out = [0x78, 0xda];
  for (let b = 0; b < blocks.length; b++) {
    const isFinal = b === blocks.length - 1;
    const dyn = encodeBlock(blocks[b], isFinal, false);
    const fix = encodeBlock(blocks[b], isFinal, true);
    const pick = dyn.length <= fix.length ? dyn : fix;
    for (let k = 0; k < pick.length; k += 65536) out.push(...pick.subarray(k, k + 65536));
  }
  const ad = adler32(data);
  out.push((ad >>> 24) & 0xff, (ad >>> 16) & 0xff, (ad >>> 8) & 0xff, ad & 0xff);
  return new Uint8Array(out);
}

// ---------------------------------------------------------------- per image
function chunkOverhead(form) {
  return 25 + (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
}
function encodeImage(rgba) {
  const forms = formsOf(rgba);
  // candidates: {form, raw, size1}
  const cands = [];
  for (const form of forms) {
    for (const choice of form.filters) {
      const raw = filtered(form.samples, form.bpp, choice);
      // Screen with zlib level 6: its ranking tracks level 9 closely,
      // unlike level 1 which mis-ranks filter-0 streams.
      const z6 = deflateSync(raw, { level: 6 }).length;
      cands.push({ form, raw, size6: z6 + chunkOverhead(form) });
    }
  }
  cands.sort((a, b) => a.size6 - b.size6);
  const top = cands.slice(0, 4);
  let best = null;
  for (const c of top) {
    const z9 = deflateSync(c.raw, { level: 9 });
    const total = z9.length + chunkOverhead(c.form);
    if (best === null || total < best.total) best = { form: c.form, raw: c.raw, zlib: z9, total };
  }
  // custom deflate on the winner's stream when it is small enough to be
  // worth the time: palette/grey streams always, RGB/RGBA only when the
  // stream is short. (Bounded, deterministic effort.)
  const streamLen = best.raw.length;
  const maxChain = streamLen <= 1000000 ? 4096 : 1024;
  const mine = deflateCustom(best.raw, maxChain, 65536);
  if (mine.length < best.zlib.length) {
    best = { form: best.form, raw: best.raw, zlib: mine, total: mine.length + chunkOverhead(best.form) };
  }
  const chunks = [['IHDR', ihdrOf(W, H, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(best.zlib)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- main
for (const id of readdirSync(I).sort()) {
  const file = readFileSync(join(I, id, 'image.png'));
  const { rgba } = decodePng(new Uint8Array(file));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(rgba));
}
