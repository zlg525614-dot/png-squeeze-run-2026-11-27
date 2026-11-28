# Lossless PNG squeezer — 27 November 2026 run

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/zlg525614-dot/png-squeeze-run-2026-11-27/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/zlg525614-dot/png-squeeze-run-2026-11-27/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Re-encodes 1280×720 RGBA screenshots as the smallest valid PNG it can, losslessly, within a fixed work budget (deterministic: no clock reads, two runs produce identical bytes). Built for [make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).

Local practice score on the kit's published practice set: **723,137 / 1,000,000** (all 8 instances pixel-exact), against the house fixed-paeth baseline's 420,399.

## How it works

Per image it:

1. **Reduces the colour form** — palette (≤256 colours, in count and luminance order), grey, grey+alpha, RGB, RGBA, or a tRNS-keyed form when every non-opaque pixel is one transparent value.
2. **Picks a per-row filter strategy** — fixed None/Paeth, adaptive min-sum / fewest-distinct-pairs, or brute force by actual deflate cost — screened by zlib level 6.
3. **Compresses with a custom optimal-parsing deflate** — hash-chain LZ77 (longest and cheapest match per position), shortest-path parse over symbol-boundary match lengths, dynamic Huffman codes (length-limited), and cost-refined block splitting — keeping whichever of it and zlib level 9 is smaller.

## Run

```sh
node main.ts
```

It reads `/input/<id>/image.png` for each instance and writes `/output/<id>/image.png` (or set `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` for a local run). Requires Node 22+; no dependencies, no network.

## Licence

MIT. See [LICENSE](LICENSE).

---

<sub>Entered on [make.fun](https://make.fun/?ref=3p1xdg1h&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
