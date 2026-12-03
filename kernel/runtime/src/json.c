// The JSON object: JSON.parse and JSON.stringify. Freestanding.
//
// Both follow the spec's algorithms; the error messages are V8's, so the
// same programs print the same thing under node.
#include "bigint.h"
#include "builtins.h"
#include "number.h"

JSOS_AGENT jsval jsos_global_JSON;
extern JSOS_AGENT jsval jsos_global_TypeError, jsos_global_SyntaxError;

// Throws a new `ctor` error whose message is the string `msg`, however long
// (jsos_throw_with's messages are cut short).
_Noreturn static void throw_error(jsval ctor, jsval msg) { jsos_throw(jsos_construct(ctor, 1, &msg, "Error")); }

JSOS_STATIC_STRING(s_empty, "");
JSOS_STATIC_STRING(s_toJSON, "toJSON");
JSOS_STATIC_STRING(s_constructor, "constructor");
JSOS_STATIC_STRING(s_name, "name");

// ---------------------------------------------------------------- string builder

// UTF-16 code units in a GC byte cell (found by the conservative stack scan
// through `cell` or `u`), made a string at the end.
typedef struct {
  jsos_cell *cell;
  uint16_t *u;
  uint32_t n, cap;
} sb;

static void sb_init(sb *b) {
  b->cap = 64;
  b->n = 0;
  b->cell = jsos_gc_alloc(JSOS_CELL_BYTES, b->cap * 2);
  b->u = (uint16_t *)jsos_cell_bytes(b->cell);
}

static void sb_reserve(sb *b, uint32_t more) {
  if ((uint64_t)b->n + more > JSOS_STRING_MAX) jsos_throw_message("RangeError: Invalid string length");
  if (b->n + more <= b->cap) return;
  uint32_t cap = b->cap;
  while (cap < b->n + more) cap *= 2;
  if (cap > JSOS_STRING_MAX) cap = JSOS_STRING_MAX;
  jsos_cell *c = jsos_gc_alloc(JSOS_CELL_BYTES, cap * 2);
  __builtin_memcpy(jsos_cell_bytes(c), b->u, (size_t)b->n * 2);
  b->cell = c;
  b->u = (uint16_t *)jsos_cell_bytes(c);
  b->cap = cap;
}

static void sb_push(sb *b, uint16_t c) {
  sb_reserve(b, 1);
  b->u[b->n++] = c;
}

static void sb_ascii(sb *b, const char *s) {
  for (; *s; s++) sb_push(b, (uint8_t)*s);
}

static void sb_str(sb *b, jsval s) {
  uint32_t n = jsos_string_length(s);
  sb_reserve(b, n);
  for (uint32_t i = 0; i < n; i++) b->u[b->n++] = jsos_string_at(s, i);
}

static void sb_str_range(sb *b, jsval s, uint32_t from, uint32_t to) {
  for (uint32_t i = from; i < to; i++) sb_push(b, jsos_string_at(s, i));
}

static void sb_uint(sb *b, uint64_t v) {
  char buf[24];
  int n = 0;
  do buf[n++] = (char)('0' + v % 10); while ((v /= 10) != 0);
  while (n) sb_push(b, (uint8_t)buf[--n]);
}

static jsval sb_done(sb *b) { return jsos_string_utf16(b->u, b->n); }

// ---------------------------------------------------------------- JSON.stringify

typedef struct {
  jsval replacer;       // a function, or undefined
  jsval property_list;  // an array of strings, or undefined
  jsval gap;            // a string, maybe empty
  // The objects being serialized, outermost first, with the key each was
  // reached by (for the circular structure message).
  jsos_cell *stack, *keys;
  uint32_t depth, cap;
  sb out;
} stringifier;

static void quote(sb *b, jsval s) {
  static const char hex[] = "0123456789abcdef";
  uint32_t n = jsos_string_length(s);
  sb_push(b, '"');
  for (uint32_t i = 0; i < n; i++) {
    uint16_t c = jsos_string_at(s, i);
    const char *esc = 0;
    switch (c) {
      case '\b': esc = "\\b"; break;
      case '\t': esc = "\\t"; break;
      case '\n': esc = "\\n"; break;
      case '\f': esc = "\\f"; break;
      case '\r': esc = "\\r"; break;
      case '"': esc = "\\\""; break;
      case '\\': esc = "\\\\"; break;
    }
    if (esc) {
      sb_ascii(b, esc);
      continue;
    }
    int lone = 0;
    if (c >= 0xD800 && c <= 0xDBFF) {
      if (i + 1 < n && jsos_string_at(s, i + 1) >= 0xDC00 && jsos_string_at(s, i + 1) <= 0xDFFF) {
        sb_push(b, c);
        sb_push(b, jsos_string_at(s, ++i));
        continue;
      }
      lone = 1;
    } else if (c >= 0xDC00 && c <= 0xDFFF) {
      lone = 1;
    }
    if (c < 0x20 || lone) {
      sb_ascii(b, "\\u");
      for (int sh = 12; sh >= 0; sh -= 4) sb_push(b, (uint8_t)hex[(c >> sh) & 15]);
      continue;
    }
    sb_push(b, c);
  }
  sb_push(b, '"');
}

static int is_array(jsval v) { return js_is_object(v) && jsos_class(v) == JSOS_CLASS_ARRAY; }

// "property 'k'" or "index 3", as V8 names a step on the way round a cycle.
static void describe_key(sb *b, jsval holder, jsval key) {
  if (is_array(holder)) {
    sb_ascii(b, "index ");
    sb_str(b, key);
  } else {
    sb_ascii(b, "property '");
    sb_str(b, key);
    sb_push(b, '\'');
  }
}

static void describe_object(sb *b, jsval o) {
  sb_ascii(b, "object with constructor '");
  jsval c = jsos_get(o, JSOS_STR(s_constructor));
  jsval name = js_is_function(c) ? jsos_get(c, JSOS_STR(s_name)) : JS_UNDEFINED;
  if (js_is_string(name) && jsos_string_length(name)) sb_str(b, name);
  else sb_ascii(b, "Object");
  sb_push(b, '\'');
}

_Noreturn static void circular(stringifier *st, uint32_t from, jsval key) {
  jsval *objs = jsos_cell_values(st->stack), *keys = jsos_cell_values(st->keys);
  sb b;
  sb_init(&b);
  sb_ascii(&b, "Converting circular structure to JSON\n    --> starting at ");
  describe_object(&b, objs[from]);
  for (uint32_t i = from + 1; i < st->depth; i++) {
    sb_ascii(&b, "\n    |     ");
    describe_key(&b, objs[i - 1], keys[i]);
    sb_ascii(&b, " -> ");
    describe_object(&b, objs[i]);
  }
  sb_ascii(&b, "\n    --- ");
  describe_key(&b, objs[st->depth - 1], key);
  sb_ascii(&b, " closes the circle");
  throw_error(jsos_global_TypeError, sb_done(&b));
}

static void enter(stringifier *st, jsval o, jsval key) {
  jsval *objs = jsos_cell_values(st->stack);
  for (uint32_t i = 0; i < st->depth; i++)
    if (objs[i] == o) circular(st, i, key);
  if (st->depth == st->cap) {
    uint32_t cap = st->cap * 2;
    jsos_cell *s = jsos_gc_alloc(JSOS_CELL_VALUES, cap), *k = jsos_gc_alloc(JSOS_CELL_VALUES, cap);
    __builtin_memcpy(jsos_cell_values(s), objs, st->depth * sizeof(jsval));
    __builtin_memcpy(jsos_cell_values(k), jsos_cell_values(st->keys), st->depth * sizeof(jsval));
    jsos_gc_barrier(s);  // k's allocation may have made s old
    st->stack = s;
    st->keys = k;
    st->cap = cap;
  }
  jsos_cell_set(st->stack, st->depth, o);
  jsos_cell_set(st->keys, st->depth, key);
  st->depth++;
}

static void leave(stringifier *st) {
  st->depth--;
  jsos_cell_values(st->stack)[st->depth] = JS_UNDEFINED;
  jsos_cell_values(st->keys)[st->depth] = JS_UNDEFINED;
}

// A newline and the indentation for `depth` levels (nothing without a gap).
static void newline(stringifier *st, uint32_t depth) {
  sb_push(&st->out, '\n');
  for (uint32_t i = 0; i < depth; i++) sb_str(&st->out, st->gap);
}

static int write_property(stringifier *st, jsval key, jsval holder);

// SerializeJSONProperty's value after toJSON and the replacer, or JS_HOLE
// when it serializes to undefined.
static jsval property_value(stringifier *st, jsval key, jsval holder) {
  jsval v = jsos_get(holder, key);
  if (js_is_object(v) || js_is_bigint(v)) {
    jsval to_json = jsos_get(v, JSOS_STR(s_toJSON));
    if (js_is_function(to_json)) v = jsos_call(to_json, v, 1, &key);
  }
  if (st->replacer != JS_UNDEFINED) {
    jsval args[2] = {key, v};
    v = jsos_call(st->replacer, holder, 2, args);
  }
  if (v == JS_UNDEFINED || js_is_symbol(v) || js_is_function(v)) return JS_HOLE;
  return v;
}

static void write_value(stringifier *st, jsval key, jsval v) {
  jsos_stack_check();
  sb *b = &st->out;
  if (v == JS_NULL) return sb_ascii(b, "null");
  if (v == JS_TRUE) return sb_ascii(b, "true");
  if (v == JS_FALSE) return sb_ascii(b, "false");
  if (js_is_string(v)) return quote(b, v);
  if (js_is_bigint(v)) jsos_throw_message("TypeError: Do not know how to serialize a BigInt");
  if (js_is_number(v)) {
    double d = js_as_double(v);
    if (d != d || d == __builtin_inf() || d == -__builtin_inf()) return sb_ascii(b, "null");
    return sb_str(b, jsos_to_string(v));
  }
  enter(st, v, key);
  uint32_t depth = st->depth;
  int gap = jsos_string_length(st->gap) != 0;
  if (is_array(v)) {
    uint64_t len = jsos_length_of(v);
    sb_push(b, '[');
    for (uint64_t i = 0; i < len; i++) {
      if (i) sb_push(b, ',');
      if (gap) newline(st, depth);
      jsval k = jsos_to_string(jsos_num((double)i));
      if (!write_property(st, k, v)) sb_ascii(b, "null");
    }
    if (len && gap) newline(st, depth - 1);
    sb_push(b, ']');
  } else {
    jsval keys = st->property_list != JS_UNDEFINED ? st->property_list : jsos_own_keys(v);
    uint64_t n = jsos_array_length_raw(keys);
    int any = 0;
    sb_push(b, '{');
    for (uint64_t i = 0; i < n; i++) {
      jsval k = jsos_to_string(jsos_array_at_raw(keys, i));
      uint32_t mark = b->n;
      if (any) sb_push(b, ',');
      if (gap) newline(st, depth);
      quote(b, k);
      sb_push(b, ':');
      if (gap) sb_push(b, ' ');
      if (write_property(st, k, v)) any = 1;
      else b->n = mark;  // undefined: no member
    }
    if (any && gap) newline(st, depth - 1);
    sb_push(b, '}');
  }
  leave(st);
}

// Writes holder[key]'s serialization; 0 (and nothing written) if undefined.
static int write_property(stringifier *st, jsval key, jsval holder) {
  jsval v = property_value(st, key, holder);
  if (v == JS_HOLE) return 0;
  write_value(st, key, v);
  return 1;
}

NATIVE(json_stringify, "stringify", 3) {
  stringifier st;
  st.replacer = JS_UNDEFINED;
  st.property_list = JS_UNDEFINED;
  st.gap = JSOS_STR(s_empty);
  jsval replacer = ARG(1), space = ARG(2);
  if (js_is_function(replacer)) {
    st.replacer = replacer;
  } else if (is_array(replacer)) {
    jsval list = jsos_array_new(0);
    uint64_t len = jsos_length_of(replacer);
    for (uint64_t i = 0; i < len; i++) {
      jsval e = jsos_get(replacer, jsos_num((double)i));
      if (js_is_number(e)) e = jsos_to_string(e);
      else if (!js_is_string(e)) continue;
      int seen = 0;
      for (uint64_t j = 0; j < jsos_array_length_raw(list) && !seen; j++) seen = jsos_string_eq(jsos_array_at_raw(list, j), e);
      if (!seen) jsos_array_push(list, e);
    }
    st.property_list = list;
  }
  if (js_is_number(space)) {
    double n = jsos_to_integer(space);
    if (n > 10) n = 10;
    if (n >= 1) st.gap = jsos_substring(jsos_string_latin1((const uint8_t *)"          ", 10), 0, (uint64_t)n);
  } else if (js_is_string(space)) {
    st.gap = jsos_string_length(space) <= 10 ? space : jsos_substring(space, 0, 10);
  }
  st.cap = 16;
  st.depth = 0;
  st.stack = jsos_gc_alloc(JSOS_CELL_VALUES, st.cap);
  st.keys = jsos_gc_alloc(JSOS_CELL_VALUES, st.cap);
  sb_init(&st.out);
  jsval wrapper = jsos_object_new();
  jsos_define(wrapper, JSOS_STR(s_empty), ARG(0), JSOS_ATTR_DEFAULT);
  if (!write_property(&st, JSOS_STR(s_empty), wrapper)) return JS_UNDEFINED;
  return sb_done(&st.out);
}

// ---------------------------------------------------------------- JSON.parse

typedef struct {
  jsval text;
  const uint8_t *u8;    // the code units: one of these
  const uint16_t *u16;
  uint32_t pos, len;
} parser;

static inline int at_end(parser *p) { return p->pos >= p->len; }
static inline uint16_t cur(parser *p) { return p->u8 ? p->u8[p->pos] : p->u16[p->pos]; }

static void skip_ws(parser *p) {
  while (!at_end(p)) {
    uint16_t c = cur(p);
    if (c != ' ' && c != '\t' && c != '\n' && c != '\r') return;
    p->pos++;
  }
}

static void at_position(sb *b, parser *p, uint32_t pos) {
  uint32_t line = 1, line_start = 0;
  for (uint32_t i = 0; i < pos && i < p->len; i++)
    if (jsos_string_at(p->text, i) == '\n') line++, line_start = i + 1;
  sb_ascii(b, " at position ");
  sb_uint(b, pos);
  sb_ascii(b, " (line ");
  sb_uint(b, line);
  sb_ascii(b, " column ");
  sb_uint(b, pos - line_start + 1);
  sb_push(b, ')');
}

// A SyntaxError naming the position: "<msg> in JSON at position N (line L
// column C)", or "<msg> at ..." when msg ends in "JSON".
_Noreturn static void fail_at(parser *p, const char *msg) {
  sb b;
  sb_init(&b);
  sb_ascii(&b, msg);
  if (b.n < 4 || b.u[b.n - 1] != 'N' || b.u[b.n - 4] != 'J') sb_ascii(&b, " in JSON");
  at_position(&b, p, p->pos);
  throw_error(jsos_global_SyntaxError, sb_done(&b));
}

static int text_is(parser *p, const char *s) {
  uint32_t n = 0;
  while (s[n]) n++;
  if (n != p->len) return 0;
  for (uint32_t i = 0; i < n; i++)
    if (jsos_string_at(p->text, i) != (uint8_t)s[i]) return 0;
  return 1;
}

// An unexpected character (or the end) where a value or a literal's next
// letter should be, said as V8 says it.
_Noreturn static void unexpected(parser *p) {
  if (at_end(p)) jsos_throw_message("SyntaxError: Unexpected end of JSON input");
  uint16_t c = cur(p);
  if (c == '"') fail_at(p, "Unexpected string");
  if ((c >= '0' && c <= '9') || c == '-') fail_at(p, "Unexpected number");
  sb b;
  sb_init(&b);
  if (text_is(p, "undefined") || text_is(p, "NaN") || text_is(p, "Infinity") || text_is(p, "[object Object]")) {
    sb_push(&b, '"');
    sb_str(&b, p->text);
    sb_ascii(&b, "\" is not valid JSON");
  } else {
    sb_ascii(&b, "Unexpected token '");
    sb_push(&b, c);
    sb_ascii(&b, "', ");
    if (p->len <= 20) {
      sb_push(&b, '"');
      sb_str(&b, p->text);
      sb_push(&b, '"');
    } else {
      uint32_t from = p->pos >= 10 ? p->pos - 10 : 0, to = p->pos + 10 < p->len ? p->pos + 10 : p->len;
      if (from) sb_ascii(&b, "...");
      sb_push(&b, '"');
      sb_str_range(&b, p->text, from, to);
      sb_push(&b, '"');
      if (to < p->len) sb_ascii(&b, "...");
    }
    sb_ascii(&b, " is not valid JSON");
  }
  throw_error(jsos_global_SyntaxError, sb_done(&b));
}

static int is_digit(parser *p) { return !at_end(p) && cur(p) >= '0' && cur(p) <= '9'; }

static int hex_value(uint16_t c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

// A string; p->pos is at its opening quote.
static jsval parse_string(parser *p) {
  p->pos++;
  uint32_t start = p->pos;
  // Without escapes, the string is a slice of the text.
  while (!at_end(p) && cur(p) != '"' && cur(p) != '\\' && cur(p) >= 0x20) p->pos++;
  if (!at_end(p) && cur(p) == '"') return jsos_substring(p->text, start, p->pos++);
  sb b;
  sb_init(&b);
  sb_str_range(&b, p->text, start, p->pos);
  for (;;) {
    if (at_end(p)) fail_at(p, "Unterminated string");
    uint16_t c = cur(p);
    if (c == '"') break;
    if (c < 0x20) fail_at(p, "Bad control character in string literal");
    p->pos++;
    if (c != '\\') {
      sb_push(&b, c);
      continue;
    }
    if (at_end(p)) unexpected(p);
    switch (c = cur(p)) {
      case '"': case '\\': case '/': break;
      case 'b': c = '\b'; break;
      case 'f': c = '\f'; break;
      case 'n': c = '\n'; break;
      case 'r': c = '\r'; break;
      case 't': c = '\t'; break;
      case 'u': {
        uint16_t v = 0;
        for (int i = 0; i < 4; i++) {
          p->pos++;
          int h = at_end(p) ? -1 : hex_value(cur(p));
          if (h < 0) fail_at(p, "Bad Unicode escape");
          v = (uint16_t)(v * 16 + h);
        }
        c = v;
        break;
      }
      default: fail_at(p, "Bad escaped character");
    }
    sb_push(&b, c);
    p->pos++;
  }
  p->pos++;
  return sb_done(&b);
}

static jsval parse_number(parser *p) {
  uint32_t start = p->pos;
  if (cur(p) == '-') {
    p->pos++;
    if (!is_digit(p)) fail_at(p, "No number after minus sign");
  }
  if (cur(p) == '0') {
    p->pos++;
    if (is_digit(p)) fail_at(p, "Unexpected number");
  } else {
    while (is_digit(p)) p->pos++;
  }
  if (!at_end(p) && cur(p) == '.') {
    p->pos++;
    if (!is_digit(p)) fail_at(p, "Unterminated fractional number");
    while (is_digit(p)) p->pos++;
  }
  if (!at_end(p) && (cur(p) == 'e' || cur(p) == 'E')) {
    p->pos++;
    if (!at_end(p) && (cur(p) == '+' || cur(p) == '-')) p->pos++;
    if (!is_digit(p)) fail_at(p, "Exponent part is missing a number");
    while (is_digit(p)) p->pos++;
  }
  const void *units = p->u8 ? (const void *)(p->u8 + start) : (const void *)(p->u16 + start);
  return jsos_num(jsos_number_parse(units, p->pos - start, p->u8 == 0));
}

static void literal(parser *p, const char *word) {
  for (const char *w = word; *w; w++, p->pos++)
    if (at_end(p) || cur(p) != (uint8_t)*w) unexpected(p);
}

static jsval parse_value(parser *p) {
  jsos_stack_check();
  skip_ws(p);
  if (at_end(p)) unexpected(p);
  uint16_t c = cur(p);
  if (c == '"') return parse_string(p);
  if (c == '-' || (c >= '0' && c <= '9')) return parse_number(p);
  if (c == 't') return literal(p, "true"), JS_TRUE;
  if (c == 'f') return literal(p, "false"), JS_FALSE;
  if (c == 'n') return literal(p, "null"), JS_NULL;
  if (c == '[') {
    p->pos++;
    jsval a = jsos_array_new(0);
    skip_ws(p);
    if (!at_end(p) && cur(p) == ']') return p->pos++, a;
    for (;;) {
      jsos_array_push(a, parse_value(p));
      skip_ws(p);
      if (!at_end(p) && cur(p) == ',') {
        p->pos++;
        continue;
      }
      if (!at_end(p) && cur(p) == ']') return p->pos++, a;
      fail_at(p, "Expected ',' or ']' after array element");
    }
  }
  if (c == '{') {
    p->pos++;
    jsval o = jsos_object_new();
    skip_ws(p);
    if (!at_end(p) && cur(p) == '}') return p->pos++, o;
    const char *expected = "Expected property name or '}'";
    for (;;) {
      if (at_end(p) || cur(p) != '"') fail_at(p, expected);
      jsval key = parse_string(p);
      skip_ws(p);
      if (at_end(p) || cur(p) != ':') fail_at(p, "Expected ':' after property name");
      p->pos++;
      jsval v = parse_value(p);
      jsos_define(o, key, v, JSOS_ATTR_DEFAULT);
      skip_ws(p);
      if (!at_end(p) && cur(p) == ',') {
        p->pos++;
        skip_ws(p);
        expected = "Expected double-quoted property name";
        continue;
      }
      if (!at_end(p) && cur(p) == '}') return p->pos++, o;
      fail_at(p, "Expected ',' or '}' after property value");
    }
  }
  unexpected(p);
}

// InternalizeJSONProperty: the reviver sees every value, innermost first.
static jsval internalize(jsval holder, jsval name, jsval reviver) {
  jsos_stack_check();
  jsval v = jsos_get(holder, name);
  if (js_is_object(v)) {
    jsval keys;
    if (is_array(v)) {
      uint64_t len = jsos_length_of(v);
      keys = jsos_array_new(0);
      for (uint64_t i = 0; i < len; i++) jsos_array_push(keys, jsos_to_string(jsos_num((double)i)));
    } else {
      keys = jsos_own_keys(v);
    }
    for (uint64_t i = 0; i < jsos_array_length_raw(keys); i++) {
      jsval k = jsos_array_at_raw(keys, i);
      jsval e = internalize(v, k, reviver);
      if (e == JS_UNDEFINED) jsos_delete(v, k);
      else if (is_array(v)) jsos_set(v, k, e);  // elements aren't in the property list
      else jsos_define(v, k, e, JSOS_ATTR_DEFAULT);
    }
  }
  jsval args[2] = {name, v};
  return jsos_call(reviver, holder, 2, args);
}

NATIVE(json_parse, "parse", 2) {
  parser p;
  p.text = jsos_to_string(ARG(0));
  jsos_cell *c = js_as_cell(p.text);
  p.u8 = c->kind == JSOS_CELL_STR8 ? jsos_cell_bytes(c) : 0;
  p.u16 = c->kind == JSOS_CELL_STR8 ? 0 : (const uint16_t *)jsos_cell_bytes(c);
  p.pos = 0;
  p.len = jsos_string_length(p.text);
  jsval v = parse_value(&p);
  skip_ws(&p);
  if (!at_end(&p)) fail_at(&p, "Unexpected non-whitespace character after JSON");
  if (!js_is_function(ARG(1))) return v;
  jsval root = jsos_object_new();
  jsos_define(root, JSOS_STR(s_empty), v, JSOS_ATTR_DEFAULT);
  return internalize(root, JSOS_STR(s_empty), ARG(1));
}

void jsos_json_init(void) {
  jsos_gc_add_root(&jsos_global_JSON);
  jsval json = jsos_global_JSON = jsos_object_new();
  jsos_method(json, &json_parse_desc);
  jsos_method(json, &json_stringify_desc);
  jsos_to_string_tag(json, "JSON");
}
