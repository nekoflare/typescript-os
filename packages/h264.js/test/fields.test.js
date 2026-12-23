// jsosc's runtime keeps objects of up to 64 fields quick to read, and makes
// hash tables of bigger ones (kernel/runtime/src/object.c, MAX_SHAPED).
import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./dist.js";

test("no object of the decoder has too many fields", async () => {
  const { Sps, Pps, SliceHeader } = await load("params.js");
  const { Context } = await load("context.js");
  const { Decoder } = await load("decoder.js");
  const { Picture } = await load("picture.js");
  const { MbInfo } = await load("mbinfo.js");
  const all = [Sps, Pps, SliceHeader, Context, Decoder].map((C) => new C());
  all.push(new Picture(all[0]), new MbInfo(1));
  for (const o of all.concat(all.flatMap(Object.values)))
    if (typeof o === "object" && o !== null && !ArrayBuffer.isView(o))
      if (!Array.isArray(o))
        assert.ok(
          Object.keys(o).length <= 64,
          `${o.constructor.name} has ${Object.keys(o).length} fields`,
        );
});
