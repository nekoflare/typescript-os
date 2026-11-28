// RegExp objects, without matching yet. Freestanding.
//
// Literals and `new RegExp` make real objects (source, flags, lastIndex,
// toString), so code that only creates them at start-up runs; exec and test
// trap until there is a regular expression engine (see TODO.md).
#include "builtins.h"

enum { RE_SOURCE = OBJ_SLOTS, RE_FLAGS, RE_SLOTS };

jsval jsos_global_RegExp;
static jsval proto_regexp;

JSOS_STATIC_STRING(s_last_index, "lastIndex");
JSOS_STATIC_STRING(s_slash, "/");
JSOS_STATIC_STRING(s_empty_pattern, "(?:)");

// The flags in canonical order, as the `flags` getter returns them.
static const char flag_order[] = "dgimsuvy";

static jsval canonical_flags(jsval flags) {
  uint8_t out[sizeof flag_order];
  uint32_t n = 0, seen = 0;
  for (uint32_t i = 0; i < jsos_string_length(flags); i++) {
    uint16_t c = jsos_string_at(flags, i);
    int k = 0;
    while (flag_order[k] && flag_order[k] != c) k++;
    if (!flag_order[k] || (seen & (1u << k))) {
      jsos_throw_with("SyntaxError: Invalid flags supplied to RegExp constructor '", flags, "'");
    }
    seen |= 1u << k;
  }
  for (int k = 0; flag_order[k]; k++)
    if (seen & (1u << k)) out[n++] = (uint8_t)flag_order[k];
  return jsos_string_latin1(out, n);
}

static jsval make(jsval source, jsval flags) {
  jsval re = jsos_new_object(JSOS_CLASS_REGEXP, RE_SLOTS, proto_regexp);
  jsos_slots(re)[RE_SOURCE] = jsos_string_length(source) ? source : JSOS_STR(s_empty_pattern);
  jsos_slots(re)[RE_FLAGS] = canonical_flags(flags);
  jsos_define(re, JSOS_STR(s_last_index), jsos_num(0), JSOS_ATTR_WRITABLE);
  return re;
}

// A regular expression literal: the source text between the slashes, as is.
jsval jsos_regexp_new(jsval source, jsval flags) { return make(source, flags); }

static int is_regexp(jsval v) { return js_is_object(v) && jsos_class(v) == JSOS_CLASS_REGEXP; }

// EscapeRegExpPattern: a source that reads back as the same literal.
static jsval escape_pattern(jsval p) {
  uint32_t len = jsos_string_length(p), n = 0;
  uint16_t *buf = (uint16_t *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, len * 4 + 2));
  int in_class = 0;
  for (uint32_t i = 0; i < len; i++) {
    uint16_t c = jsos_string_at(p, i);
    if (c == '\\' && i + 1 < len) {
      buf[n++] = c;
      buf[n++] = jsos_string_at(p, ++i);
      continue;
    }
    if (c == '[') in_class = 1;
    if (c == ']') in_class = 0;
    if (c == '/' && !in_class) buf[n++] = '\\';
    if (c == '\n') { buf[n++] = '\\'; buf[n++] = 'n'; continue; }
    if (c == '\r') { buf[n++] = '\\'; buf[n++] = 'r'; continue; }
    buf[n++] = c;
  }
  return jsos_string_utf16(buf, n);
}

static jsval construct(uint64_t argc, const jsval *argv) {
  jsval pattern = ARG(0), flags = ARG(1);
  jsval source;
  if (is_regexp(pattern)) {
    source = jsos_slots(pattern)[RE_SOURCE];
    if (flags == JS_UNDEFINED) flags = jsos_slots(pattern)[RE_FLAGS];
  } else {
    source = pattern == JS_UNDEFINED ? jsos_string_latin1(0, 0) : escape_pattern(jsos_to_string(pattern));
  }
  return make(source, flags == JS_UNDEFINED ? jsos_string_latin1(0, 0) : jsos_to_string(flags));
}

NATIVE_CTOR(regexp_call, "RegExp", 2, regexp_construct) {
  // RegExp(re) without flags returns re itself.
  if (is_regexp(ARG(0)) && ARG(1) == JS_UNDEFINED) return ARG(0);
  return construct(argc, argv);
}
static jsval regexp_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  return construct(argc, argv);
}

static jsval this_regexp(jsval self, const char *getter) {
  if (is_regexp(self)) return self;
  static char buf[128];
  size_t n = 0;
  const char *parts[] = {"TypeError: RegExp.prototype.", getter, " getter called on non-RegExp object"};
  for (int p = 0; p < 3; p++)
    for (const char *s = parts[p]; *s && n < sizeof buf - 1; s++) buf[n++] = *s;
  buf[n] = 0;
  jsos_throw_message(buf);
}

static jsval has_flag(jsval self, const char *getter, char flag) {
  // RegExp.prototype itself has no flags (the getters return undefined).
  if (self == proto_regexp) return JS_UNDEFINED;
  jsval f = jsos_slots(this_regexp(self, getter))[RE_FLAGS];
  for (uint32_t i = 0; i < jsos_string_length(f); i++)
    if (jsos_string_at(f, i) == (uint16_t)flag) return JS_TRUE;
  return JS_FALSE;
}

NATIVE(regexp_source, "get source", 0) {
  if (self == proto_regexp) return JSOS_STR(s_empty_pattern);
  return jsos_slots(this_regexp(self, "source"))[RE_SOURCE];
}
NATIVE(regexp_flags, "get flags", 0) {
  if (self == proto_regexp) return jsos_string_latin1(0, 0);
  return jsos_slots(this_regexp(self, "flags"))[RE_FLAGS];
}
NATIVE(regexp_has_indices, "get hasIndices", 0) { return has_flag(self, "hasIndices", 'd'); }
NATIVE(regexp_global, "get global", 0) { return has_flag(self, "global", 'g'); }
NATIVE(regexp_ignore_case, "get ignoreCase", 0) { return has_flag(self, "ignoreCase", 'i'); }
NATIVE(regexp_multiline, "get multiline", 0) { return has_flag(self, "multiline", 'm'); }
NATIVE(regexp_dot_all, "get dotAll", 0) { return has_flag(self, "dotAll", 's'); }
NATIVE(regexp_unicode, "get unicode", 0) { return has_flag(self, "unicode", 'u'); }
NATIVE(regexp_unicode_sets, "get unicodeSets", 0) { return has_flag(self, "unicodeSets", 'v'); }
NATIVE(regexp_sticky, "get sticky", 0) { return has_flag(self, "sticky", 'y'); }

NATIVE(regexp_to_string, "toString", 0) {
  if (!js_is_object(self))
    jsos_throw_with("TypeError: Method RegExp.prototype.toString called on incompatible receiver ", self, "");
  JSOS_STATIC_STRING(s_source, "source");
  JSOS_STATIC_STRING(s_flags, "flags");
  jsval s = jsos_string_concat(JSOS_STR(s_slash), jsos_to_string(jsos_get(self, JSOS_STR(s_source))));
  s = jsos_string_concat(s, JSOS_STR(s_slash));
  return jsos_string_concat(s, jsos_to_string(jsos_get(self, JSOS_STR(s_flags))));
}

NATIVE(regexp_exec, "exec", 1) { jsos_trap("RegExp matching is not supported yet"); }
NATIVE(regexp_test, "test", 1) { jsos_trap("RegExp matching is not supported yet"); }

void jsos_regexp_init(void) {
  jsos_gc_add_root(&proto_regexp);
  jsos_gc_add_root(&jsos_global_RegExp);
  jsval p = proto_regexp = jsos_object_new();
  jsos_global_RegExp = jsos_make_constructor(&regexp_call_desc, p);
  const jsos_fn_desc *getters[] = {
      &regexp_dot_all_desc,  &regexp_flags_desc,  &regexp_global_desc,       &regexp_has_indices_desc,
      &regexp_ignore_case_desc, &regexp_multiline_desc, &regexp_source_desc, &regexp_sticky_desc,
      &regexp_unicode_desc,  &regexp_unicode_sets_desc,
  };
  for (size_t i = 0; i < sizeof getters / sizeof getters[0]; i++) {
    // The descriptor's name is "get x": the property is "x".
    const jsos_cell *name = getters[i]->name;
    jsval key = jsos_string_latin1(jsos_cell_bytes((jsos_cell *)name) + 4, name->count - 4);
    jsos_define_getter(p, key, jsos_closure_new(getters[i], JS_UNDEFINED), JSOS_ATTR_CONFIGURABLE);
  }
  jsos_method(p, &regexp_exec_desc);
  jsos_method(p, &regexp_test_desc);
  jsos_method(p, &regexp_to_string_desc);
}
