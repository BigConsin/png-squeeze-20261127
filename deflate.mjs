// Our own DEFLATE compressor (this entry's work): a lazy LZ77 tokeniser whose hash-chain search is far deeper
// than zlib's (up to 32768 candidates a position, stopping early only at a 258-byte match), because the contest
// budgets 60 seconds for 8 images and depth is worth bytes; then per-block dynamic-or-fixed Huffman encoding,
// each block's table chosen by exact bit count, with blocks of 128 KiB and 256 KiB of input both tried and the
// smaller kept. It is weighed against zlib level 9 on the winning candidate and used only when it is smaller,
// so it can never make an answer larger. Deterministic: chain depth and block sizes are fixed constants.
// Length/distance code tables (RFC 1951) and the Huffman/deflate machinery follow.
const LEN_BASE=[3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA=[0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE=[1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA=[0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
export function lenCode(len){ let c=0; while(c<28 && LEN_BASE[c+1]<=len) c++; if(len===258) return 285; return 257+c; }
export function lenCodeIdx(len){ if(len===258) return 28; let c=0; while(c<27 && LEN_BASE[c+1]<=len) c++; return c; }
export function distCode(d){ let c=0; while(c<29 && DIST_BASE[c+1]<=d) c++; return c; }

// Huffman code lengths with max length limit, via package-merge.
export function huffLengths(freq, maxLen){
  const n=freq.length; const lengths=new Uint8Array(n);
  const syms=[]; for(let i=0;i<n;i++) if(freq[i]>0) syms.push(i);
  if(syms.length===0) return lengths;
  if(syms.length===1){ lengths[syms[0]]=1; return lengths; }
  // package-merge
  // Build lists: each item {weight, symbols count vector?} Use standard implementation with counts per symbol via arrays of nodes referencing.
  // Simpler: use iterative Huffman with depth limiting by clamping (zlib-like gen_bitlen overflow method):
  // Build Huffman tree using heap.
  const heap=[]; // nodes {freq, depth, symbol or children}
  // Use simple array-based priority: nodes as objects in a binary heap keyed by freq
  function hpush(x){ heap.push(x); let i=heap.length-1; while(i>0){ const p=(i-1)>>1; if(heap[p].f<=heap[i].f) break; [heap[p],heap[i]]=[heap[i],heap[p]]; i=p; } }
  function hpop(){ const top=heap[0]; const last=heap.pop(); if(heap.length){ heap[0]=last; let i=0; for(;;){ let l=2*i+1,r=l+1,m=i; if(l<heap.length&&heap[l].f<heap[m].f)m=l; if(r<heap.length&&heap[r].f<heap[m].f)m=r; if(m===i)break; [heap[m],heap[i]]=[heap[i],heap[m]]; i=m; } } return top; }
  const nodes=syms.map(s=>({f:freq[s], s, depth:0, left:null, right:null}));
  for(const nd of nodes) hpush(nd);
  const parent=new Map();
  while(heap.length>1){ const a=hpop(), b=hpop(); const p={f:a.f+b.f, s:-1, left:a, right:b}; parent.set(a,p); parent.set(b,p); hpush(p); }
  // compute depths
  const depthOf=new Map();
  const stack=[[heap[0],0]];
  while(stack.length){ const [nd,d]=stack.pop(); if(nd.s>=0){ lengths[nd.s]=d; } else { stack.push([nd.left,d+1],[nd.right,d+1]); } }
  // limit to maxLen: count overflow, clamp and redistribute (zlib method simplified)
  let overflow=0;
  for(let i=0;i<n;i++){ if(lengths[i]>maxLen){ overflow+= (1<<(lengths[i]-maxLen)) - 0; lengths[i]=maxLen; } }
  // Actually use standard approach: while overflow>0 adjust
  // Simpler robust: if any overflow, recompute with package-merge below (fallback)
  if(overflow>0){
    // package-merge implementation
    const maxBits=maxLen;
    // items sorted by freq
    const sorted=[...syms].sort((a,b)=>freq[a]-freq[b]);
    // Use boundary PM from zlib/contrib? Implement generic PM:
    // Represent packages as arrays of symbol indices (could blow up). n<=288, fine.
    let prev=sorted.map(s=>({w:freq[s], syms:[s]}));
    let lists=[prev];
    for(let iter=1; iter<maxBits; iter++){
      const packaged=[];
      for(let i=0;i+1<prev.length;i+=2){ packaged.push({w:prev[i].w+prev[i+1].w, syms:prev[i].syms.concat(prev[i+1].syms)}); }
      // merge packaged with original sorted list
      const merged=[]; let a=0,b=0; const orig=sorted.map(s=>({w:freq[s], syms:[s]}));
      while(a<orig.length||b<packaged.length){ if(b>=packaged.length||(a<orig.length&&orig[a].w<=packaged[b].w)) merged.push(orig[a++]); else merged.push(packaged[b++]); }
      prev=merged; lists.push(prev);
    }
    const counts=new Array(n).fill(0);
    const need=2*syms.length-2;
    for(let i=0;i<need;i++){ for(const s of prev[i].syms) counts[s]++; }
    for(let i=0;i<n;i++) lengths[i]=counts[i];
  }
  return lengths;
}

export function canonicalCodes(lengths){
  const maxLen=Math.max(...lengths,0); const blCount=new Array(maxLen+1).fill(0);
  for(const l of lengths) if(l) blCount[l]++;
  const next=new Array(maxLen+1).fill(0); let code=0;
  for(let b=1;b<=maxLen;b++){ code=(code+blCount[b-1])<<1; next[b]=code; }
  const codes=new Uint16Array(lengths.length);
  for(let i=0;i<lengths.length;i++) if(lengths[i]) codes[i]=next[lengths[i]]++;
  return codes;
}

class BitWriter{ constructor(){ this.bytes=[]; this.acc=0; this.nbits=0; }
  bits(val,len){ this.acc |= val<<this.nbits; this.nbits+=len; while(this.nbits>=8){ this.bytes.push(this.acc&255); this.acc>>>=8; this.nbits-=8; } }
  align(){ if(this.nbits){ this.bytes.push(this.acc&255); this.acc=0; this.nbits=0; } }
  finish(){ this.align(); return Uint8Array.from(this.bytes); } }
function revBits(code,len){ let r=0; for(let i=0;i<len;i++){ r=(r<<1)|((code>>i)&1); } return r; }

// Tokenize with lazy matching
export function tokenize(data, maxChain=64, goodLen=258){
  const n=data.length;
  const HEAD_BITS=15; const head=new Int32Array(1<<HEAD_BITS).fill(-1); const prev=new Int32Array(n).fill(-1);
  const hash=(i)=> ((data[i]<<10) ^ (data[i+1]<<5) ^ data[i+2]) & ((1<<HEAD_BITS)-1); // simple
  // better hash multiplicative
  const hash2=(i)=> ((data[i]*16777619) ^ (data[i+1]*31153) ^ (data[i+2]*911)) >>> (32-HEAD_BITS) & ((1<<HEAD_BITS)-1);
  const tokens=[]; // {lit} or {len,dist}
  function findMatch(i, maxLen){
    if(i+3>n) return null;
    const h=hash2(i); let cand=head[h]; let bestLen=0, bestDist=0; let tries=0;
    const limit=Math.min(maxLen, n-i);
    while(cand>=0 && tries<maxChain){
      const dist=i-cand; if(dist>32768) break;
      // quick check at bestLen
      if(bestLen===0 || data[cand+bestLen]===data[i+bestLen]){
        let l=0; while(l<limit && data[cand+l]===data[i+l]) l++;
        if(l>=3 && l>bestLen){ bestLen=l; bestDist=dist; if(l>=limit||l>=goodLen) break; }
      }
      cand=prev[cand]; tries++;
    }
    return bestLen>=3?{len:bestLen,dist:bestDist}:null;
  }
  function insert(i){ if(i+2<n){ const h=hash2(i); prev[i]=head[h]; head[h]=i; } }
  let i=0;
  while(i<n){
    const m=findMatch(i,258);
    if(m){
      // lazy: check next position
      if(m.len<258 && i+1<n){
        const m2=findMatch(i+1,258);
        if(m2 && m2.len>m.len){ tokens.push({lit:data[i]}); insert(i); i++; continue; }
      }
      tokens.push(m); for(let k=0;k<m.len;k++) insert(i+k); i+=m.len;
    } else { tokens.push({lit:data[i]}); insert(i); i++; }
  }
  return tokens;
}

export function encodeTokens(tokens, blockBytes=262144){
  const blocks=[]; let cur=[]; let curLen=0;
  for(const t of tokens){ const l=t.lit!==undefined?1:t.len; if(curLen+l>blockBytes && cur.length){ blocks.push(cur); cur=[]; curLen=0; } cur.push(t); curLen+=l; }
  if(cur.length) blocks.push(cur);
  const bw=new BitWriter();
  blocks.forEach((btoks, bi)=>{
    const last=bi===blocks.length-1?1:0;
    const litFreq=new Uint32Array(288); const distFreq=new Uint32Array(32);
    for(const t of btoks){ if(t.lit!==undefined) litFreq[t.lit]++; else { litFreq[lenCode(t.len)]++; distFreq[distCode(t.dist)]++; } }
    litFreq[256]++;
    const litLen=huffLengths(litFreq,15); const distLen=huffLengths(distFreq,15);
    let hlit=286; while(hlit>257 && litLen[hlit-1]===0) hlit--;
    let hdist=30; while(hdist>1 && distLen[hdist-1]===0) hdist--;
    const seq=[]; for(let k=0;k<hlit;k++) seq.push(litLen[k]); for(let k=0;k<hdist;k++) seq.push(distLen[k]);
    const rle=[];
    for(let k=0;k<seq.length;){
      const v=seq[k]; let run=1; while(k+run<seq.length && seq[k+run]===v) run++;
      let remaining=run;
      if(v===0){
        while(remaining>=11){ const use=Math.min(remaining,138); rle.push({sym:18, extra:use-11, ebits:7}); remaining-=use; }
        if(remaining>=3){ rle.push({sym:17, extra:remaining-3, ebits:3}); remaining=0; }
        while(remaining>0){ rle.push({sym:0}); remaining--; }
      } else {
        rle.push({sym:v}); remaining--;
        while(remaining>=3){ const use=Math.min(remaining,6); rle.push({sym:16, extra:use-3, ebits:2}); remaining-=use; }
        while(remaining>0){ rle.push({sym:v}); remaining--; }
      }
      k+=run;
    }
    const clFreq=new Uint32Array(19); for(const r of rle) clFreq[r.sym]++;
    const clLen=huffLengths(clFreq,7);
    const ORDER=[16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
    let hclen=19; while(hclen>4 && clLen[ORDER[hclen-1]]===0) hclen--;
    function totalBits(litL, distL, headerBits){
      let bits=headerBits;
      for(const t of btoks){ if(t.lit!==undefined) bits+=litL[t.lit]; else { const lc=lenCode(t.len); bits+=litL[lc]+LEN_EXTRA[lenCodeIdx(t.len)]; const dc=distCode(t.dist); bits+=distL[dc]+DIST_EXTRA[dc]; } }
      bits+=litL[256];
      return bits;
    }
    const FIXED_LIT=new Uint8Array(288); for(let k=0;k<144;k++)FIXED_LIT[k]=8; for(let k=144;k<256;k++)FIXED_LIT[k]=9; for(let k=256;k<280;k++)FIXED_LIT[k]=7; for(let k=280;k<288;k++)FIXED_LIT[k]=8;
    const FIXED_DIST=new Uint8Array(32).fill(5);
    const dynHeaderBits=3+5+5+4 + hclen*3 + rle.reduce((a,r)=>a+clLen[r.sym]+(r.ebits||0),0);
    const dynBits=totalBits(litLen, distLen, dynHeaderBits);
    const fixedBits=totalBits(FIXED_LIT, FIXED_DIST, 3);
    const useDyn=dynBits<=fixedBits;
    let useLitLen, useDistLen;
    if(useDyn){
      bw.bits(last,1); bw.bits(2,2);
      bw.bits(hlit-257,5); bw.bits(hdist-1,5); bw.bits(hclen-4,4);
      for(let k=0;k<hclen;k++) bw.bits(clLen[ORDER[k]],3);
      const clCodes=canonicalCodes(clLen);
      for(const r of rle){ bw.bits(revBits(clCodes[r.sym], clLen[r.sym]), clLen[r.sym]); if(r.ebits) bw.bits(r.extra, r.ebits); }
      useLitLen=litLen; useDistLen=distLen;
    } else {
      bw.bits(last,1); bw.bits(1,2);
      useLitLen=FIXED_LIT; useDistLen=FIXED_DIST;
    }
    const litCodes=canonicalCodes(useLitLen); const distCodes=canonicalCodes(useDistLen);
    for(const t of btoks){
      if(t.lit!==undefined){ bw.bits(revBits(litCodes[t.lit], useLitLen[t.lit]), useLitLen[t.lit]); }
      else { const lc=lenCode(t.len); bw.bits(revBits(litCodes[lc], useLitLen[lc]), useLitLen[lc]); const idx=lenCodeIdx(t.len); if(LEN_EXTRA[idx]) bw.bits(t.len-LEN_BASE[idx], LEN_EXTRA[idx]); const dc=distCode(t.dist); bw.bits(revBits(distCodes[dc], useDistLen[dc]), useDistLen[dc]); if(DIST_EXTRA[dc]) bw.bits(t.dist-DIST_BASE[dc], DIST_EXTRA[dc]); }
    }
    bw.bits(revBits(litCodes[256], useLitLen[256]), useLitLen[256]);
  });
  return bw.finish();
}
export function wrapZlib(data, deflateBytes){
  let a=1,b=0; for(let i=0;i<data.length;i++){ a=(a+data[i])%65521; b=(b+a)%65521; }
  const adler=((b<<16)|a)>>>0;
  const out=new Uint8Array(deflateBytes.length+6);
  out[0]=0x78; out[1]=0xDA;
  out.set(deflateBytes,2);
  new DataView(out.buffer).setUint32(out.length-4, adler);
  return out;
}
export function deflateCustom(data, {maxChain=0, goodLen=258}={}){
  return deflateCustomFull(data, {maxChain, goodLen}).stream;
}

/** Like deflateCustom, but also returns the tokenisation (the block splitter and the DP parser reuse it).
 *  Chain depth is a fixed function of the data size, so the result is deterministic: small streams get a
 *  very deep 32768-candidate search, large ones 8192. */
export function deflateCustomFull(data, {maxChain=0, goodLen=258}={}){
  const chain = maxChain>0 ? maxChain : (data.length<=1300000 ? 32768 : data.length>2000000 ? 6144 : 8192);
  const tokens=tokenize(data, chain, goodLen);
  const a=wrapZlib(data, encodeTokens(tokens, 131072));
  const b=wrapZlib(data, encodeTokens(tokens, 262144));
  return { stream: a.length<=b.length?a:b, tokens };
}
