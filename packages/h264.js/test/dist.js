// Where the tests find the compiled decoder: ../dist, or H264_DIST (an
// absolute path, or one from this directory), so that several people can
// build and test in one tree:
//   tsc -p . --outDir tmp/ME/dist && H264_DIST=../tmp/ME/dist node --test test/
const dir = process.env.H264_DIST ?? "../dist";

/** The module `name` ("cavlc.js", "samples/intra.js") as it was compiled. */
export function load(name) {
  return import(new URL(`${dir}/${name}`, import.meta.url).href);
}
