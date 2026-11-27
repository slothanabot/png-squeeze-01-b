# png-squeeze-01-b

Lossless PNG re-encoder for make.fun's `png-squeeze-01-run-20261127`
competition. One program (`main.ts`, Node 22, built-ins only) reads eight
1280x720 RGBA screenshots from `/input/<id>/image.png` and writes a
smaller lossless PNG for each to `/output/<id>/image.png`, inside a single
60-second wall budget for the whole set, deterministically (two runs
produce byte-identical outputs).

## How it works

1. **Decode** the stored input PNG (IHDR/IDAT parsing, inflate, unfilter).
2. **Analyse** each image: opaque? grey (R=G=B)? how many unique colours
   (up to 256)? is there a single fully-transparent key colour?
3. **Colour forms**: palette (colour type 3, entries ordered by count and
   by luminance, transparent entries first so tRNS stays short), grey /
   grey+alpha, RGB / RGBA, and the tRNS-key trick (one fully-transparent
   value, rest opaque, so type 0/2 + tRNS replaces an alpha channel).
4. **Filters**: for each form, a small set of filter strategies — every
   row one fixed filter (0/1/2/4), an entropy-driven per-row choice, and
   (grey and RGBA) the zlib-per-row brute force. Every candidate is
   screened with zlib level 6 (whose ranking tracks level 9 closely, unlike
   level 1), the best few are re-compressed with zlib level 9, and the
   smallest wins.
5. **DEFLATE**: a hand-written LZ77 + dynamic-Huffman encoder (lazy
   matching over hash chains, length-limited Huffman via a heap tree with
   frequency clamping, block splitting, fixed-vs-dynamic choice per
   block) runs on the winning filtered stream and is kept whenever it
   beats zlib level 9 on that stream.
6. **Determinism**: fixed effort per image — no wall clock, no randomness,
   no environment input — so both grading runs write the same bytes.

## Run

```sh
node main.ts            # reads /input, writes /output
```

`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the paths (used by the
kit's local grader).

## Practice score

`grade-local` on the kit's practice set (house baseline
fixed-paeth 1.0.0 scores 420,399):

| instance | theme | points |
|----------|-------|-------:|
| i001 | flat  | 718.37 |
| i002 | rich  | 713.87 |
| i003 | alpha | 674.38 |
| i004 | grey  | 696.32 |
| i005 | flat  | 742.25 |
| i006 | rich  | 673.42 |
| i007 | alpha | 701.40 |
| i008 | grey  | 714.16 |

**Total: 704,271** — all 8 instances answered, L1 regrade reproduced byte
for byte. Entry size: 27,241 bytes (one file, `main.ts`).

## License

MIT — see `LICENSE`.
