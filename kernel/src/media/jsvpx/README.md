# jsvpx, vendored

[jsvpx](https://github.com/jscodec/jsvpx) 0.0.4 (MIT, `LICENSE`; libvpx's
`LICENSE-VP8`), a JavaScript port of libvpx's VP8 decoder (by way of
dixie), taken from its sources rather than npm's build. That build is one
minified webpack bundle, in which every function is a closure. jsosc calls
those indirectly and never inlines or types them.

What changed:

- The CommonJS modules are ES modules (`require` became `import`,
  `module.exports` became `export`), `.ts` files with `// @ts-nocheck`;
  `vpx/vpx_decoder.js` is gone and `index.ts` does what it and the npm
  entry point did. Duplicate declarations, which CommonJS allowed, are
  removed.
- `vp8/common/idctllm.ts`: `vp8_short_idct4x4llm_c` is rewritten with the
  same arithmetic, so that jsosc indexes its arrays directly: parameters are
  never reassigned, there are no aliases of arrays and no `data_32`
  property, and the two passes are functions of their own. Each pass works
  over arrays of a single kind, so jsosc compiles one copy per kind instead
  of one that switches on the kind at every access. Blocks with only a DC
  coefficient take libvpx's `dc_only_idct_add` shortcut, which gives the
  same pixels.

Output is checked against npm's build under node: every pixel of every frame
of `media/test-vp8.webm` and `media/bad-apple.webm` is the same.
