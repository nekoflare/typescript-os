// jsvpx (https://github.com/jscodec/jsvpx, MIT: LICENSE here; libvpx's
// LICENSE-VP8), a JavaScript port of libvpx's VP8 decoder, vendored as ES
// modules so jsosc compiles its functions as top-level functions: direct
// calls, inlining, unboxed numbers and typed array views (the npm build is
// one minified webpack bundle of closures). The hot paths are rewritten for
// that (see README.md here); the rest is jsvpx's code as it was.
import { vpx_codec_ctx_t } from "./vpx/vpx_codec.js";
import vpx_codec_vp8_js from "./vp8/vp8_js_iface.js";

/** A decoded frame: I420 planes in one buffer, which the decoder reuses for later frames. */
export type VpxImage = {
  /** Display size. */
  d_w: number;
  d_h: number;
  img_data: Uint8Array;
  /** Where the Y, U and V planes start in img_data, and their strides. */
  planes_off: Int32Array;
  stride: Int32Array;
};

export default class JsVpx {
  // jsvpx is untyped (@ts-nocheck), its structures plain objects.
  private ctx: any = new vpx_codec_ctx_t();

  constructor() {
    const ctx = this.ctx;
    ctx.iface = vpx_codec_vp8_js;
    ctx.name = vpx_codec_vp8_js.name;
    ctx.priv = null;
    ctx.config.dec = null;
    vpx_codec_vp8_js.init(ctx, null);
  }

  /** Decodes one VP8 frame; the frame to show, or undefined (an invisible frame). */
  decode(frame: Uint8Array): VpxImage | undefined {
    const ctx = this.ctx;
    ctx.iface.dec.decode(ctx.priv, frame, frame.length, undefined, undefined);
    return ctx.iface.dec.get_frame(ctx, null) || undefined;
  }
}
