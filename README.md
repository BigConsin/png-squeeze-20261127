# png-squeeze — Squeeze screenshots into the smallest PNG

[![make.fun](https://img.shields.io/badge/make.fun-png--squeeze--01--run--20261127-blue)](https://make.fun/c/png-squeeze-01-run-20261127)

Entry for the make.fun bounty **png-squeeze-01-run-20261127** ("Squeeze screenshots into the smallest PNG", $100, deadline 2026-11-29 13:00 Beijing).

`main.ts` (Node 22, built-in modules only) re-encodes each 1280×720 RGBA screenshot losslessly — every pixel's red, green, blue and alpha decode exactly, a fully transparent pixel's colour too — in as few bytes as it can:

- **Colour-type reduction**: palette (type 3, transparent entries first, ordered by count and by luminance) when the image has at most 256 colours; grey (0) or grey+alpha (4) when every pixel is grey; RGB (2) or RGBA (6) otherwise; a single fully transparent value keyed with tRNS instead of an alpha channel when that is exact.
- **Filter search**: every row unfiltered, each fixed filter (None/Sub/Up/Average/Paeth), per-row minimum-sum and fewest-distinct-pairs heuristics, and — for the lightest form — a brute-force per-row search that compresses each row trial against the preceding 32 KiB.
- **DEFLATE weighing**: candidates are screened with zlib level 6; the finalists are re-weighed at level 9 under default and filtered strategies, and the smallest stream (counting PLTE/tRNS chunks) is written as a single-IDAT PNG holding only IHDR, PLTE, tRNS, IDAT and IEND chunks.
- **Deep-search deflate** (`deflate.mjs`, this entry's own compressor): a lazy LZ77 tokeniser that searches up to 16,384 hash-chain candidates a position — far deeper than zlib's search — with per-block dynamic/fixed Huffman tables chosen by exact bit count and 128 KiB / 256 KiB block splits both tried. It runs on both finalists and is used only when smaller than every zlib stream.
- **Block splitting** (`split.mjs`): zopfli-style split points for the winning tokenisation, chosen by a DP whose segment costs are the encoder's exact payload bits under the segment's own Huffman table plus its real dynamic-header size.
- **Optimal parse** (`dp.mjs`): for small, match-dense streams, a zopfli-style DP over per-position cheapest-distance matches with an iterated Huffman cost model — worth several percent on grey data.
- **WASM optimal parse** (`wasm.mjs` + `core.c`): the same match precompute and DP parse compiled from C to WebAssembly (embedded in `wasm.mjs` as base64; `core.c` is its source), so the optimal parse — 4 cost-model iterations, then a block-split trial — runs on *every* stream, not just small ones. The match candidates are stored as a per-position Pareto frontier of (length-bucket, distance) pairs and expanded back to the full transition set inside the parse by the prefix property, which keeps the working set small on match-dense data. On 3-4 bytes-per-pixel data the deep-search deflate still gets a trial whenever the parse wins narrowly or not at all: its far deeper match search is the one machinery that can beat the parse's candidate set.
- A deterministic work budget (charged in input-size units, never the clock) degrades the heaviest phases if a set is far heavier than the practice set, keeping the run inside the wall budget.

Deterministic: every choice is a fixed function of the pixels — no clock, no environment, no network. Runs the whole set of 8 in well under the 60-second wall.

Practice set (kit): **737,178 / 1,000,000**, all 8 instances exact — the house baseline fixed-paeth 1.0.0 scores about 420,000 on the same set, and make.fun's scale compressor corresponds to 666,667.

## Layout

- `main.ts` — the entry point (`node /bot/main.ts`, reads `/input/<id>/image.png`, writes `/output/<id>/image.png`; `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override locally)
- `scale.mjs` — the form/filter screen and the finalist weighing (derived from make.fun's scale compressor, MIT; see NOTICE)
- `deflate.mjs` — this entry's own deep-search DEFLATE compressor
- `split.mjs` — this entry's own zopfli-style block splitter
- `dp.mjs` — this entry's own zopfli-style optimal-parse DEFLATE
- `wasm.mjs` / `core.c` — this entry's own WebAssembly optimal-parse core (C source and its base64-embedded build)
- `png.mjs` — the contest's PNG codec (make.fun, MIT; see NOTICE)

## Licence

MIT — see `LICENSE` and `NOTICE`.
