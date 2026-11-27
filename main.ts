// png-squeeze entry: re-encode each screenshot losslessly in as few bytes as we can.
//
// For every instance: decode the stored RGBA PNG (png.mjs, the contest's own codec), screen every lossless
// form of the image (palette / grey / grey+alpha / RGB / RGBA / tRNS key, each with fixed and per-row adaptive
// filters including a brute-force per-row search) first at zlib level 6 and then, for the lightest few, at
// level 9 under several strategies (scale.mjs screenBest); then our own deflate machinery — a deep-search
// greedy deflate (deflate.mjs), zopfli-style block splitting (split.mjs) and, for small match-dense streams,
// a zopfli-style optimal parse (dp.mjs) — is weighed on the finalists and used only when smaller. Write the
// smallest PNG. Deterministic: every choice is a fixed function of the pixels, never of the clock or the
// environment; a deterministic work budget degrades the heaviest phases if a set is far heavier than usual.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './png.mjs';
import { pngOfForm, screenBest } from './scale.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const budget = { spent: 0 };
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const best = screenBest(image.rgba, image.width, image.height, budget);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, best.form, best.zlib));
}
