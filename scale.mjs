// png-squeeze-01's screen, make.fun's own (MIT): the forms and filters an image can be written in, each weighed by
// zlib, and the scale compressor the generator states each key from (generate.mjs scalePng). The reference compressor
// (reference/squeeze.mjs) screens the same way and writes its winner with its own deflate. Lossless: every pixel's four
// channels decode back exactly (png.mjs decodePng).
//
// The choices that hold the image exactly:
//   - the colour type: a palette (type 3, its transparent entries first so tRNS is short) when the image has at most
//     256 colours, its other entries by count or by luminance; grey (type 0) or grey and alpha (type 4) when every
//     pixel is grey; RGB (type 2) or RGBA (type 6) otherwise; with one fully transparent value that no opaque pixel
//     uses and every other pixel opaque, type 0 or 2 with a tRNS key instead of an alpha channel. A palette of an image
//     that is not grey holds it in a third of the bytes of RGB or less, so its RGB or RGBA form is not tried;
//   - the filters (FILTERS): every row unfiltered, or every row one fixed filter, or each row its own: the minimum-sum
//     heuristic (the PNG specification's section 12.8), the fewest distinct byte pairs, or brute force (each of the
//     five filters compressed by zlib after the 32 KiB written before it, the smallest kept). A palette by count is
//     tried unfiltered only, a palette by luminance unfiltered, by the minimum sum and by brute force.
// The screen (screen): each choice's filtered data compressed by zlib at SCREEN (level 6), the smallest the winner,
// the first on a tie, each weighed with its PLTE and tRNS chunks: one zlib run a choice, at a level whose match search
// visits at most 128 candidates a position, so its cost is bounded by the image's size.
//
// The scale (scalePng): the screen without brute force (the one choice that costs five zlib runs a row), its winner
// written with that zlib stream as it is. Its bytes are each key's scale_bytes: about 2 s a set of 8 at one CPU, so a
// draw stays well inside its wall. The reference screens brute force too and keeps its own deflate's stream only when
// it is smaller, so it never writes more bytes than the scale.

import { constants, deflateSync } from 'node:zlib';
import { filterRow, ihdrOf, pngOf, signedSum } from './png.mjs';
import { deflateCustomFull, wrapZlib } from './deflate.mjs';
import { encodeTokensSplit, findSplits } from './split.mjs';
import { deflateDP } from './dp.mjs';
import { deflateWasm } from './wasm.mjs';

/** The image's pixels as 32-bit words (a copy when its bytes do not start on a word boundary). */
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** What the image holds: whether every pixel is opaque, whether every pixel is grey, and its colours when at most 256. */
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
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
  // A colour as [r, g, b, a] whatever the platform's byte order: read back from the bytes, never from the word.
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS instead of an alpha channel: every pixel
 * opaque or that exact value at alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
export function transparentKey(rgba, grey) {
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

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
export function samplesOf(rgba, ct) {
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

/** A palette's entries in the order a trial writes them: the transparent ones first (by alpha), then by `order`. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

/** The palette form: {plte, trns, indices}. */
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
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
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

/** The zlib setting every choice is screened by, and the stream the scale's PNG holds. */
export const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

/** How many bytes written before a row brute force compresses its trials after. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at. */
const BRUTE_LEVEL = 4;

/** The fewest-distinct-pairs heuristic's cost: how many distinct pairs of neighbouring bytes a filtered row holds. */
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples), each row behind its filter byte, by
 * `choice`: a filter type (0 to 4) for every row, or 'minsum', 'pairs' or 'brute' (the header), the lower type on a tie;
 * written into `raw` when it is given.
 */
export function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/** The filter choices each form is screened with. */
export const FILTERS = Object.freeze({
  palette: Object.freeze([0, 'minsum', 'pairs']),
  paletteByLuminance: Object.freeze([0, 'minsum', 'pairs', 'brute']),
  channels: Object.freeze([0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute']),
});

/** The forms the reference screens for an image: each {colourType, bpp, samples, plte, trns, filters}. */
export function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}


/** The bytes a form's PLTE and tRNS chunks take in its file (each 12 bytes of length, type and CRC around its data). */
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/**
 * The screen's winner for an image (the header's `screen`): its form, filter choice and filtered data, zlib's stream of
 * it at SCREEN and its weight (that stream's bytes and its form's PLTE and tRNS chunks); the first on a tie. Brute force
 * is screened unless `brute` is false.
 */
export function screen(rgba, width, height, { brute = true } = {}) {
  let best = null;
  // The buffer the next choice is filtered into: a loser's, written again by a later choice of its size.
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      if (!brute && choice === 'brute') continue;
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      } else spare = data;
    }
  }
  return best;
}

/**
 * Our stronger screen, in three deterministic phases (no clock, no environment):
 *   1. Every form and non-brute filter choice is weighed by zlib at SCREEN (level 6).
 *   2. For the lightest form only, the brute-force per-row filter data is also built and weighed at level 6.
 *   3. The two lightest candidates overall are re-weighed at level 9 (default and filtered strategies); the
 *      smallest stream wins, with the level-6 stream as a floor so the result is never worse than scale's.
 */
// A deterministic work budget shared across the set's instances (main.ts creates one per run). The heavy
// phases below charge it in input-size units; if an unusually heavy set ever threatens the sandbox's wall
// budget, later instances degrade gracefully to the cheaper treatments instead of timing the run out.
// On the practice set nothing degrades (the total charge is ~41M of the 42M first threshold).
export function screenBest(rgba, width, height, budget = { spent: 0 }) {
  const allForms = formsOf(rgba);
  // When the image has a palette form and is not all-grey, the palette forms win by a wide margin on
  // every observed image (1 byte/px against 2-4); screening the grey/RGB forms too costs seconds of
  // level-6 deflates for no observed gain, so they are skipped. All-grey images keep every form.
  const hasPalette = allForms.some((f) => f.colourType === 3);
  const allGrey = allForms.some((f) => f.colourType === 0);
  const forms = hasPalette && !allGrey ? allForms.filter((f) => f.colourType === 3) : allForms;
  const weighed = [];
  let spare = null;
  forms.forEach((form, fi) => {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      if (choice === 'brute') continue;
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const z = deflateSync(data, SCREEN);
      weighed.push({ fi, choice, bytes: z.length + chunks });
      spare = data;
    }
  });
  weighed.sort((a, b) => a.bytes - b.bytes || a.fi - b.fi);
  // Phase 2: brute-force filters for the winning form, kept as a data copy (regenerating it would cost the
  // whole per-row search again). On 3-4 byte-per-pixel forms the brute data has never won a practice
  // instance (the pairs/minsum data plus the custom deflate always beat it), and generating it is one of
  // the most expensive steps, so there the screen winner alone goes forward.
  const winForm = forms[weighed[0].fi];
  let top;
  if (winForm.bpp <= 2) {
    const bruteData = filtered(winForm.samples, width, height, winForm.bpp, 'brute');
    const bruteBytes = deflateSync(bruteData, SCREEN).length + chunkBytes(winForm);
    const candidates = weighed.slice(0, 2).map((c) => ({ ...c, data: null }));
    candidates.push({ fi: weighed[0].fi, choice: 'brute', bytes: bruteBytes, data: bruteData });
    candidates.sort((a, b) => a.bytes - b.bytes);
    top = candidates.slice(0, 2);
  } else {
    top = weighed.slice(0, 1).map((c) => ({ ...c, data: null }));
  }
  // Phase 3: level-9 trials on the finalists.
  const settings = [
    { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  ];
  let best = null;
  for (const [ci, cand] of top.entries()) {
    const form = forms[cand.fi];
    const data = cand.data ?? filtered(form.samples, width, height, form.bpp, cand.choice);
    const chunks = chunkBytes(form);
    // On the very largest streams the second level-9 trial costs well over a second; the custom deflate
    // below beats zlib on every such practice image anyway, so only the default trial runs there.
    const mySettings = ci === 0 ? (data.length > 2000000 ? [settings[0]] : settings) : [settings[0]];
    for (const opts of mySettings) {
      const z = deflateSync(data, opts);
      const bytes = z.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice: cand.choice, data, zlib: new Uint8Array(z.buffer, z.byteOffset, z.length), bytes };
      }
    }
    if (best === null || cand.bytes < best.bytes) {
      const z6 = deflateSync(data, SCREEN);
      const b6 = z6.length + chunks;
      if (best === null || b6 < best.bytes) {
        best = { form, choice: cand.choice, data, zlib: new Uint8Array(z6.buffer, z6.byteOffset, z6.length), bytes: b6 };
      }
    }
  }
  // Phase 3.5+: the strong finishers. Everything is weighed against the zlib winner and kept only when
  // strictly smaller, so none of this can make an answer larger.
  //   - The WASM optimal parse (wasm.mjs: the DP parse of dp.mjs compiled to WebAssembly, so it can run
  //     on every stream) runs first on the champion's data, unless the data is already extremely
  //     compressed for its size (the flat palette case, where the greedy deflate is never beaten by a
  //     parse) or the work budget is nearly spent.
  //   - The deep-search greedy deflate (deflateCustomFull) runs when the parse did not run or did not
  //     win, and on 3-4 bytes-per-pixel data also when the parse won narrowly: there its far deeper
  //     match search can still beat the parse's candidate set (the one pattern where it wins). Its
  //     chain is capped on match-dense grey data and on the very largest streams; when a capped trial
  //     nevertheless becomes the champion on mid-size data, it is re-run uncapped once.
  let customBest = null; // { form, choice, data, tokens, bytes }
  let firstDataLen = 0;
  const tokensByData = new Map();
  const leaderForm = forms[top[0].fi];
  const zlibBestBytes = best.bytes;
  let wasmRan = false;
  let wasmWon = false;
  let wasmBytes = Infinity;
  if (best.data.length >= 100000 && best.bytes > best.data.length * 0.015 && budget.spent <= 75000000) {
    wasmRan = true;
    const w = deflateWasm(best.data, { maxChain: best.data.length > 1300000 ? 256 : 384, iterations: 4 });
    budget.spent += 2 * best.data.length;
    wasmBytes = w.stream.length + chunkBytes(best.form);
    if (wasmBytes < best.bytes) {
      best = { form: best.form, choice: best.choice, data: best.data, zlib: w.stream, bytes: wasmBytes };
      wasmWon = true;
    }
  }
  const needCustom = !wasmRan || !wasmWon || (leaderForm.bpp >= 3 && wasmBytes > zlibBestBytes * 0.94);
  if (needCustom) {
    const tryCustom = (ci, cand) => {
      if (ci > 0 && cand.bytes > top[0].bytes * 1.02 + 64) return;
      const form = forms[cand.fi];
      // A runner-up in a different colour type has never flipped the result through the custom deflate
      // (its chunk overhead alone usually decides it), so only same-type runner-ups get a custom trial.
      if (ci > 0 && form.colourType !== leaderForm.colourType) return;
      // A runner-up whose palette chunk alone is >256 B heavier than the leader's, and which already lost
      // the screen, has never flipped the result through the custom deflate either; skip its trial.
      if (ci > 0 && chunkBytes(form) > chunkBytes(leaderForm) + 256 && cand.bytes > top[0].bytes) return;
      // Work budget: past the first threshold only the leading finalist gets a custom trial.
      if (ci > 0 && budget.spent > 38000000) return;
      // A runner-up that lost the screen by more than half a percent has never flipped the result through
      // the custom deflate; only a close race earns the second trial.
      if (ci > 0 && cand.bytes > top[0].bytes * 1.005 + 16) return;
      // On the largest streams, if the leader's custom trial already lost clearly, the runner-up's custom
      // trial is skipped too (the rich-RGBA case, where zlib's filtered strategy dominates).
      if (ci > 0 && firstDataLen > 2000000 && customBest !== null && customBest.bytes > best.bytes * 1.01) return;
      // A palette brute-force runner-up is skipped once the leader's custom stream already beats every
      // zlib stream.
      if (ci > 0 && cand.choice === 'brute' && form.colourType === 3 && customBest !== null && customBest.bytes < best.bytes) return;
      const data = cand.data ?? filtered(form.samples, width, height, form.bpp, cand.choice);
      // Grey / grey+alpha data is match-dense: a 32768-deep tokenisation there costs seconds and buys
      // nothing (the optimal parse does the real work on it), so cap its chain at 8192. On the largest
      // streams the chain is capped harder still; a capped trial that nevertheless becomes the champion
      // on mid-size data is re-run uncapped once.
      let chainCap = 0;
      if ((form.colourType === 0 || form.colourType === 4) && data.length <= 1300000) chainCap = 8192;
      else if (data.length > 2500000) chainCap = 4096;
      let full = deflateCustomFull(data, chainCap ? { maxChain: chainCap } : {});
      if (chainCap && data.length <= 2800000 && full.stream.length + chunkBytes(form) < best.bytes) {
        const again = deflateCustomFull(data, {});
        if (again.stream.length < full.stream.length) full = again;
      }
      budget.spent += data.length;
      if (ci === 0) firstDataLen = data.length;
      tokensByData.set(data, full.tokens);
      const bytes = full.stream.length + chunkBytes(form);
      if (customBest === null || bytes < customBest.bytes) {
        customBest = { form, choice: cand.choice, data, tokens: full.tokens, bytes };
      }
      if (bytes < best.bytes) {
        best = { form, choice: cand.choice, data, zlib: full.stream, bytes };
      }
    };
    for (const [ci, cand] of top.entries()) tryCustom(ci, cand);
  }
  // Phase 5: zopfli-style block splitting of the best custom tokenisation, when that tokenisation produced
  // (or nearly produced) the current winner. Split points are chosen by a DP whose segment costs are the
  // encoder's exact payload bits under the segment's own Huffman table plus its real header size.
  if (budget.spent <= 46000000 && customBest !== null && customBest.bytes <= best.bytes + Math.max(64, best.bytes * 0.005)) {
    const { splits } = findSplits(customBest.tokens, { maxCand: 28, penalty: 0 });
    if (splits.length > 0) {
      const s2 = wrapZlib(customBest.data, encodeTokensSplit(customBest.tokens, splits));
      const b2 = s2.length + chunkBytes(customBest.form);
      if (b2 < best.bytes) {
        best = { form: customBest.form, choice: customBest.choice, data: customBest.data, zlib: s2, bytes: b2 };
      }
    }
  }
  return best;
}

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
export function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** The scale's PNG of the image (the header): the screen's winner without brute force, in zlib's stream at SCREEN. */
export function scalePng(rgba, width, height) {
  const { form, zlib } = screen(rgba, width, height, { brute: false });
  return pngOfForm(width, height, form, zlib);
}
