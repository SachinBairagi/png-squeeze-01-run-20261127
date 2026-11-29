# png-squeeze-01-run-20261127

Lossless PNG re-encoder for the make.fun "Squeeze screenshots into the smallest PNG" bounty.

`main.ts` (Node 22, built-ins only) reads each `/input/<id>/image.png` (1280x720 RGBA) and writes the same image losslessly as `/output/<id>/image.png` in as few bytes as possible:

- Colour-type reduction per instance: palette (type 3 + tRNS) when the image uses at most 256 distinct RGBA colours, grey (type 0) when it is opaque grey, grey+alpha (type 4) when grey with transparency, RGB (type 2) when opaque, otherwise RGBA (type 6).
- Palette entries tried in first-occurrence order and in frequency order; the smaller output wins.
- Adaptive per-row filtering: each row tries None/Sub/Up/Average/Paeth and keeps the one with the lowest sum of absolute signed-byte costs.
- zlib level 9, memLevel 9, tried with the default and filtered strategies; the smaller stream wins.
- Deterministic: a fixed candidate set, no clock reads, no environment-dependent choices, so two runs produce identical bytes.
