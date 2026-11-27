// WASM core for the PNG-squeeze entry: zopfli-style match precompute + optimal
// (DP) parse, ported from the entry's own dp.mjs so candidate sets and cost
// semantics match the JS reference exactly. Freestanding: no libc.
//
// Memory layout is one bump-allocated arena sized by required_bytes(n):
//   data[n+8] | head[2^18 i32] | prev[n i32] | mLen[n u16] | mDist[n u16]
//   | offsets[n+1 u32] | pairs[POOL i32] | dp[n+1 f64] | choiceLen[n+1 i32]
//   | choiceDist[n+1 u16] | tokLen[n u32] | tokDist[n u32] | costs f64 block
// Costs block layout: litCost[288], lenCost[259], distCost[32769] (f64 each).

typedef unsigned char u8;
typedef unsigned short u16;
typedef unsigned int u32;
typedef int i32;
typedef double f64;

void *memset(void *dst, int v, unsigned long n) {
  u8 *d = (u8 *)dst;
  for (unsigned long i = 0; i < n; i++) d[i] = (u8)v;
  return dst;
}
void *memcpy(void *dst, const void *src, unsigned long n) {
  u8 *d = (u8 *)dst;
  const u8 *s = (const u8 *)src;
  for (unsigned long i = 0; i < n; i++) d[i] = s[i];
  return dst;
}

#define HB 18
#define NBUCKETS 28
#define POOL_CAP 28000000u
#define PAIRS_PER_POS 10

static const u16 BUCKET_MAX[NBUCKETS] = {3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257};
// LEN_BASE/LEN_EXTRA bucket max check: BUCKET_MAX[c] = LEN_BASE[c+1]-1, last = 257.

static u8 *g_data;
static i32 *g_head;
static i32 *g_prev;
static u16 *g_mLen;
static u16 *g_mDist;
static u32 *g_offsets;
static i32 *g_pairs;
static f64 *g_dp;
static i32 *g_choiceLen;
static u16 *g_choiceDist;
static u32 *g_tokLen;
static u32 *g_tokDist;
static f64 *g_costs;
static u32 g_n;
static u32 g_tokStart;

static u32 align8(u32 x) { return (x + 7u) & ~7u; }

extern unsigned char __heap_base;

__attribute__((export_name("required_bytes")))
u32 required_bytes(u32 n) {
  u32 total = 0;
  total = align8(total + n + 8);                    // data
  total = align8(total + (1u << HB) * 4);           // head
  total = align8(total + n * 4);                    // prev
  total = align8(total + n * 2);                    // mLen
  total = align8(total + n * 2);                    // mDist
  total = align8(total + (n + 1) * 4);              // offsets
  total = align8(total + POOL_CAP * 4);             // pairs
  total = align8(total + (n + 1) * 8);              // dp
  total = align8(total + (n + 1) * 4);              // choiceLen
  total = align8(total + (n + 1) * 2);              // choiceDist
  total = align8(total + n * 4);                    // tokLen
  total = align8(total + n * 4);                    // tokDist
  total = align8(total + (288 + 259 + 32769) * 8);  // costs
  return total + 64 + (u32)(unsigned long)&__heap_base;
}

__attribute__((export_name("prepare")))
u32 prepare(u32 n) {
  g_n = n;
  u8 *base = (u8 *)&__heap_base;
  u32 off = 0;
  g_data = base + off; off = align8(off + n + 8);
  for (u32 i = 0; i < 8; i++) g_data[n + i] = 0;
  g_head = (i32 *)(base + off); off = align8(off + (1u << HB) * 4);
  g_prev = (i32 *)(base + off); off = align8(off + n * 4);
  g_mLen = (u16 *)(base + off); off = align8(off + n * 2);
  g_mDist = (u16 *)(base + off); off = align8(off + n * 2);
  g_offsets = (u32 *)(base + off); off = align8(off + (n + 1) * 4);
  g_pairs = (i32 *)(base + off); off = align8(off + POOL_CAP * 4);
  g_dp = (f64 *)(base + off); off = align8(off + (n + 1) * 8);
  g_choiceLen = (i32 *)(base + off); off = align8(off + (n + 1) * 4);
  g_choiceDist = (u16 *)(base + off); off = align8(off + (n + 1) * 2);
  g_tokLen = (u32 *)(base + off); off = align8(off + n * 4);
  g_tokDist = (u32 *)(base + off); off = align8(off + n * 4);
  g_costs = (f64 *)(base + off);
  return (u32)(unsigned long)g_data;
}

__attribute__((export_name("data_ptr"))) u32 data_ptr(void) { return (u32)(unsigned long)g_data; }
__attribute__((export_name("costs_ptr"))) u32 costs_ptr(void) { return (u32)(unsigned long)g_costs; }
__attribute__((export_name("tokens_ptr"))) u32 tokens_ptr(void) { return (u32)(unsigned long)(g_tokLen + g_tokStart); }
__attribute__((export_name("tokens_dist_ptr"))) u32 tokens_dist_ptr(void) { return (u32)(unsigned long)(g_tokDist + g_tokStart); }
__attribute__((export_name("pairs_count"))) u32 pairs_count(void) { return g_offsets[g_n]; }

static inline u32 hash4(u32 i) {
  u32 x = (u32)g_data[i] * 16777619u ^ (u32)g_data[i + 1] * 31153u ^ (u32)g_data[i + 2] * 911u ^ (u32)g_data[i + 3] * 131u;
  return (x >> (32 - HB)) & ((1u << HB) - 1u);
}

static inline u32 match_len(u32 cand, u32 i, u32 limit) {
  u32 l = 0;
  while (l + 4 <= limit) {
    u32 a = (u32)g_data[cand + l] | ((u32)g_data[cand + l + 1] << 8) | ((u32)g_data[cand + l + 2] << 16) | ((u32)g_data[cand + l + 3] << 24);
    u32 b = (u32)g_data[i + l] | ((u32)g_data[i + l + 1] << 8) | ((u32)g_data[i + l + 2] << 16) | ((u32)g_data[i + l + 3] << 24);
    if (a != b) break;
    l += 4;
  }
  while (l < limit && g_data[cand + l] == g_data[i + l]) l++;
  return l;
}

__attribute__((export_name("compute_matches")))
void compute_matches(u32 maxChain) {
  const u32 n = g_n;
  for (u32 i = 0; i < (1u << HB); i++) g_head[i] = -1;
  for (u32 i = 0; i < n; i++) g_prev[i] = -1;
  u32 pool = 0;
  u32 bDist[NBUCKETS];
  u32 prevMatchLen = 0, prevMatchDist = 0;

  for (u32 i = 0; i < n; i++) {
    g_offsets[i] = pool;
    u32 bestLen = 0, bestDist = 0;
    if (i + 3 <= n) {
      for (int b = 0; b < NBUCKETS; b++) bDist[b] = 0;
      u32 maxSeen = 0;
      u32 limit = n - i < 258 ? n - i : 258;
      // offer(l, dist) inlined as a macro-like block via a small local fn pattern
      // (written out twice below through a helper macro)
#define OFFER(l, dist)                                                     \
      do {                                                                 \
        u32 _l = (l), _d = (dist);                                         \
        if (_l >= 3) {                                                     \
          if (_l > bestLen || (_l == bestLen && _d < bestDist)) {          \
            bestLen = _l; bestDist = _d;                                   \
          }                                                                \
          for (int b = 0; b < NBUCKETS && BUCKET_MAX[b] <= _l; b++) {      \
            if (bDist[b] == 0 || _d < bDist[b]) bDist[b] = _d;             \
          }                                                                \
          if (_l > maxSeen) maxSeen = _l;                                  \
        }                                                                  \
      } while (0)
      u32 shiftedDist = 0;
      if (prevMatchDist > 0 && prevMatchLen > 0) {
        u32 d = prevMatchDist;
        u32 l = prevMatchLen - 1;
        if (l > limit) l = limit;
        while (l < limit && g_data[i + l] == g_data[i + l - d]) l++;
        OFFER(l, d);
        if (l >= 3) shiftedDist = d;
      }
      i32 cand = g_head[hash4(i)];
      u32 tries = 0;
      while (cand >= 0 && tries < maxChain) {
        u32 dist = i - (u32)cand;
        if (dist > 32768) break;
        if (shiftedDist != 0 && dist < shiftedDist) {
          u32 l = match_len((u32)cand, i, limit);
          if (l >= 3) OFFER(l, dist);
        } else if (maxSeen == 0 ||
                   (g_data[cand + maxSeen] == g_data[i + maxSeen] &&
                    (maxSeen < 8 || (g_data[cand + (maxSeen >> 1)] == g_data[i + (maxSeen >> 1)] &&
                                     g_data[cand + (maxSeen >> 2)] == g_data[i + (maxSeen >> 2)] &&
                                     g_data[cand + ((maxSeen * 3) >> 2)] == g_data[i + ((maxSeen * 3) >> 2)] &&
                                     g_data[cand + (maxSeen >> 3)] == g_data[i + (maxSeen >> 3)] &&
                                     g_data[cand + maxSeen - 1] == g_data[i + maxSeen - 1])))) {
          u32 l = match_len((u32)cand, i, limit);
          if (l > maxSeen) OFFER(l, dist);
          if (maxSeen >= limit) break;
        }
        cand = g_prev[cand];
        tries++;
        if (tries >= 64 && bestLen >= 32) break; // a good match in hand: deeper candidates rarely pay
      }
#undef OFFER
      // Emit bucket pairs on the Pareto frontier: scanning buckets from
      // longest to shortest, keep a pair only when its distance is strictly
      // smaller than every longer bucket's (plus always the two smallest
      // buckets). Dominated pairs (a longer match at the same or smaller
      // distance exists) are almost never chosen by the DP, and the frontier
      // keeps the pool small enough to survive match-dense data.
      u32 frontier[NBUCKETS];
      int fc = 0;
      u32 bestDistAbove = 0xffffffffu;
      for (int b = NBUCKETS - 1; b >= 0; b--) {
        if (bDist[b] == 0) continue;
        if (bDist[b] < bestDistAbove || b < 2) {
          frontier[fc++] = (u32)b;
          if (bDist[b] < bestDistAbove) bestDistAbove = bDist[b];
        }
      }
      int keep = fc < PAIRS_PER_POS ? fc : PAIRS_PER_POS;
      for (int k = 0; k < keep && pool < POOL_CAP; k++) {
        u32 b = frontier[k];
        g_pairs[pool++] = (i32)((b << 16) | bDist[b]);
      }
    }
    g_mLen[i] = (u16)bestLen;
    g_mDist[i] = (u16)bestDist;
    prevMatchLen = bestLen;
    prevMatchDist = bestDist;
    if (i + 2 < n) {
      u32 h = hash4(i);
      g_prev[i] = g_head[h];
      g_head[h] = (i32)i;
    }
  }
  g_offsets[n] = pool;
}

// Longest-match greedy tokenisation from the precomputed matches; used as the
// seed for the first DP cost model (replaces the slow JS tokeniser).
__attribute__((export_name("greedy_tokens")))
u32 greedy_tokens(void) {
  const u32 n = g_n;
  u32 count = 0;
  u32 i = 0;
  while (i < n) {
    u32 ml = g_mLen[i];
    if (ml >= 3) {
      // one-step lazy: a much better match next door wins
      if (i + 1 < n && g_mLen[i + 1] > ml + 1) {
        g_tokLen[count] = 1; g_tokDist[count] = 0; count++; i += 1;
        continue;
      }
      g_tokLen[count] = ml; g_tokDist[count] = g_mDist[i]; count++; i += ml;
    } else {
      g_tokLen[count] = 1; g_tokDist[count] = 0; count++; i += 1;
    }
  }
  g_tokStart = 0;
  return count;
}

static f64 g_lastCost;
__attribute__((export_name("last_cost"))) f64 last_cost(void) { return g_lastCost; }

__attribute__((export_name("dp_parse")))
u32 dp_parse(void) {
  const u32 n = g_n;
  const f64 *litCost = g_costs;
  const f64 *lenCost = g_costs + 288;
  const f64 *distCost = g_costs + 288 + 259;
  const f64 INF = 1e30;
  for (u32 i = 0; i <= n; i++) { g_dp[i] = INF; g_choiceLen[i] = 0; g_choiceDist[i] = 0; }
  g_dp[0] = 0;
  for (u32 i = 0; i < n; i++) {
    f64 base = g_dp[i];
    if (base >= INF) continue;
    f64 cl = base + litCost[g_data[i]];
    if (cl < g_dp[i + 1]) { g_dp[i + 1] = cl; g_choiceLen[i + 1] = 1; g_choiceDist[i + 1] = 0; }
    u32 ml = g_mLen[i];
    if (ml >= 3) {
      // Reconstruct the full per-bucket minimum distances from the stored
      // frontier pairs via the prefix property (a match of length L at dist
      // d yields every shorter bucket length at the same d). This restores
      // exactly the JS reference's transition set.
      u32 bd[NBUCKETS];
      for (int b = 0; b < NBUCKETS; b++) bd[b] = 0;
      for (u32 p = g_offsets[i]; p < g_offsets[i + 1]; p++) {
        i32 packed = g_pairs[p];
        u32 b = (u32)packed >> 16;
        u32 d = (u32)packed & 0xffffu;
        for (u32 bb = 0; bb <= b; bb++) {
          if (bd[bb] == 0 || d < bd[bb]) bd[bb] = d;
        }
      }
      {
        u32 md = g_mDist[i];
        for (int b = 0; b < NBUCKETS && BUCKET_MAX[b] <= ml; b++) {
          if (bd[b] == 0 || md < bd[b]) bd[b] = md;
        }
      }
      for (int b = 0; b < NBUCKETS; b++) {
        if (bd[b] == 0) continue;
        u32 L = BUCKET_MAX[b];
        f64 c = base + lenCost[L] + distCost[bd[b]];
        u32 j = i + L;
        if (c < g_dp[j]) { g_dp[j] = c; g_choiceLen[j] = (i32)L; g_choiceDist[j] = (u16)bd[b]; }
      }
      f64 c = base + lenCost[ml] + distCost[g_mDist[i]];
      u32 j = i + ml;
      if (c < g_dp[j]) { g_dp[j] = c; g_choiceLen[j] = (i32)ml; g_choiceDist[j] = g_mDist[i]; }
    }
  }
  g_lastCost = g_dp[n];
  // Backtrace, writing tokens backwards.
  u32 count = 0;
  u32 j = n;
  while (j > 0) {
    i32 L = g_choiceLen[j];
    if (L == 1) { count++; j -= 1; }
    else if (L >= 3) { count++; j -= (u32)L; }
    else { return 0; } // stuck: signals an error to the caller
  }
  g_tokStart = n - count;
  u32 w = n;
  j = n;
  while (j > 0) {
    i32 L = g_choiceLen[j];
    w--;
    if (L == 1) { g_tokLen[w] = 1; g_tokDist[w] = 0; j -= 1; }
    else { g_tokLen[w] = (u32)L; g_tokDist[w] = g_choiceDist[j]; j -= (u32)L; }
  }
  return count;
}
