// Zopfli-style optimal-parse (DP) DEFLATE for this entry (its own work).
// Reuses the repo compressor's tokeniser / Huffman / encoder machinery; replaces its
// greedy/lazy tokenisation with a minimum-bit-cost parse under a Huffman cost model,
// iterated 3 times (costs re-derived from each parse, as zopfli does).
import { tokenize, encodeTokens, wrapZlib, huffLengths, lenCode, lenCodeIdx, distCode } from './deflate.mjs';

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Largest length in each length-code bucket (codes 257..284); 258 itself is code 285,
// reached through the per-position longest-match transition.
export const BUCKET_MAX = LEN_BASE.slice(0, 28).map((b, c) => (c < 27 ? LEN_BASE[c + 1] - 1 : 257));
const NBUCKETS = BUCKET_MAX.length; // 28

const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
function distCodeIdx(d) { let c = 0; while (c < 29 && DIST_BASE[c + 1] <= d) c++; return c; }

/**
 * Match precompute: for every position, the longest match (mLen/mDist) and, per
 * length bucket, the smallest distance achieving at least that bucket's max length
 * (pairs: packed (bucket<<16)|dist, grouped by position via offsets).
 * Candidates: hash chain (increasing distance) plus the shifted previous match.
 */
export function computeMatches(data, maxChain = 256) {
  const n = data.length;
  const mLen = new Uint16Array(n);
  const mDist = new Uint16Array(n);
  const offsets = new Uint32Array(n + 1);
  const pairs = [];
  const HB = 18;
  const head = new Int32Array(1 << HB).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  // 4-byte hash into 2^18 buckets: on match-dense data the 3-byte hash collapses into a few hot buckets
  // whose chains eat the whole candidate budget; the wider hash keeps chains informative.
  const hash = (i) => ((data[i] * 16777619) ^ (data[i + 1] * 31153) ^ (data[i + 2] * 911) ^ (data[i + 3] * 131)) >>> (32 - HB) & ((1 << HB) - 1);
  const bDist = new Int32Array(NBUCKETS);
  let prevMatchLen = 0, prevMatchDist = 0;

  for (let i = 0; i < n; i++) {
    offsets[i] = pairs.length;
    let bestLen = 0, bestDist = 0;
    if (i + 3 <= n) {
      bDist.fill(0);
      let maxSeen = 0;
      const limit = Math.min(258, n - i);
      // Candidate helper: register a match of length l at distance dist.
      const offer = (l, dist) => {
        if (l < 3) return;
        if (l > bestLen || (l === bestLen && dist < bestDist)) { bestLen = l; bestDist = dist; }
        for (let b = 0; b < NBUCKETS && BUCKET_MAX[b] <= l; b++) {
          if (bDist[b] === 0 || dist < bDist[b]) bDist[b] = dist;
        }
        if (l > maxSeen) maxSeen = l;
      };
      // Shifted previous match: length prevMatchLen-1 is guaranteed, extend it.
      let shiftedDist = 0;
      if (prevMatchDist > 0 && prevMatchLen > 0) {
        const d = prevMatchDist;
        let l = prevMatchLen - 1;
        if (l > limit) l = limit;
        while (l < limit && data[i + l] === data[i + l - d]) l++;
        offer(l, d);
        if (l >= 3) shiftedDist = d;
      }
      // Full match length of a candidate, 4 bytes at a time.
      const matchLen = (cand) => {
        let l = 0;
        while (l + 4 <= limit) {
          const a = data[cand + l] | (data[cand + l + 1] << 8) | (data[cand + l + 2] << 16) | (data[cand + l + 3] << 24);
          const b = data[i + l] | (data[i + l + 1] << 8) | (data[i + l + 2] << 16) | (data[i + l + 3] << 24);
          if (a !== b) break;
          l += 4;
        }
        while (l < limit && data[cand + l] === data[i + l]) l++;
        return l;
      };
      // Hash chain, increasing distance.
      let cand = head[hash(i)];
      let tries = 0;
      while (cand >= 0 && tries < maxChain) {
        const dist = i - cand;
        if (dist > 32768) break;
        if (shiftedDist !== 0 && dist < shiftedDist) {
          // Closer than the shifted candidate: it can improve bucket distances
          // even without beating maxSeen, so measure it in full.
          const l = matchLen(cand);
          if (l >= 3) offer(l, dist);
        } else if (maxSeen === 0 ||
          (data[cand + maxSeen] === data[i + maxSeen] &&
            (maxSeen < 8 || (data[cand + (maxSeen >> 1)] === data[i + (maxSeen >> 1)] &&
              data[cand + (maxSeen >> 2)] === data[i + (maxSeen >> 2)] &&
              data[cand + ((maxSeen * 3) >> 2)] === data[i + ((maxSeen * 3) >> 2)] &&
              data[cand + (maxSeen >> 3)] === data[i + (maxSeen >> 3)] &&
              data[cand + maxSeen - 1] === data[i + maxSeen - 1])))) {
          // Probe reject: to beat maxSeen a candidate must match at maxSeen
          // (and, for longer matches, at the half/quarter points too — one
          // mismatch anywhere in the prefix kills it). Survivors get a full
          // scan; every bucket <= maxSeen already holds a distance <= this
          // one (chain order is increasing distance, fills keep the minimum),
          // so a candidate that cannot exceed maxSeen improves nothing.
          const l = matchLen(cand);
          if (l > maxSeen) offer(l, dist);
          if (maxSeen >= limit) break;
        }
        cand = prev[cand];
        tries++;
        if (tries >= 64 && bestLen >= 32) break; // a good match in hand: deeper candidates rarely pay
      }
      for (let b = 0; b < NBUCKETS; b++) {
        if (bDist[b] !== 0) pairs.push((b << 16) | bDist[b]);
      }
    }
    mLen[i] = bestLen;
    mDist[i] = bestDist;
    prevMatchLen = bestLen;
    prevMatchDist = bestDist;
    if (i + 2 < n) { const h = hash(i); prev[i] = head[h]; head[h] = i; }
  }
  offsets[n] = pairs.length;
  return { mLen, mDist, offsets, pairs: Int32Array.from(pairs) };
}

/** Huffman cost model from a tokenisation's frequencies. No smoothing. */
export function costsFromTokens(tokens) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  for (const t of tokens) {
    if (t.lit !== undefined) litFreq[t.lit]++;
    else { litFreq[lenCode(t.len)]++; distFreq[distCode(t.dist)]++; }
  }
  litFreq[256]++;
  const litLen = huffLengths(litFreq, 15);
  const distLen = huffLengths(distFreq, 15);
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLen[s] > 0 ? litLen[s] : 12;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[lenCode(l)] + LEN_EXTRA[lenCodeIdx(l)];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const c = distCodeIdx(d);
    distCost[d] = (distLen[c] > 0 ? distLen[c] : 12) + DIST_EXTRA[c];
  }
  return { litCost, lenCost, distCost };
}

/** One forward DP pass; returns the token list minimising total cost under `costs`. */
export function dpParse(data, matches, costs) {
  const n = data.length;
  const { mLen, mDist, offsets, pairs } = matches;
  const { litCost, lenCost, distCost } = costs;
  const dp = new Float64Array(n + 1).fill(Infinity);
  dp[0] = 0;
  const choiceLen = new Int32Array(n + 1); // token length ending at j (1 = literal)
  const choiceDist = new Uint16Array(n + 1);
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === Infinity) continue;
    const cl = base + litCost[data[i]];
    if (cl < dp[i + 1]) { dp[i + 1] = cl; choiceLen[i + 1] = 1; choiceDist[i + 1] = 0; }
    const ml = mLen[i];
    if (ml >= 3) {
      for (let p = offsets[i]; p < offsets[i + 1]; p++) {
        const packed = pairs[p];
        const L = BUCKET_MAX[packed >> 16];
        const c = base + lenCost[L] + distCost[packed & 0xffff];
        const j = i + L;
        if (c < dp[j]) { dp[j] = c; choiceLen[j] = L; choiceDist[j] = packed & 0xffff; }
      }
      const c = base + lenCost[ml] + distCost[mDist[i]];
      const j = i + ml;
      if (c < dp[j]) { dp[j] = c; choiceLen[j] = ml; choiceDist[j] = mDist[i]; }
    }
  }
  const tokens = [];
  let j = n;
  while (j > 0) {
    const L = choiceLen[j];
    if (L === 1) { tokens.push({ lit: data[j - 1] }); j -= 1; }
    else if (L >= 3) { tokens.push({ len: L, dist: choiceDist[j] }); j -= L; }
    else throw new Error(`DP backtrace stuck at ${j} (choiceLen ${L})`);
  }
  tokens.reverse();
  return { tokens, cost: dp[n] };
}

/**
 * Full DP deflate: greedy-8192 tokenisation seeds the cost model, then 3 DP
 * iterations (costs re-derived from each parse). Encodes every iteration's
 * tokens at both block sizes and returns the smallest stream overall.
 */
export function deflateDP(data, { maxChain = 256, iterations = 3, seedTokens = null } = {}) {
  const times = {};
  let t0 = Date.now();
  const greedy = seedTokens ?? tokenize(data, 8192);
  times.greedyMs = Date.now() - t0;
  t0 = Date.now();
  const matches = computeMatches(data, maxChain);
  times.matchesMs = Date.now() - t0;
  let tokens = greedy;
  let best = null;
  times.dpMs = [];
  times.encodeMs = [];
  for (let it = 0; it < iterations; it++) {
    const costs = costsFromTokens(tokens);
    t0 = Date.now();
    const r = dpParse(data, matches, costs);
    times.dpMs.push(Date.now() - t0);
    tokens = r.tokens;
    t0 = Date.now();
    for (const bb of [131072, 262144]) {
      const out = wrapZlib(data, encodeTokens(tokens, bb));
      if (best === null || out.length < best.out.length) best = { out, iteration: it, blockBytes: bb, tokens, modelCost: r.cost };
    }
    times.encodeMs.push(Date.now() - t0);
  }
  return { stream: best.out, iteration: best.iteration, blockBytes: best.blockBytes, tokens: best.tokens, tokenCount: best.tokens.length, times };
}
