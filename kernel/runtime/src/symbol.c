// Symbols. Freestanding.
//
// A symbol is a JSOS_CELL_SYMBOL cell holding its description (a string or
// undefined); identity is the cell's address. Symbols are property keys as
// they are (object.c), so objects store them next to string keys.
#include "builtins.h"

JSOS_AGENT jsval jsos_proto_symbol, jsos_global_Symbol;
// Symbol.for's registry: an array of the registered symbols.
static JSOS_AGENT jsval registry;

JSOS_STATIC_STRING(s_symbol_open, "Symbol(");
JSOS_STATIC_STRING(s_close, ")");
JSOS_STATIC_STRING(s_description, "description");
JSOS_STATIC_STRING(s_empty, "");

jsval jsos_symbol_new(jsval description) {
  jsos_cell *c = jsos_gc_alloc(JSOS_CELL_SYMBOL, 1);
  jsos_cell_values(c)[0] = description;
  return js_from_cell(c);
}

static jsval description_of(jsval sym) { return jsos_cell_values(js_as_cell(sym))[0]; }

jsval jsos_symbol_string(jsval sym) {
  jsval d = description_of(sym);
  jsval s = jsos_string_concat(JSOS_STR(s_symbol_open), d == JS_UNDEFINED ? JSOS_STR(s_empty) : d);
  return jsos_string_concat(s, JSOS_STR(s_close));
}

// thisSymbolValue (no wrapper objects yet: `this` is the symbol itself).
static jsval this_symbol(jsval self, const char *method) {
  if (js_is_symbol(self)) return self;
  static JSOS_AGENT char buf[128];
  size_t n = 0;
  const char *parts[] = {"TypeError: ", method, " requires that 'this' be a Symbol"};
  for (int p = 0; p < 3; p++)
    for (const char *s = parts[p]; *s && n < sizeof buf - 1; s++) buf[n++] = *s;
  buf[n] = 0;
  jsos_throw_message(buf);
}

// Symbol([description]): not a constructor, so `new Symbol()` throws.
NATIVE(symbol_call, "Symbol", 0) {
  return jsos_symbol_new(ARG(0) == JS_UNDEFINED ? JS_UNDEFINED : jsos_to_string(ARG(0)));
}

NATIVE(symbol_for, "for", 1) {
  jsval key = jsos_to_string(ARG(0));
  uint64_t n = jsos_array_length_raw(registry);
  for (uint64_t i = 0; i < n; i++) {
    jsval s = jsos_array_at_raw(registry, i);
    if (jsos_string_eq(description_of(s), key)) return s;
  }
  jsval s = jsos_symbol_new(key);
  jsos_set(registry, jsos_num((double)n), s);
  return s;
}

// The key a symbol was registered under by Symbol.for, or undefined.
jsval jsos_symbol_registered(jsval s) {
  uint64_t n = jsos_array_length_raw(registry);
  for (uint64_t i = 0; i < n; i++)
    if (jsos_array_at_raw(registry, i) == s) return description_of(s);
  return JS_UNDEFINED;
}

NATIVE(symbol_key_for, "keyFor", 1) {
  jsval s = ARG(0);
  if (!js_is_symbol(s)) jsos_throw_with("TypeError: ", s, " is not a symbol");
  uint64_t n = jsos_array_length_raw(registry);
  for (uint64_t i = 0; i < n; i++)
    if (jsos_array_at_raw(registry, i) == s) return description_of(s);
  return JS_UNDEFINED;
}

NATIVE(symbol_to_string, "toString", 0) {
  return jsos_symbol_string(this_symbol(self, "Symbol.prototype.toString"));
}
NATIVE(symbol_value_of, "valueOf", 0) { return this_symbol(self, "Symbol.prototype.valueOf"); }
NATIVE(symbol_description, "get description", 0) {
  return description_of(this_symbol(self, "Symbol.prototype.description"));
}

static const char *const well_known[] = {
    "asyncIterator", "hasInstance", "isConcatSpreadable", "iterator", "match",   "matchAll", "replace",
    "search",        "species",     "split",              "toPrimitive", "toStringTag", "unscopables",
};
static JSOS_AGENT jsval well_known_symbols[sizeof well_known / sizeof well_known[0]];

static jsval cstr(const char *s) {
  uint32_t n = 0;
  while (s[n]) n++;
  return jsos_string_latin1((const uint8_t *)s, n);
}

jsval jsos_well_known_symbol(const char *name) {
  for (size_t i = 0; i < sizeof well_known / sizeof well_known[0]; i++) {
    const char *a = well_known[i], *b = name;
    while (*a && *a == *b) a++, b++;
    if (!*a && !*b) return well_known_symbols[i];
  }
  jsos_trap("unknown well-known symbol");
}

void jsos_symbol_init(void) {
  jsos_gc_add_root(&registry);
  registry = jsos_array_new(0);
  for (size_t i = 0; i < sizeof well_known / sizeof well_known[0]; i++) {
    jsos_gc_add_root(&well_known_symbols[i]);
    well_known_symbols[i] = JS_UNDEFINED;
  }
  jsval proto = jsos_proto_symbol = jsos_object_new();
  jsval symbol = jsos_global_Symbol = jsos_make_constructor(&symbol_call_desc, proto);
  jsos_method(symbol, &symbol_for_desc);
  jsos_method(symbol, &symbol_key_for_desc);
  jsos_method(proto, &symbol_to_string_desc);
  jsos_method(proto, &symbol_value_of_desc);
  jsos_to_string_tag(proto, "Symbol");
  jsos_define_getter(proto, JSOS_STR(s_description), jsos_closure_new(&symbol_description_desc, JS_UNDEFINED),
                     JSOS_ATTR_CONFIGURABLE);
  // Symbol.iterator and the others: "Symbol.iterator" is their description.
  for (size_t i = 0; i < sizeof well_known / sizeof well_known[0]; i++) {
    jsval name = cstr(well_known[i]);
    well_known_symbols[i] = jsos_symbol_new(jsos_string_concat(cstr("Symbol."), name));
    jsos_define(symbol, name, well_known_symbols[i], 0);
  }
}
