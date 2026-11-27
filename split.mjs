// Zopfli-style block splitting on top of this entry's greedy deflate tokens (this entry's own work).
// Segment cost = exact payload bits under the segment's own Huffman lengths (from segment frequencies)
// + the encoder's real dynamic-header bit count (replicated RLE-of-lengths computation), min'd with the
// fixed-Huffman alternative, exactly as repo encodeTokens chooses per block. A DP over candidate split
// positions (token indices) minimises total cost + per-block penalty; several penalties are tried and the
// winner is chosen by the ACTUAL encoded size.
import { huffLengths, canonicalCodes, lenCode, lenCodeIdx, distCode } from './deflate.mjs';

const LEN_BASE=[3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA=[0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE=[1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA=[0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const FIXED_LIT=new Uint8Array(288); for(let k=0;k<144;k++)FIXED_LIT[k]=8; for(let k=144;k<256;k++)FIXED_LIT[k]=9; for(let k=256;k<280;k++)FIXED_LIT[k]=7; for(let k=280;k<288;k++)FIXED_LIT[k]=8;
const ORDER=[16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
function revBits(code,len){ let r=0; for(let i=0;i<len;i++) r=(r<<1)|((code>>i)&1); return r; }
class BitWriter{ constructor(){ this.bytes=[]; this.acc=0; this.nbits=0; }
  bits(val,len){ this.acc|=val<<this.nbits; this.nbits+=len; while(this.nbits>=8){ this.bytes.push(this.acc&255); this.acc>>>=8; this.nbits-=8; } }
  finish(){ if(this.nbits){ this.bytes.push(this.acc&255); this.acc=0; this.nbits=0; } return Uint8Array.from(this.bytes); } }

/** Dynamic header size in bits for the given code-length arrays, replicating repo encodeTokens exactly. */
export function dynHeaderBits(litLen, distLen){
  let hlit=286; while(hlit>257 && litLen[hlit-1]===0) hlit--;
  let hdist=30; while(hdist>1 && distLen[hdist-1]===0) hdist--;
  const seq=[]; for(let k=0;k<hlit;k++) seq.push(litLen[k]); for(let k=0;k<hdist;k++) seq.push(distLen[k]);
  const rle=[];
  for(let k=0;k<seq.length;){
    const v=seq[k]; let run=1; while(k+run<seq.length && seq[k+run]===v) run++;
    let rem=run;
    if(v===0){
      while(rem>=11){ const u=Math.min(rem,138); rle.push({sym:18,ebits:7}); rem-=u; }
      if(rem>=3){ rle.push({sym:17,ebits:3}); rem=0; }
      while(rem>0){ rle.push({sym:0,ebits:0}); rem--; }
    } else {
      rle.push({sym:v,ebits:0}); rem--;
      while(rem>=3){ const u=Math.min(rem,6); rle.push({sym:16,ebits:2}); rem-=u; }
      while(rem>0){ rle.push({sym:v,ebits:0}); rem--; }
    }
    k+=run;
  }
  const clFreq=new Uint32Array(19); for(const r of rle) clFreq[r.sym]++;
  const clLen=huffLengths(clFreq,7);
  let hclen=19; while(hclen>4 && clLen[ORDER[hclen-1]]===0) hclen--;
  return { bits: 3+5+5+4 + hclen*3 + rle.reduce((a,r)=>a+clLen[r.sym]+r.ebits,0), hlit, hdist, rle, clLen, hclen };
}

/** Encode tokens[a..b) as ONE deflate block (isLast flag), replicating repo encodeTokens' per-block logic. */
function encodeBlock(bw, toks, a, b, isLast){
  const litFreq=new Uint32Array(288); const distFreq=new Uint32Array(32);
  for(let i=a;i<b;i++){ const t=toks[i]; if(t.lit!==undefined) litFreq[t.lit]++; else { litFreq[lenCode(t.len)]++; distFreq[distCode(t.dist)]++; } }
  litFreq[256]++;
  const litLen=huffLengths(litFreq,15); const distLen=huffLengths(distFreq,15);
  const hdr=dynHeaderBits(litLen, distLen);
  function totalBits(litL, distL, headerBits){
    let bits=headerBits;
    for(let i=a;i<b;i++){ const t=toks[i]; if(t.lit!==undefined) bits+=litL[t.lit]; else { bits+=litL[lenCode(t.len)]+LEN_EXTRA[lenCodeIdx(t.len)]+distL[distCode(t.dist)]+DIST_EXTRA[distCode(t.dist)]; } }
    return bits+litL[256];
  }
  const dynBits=totalBits(litLen, distLen, hdr.bits);
  const fixedBits=totalBits(FIXED_LIT, new Uint8Array(32).fill(5), 3);
  let useLitLen, useDistLen;
  if(dynBits<=fixedBits){
    bw.bits(isLast,1); bw.bits(2,2);
    bw.bits(hdr.hlit-257,5); bw.bits(hdr.hdist-1,5); bw.bits(hdr.hclen-4,4);
    for(let k=0;k<hdr.hclen;k++) bw.bits(hdr.clLen[ORDER[k]],3);
    const clCodes=canonicalCodes(hdr.clLen);
    // need the RLE entries with their extra values: rebuild with values (dynHeaderBits dropped them) — recompute:
    const seq=[]; for(let k=0;k<hdr.hlit;k++) seq.push(litLen[k]); for(let k=0;k<hdr.hdist;k++) seq.push(distLen[k]);
    const rleV=[];
    for(let k=0;k<seq.length;){
      const v=seq[k]; let run=1; while(k+run<seq.length && seq[k+run]===v) run++;
      let rem=run;
      if(v===0){
        while(rem>=11){ const u=Math.min(rem,138); rleV.push({sym:18,extra:u-11,ebits:7}); rem-=u; }
        if(rem>=3){ rleV.push({sym:17,extra:rem-3,ebits:3}); rem=0; }
        while(rem>0){ rleV.push({sym:0,ebits:0}); rem--; }
      } else {
        rleV.push({sym:v,ebits:0}); rem--;
        while(rem>=3){ const u=Math.min(rem,6); rleV.push({sym:16,extra:u-3,ebits:2}); rem-=u; }
        while(rem>0){ rleV.push({sym:v,ebits:0}); rem--; }
      }
      k+=run;
    }
    for(const r of rleV){ bw.bits(revBits(clCodes[r.sym], hdr.clLen[r.sym]), hdr.clLen[r.sym]); if(r.ebits) bw.bits(r.extra, r.ebits); }
    useLitLen=litLen; useDistLen=distLen;
  } else {
    bw.bits(isLast,1); bw.bits(1,2);
    useLitLen=FIXED_LIT; useDistLen=new Uint8Array(32).fill(5);
  }
  const litCodes=canonicalCodes(useLitLen); const distCodes=canonicalCodes(useDistLen);
  for(let i=a;i<b;i++){ const t=toks[i];
    if(t.lit!==undefined){ bw.bits(revBits(litCodes[t.lit], useLitLen[t.lit]), useLitLen[t.lit]); }
    else { const lc=lenCode(t.len); bw.bits(revBits(litCodes[lc], useLitLen[lc]), useLitLen[lc]); const idx=lenCodeIdx(t.len); if(LEN_EXTRA[idx]) bw.bits(t.len-LEN_BASE[idx], LEN_EXTRA[idx]); const dc=distCode(t.dist); bw.bits(revBits(distCodes[dc], useDistLen[dc]), useDistLen[dc]); if(DIST_EXTRA[dc]) bw.bits(t.dist-DIST_BASE[dc], DIST_EXTRA[dc]); }
  }
  bw.bits(revBits(litCodes[256], useLitLen[256]), useLitLen[256]);
}

/** Encode tokens with explicit split points (token indices, ascending, excluding 0 and tokens.length). */
export function encodeTokensSplit(tokens, splits){
  const bw=new BitWriter();
  const bounds=[0, ...splits, tokens.length];
  for(let s=0;s<bounds.length-1;s++) encodeBlock(bw, tokens, bounds[s], bounds[s+1], s===bounds.length-2);
  return bw.finish();
}

/** Precompute per-token code indices and extra bits, plus candidate-boundary prefix frequencies. */
function prepare(tokens, candIdx){
  const n=tokens.length;
  const litSym=new Int16Array(n); const distSym=new Int16Array(n); const extra=new Float64Array(n);
  for(let i=0;i<n;i++){ const t=tokens[i];
    if(t.lit!==undefined){ litSym[i]=t.lit; distSym[i]=-1; extra[i]=0; }
    else { litSym[i]=lenCode(t.len); distSym[i]=distCode(t.dist); extra[i]=LEN_EXTRA[lenCodeIdx(t.len)]+DIST_EXTRA[distSym[i]]; }
  }
  // prefix freq at candidate boundaries: candIdx is array of token positions (incl 0 and n)
  const C=candIdx.length;
  const prefLit=new Array(C); const prefDist=new Array(C); const prefExtra=new Float64Array(C);
  let lf=new Uint32Array(288), df=new Uint32Array(32), ex=0, p=0;
  for(let c=0;c<C;c++){
    while(p<candIdx[c]){ lf[litSym[p]]++; if(distSym[p]>=0) df[distSym[p]]++; ex+=extra[p]; p++; }
    prefLit[c]=lf.slice(); prefDist[c]=df.slice(); prefExtra[c]=ex;
  }
  return { prefLit, prefDist, prefExtra };
}

/** Exact segment cost in bits between candidate boundaries ci<cj (min of dynamic/fixed, as the encoder picks). */
function segCost(prep, ci, cj){
  const litF=new Uint32Array(288); const distF=new Uint32Array(32);
  const a=prep.prefLit[ci], b=prep.prefLit[cj], da=prep.prefDist[ci], db=prep.prefDist[cj];
  for(let k=0;k<288;k++) litF[k]=b[k]-a[k];
  for(let k=0;k<32;k++) distF[k]=db[k]-da[k];
  litF[256]++;
  const extraBits=prep.prefExtra[cj]-prep.prefExtra[ci];
  const litLen=huffLengths(litF,15); const distLen=huffLengths(distF,15);
  let dyn= dynHeaderBits(litLen, distLen).bits + extraBits + litLen[256];
  for(let k=0;k<288;k++) if(litF[k]) dyn+=litF[k]*litLen[k];
  for(let k=0;k<32;k++) if(distF[k]) dyn+=distF[k]*distLen[k];
  let fixed=3 + extraBits + 7;
  for(let k=0;k<288;k++) if(litF[k]) fixed+=litF[k]*FIXED_LIT[k];
  for(let k=0;k<32;k++) if(distF[k]) fixed+=distF[k]*5;
  return Math.min(dyn, fixed);
}

/** DP over candidate positions; returns split token indices for the given per-block penalty (bits). */
export function findSplits(tokens, { maxCand=110, penalty=0 }={}){
  const n=tokens.length;
  const step=Math.max(256, Math.ceil(n/maxCand));
  const cand=[0];
  for(let i=step;i<n;i+=step) cand.push(i);
  if(cand[cand.length-1]!==n) cand.push(n);
  const prep=prepare(tokens, cand);
  const C=cand.length;
  const dp=new Float64Array(C).fill(Infinity); dp[0]=0;
  const from=new Int32Array(C).fill(-1);
  const costCache=new Map();
  const cost=(i,j)=>{ const key=i*C+j; let v=costCache.get(key); if(v===undefined){ v=segCost(prep,i,j); costCache.set(key,v); } return v; };
  for(let j=1;j<C;j++){
    for(let i=0;i<j;i++){
      const v=dp[i]+cost(i,j)+penalty;
      if(v<dp[j]){ dp[j]=v; from[j]=i; }
    }
  }
  const splits=[]; let j=C-1;
  while(j>0){ const i=from[j]; if(i>0) splits.push(cand[i]); j=i; }
  splits.reverse();
  return { splits, estBits: dp[C-1], candCount: C };
}

/** Multi-penalty DP sharing one candidate/cost computation. Returns [{penalty, splits, estBits}]. */
export function findSplitsMulti(tokens, penalties, { maxCand=110 }={}){
  const n=tokens.length;
  const step=Math.max(256, Math.ceil(n/maxCand));
  const cand=[0];
  for(let i=step;i<n;i+=step) cand.push(i);
  if(cand[cand.length-1]!==n) cand.push(n);
  const prep=prepare(tokens, cand);
  const C=cand.length;
  const costs=new Float64Array(C*C).fill(-1);
  const cost=(i,j)=>{ const k=i*C+j; if(costs[k]<0) costs[k]=segCost(prep,i,j); return costs[k]; };
  return penalties.map((penalty)=>{
    const dp=new Float64Array(C).fill(Infinity); dp[0]=0;
    const from=new Int32Array(C).fill(-1);
    for(let j=1;j<C;j++) for(let i=0;i<j;i++){
      const v=dp[i]+cost(i,j)+penalty;
      if(v<dp[j]){ dp[j]=v; from[j]=i; }
    }
    const splits=[]; let j=C-1;
    while(j>0){ const i=from[j]; if(i>0) splits.push(cand[i]); j=i; }
    splits.reverse();
    return { penalty, splits, estBits: dp[C-1] };
  });
}
