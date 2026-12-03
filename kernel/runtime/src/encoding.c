// TextEncoder and TextDecoder (the WHATWG Encoding Standard). Freestanding.
//
// TextEncoder makes UTF-8: encode() and encodeInto(); lone surrogates
// become U+FFFD. TextDecoder reads UTF-8, UTF-16LE, UTF-16BE and
// windows-1252 (the standard's labels for each, so "latin1" and "ascii"
// are windows-1252, as in browsers and node). Malformed input becomes
// U+FFFD as the standard says, or a TypeError with `fatal`; a leading BOM
// is dropped unless `ignoreBOM`; with `{stream: true}` a sequence cut off at
// the end of one chunk is kept for the next. Messages are node's (without
// its "Received ..." endings). Other
// encodings are a RangeError. Not yet: subclassing.
#include "builtins.h"

JSOS_AGENT jsval jsos_global_TextEncoder, jsos_global_TextDecoder;
static JSOS_AGENT jsval proto_encoder, proto_decoder;

enum { ENC_UTF8, ENC_UTF16LE, ENC_UTF16BE, ENC_1252 };

enum {
  TD_ENCODING = OBJ_SLOTS,  // raw: ENC_*
  TD_FLAGS,                 // raw: TD_FATAL | TD_IGNORE_BOM | TD_BOM_DONE
  TD_PENDING,               // raw: a cut-off sequence, (count << 24) | its bytes, first byte highest
  TD_SLOTS,
};
enum { TD_FATAL = 1, TD_IGNORE_BOM = 2, TD_BOM_DONE = 4 };

JSOS_STATIC_STRING(s_utf8, "utf-8");
JSOS_STATIC_STRING(s_utf16le, "utf-16le");
JSOS_STATIC_STRING(s_utf16be, "utf-16be");
JSOS_STATIC_STRING(s_1252, "windows-1252");
JSOS_STATIC_STRING(s_encoding, "encoding");
JSOS_STATIC_STRING(s_fatal, "fatal");
JSOS_STATIC_STRING(s_ignore_bom, "ignoreBOM");
JSOS_STATIC_STRING(s_stream, "stream");
JSOS_STATIC_STRING(s_read, "read");
JSOS_STATIC_STRING(s_written, "written");
JSOS_STATIC_STRING(s_empty, "");

static jsval encoding_name(uint64_t e) {
  switch (e) {
  case ENC_UTF8: return JSOS_STR(s_utf8);
  case ENC_UTF16LE: return JSOS_STR(s_utf16le);
  case ENC_UTF16BE: return JSOS_STR(s_utf16be);
  default: return JSOS_STR(s_1252);
  }
}

// ---------------------------------------------------------------- TextEncoder

static jsval encoder_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, JSOS_UNUSED uint64_t argc,
                               JSOS_UNUSED const jsval *argv) {
  return jsos_new_object(JSOS_CLASS_TEXT_ENCODER, OBJ_SLOTS, proto_encoder);
}
NATIVE_CTOR(encoder_call, "TextEncoder", 0, encoder_construct) {
  jsos_throw_message("TypeError: Class constructor TextEncoder cannot be invoked without 'new'");
}

static void this_encoder(jsval self) {
  if (!js_is_object(self) || jsos_class(self) != JSOS_CLASS_TEXT_ENCODER)
    jsos_throw_message("TypeError: Receiver must be an instance of class TextEncoder");
}

NATIVE(encoder_encoding, "get encoding", 0) {
  this_encoder(self);
  return JSOS_STR(s_utf8);
}

// encode(input = ""): a Uint8Array of input's UTF-8.
NATIVE(encoder_encode, "encode", 0) {
  this_encoder(self);
  jsval s = ARG(0) == JS_UNDEFINED ? JSOS_STR(s_empty) : jsos_to_string(ARG(0));
  size_t n = jsos_string_to_utf8(s, 0);
  jsval t = jsos_typed_array_new(JSOS_TA_UINT8, n);
  jsos_string_to_utf8(s, jsos_ta_data(t));
  return t;
}

// encodeInto(source, destination): as much of source's UTF-8 as fits, whole
// characters only; {read: UTF-16 units read, written: bytes written}.
NATIVE(encoder_encode_into, "encodeInto", 2) {
  this_encoder(self);
  jsval s = jsos_to_string(ARG(0)), d = ARG(1);
  if (!jsos_is_typed_array(d) || jsos_slots(d)[TA_KIND] != JSOS_TA_UINT8)
    jsos_throw_message("TypeError: The \"dest\" argument must be an instance of Uint8Array.");
  uint8_t *out = jsos_ta_data(d);
  uint64_t cap = jsos_ta_length(d), w = 0;
  uint32_t len = jsos_string_length(s), r = 0;
  while (r < len) {
    uint32_t c = jsos_string_at(s, r), units = 1;
    if (c >= 0xD800 && c <= 0xDFFF) {
      uint32_t c2 = r + 1 < len ? jsos_string_at(s, r + 1) : 0;
      if (c <= 0xDBFF && c2 >= 0xDC00 && c2 <= 0xDFFF) c = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00), units = 2;
      else c = 0xFFFD;
    }
    uint64_t size = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    if (w + size > cap) break;
    if (size == 1) out[w] = (uint8_t)c;
    else if (size == 2) out[w] = (uint8_t)(0xC0 | c >> 6), out[w + 1] = (uint8_t)(0x80 | (c & 63));
    else if (size == 3)
      out[w] = (uint8_t)(0xE0 | c >> 12), out[w + 1] = (uint8_t)(0x80 | (c >> 6 & 63)), out[w + 2] = (uint8_t)(0x80 | (c & 63));
    else
      out[w] = (uint8_t)(0xF0 | c >> 18), out[w + 1] = (uint8_t)(0x80 | (c >> 12 & 63)),
      out[w + 2] = (uint8_t)(0x80 | (c >> 6 & 63)), out[w + 3] = (uint8_t)(0x80 | (c & 63));
    w += size;
    r += units;
  }
  jsval o = jsos_object_new();
  jsos_set(o, JSOS_STR(s_read), jsos_num(r));
  jsos_set(o, JSOS_STR(s_written), jsos_num((double)w));
  return o;
}

// ---------------------------------------------------------------- TextDecoder

// The standard's labels for the encodings we have.
static const struct {
  const char *label;
  uint8_t encoding;
} labels[] = {
    {"unicode-1-1-utf-8", ENC_UTF8}, {"unicode11utf8", ENC_UTF8},    {"unicode20utf8", ENC_UTF8},
    {"utf-8", ENC_UTF8},             {"utf8", ENC_UTF8},             {"x-unicode20utf8", ENC_UTF8},
    {"csunicode", ENC_UTF16LE},      {"iso-10646-ucs-2", ENC_UTF16LE}, {"ucs-2", ENC_UTF16LE},
    {"unicode", ENC_UTF16LE},        {"unicodefeff", ENC_UTF16LE},   {"utf-16", ENC_UTF16LE},
    {"utf-16le", ENC_UTF16LE},       {"unicodefffe", ENC_UTF16BE},   {"utf-16be", ENC_UTF16BE},
    {"ansi_x3.4-1968", ENC_1252},    {"ascii", ENC_1252},            {"cp1252", ENC_1252},
    {"cp819", ENC_1252},             {"csisolatin1", ENC_1252},      {"ibm819", ENC_1252},
    {"iso-8859-1", ENC_1252},        {"iso-ir-100", ENC_1252},       {"iso8859-1", ENC_1252},
    {"iso88591", ENC_1252},          {"iso_8859-1", ENC_1252},       {"iso_8859-1:1987", ENC_1252},
    {"l1", ENC_1252},                {"latin1", ENC_1252},           {"us-ascii", ENC_1252},
    {"windows-1252", ENC_1252},      {"x-cp1252", ENC_1252},
};

static int ascii_space(uint32_t c) { return c == 9 || c == 10 || c == 12 || c == 13 || c == 32; }

// get an encoding: the label without surrounding ASCII whitespace, ASCII
// case-insensitively; -1 if it names none we have.
static int find_encoding(jsval label) {
  uint32_t a = 0, b = jsos_string_length(label);
  while (a < b && ascii_space(jsos_string_at(label, a))) a++;
  while (b > a && ascii_space(jsos_string_at(label, b - 1))) b--;
  for (size_t k = 0; k < sizeof labels / sizeof labels[0]; k++) {
    const char *l = labels[k].label;
    uint32_t i = 0;
    for (; a + i < b && l[i]; i++) {
      uint32_t c = jsos_string_at(label, a + i);
      if (c >= 'A' && c <= 'Z') c += 32;
      if (c != (uint8_t)l[i]) break;
    }
    if (a + i == b && !l[i]) return labels[k].encoding;
  }
  return -1;
}

static int option(jsval options, jsval key) { return js_is_object(options) && jsos_truthy(jsos_get(options, key)); }

static jsval decoder_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  int e = ENC_UTF8;
  if (ARG(0) != JS_UNDEFINED) {
    jsval label = jsos_to_string(ARG(0));
    e = find_encoding(label);
    if (e < 0) jsos_throw_with("RangeError: The \"", label, "\" encoding is not supported");
  }
  jsval options = ARG(1);
  if (!js_is_nullish(options) && !js_is_object(options))
    jsos_throw_message("TypeError: The \"options\" argument must be of type object.");
  uint64_t flags = (option(options, JSOS_STR(s_fatal)) ? TD_FATAL : 0) | (option(options, JSOS_STR(s_ignore_bom)) ? TD_IGNORE_BOM : 0);
  jsval d = jsos_new_object(JSOS_CLASS_TEXT_DECODER, TD_SLOTS, proto_decoder);
  jsos_slots(d)[TD_ENCODING] = (uint64_t)e;
  jsos_slots(d)[TD_FLAGS] = flags;
  jsos_slots(d)[TD_PENDING] = 0;
  return d;
}
NATIVE_CTOR(decoder_call, "TextDecoder", 0, decoder_construct) {
  jsos_throw_message("TypeError: Class constructor TextDecoder cannot be invoked without 'new'");
}

static jsval this_decoder(jsval self) {
  if (!js_is_object(self) || jsos_class(self) != JSOS_CLASS_TEXT_DECODER)
    jsos_throw_message("TypeError: Value of \"this\" must be of type TextDecoder");
  return self;
}

NATIVE(decoder_encoding, "get encoding", 0) { return encoding_name(jsos_slots(this_decoder(self))[TD_ENCODING]); }
NATIVE(decoder_fatal, "get fatal", 0) { return jsos_slots(this_decoder(self))[TD_FLAGS] & TD_FATAL ? JS_TRUE : JS_FALSE; }
NATIVE(decoder_ignore_bom, "get ignoreBOM", 0) {
  return jsos_slots(this_decoder(self))[TD_FLAGS] & TD_IGNORE_BOM ? JS_TRUE : JS_FALSE;
}

// windows-1252's 0x80..0x9F (the rest is Latin-1).
static const uint16_t cp1252[32] = {
    0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160,
    0x2039, 0x0152, 0x008D, 0x017D, 0x008F, 0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022,
    0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x009D, 0x017E, 0x0178,
};

// The decoders: b[0..n) to UTF-16 at out (room for n + 1 units), returning
// the unit count. Errors are U+FFFD, or set *bad and stop under `fatal`. A
// sequence cut off at the end goes to *pending when streaming.
#define ERROR()                \
  do {                         \
    if (fatal) {               \
      *bad = 1;                \
      return m;                \
    }                          \
    out[m++] = 0xFFFD;         \
  } while (0)

static uint32_t keep(const uint8_t *b, uint64_t n) {
  uint32_t p = (uint32_t)n << 24;
  for (uint64_t i = 0; i < n; i++) p |= (uint32_t)b[i] << (16 - 8 * i);
  return p;
}

static uint64_t utf8(const uint8_t *b, uint64_t n, uint16_t *out, int fatal, int stream, uint32_t *pending, int *bad) {
  uint64_t m = 0, i = 0;
  while (i < n) {
    uint32_t c = b[i];
    if (c < 0x80) {
      out[m++] = (uint16_t)c;
      i++;
      continue;
    }
    int need = c >= 0xC2 && c <= 0xDF ? 1 : c >= 0xE0 && c <= 0xEF ? 2 : c >= 0xF0 && c <= 0xF4 ? 3 : 0;
    if (!need) {
      ERROR();
      i++;
      continue;
    }
    uint32_t cp = c & (0x3Fu >> need);
    int j = 1;
    for (; j <= need && i + j < n; j++) {
      uint32_t d = b[i + j];
      uint32_t lo = j == 1 && c == 0xE0 ? 0xA0 : j == 1 && c == 0xF0 ? 0x90 : 0x80;
      uint32_t hi = j == 1 && c == 0xED ? 0x9F : j == 1 && c == 0xF4 ? 0x8F : 0xBF;
      if (d < lo || d > hi) break;
      cp = cp << 6 | (d & 63);
    }
    if (j <= need) {
      // Cut off by the end (valid so far), or a byte that can't follow.
      if (i + j >= n && stream) {
        *pending = keep(b + i, n - i);
        return m;
      }
      ERROR();
      i += j;  // the byte that broke it starts over
      continue;
    }
    if (cp >= 0x10000) {
      out[m++] = (uint16_t)(0xD800 + ((cp - 0x10000) >> 10));
      out[m++] = (uint16_t)(0xDC00 + (cp & 0x3FF));
    } else out[m++] = (uint16_t)cp;
    i += need + 1;
  }
  return m;
}

static uint64_t utf16(const uint8_t *b, uint64_t n, int be, uint16_t *out, int fatal, int stream, uint32_t *pending, int *bad) {
  uint64_t m = 0, i = 0;
#define UNIT(k) (uint16_t)(be ? b[k] << 8 | b[(k) + 1] : b[(k) + 1] << 8 | b[k])
  while (i + 1 < n) {
    uint16_t u = UNIT(i);
    if (u >= 0xD800 && u <= 0xDBFF) {
      if (i + 3 < n) {
        uint16_t v = UNIT(i + 2);
        if (v >= 0xDC00 && v <= 0xDFFF) {
          out[m++] = u, out[m++] = v;
          i += 4;
        } else {
          ERROR();
          i += 2;  // v starts over
        }
        continue;
      }
      // A lead surrogate at the end, maybe with half of what follows.
      if (stream) *pending = keep(b + i, n - i);
      else ERROR();
      return m;
    }
    if (u >= 0xDC00 && u <= 0xDFFF) ERROR();
    else out[m++] = u;
    i += 2;
  }
#undef UNIT
  if (i < n) {
    if (stream) *pending = keep(b + i, 1);
    else ERROR();
  }
  return m;
}
#undef ERROR

// decode(input, options): input is a BufferSource or undefined (nothing).
NATIVE(decoder_decode, "decode", 0) {
  jsval d = this_decoder(self), options = ARG(1);
  if (!js_is_nullish(options) && !js_is_object(options))
    jsos_throw_message("TypeError: The \"options\" argument must be of type object.");
  int stream = option(options, JSOS_STR(s_stream));
  uint64_t len = 0;
  const uint8_t *in = 0;
  if (ARG(0) != JS_UNDEFINED) {
    in = jsos_buffer_source(ARG(0), &len);
    if (!in)
      jsos_throw_message("TypeError: The \"list\" argument must be an instance of SharedArrayBuffer, ArrayBuffer or ArrayBufferView.");
  }
  jsval *s = jsos_slots(d);
  uint64_t e = s[TD_ENCODING], flags = s[TD_FLAGS];
  uint32_t held = (uint32_t)s[TD_PENDING];
  uint64_t n = (held >> 24) + len;
  // The units out are at most one per byte (half for UTF-16), plus one.
  uint64_t most = (e == ENC_UTF16LE || e == ENC_UTF16BE ? n / 2 : n) + 1;
  if (most > JSOS_STRING_MAX + 1ull) jsos_throw_message("RangeError: Invalid string length");
  const uint8_t *b = in;
  if (held >> 24) {
    uint8_t *joined = jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)n));
    for (uint32_t k = 0; k < held >> 24; k++) joined[k] = (uint8_t)(held >> (16 - 8 * k));
    if (len) __builtin_memcpy(joined + (held >> 24), in, len);
    b = joined;
  }
  uint16_t *out = (uint16_t *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)(most * 2)));
  uint32_t pending = 0;
  int bad = 0, fatal = flags & TD_FATAL;
  uint64_t m = 0;
  if (e == ENC_UTF8) m = utf8(b, n, out, fatal, stream, &pending, &bad);
  else if (e == ENC_1252)
    for (; m < n; m++) out[m] = b[m] >= 0x80 && b[m] < 0xA0 ? cp1252[b[m] - 0x80] : b[m];
  else m = utf16(b, n, e == ENC_UTF16BE, out, fatal, stream, &pending, &bad);
  // A stream ends at a call without `stream`, or at an error.
  s[TD_PENDING] = bad ? 0 : pending;
  if (bad) {
    s[TD_FLAGS] = flags & ~(uint64_t)TD_BOM_DONE;
    jsos_throw_message(e == ENC_UTF8 ? "TypeError: The encoded data was not valid for encoding utf-8"
                       : e == ENC_UTF16LE ? "TypeError: The encoded data was not valid for encoding utf-16le"
                                          : "TypeError: The encoded data was not valid for encoding utf-16be");
  }
  uint64_t from = 0;
  if (e != ENC_1252 && !(flags & (TD_IGNORE_BOM | TD_BOM_DONE)) && m) {
    if (out[0] == 0xFEFF) from = 1;
    flags |= TD_BOM_DONE;
  }
  s[TD_FLAGS] = stream ? flags : flags & ~(uint64_t)TD_BOM_DONE;
  return jsos_string_utf16(out + from, (uint32_t)(m - from));
}

// ---------------------------------------------------------------- setup

// WebIDL's attributes and operations are enumerable.
static void getter(jsval o, jsval name, const jsos_fn_desc *d) {
  jsos_define_getter(o, name, jsos_closure_new(d, JS_UNDEFINED), JSOS_ATTR_CONFIGURABLE | JSOS_ATTR_ENUMERABLE);
}
static void method(jsval o, const jsos_fn_desc *d) {
  jsos_define(o, js_from_cell((jsos_cell *)d->name), jsos_closure_new(d, JS_UNDEFINED), JSOS_ATTR_DEFAULT);
}

// In node's order.
void jsos_encoding_init(void) {
  jsval *roots[] = {&proto_encoder, &proto_decoder, &jsos_global_TextEncoder, &jsos_global_TextDecoder};
  for (size_t i = 0; i < sizeof roots / sizeof roots[0]; i++) jsos_gc_add_root(roots[i]);

  proto_encoder = jsos_object_new();
  jsos_global_TextEncoder = jsos_make_constructor(&encoder_call_desc, proto_encoder);
  getter(proto_encoder, JSOS_STR(s_encoding), &encoder_encoding_desc);
  method(proto_encoder, &encoder_encode_desc);
  method(proto_encoder, &encoder_encode_into_desc);
  jsos_to_string_tag(proto_encoder, "TextEncoder");

  proto_decoder = jsos_object_new();
  jsos_global_TextDecoder = jsos_make_constructor(&decoder_call_desc, proto_decoder);
  method(proto_decoder, &decoder_decode_desc);
  getter(proto_decoder, JSOS_STR(s_encoding), &decoder_encoding_desc);
  getter(proto_decoder, JSOS_STR(s_fatal), &decoder_fatal_desc);
  getter(proto_decoder, JSOS_STR(s_ignore_bom), &decoder_ignore_bom_desc);
  jsos_to_string_tag(proto_decoder, "TextDecoder");
}
