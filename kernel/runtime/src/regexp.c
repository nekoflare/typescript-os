// RegExp: objects, a backtracking regular expression engine, and the String
// methods that take RegExps. Freestanding.
//
// A pattern is compiled once, when the RegExp is made, to bytecode (32-bit
// words) kept in the object (RE_CODE). The matcher runs it with an explicit
// backtrack stack instead of C recursion, so long subjects don't overflow the
// kernel stack: a choice point pushes where to resume, and every change to a
// capture or loop register pushes an undo record that backtracking replays.
// Lookarounds run the matcher recursively (they are atomic); lookbehinds are
// compiled to match right to left, as the spec defines them.
//
// Supported: the ES2024 syntax with the Annex B extensions for non-unicode
// patterns, flags dgimsuvy. Not yet: \p{...} property escapes, `v`-flag set
// operations and nested classes, modifiers `(?i:...)`, duplicate named
// groups, full Unicode case folding (case-insensitive matching knows ASCII,
// Latin-1, Latin Extended-A, Greek and Cyrillic). See TODO.md.
#include "builtins.h"

enum { RE_SOURCE = OBJ_SLOTS, RE_FLAGS, RE_CODE, RE_NAMES, RE_SLOTS };

JSOS_AGENT jsval jsos_global_RegExp;
static JSOS_AGENT jsval proto_regexp, proto_regexp_string_iterator, regexp_exec_fn;
static JSOS_AGENT jsval scratch_caps, scratch_stack;  // BYTES cells for builtin_exec

JSOS_STATIC_STRING(s_last_index, "lastIndex");
JSOS_STATIC_STRING(s_slash, "/");
JSOS_STATIC_STRING(s_empty_pattern, "(?:)");
JSOS_STATIC_STRING(s_empty_str, "");
JSOS_STATIC_STRING(s_index, "index");
JSOS_STATIC_STRING(s_input, "input");
JSOS_STATIC_STRING(s_groups, "groups");
JSOS_STATIC_STRING(s_indices, "indices");
JSOS_STATIC_STRING(s_exec, "exec");
JSOS_STATIC_STRING(s_flags_key, "flags");
JSOS_STATIC_STRING(s_constructor, "constructor");
JSOS_STATIC_STRING(s_g, "g");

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
  if ((seen & (1u << 5)) && (seen & (1u << 6)))
    jsos_throw_with("SyntaxError: Invalid flags supplied to RegExp constructor '", flags, "'");
  for (int k = 0; flag_order[k]; k++)
    if (seen & (1u << k)) out[n++] = (uint8_t)flag_order[k];
  return jsos_string_latin1(out, n);
}

static int string_has(jsval s, uint16_t c) {
  for (uint32_t i = 0; i < jsos_string_length(s); i++)
    if (jsos_string_at(s, i) == c) return 1;
  return 0;
}

// ================================================================ characters

static int is_line_terminator(uint32_t c) { return c == '\n' || c == '\r' || c == 0x2028 || c == 0x2029; }
static int is_word(uint32_t c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_';
}

// Simple uppercase mapping for the scripts we know (see the file comment).
static uint32_t to_upper(uint32_t c) {
  if (c < 0x80) return c >= 'a' && c <= 'z' ? c - 0x20 : c;
  if (c < 0x100) {
    if (c == 0xB5) return 0x39C;
    if (c == 0xFF) return 0x178;
    if (c >= 0xE0 && c <= 0xFE && c != 0xF7) return c - 0x20;
    return c;
  }
  if (c < 0x180) {
    if ((c >= 0x100 && c <= 0x137) || (c >= 0x14A && c <= 0x177)) return c & ~1u;
    if ((c >= 0x139 && c <= 0x148) || (c >= 0x179 && c <= 0x17E)) return (c & 1) ? c : c - 1;
    if (c == 0x131) return 'I';
    if (c == 0x17F) return 'S';
    return c;
  }
  if (c >= 0x3B1 && c <= 0x3CB && c != 0x3C2) return c - 0x20;
  if (c == 0x3C2) return 0x3A3;
  if (c >= 0x430 && c <= 0x44F) return c - 0x20;
  if (c >= 0x450 && c <= 0x45F) return c - 0x50;
  return c;
}
static uint32_t to_lower(uint32_t c) {
  if (c < 0x80) return c >= 'A' && c <= 'Z' ? c + 0x20 : c;
  if (c < 0x100) return c >= 0xC0 && c <= 0xDE && c != 0xD7 ? c + 0x20 : c;
  if (c < 0x180) {
    if ((c >= 0x100 && c <= 0x137) || (c >= 0x14A && c <= 0x177)) return c | 1u;
    if ((c >= 0x139 && c <= 0x148) || (c >= 0x179 && c <= 0x17E)) return (c & 1) ? c + 1 : c;
    if (c == 0x178) return 0xFF;
    return c;
  }
  if (c >= 0x391 && c <= 0x3AB && c != 0x3A2) return c + 0x20;
  if (c == 0x39C) return 0x3BC;
  if (c >= 0x410 && c <= 0x42F) return c + 0x20;
  if (c >= 0x400 && c <= 0x40F) return c + 0x50;
  return c;
}
// Canonicalize (non-unicode rules): uppercase, unless that maps a non-ASCII
// character to ASCII.
static uint32_t canon(uint32_t c) {
  uint32_t u = to_upper(c);
  return c >= 0x80 && u < 0x80 ? c : u;
}

// ================================================================ bytecode
//
// The program is [ngroups, nregs, unicode, code...]. An opcode word holds
// the opcode in its low byte and the F_* flags above. Offsets are relative
// to the instruction's own position, so code can be inserted in front of an
// already compiled atom (quantifiers) or moved (lookbehind terms).

enum {
  OP_CHAR,        // c
  OP_ANY,         // any but a line terminator
  OP_ANY_ALL,     // anything (dotAll, [^])
  OP_CLASS,       // invert n lo hi ... (n ranges, sorted, disjoint)
  OP_BOL,
  OP_BOL_M,
  OP_EOL,
  OP_EOL_M,
  OP_WORD_B,
  OP_NOT_WORD_B,
  OP_SAVE,        // slot
  OP_SPLIT_NEXT,  // off: try the next instruction, then off
  OP_SPLIT_JUMP,  // off: try off, then the next instruction
  OP_JMP,         // off
  OP_BACKREF,     // group
  OP_LOOK,        // kind end: the sub-program follows, ending in OP_MATCH
  OP_MATCH,
  OP_REPEAT,      // min max greedy ilen, then a single-character instruction
  OP_LOOP_INIT,   // r: count register = 0
  OP_LOOP,        // r min max greedy exit: the body follows
  OP_LOOP_ENTER,  // p lo hi: p = position, captures [lo, hi) = undefined
  OP_LOOP_END,    // r p min off: off back to OP_LOOP
};
enum { F_BACK = 0x100, F_ICASE = 0x200 };
enum { LOOK_NEG = 1, LOOK_BEHIND = 2 };
enum { HDR = 3 };
#define INF 0xFFFFFFFFu

static uint32_t instr_len(const uint32_t *code, uint32_t pc) {
  switch (code[pc] & 0xFF) {
  case OP_CHAR: case OP_SAVE: case OP_SPLIT_NEXT: case OP_SPLIT_JUMP: case OP_JMP: case OP_BACKREF:
  case OP_LOOP_INIT:
    return 2;
  case OP_CLASS: return 3 + 2 * code[pc + 2];
  default: return 1;
  }
}

// ================================================================ compiler

typedef struct {
  uint32_t *p;
  uint32_t n, cap;
} vec;

static void vgrow(vec *v, uint32_t need) {
  if (v->n + need <= v->cap) return;
  uint32_t cap = v->cap ? v->cap * 2 : 64;
  while (cap < v->n + need) cap *= 2;
  uint32_t *np = (uint32_t *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, cap * 4));
  for (uint32_t i = 0; i < v->n; i++) np[i] = v->p[i];
  v->p = np;
  v->cap = cap;
}
static void emit(vec *v, uint32_t w) {
  vgrow(v, 1);
  v->p[v->n++] = w;
}
static void emit2(vec *v, uint32_t a, uint32_t b) {
  emit(v, a);
  emit(v, b);
}
static void vinsert(vec *v, uint32_t at, const uint32_t *w, uint32_t k) {
  vgrow(v, k);
  for (uint32_t i = v->n; i > at; i--) v->p[i - 1 + k] = v->p[i - 1];
  for (uint32_t i = 0; i < k; i++) v->p[at + i] = w[i];
  v->n += k;
}
// Moves code[from, n) to `to` (< from), shifting code[to, from) after it.
static void vrotate(vec *v, uint32_t to, uint32_t from) {
  uint32_t k = v->n - from;
  if (!k || to == from) return;
  vgrow(v, k);
  for (uint32_t i = 0; i < k; i++) v->p[v->n + i] = v->p[from + i];
  for (uint32_t i = from; i > to; i--) v->p[i - 1 + k] = v->p[i - 1];
  for (uint32_t i = 0; i < k; i++) v->p[to + i] = v->p[v->n + i];
}

typedef struct {
  jsval src, flags;
  uint32_t len, i;
  int unicode, icase, multiline, dot_all, sets;
  int back;              // compiling a lookbehind: right to left
  uint32_t ngroups;      // capturing groups, with group 0 (from the prescan)
  uint32_t group;        // the next group's number
  uint32_t nregs;
  int has_names;
  jsval names;           // array: group number -> name, or undefined
  vec code;
} parser;

_Noreturn static void syntax_error(parser *p, const char *msg) {
  jsval s = jsos_string_concat(JSOS_STR(s_slash), p->src);
  s = jsos_string_concat(s, JSOS_STR(s_slash));
  s = jsos_string_concat(s, p->flags);
  static JSOS_AGENT char buf[96];
  size_t n = 0;
  for (const char *c = ": "; *c; c++) buf[n++] = *c;
  for (const char *c = msg; *c && n < sizeof buf - 1; c++) buf[n++] = *c;
  buf[n] = 0;
  jsos_throw_with("SyntaxError: Invalid regular expression: ", s, buf);
}

static int at_end(parser *p) { return p->i >= p->len; }
static uint32_t unit(parser *p, uint32_t i) { return i < p->len ? jsos_string_at(p->src, i) : 0xFFFFFFFFu; }
static uint32_t peek(parser *p) { return unit(p, p->i); }
// The next character: a code point in unicode mode, else a code unit.
static uint32_t next_char(parser *p) {
  uint32_t c = unit(p, p->i++);
  if (p->unicode && c >= 0xD800 && c < 0xDC00) {
    uint32_t d = unit(p, p->i);
    if (d >= 0xDC00 && d < 0xE000) {
      p->i++;
      return 0x10000 + ((c - 0xD800) << 10) + (d - 0xDC00);
    }
  }
  return c;
}
static int eat(parser *p, uint32_t c) {
  if (peek(p) != c) return 0;
  p->i++;
  return 1;
}

static int hex_digit(uint32_t c) {
  if (c >= '0' && c <= '9') return (int)(c - '0');
  if (c >= 'a' && c <= 'f') return (int)(c - 'a' + 10);
  if (c >= 'A' && c <= 'F') return (int)(c - 'A' + 10);
  return -1;
}
// n hex digits at p->i, or -1 (nothing consumed).
static int64_t hex(parser *p, int n) {
  int64_t v = 0;
  for (int k = 0; k < n; k++) {
    int d = hex_digit(unit(p, p->i + (uint32_t)k));
    if (d < 0) return -1;
    v = v * 16 + d;
  }
  p->i += (uint32_t)n;
  return v;
}

// A group name after `(?<` or `\k<`, through the `>`; as a string.
static jsval group_name(parser *p) {
  uint32_t start = p->i;
  for (;;) {
    uint32_t c = peek(p);
    if (c == '>') break;
    int ok = c == '$' || c == '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
             (c >= 0x80 && c != 0xFFFFFFFFu) || (c >= '0' && c <= '9' && p->i > start);
    if (!ok) syntax_error(p, "Invalid capture group name");
    p->i++;
  }
  if (p->i == start) syntax_error(p, "Invalid capture group name");
  jsval name = jsos_substring(p->src, start, p->i);
  p->i++;
  return name;
}

// Counts the capturing groups and collects their names, so that \N and
// \k<name> can refer to groups further on.
static void prescan(parser *p) {
  uint32_t n = 1;
  int in_class = 0;
  for (uint32_t i = 0; i < p->len; i++) {
    uint32_t c = unit(p, i);
    if (c == '\\') i++;
    else if (c == '[') in_class = 1;
    else if (c == ']') in_class = 0;
    else if (c == '(' && !in_class) {
      if (unit(p, i + 1) != '?') n++;
      else if (unit(p, i + 2) == '<' && unit(p, i + 3) != '=' && unit(p, i + 3) != '!') {
        uint32_t save = p->i;
        p->i = i + 3;
        jsval name = group_name(p);
        p->i = save;
        for (uint32_t g = 1; g < n; g++) {
          jsval other = jsos_array_at_raw(p->names, g);
          if (other != JS_UNDEFINED && jsos_string_eq(other, name)) syntax_error(p, "Duplicate capture group name");
        }
        jsos_set(p->names, jsos_num(n), name);
        p->has_names = 1;
        n++;
      }
    }
  }
  p->ngroups = n;
}

// ---------------------------------------------------------------- classes

typedef struct {
  vec r;  // lo, hi pairs
} ranges;

static void add_range(ranges *r, uint32_t lo, uint32_t hi) { emit2(&r->r, lo, hi); }

static const uint32_t space_ranges[] = {9,      13,     0x20,   0x20,   0xA0,   0xA0,   0x1680, 0x1680,
                                        0x2000, 0x200A, 0x2028, 0x2029, 0x202F, 0x202F, 0x205F, 0x205F,
                                        0x3000, 0x3000, 0xFEFF, 0xFEFF};
static const uint32_t digit_ranges[] = {'0', '9'};
static const uint32_t word_ranges[] = {'0', '9', 'A', 'Z', '_', '_', 'a', 'z'};

static void add_set(parser *p, ranges *r, const uint32_t *set, uint32_t n, int invert) {
  if (!invert) {
    for (uint32_t i = 0; i < n; i += 2) add_range(r, set[i], set[i + 1]);
    return;
  }
  uint32_t lo = 0, max = p->unicode ? 0x10FFFF : 0xFFFF;
  for (uint32_t i = 0; i < n; i += 2) {
    if (set[i] > lo) add_range(r, lo, set[i] - 1);
    lo = set[i + 1] + 1;
  }
  if (lo <= max) add_range(r, lo, max);
}

// Sorts and merges r's ranges in place.
static void normalize(ranges *r) {
  uint32_t *a = r->r.p, n = r->r.n / 2;
  for (uint32_t i = 1; i < n; i++) {  // insertion sort: classes are small
    uint32_t lo = a[2 * i], hi = a[2 * i + 1], j = i;
    while (j > 0 && a[2 * (j - 1)] > lo) {
      a[2 * j] = a[2 * (j - 1)];
      a[2 * j + 1] = a[2 * (j - 1) + 1];
      j--;
    }
    a[2 * j] = lo;
    a[2 * j + 1] = hi;
  }
  uint32_t k = 0;
  for (uint32_t i = 0; i < n; i++) {
    if (k && a[2 * i] <= a[2 * (k - 1) + 1] + 1) {
      if (a[2 * i + 1] > a[2 * (k - 1) + 1]) a[2 * (k - 1) + 1] = a[2 * i + 1];
    } else {
      a[2 * k] = a[2 * i];
      a[2 * k + 1] = a[2 * i + 1];
      k++;
    }
  }
  r->r.n = 2 * k;
}

static void emit_class(parser *p, ranges *r, int invert) {
  normalize(r);
  emit(&p->code, OP_CLASS | (p->back ? F_BACK : 0) | (p->icase ? F_ICASE : 0));
  emit2(&p->code, (uint32_t)invert, r->r.n / 2);
  for (uint32_t i = 0; i < r->r.n; i++) emit(&p->code, r->r.p[i]);
}

static void emit_char(parser *p, uint32_t c) {
  int icase = p->icase && (to_upper(c) != c || to_lower(c) != c);
  emit2(&p->code, OP_CHAR | (p->back ? F_BACK : 0) | (icase ? F_ICASE : 0), icase ? canon(c) : c);
}

// ---------------------------------------------------------------- escapes

enum { ESC_CLASS = -2 };

// \cX, \xHH, \uHHHH, \u{H...}, after the backslash and letter. -1: not one.
static int64_t unicode_escape(parser *p) {
  if (p->unicode && peek(p) == '{') {
    uint32_t save = p->i++;
    int64_t v = 0;
    int digits = 0;
    for (int d; (d = hex_digit(peek(p))) >= 0; p->i++, digits++) {
      v = v * 16 + d;
      if (v > 0x10FFFF) syntax_error(p, "Invalid Unicode escape");
    }
    if (!digits || !eat(p, '}')) {
      p->i = save;
      return -1;
    }
    return v;
  }
  int64_t v = hex(p, 4);
  if (v >= 0xD800 && v < 0xDC00 && p->unicode && unit(p, p->i) == '\\' && unit(p, p->i + 1) == 'u') {
    uint32_t save = p->i;
    p->i += 2;
    int64_t lo = hex(p, 4);
    if (lo >= 0xDC00 && lo < 0xE000) return 0x10000 + ((v - 0xD800) << 10) + (lo - 0xDC00);
    p->i = save;
  }
  return v;
}

// An escape after the backslash, in a class or not: a character, or
// ESC_CLASS after adding a class escape's ranges to `r`. Backreferences,
// \b and \B outside classes are handled by the caller.
static int64_t escape(parser *p, ranges *r, int in_class) {
  if (at_end(p)) syntax_error(p, "\\ at end of pattern");
  uint32_t c = next_char(p);
  switch (c) {
  case 'd': case 'D': add_set(p, r, digit_ranges, 2, c == 'D'); return ESC_CLASS;
  case 'w': case 'W': add_set(p, r, word_ranges, 8, c == 'W'); return ESC_CLASS;
  case 's': case 'S': add_set(p, r, space_ranges, sizeof space_ranges / 4, c == 'S'); return ESC_CLASS;
  case 't': return '\t';
  case 'n': return '\n';
  case 'v': return '\v';
  case 'f': return '\f';
  case 'r': return '\r';
  case 'b': return 8;  // in a class
  case '-':
    if (p->unicode && !in_class) syntax_error(p, "Invalid escape");
    return '-';
  case 'c': {
    uint32_t l = peek(p);
    if ((l >= 'a' && l <= 'z') || (l >= 'A' && l <= 'Z') ||
        (!p->unicode && in_class && ((l >= '0' && l <= '9') || l == '_'))) {
      p->i++;
      return l % 32;
    }
    if (p->unicode) syntax_error(p, "Invalid unicode escape");
    p->i--;  // `\c` is a backslash, then `c`
    return '\\';
  }
  case 'x': {
    int64_t v = hex(p, 2);
    if (v >= 0) return v;
    if (p->unicode) syntax_error(p, "Invalid escape");
    return 'x';
  }
  case 'u': {
    int64_t v = unicode_escape(p);
    if (v >= 0) return v;
    if (p->unicode) syntax_error(p, "Invalid Unicode escape");
    return 'u';
  }
  case 'p': case 'P':
    if (p->unicode) jsos_trap("RegExp: Unicode property escapes (\\p{...}) are not supported yet");
    return c;
  case '0':
    if (!(peek(p) >= '0' && peek(p) <= '9')) return 0;
    if (p->unicode) syntax_error(p, "Invalid decimal escape");
    __attribute__((fallthrough));  // octal
  case '1': case '2': case '3': case '4': case '5': case '6': case '7': {
    if (p->unicode) syntax_error(p, in_class ? "Invalid class escape" : "Invalid escape");
    uint32_t v = c - '0';  // Annex B: up to three octal digits, at most 0377
    if (peek(p) >= '0' && peek(p) <= '7') {
      v = v * 8 + (next_char(p) - '0');
      if (c <= '3' && peek(p) >= '0' && peek(p) <= '7') v = v * 8 + (next_char(p) - '0');
    }
    return v;
  }
  default:
    if (p->unicode) {
      // Only syntax characters (and `/`) may be escaped.
      if (c < 0x80) {
        const char *ok = "^$\\.*+?()[]{}|/";
        for (const char *k = ok; *k; k++)
          if ((uint32_t)*k == c) return c;
      }
      syntax_error(p, "Invalid escape");
    }
    if (c == 'k' && p->has_names) syntax_error(p, "Invalid named reference");
    return c;
  }
}

static void parse_class(parser *p) {
  ranges r = {{0, 0, 0}};
  int invert = eat(p, '^');
  for (;;) {
    if (at_end(p)) syntax_error(p, "Unterminated character class");
    if (eat(p, ']')) break;
    if (p->sets && (peek(p) == '[' || (peek(p) == '-' && unit(p, p->i + 1) == '-') ||
                    (peek(p) == '&' && unit(p, p->i + 1) == '&')))
      jsos_trap("RegExp: `v`-flag set operations and nested classes are not supported yet");
    int64_t lo;
    if (eat(p, '\\')) lo = escape(p, &r, 1);
    else lo = next_char(p);
    if (peek(p) == '-' && unit(p, p->i + 1) != ']' && unit(p, p->i + 1) != 0xFFFFFFFFu) {
      p->i++;
      int64_t hi;
      if (eat(p, '\\')) hi = escape(p, &r, 1);
      else hi = next_char(p);
      if (lo == ESC_CLASS || hi == ESC_CLASS) {
        if (p->unicode) syntax_error(p, "Invalid character class");
        // Annex B: `[\d-x]` is \d, `-` and x.
        if (lo != ESC_CLASS) add_range(&r, (uint32_t)lo, (uint32_t)lo);
        add_range(&r, '-', '-');
        if (hi != ESC_CLASS) add_range(&r, (uint32_t)hi, (uint32_t)hi);
        continue;
      }
      if (lo > hi) syntax_error(p, "Range out of order in character class");
      add_range(&r, (uint32_t)lo, (uint32_t)hi);
      continue;
    }
    if (lo != ESC_CLASS) add_range(&r, (uint32_t)lo, (uint32_t)lo);
  }
  if (invert && r.r.n == 0) {  // [^] matches anything
    emit(&p->code, OP_ANY_ALL | (p->back ? F_BACK : 0));
    return;
  }
  emit_class(p, &r, invert);
}

// ---------------------------------------------------------------- structure

static void disjunction(parser *p);

// `{n}`, `{n,}` or `{n,m}` at p->i (on the `{`). Returns 0 (nothing consumed)
// if it isn't one.
static int braces(parser *p, uint32_t *min, uint32_t *max) {
  uint32_t save = p->i++;
  uint64_t a = 0, b;
  int digits = 0;
  for (; peek(p) >= '0' && peek(p) <= '9'; p->i++, digits++) a = a * 10 + (peek(p) - '0') > INF - 1 ? INF - 1 : a * 10 + (peek(p) - '0');
  if (!digits) goto no;
  b = a;
  if (eat(p, ',')) {
    b = INF;
    digits = 0;
    uint64_t m = 0;
    for (; peek(p) >= '0' && peek(p) <= '9'; p->i++, digits++) m = m * 10 + (peek(p) - '0') > INF - 1 ? INF - 1 : m * 10 + (peek(p) - '0');
    if (digits) b = m;
  }
  if (!eat(p, '}')) goto no;
  *min = (uint32_t)a;
  *max = (uint32_t)b;
  return 1;
no:
  p->i = save;
  return 0;
}

static int at_quantifier(parser *p) {
  uint32_t c = peek(p), lo, hi;
  if (c == '*' || c == '+' || c == '?') return 1;
  if (c != '{') return 0;
  uint32_t save = p->i;
  int q = braces(p, &lo, &hi);
  p->i = save;
  return q;
}

// Wraps the atom at code[start, n) in a quantifier, if one follows.
// `simple`: the atom is one single-character instruction without captures.
static void quantifier(parser *p, uint32_t start, int simple, uint32_t group_lo) {
  uint32_t min, max, c = peek(p);
  if (c == '*') min = 0, max = INF, p->i++;
  else if (c == '+') min = 1, max = INF, p->i++;
  else if (c == '?') min = 0, max = 1, p->i++;
  else if (c == '{' && braces(p, &min, &max)) {
    if (min > max) syntax_error(p, "numbers out of order in {} quantifier");
  } else {
    if (c == '{' && p->unicode) syntax_error(p, "Incomplete quantifier");
    return;
  }
  uint32_t greedy = !eat(p, '?');
  vec *v = &p->code;
  if (max == 0) {  // x{0}: matches nothing; its captures stay undefined
    v->n = start;
    return;
  }
  if (min == 1 && max == 1) return;
  if (simple) {
    uint32_t hdr[5] = {OP_REPEAT, min, max, greedy, v->n - start};
    vinsert(v, start, hdr, 5);
    return;
  }
  uint32_t r = p->nregs++, reg_pos = p->nregs++;
  uint32_t body = v->n - start;
  // LOOP_INIT(2) LOOP(6) LOOP_ENTER(4) body LOOP_END(5)
  uint32_t hdr[12] = {OP_LOOP_INIT, r, OP_LOOP, r, min, max, greedy, 6 + 4 + body + 5,
                      OP_LOOP_ENTER, reg_pos, group_lo * 2, p->group * 2};
  vinsert(v, start, hdr, 12);
  emit(v, OP_LOOP_END);
  emit2(v, r, reg_pos);
  emit2(v, min, (uint32_t)-(int32_t)(4 + body + 6));
}

static void group_body(parser *p) {
  disjunction(p);
  if (!eat(p, ')')) syntax_error(p, "Unterminated group");
}

static void lookaround(parser *p, uint32_t kind) {
  vec *v = &p->code;
  uint32_t at = v->n;
  emit(v, OP_LOOK);
  emit2(v, kind, 0);
  int back = p->back;
  p->back = (kind & LOOK_BEHIND) != 0;
  group_body(p);
  p->back = back;
  emit(v, OP_MATCH);
  v->p[at + 2] = v->n - at;
}

// One term: an assertion, or an atom with an optional quantifier.
static void term(parser *p) {
  vec *v = &p->code;
  uint32_t start = v->n, group_lo = p->group, c = peek(p);
  int simple = 0, quantifiable = 1;
  switch (c) {
  case '^':
    p->i++;
    emit(v, p->multiline ? OP_BOL_M : OP_BOL);
    quantifiable = 0;
    break;
  case '$':
    p->i++;
    emit(v, p->multiline ? OP_EOL_M : OP_EOL);
    quantifiable = 0;
    break;
  case '.':
    p->i++;
    emit(v, (p->dot_all ? OP_ANY_ALL : OP_ANY) | (p->back ? F_BACK : 0));
    simple = 1;
    break;
  case '[':
    p->i++;
    parse_class(p);
    simple = 1;
    break;
  case '(': {
    p->i++;
    if (eat(p, '?')) {
      if (eat(p, ':')) {
        group_body(p);
      } else if (eat(p, '=')) {
        lookaround(p, 0);
        quantifiable = !p->unicode;
      } else if (eat(p, '!')) {
        lookaround(p, LOOK_NEG);
        quantifiable = !p->unicode;
      } else if (peek(p) == '<' && (unit(p, p->i + 1) == '=' || unit(p, p->i + 1) == '!')) {
        p->i++;
        lookaround(p, LOOK_BEHIND | (next_char(p) == '!' ? LOOK_NEG : 0));
        quantifiable = 0;
      } else if (eat(p, '<')) {
        group_name(p);  // collected by the prescan
        goto capture;
      } else if (peek(p) == 'i' || peek(p) == 'm' || peek(p) == 's' || peek(p) == '-') {
        jsos_trap("RegExp: modifiers (?ims-ims:...) are not supported yet");
      } else {
        syntax_error(p, "Invalid group");
      }
      break;
    }
  capture: {
    uint32_t g = p->group++;
    emit2(v, OP_SAVE, 2 * g + (p->back ? 1 : 0));
    group_body(p);
    emit2(v, OP_SAVE, 2 * g + (p->back ? 0 : 1));
    break;
  }
  }
  case '*': case '+': case '?':
    syntax_error(p, "Nothing to repeat");
  case '{':
    if (p->unicode) syntax_error(p, at_quantifier(p) ? "Nothing to repeat" : "Lone quantifier brackets");
    if (at_quantifier(p)) syntax_error(p, "Nothing to repeat");
    p->i++;
    emit_char(p, '{');
    simple = 1;
    break;
  case '}': case ']':
    if (p->unicode) syntax_error(p, "Lone quantifier brackets");
    p->i++;
    emit_char(p, c);
    simple = 1;
    break;
  case '\\': {
    p->i++;
    uint32_t e = peek(p);
    if (e == 'b' || e == 'B') {
      p->i++;
      emit(v, e == 'b' ? OP_WORD_B : OP_NOT_WORD_B);
      quantifiable = 0;
      break;
    }
    if (e >= '1' && e <= '9') {  // a backreference, if there is such a group
      uint32_t save = p->i;
      uint64_t n = 0;
      while (peek(p) >= '0' && peek(p) <= '9' && n < 100000) n = n * 10 + (next_char(p) - '0');
      if (n < p->ngroups) {
        emit2(v, OP_BACKREF | (p->back ? F_BACK : 0) | (p->icase ? F_ICASE : 0), (uint32_t)n);
        break;
      }
      if (p->unicode) syntax_error(p, "Invalid escape");
      p->i = save;
      if (e >= '8') {  // Annex B: \8 and \9 are themselves
        p->i++;
        emit_char(p, e);
        simple = 1;
        break;
      }
    }
    if (e == 'k' && (p->unicode || p->has_names)) {
      p->i++;
      if (!eat(p, '<')) syntax_error(p, "Invalid named reference");
      jsval name = group_name(p);
      uint32_t g = 1;
      while (g < p->ngroups) {
        jsval other = jsos_array_at_raw(p->names, g);
        if (other != JS_UNDEFINED && jsos_string_eq(other, name)) break;
        g++;
      }
      if (g == p->ngroups) syntax_error(p, "Invalid named capture referenced");
      emit2(v, OP_BACKREF | (p->back ? F_BACK : 0) | (p->icase ? F_ICASE : 0), g);
      break;
    }
    ranges r = {{0, 0, 0}};
    int64_t ch = escape(p, &r, 0);
    if (ch == ESC_CLASS) emit_class(p, &r, 0);
    else emit_char(p, (uint32_t)ch);
    simple = 1;
    break;
  }
  default:
    emit_char(p, next_char(p));
    simple = 1;
  }
  if (at_quantifier(p)) {
    if (!quantifiable) syntax_error(p, c == '(' ? "Invalid quantifier" : "Nothing to repeat");
    quantifier(p, start, simple, group_lo);
  } else if (peek(p) == '{' && p->unicode) {
    syntax_error(p, "Incomplete quantifier");
  }
}

static void alternative(parser *p) {
  uint32_t start = p->code.n;
  while (!at_end(p) && peek(p) != '|' && peek(p) != ')') {
    uint32_t t = p->code.n;
    term(p);
    // Right to left: each term goes in front of the ones before it.
    if (p->back) vrotate(&p->code, start, t);
  }
}

static void disjunction(parser *p) {
  vec *v = &p->code;
  uint32_t jumps = INF;  // chain of JMPs to the end, through their operands
  for (;;) {
    uint32_t start = v->n;
    alternative(p);
    if (!eat(p, '|')) break;
    uint32_t split[2] = {OP_SPLIT_NEXT, v->n - start + 4};
    vinsert(v, start, split, 2);
    emit2(v, OP_JMP, jumps);
    jumps = v->n - 2;
  }
  while (jumps != INF) {
    uint32_t prev = v->p[jumps + 1];
    v->p[jumps + 1] = v->n - jumps;
    jumps = prev;
  }
}

typedef struct {
  jsval code, names;
} compiled;

static compiled compile(jsval source, jsval flags) {
  parser p = {0};
  p.src = source;
  p.flags = flags;
  p.len = jsos_string_length(source);
  p.icase = string_has(flags, 'i');
  p.multiline = string_has(flags, 'm');
  p.dot_all = string_has(flags, 's');
  p.sets = string_has(flags, 'v');
  p.unicode = p.sets || string_has(flags, 'u');
  p.names = jsos_array_new(0);
  p.group = 1;
  prescan(&p);
  emit(&p.code, 0);
  emit(&p.code, 0);
  emit(&p.code, (uint32_t)p.unicode);
  disjunction(&p);
  if (!at_end(&p)) syntax_error(&p, "Unmatched ')'");
  emit(&p.code, OP_MATCH);
  p.code.p[0] = p.ngroups;
  p.code.p[1] = p.nregs;
  jsos_cell *c = jsos_gc_alloc(JSOS_CELL_BYTES, p.code.n * 4);
  uint32_t *w = (uint32_t *)jsos_cell_bytes(c);
  for (uint32_t i = 0; i < p.code.n; i++) w[i] = p.code.p[i];
  compiled out = {js_from_cell(c), p.has_names ? p.names : JS_UNDEFINED};
  return out;
}

// ================================================================ matcher

enum { BT_CHOICE, BT_CAP, BT_REG, BT_REPEAT_GREEDY, BT_REPEAT_LAZY };

typedef struct {
  const uint32_t *code;
  const uint8_t *s8;
  const uint16_t *s16;
  int64_t len;
  int unicode;
  int64_t *caps, *regs;
  int64_t *stack;  // entries of 4: kind, a, b, c
  size_t sp, cap;
} matcher;

static inline uint32_t at(const matcher *m, int64_t i) { return m->s8 ? m->s8[i] : m->s16[i]; }

// The character after (forward) or before (back) pos and its width, or -1.
static inline int64_t char_at(const matcher *m, int64_t pos, int back, int *w) {
  *w = 1;
  if (!back) {
    if (pos >= m->len) return -1;
    uint32_t c = at(m, pos);
    if (m->unicode && c >= 0xD800 && c < 0xDC00 && pos + 1 < m->len) {
      uint32_t d = at(m, pos + 1);
      if (d >= 0xDC00 && d < 0xE000) {
        *w = 2;
        return 0x10000 + ((c - 0xD800) << 10) + (d - 0xDC00);
      }
    }
    return c;
  }
  if (pos <= 0) return -1;
  uint32_t c = at(m, pos - 1);
  if (m->unicode && c >= 0xDC00 && c < 0xE000 && pos >= 2) {
    uint32_t h = at(m, pos - 2);
    if (h >= 0xD800 && h < 0xDC00) {
      *w = 2;
      return 0x10000 + ((h - 0xD800) << 10) + (c - 0xDC00);
    }
  }
  return c;
}

static int in_class(const uint32_t *r, uint32_t n, uint32_t c) {
  uint32_t lo = 0, hi = n;
  while (lo < hi) {
    uint32_t mid = (lo + hi) / 2;
    if (c < r[2 * mid]) hi = mid;
    else if (c > r[2 * mid + 1]) lo = mid + 1;
    else return 1;
  }
  return 0;
}

// Matches the single-character instruction at pc, moving pos.
static int match_one(const matcher *m, uint32_t pc, int64_t *pos) {
  const uint32_t *code = m->code;
  uint32_t op = code[pc];
  int back = (op & F_BACK) != 0, w;
  int64_t c = char_at(m, *pos, back, &w);
  if (c < 0) return 0;
  switch (op & 0xFF) {
  case OP_CHAR:
    if ((op & F_ICASE) ? canon((uint32_t)c) != code[pc + 1] : (uint32_t)c != code[pc + 1]) return 0;
    break;
  case OP_ANY:
    if (is_line_terminator((uint32_t)c)) return 0;
    break;
  case OP_ANY_ALL: break;
  case OP_CLASS: {
    const uint32_t *r = code + pc + 3;
    uint32_t n = code[pc + 2], u = (uint32_t)c;
    int found = in_class(r, n, u);
    if (!found && (op & F_ICASE)) found = in_class(r, n, to_upper(u)) || in_class(r, n, to_lower(u));
    if (found == (int)code[pc + 1]) return 0;
    break;
  }
  }
  *pos += back ? -w : w;
  return 1;
}

static void push(matcher *m, int64_t kind, int64_t a, int64_t b, int64_t c) {
  if (m->sp + 4 > m->cap) {
    size_t cap = m->cap * 2;
    if (cap * 8 > 0x7FFFFFFF) jsos_trap("RegExp: backtrack stack overflow");
    int64_t *s = (int64_t *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)(cap * 8)));
    for (size_t i = 0; i < m->sp; i++) s[i] = m->stack[i];
    m->stack = s;
    m->cap = cap;
  }
  int64_t *e = m->stack + m->sp;
  e[0] = kind;
  e[1] = a;
  e[2] = b;
  e[3] = c;
  m->sp += 4;
}

static void set_cap(matcher *m, uint32_t k, int64_t v) {
  push(m, BT_CAP, k, m->caps[k], 0);
  m->caps[k] = v;
}
static void set_reg(matcher *m, uint32_t k, int64_t v) {
  push(m, BT_REG, k, m->regs[k], 0);
  m->regs[k] = v;
}

// Pops to `base`, undoing changes.
static void unwind(matcher *m, size_t base) {
  while (m->sp > base) {
    m->sp -= 4;
    int64_t *e = m->stack + m->sp;
    if (e[0] == BT_CAP) m->caps[e[1]] = e[2];
    else if (e[0] == BT_REG) m->regs[e[1]] = e[2];
  }
}
// Drops the choice points above `base` but keeps the undo records, after a
// lookaround succeeds (it is atomic, its captures stay).
static void drop_choices(matcher *m, size_t base) {
  size_t k = base;
  for (size_t i = base; i < m->sp; i += 4) {
    int64_t *e = m->stack + i;
    if (e[0] != BT_CAP && e[0] != BT_REG) continue;
    for (int j = 0; j < 4; j++) m->stack[k + j] = e[j];
    k += 4;
  }
  m->sp = k;
}

static int is_word_at(const matcher *m, int64_t i) { return i >= 0 && i < m->len && is_word(at(m, i)); }

// Runs the program from pc at pos. Returns the end position, or -1 after
// backtracking to where the stack was.
static int64_t run(matcher *m, uint32_t pc, int64_t pos) {
  const uint32_t *code = m->code;
  size_t base = m->sp;
  for (;;) {
    uint32_t op = code[pc];
    switch (op & 0xFF) {
    case OP_CHAR: case OP_ANY: case OP_ANY_ALL: case OP_CLASS:
      if (!match_one(m, pc, &pos)) goto fail;
      pc += instr_len(code, pc);
      continue;
    case OP_BOL:
      if (pos != 0) goto fail;
      pc++;
      continue;
    case OP_BOL_M:
      if (pos != 0 && !is_line_terminator(at(m, pos - 1))) goto fail;
      pc++;
      continue;
    case OP_EOL:
      if (pos != m->len) goto fail;
      pc++;
      continue;
    case OP_EOL_M:
      if (pos != m->len && !is_line_terminator(at(m, pos))) goto fail;
      pc++;
      continue;
    case OP_WORD_B: case OP_NOT_WORD_B: {
      int b = is_word_at(m, pos - 1) != is_word_at(m, pos);
      if (b != ((op & 0xFF) == OP_WORD_B)) goto fail;
      pc++;
      continue;
    }
    case OP_SAVE:
      set_cap(m, code[pc + 1], pos);
      pc += 2;
      continue;
    case OP_SPLIT_NEXT:
      push(m, BT_CHOICE, pc + (int32_t)code[pc + 1], pos, 0);
      pc += 2;
      continue;
    case OP_SPLIT_JUMP:
      push(m, BT_CHOICE, pc + 2, pos, 0);
      pc += (int32_t)code[pc + 1];
      continue;
    case OP_JMP:
      pc += (int32_t)code[pc + 1];
      continue;
    case OP_BACKREF: {
      uint32_t g = code[pc + 1];
      int64_t s = m->caps[2 * g], e = m->caps[2 * g + 1];
      pc += 2;
      if (s < 0 || e < 0) continue;
      int64_t n = e - s, from = (op & F_BACK) ? pos - n : pos;
      if (from < 0 || from + n > m->len) goto fail;
      for (int64_t i = 0; i < n; i++) {
        uint32_t a = at(m, s + i), b = at(m, from + i);
        if (a != b && (!(op & F_ICASE) || canon(a) != canon(b))) goto fail;
      }
      pos = (op & F_BACK) ? from : pos + n;
      continue;
    }
    case OP_LOOK: {
      uint32_t kind = code[pc + 1];
      size_t sp0 = m->sp;
      int64_t r = run(m, pc + 3, pos);
      if (kind & LOOK_NEG) {
        if (r >= 0) {
          unwind(m, sp0);
          goto fail;
        }
      } else {
        if (r < 0) goto fail;
        drop_choices(m, sp0);
      }
      pc += code[pc + 2];
      continue;
    }
    case OP_MATCH:
      return pos;
    case OP_REPEAT: {
      uint32_t min = code[pc + 1], max = code[pc + 2], next = pc + 5 + code[pc + 4];
      uint32_t count = 0;
      if (code[pc + 3]) {
        while (count < max && match_one(m, pc + 5, &pos)) count++;
        if (count < min) goto fail;
        if (count > min) push(m, BT_REPEAT_GREEDY, pc, pos, count);
      } else {
        for (; count < min; count++)
          if (!match_one(m, pc + 5, &pos)) goto fail;
        if (count < max) push(m, BT_REPEAT_LAZY, pc, pos, count);
      }
      pc = next;
      continue;
    }
    case OP_LOOP_INIT:
      set_reg(m, code[pc + 1], 0);
      pc += 2;
      continue;
    case OP_LOOP: {
      int64_t count = m->regs[code[pc + 1]];
      uint32_t body = pc + 6, exit = pc + code[pc + 5];
      if (count < code[pc + 2]) {
        pc = body;
      } else if (code[pc + 3] != INF && count >= code[pc + 3]) {
        pc = exit;
      } else if (code[pc + 4]) {
        push(m, BT_CHOICE, exit, pos, 0);
        pc = body;
      } else {
        push(m, BT_CHOICE, body, pos, 0);
        pc = exit;
      }
      continue;
    }
    case OP_LOOP_ENTER:
      set_reg(m, code[pc + 1], pos);
      for (uint32_t k = code[pc + 2]; k < code[pc + 3]; k++)
        if (m->caps[k] >= 0) set_cap(m, k, -1);
      pc += 4;
      continue;
    case OP_LOOP_END: {
      uint32_t r = code[pc + 1];
      // An iteration that matched nothing ends the loop (once past min).
      if (m->regs[r] >= code[pc + 3] && pos == m->regs[code[pc + 2]]) goto fail;
      set_reg(m, r, m->regs[r] + 1);
      pc += (int32_t)code[pc + 4];
      continue;
    }
    }
  fail:
    for (;;) {
      if (m->sp == base) return -1;
      m->sp -= 4;
      int64_t *e = m->stack + m->sp;
      int64_t kind = e[0], a = e[1], b = e[2], c = e[3];
      if (kind == BT_CAP) {
        m->caps[a] = b;
      } else if (kind == BT_REG) {
        m->regs[a] = b;
      } else if (kind == BT_CHOICE) {
        pc = (uint32_t)a;
        pos = b;
        break;
      } else {
        uint32_t rp = (uint32_t)a, min = code[rp + 1], max = code[rp + 2];
        uint32_t count = (uint32_t)c;
        pos = b;
        if (kind == BT_REPEAT_GREEDY) {  // give back one character
          int back = (code[rp + 5] & F_BACK) != 0, w;
          char_at(m, pos, !back, &w);
          pos += back ? w : -w;
          count--;
          if (count > min) push(m, BT_REPEAT_GREEDY, rp, pos, count);
        } else {  // take one more
          if (!match_one(m, rp + 5, &pos)) continue;
          count++;
          if (count < max) push(m, BT_REPEAT_LAZY, rp, pos, count);
        }
        pc = rp + 5 + code[rp + 4];
        break;
      }
    }
  }
}

// ================================================================ exec

static int is_regexp_object(jsval v) { return js_is_object(v) && jsos_class(v) == JSOS_CLASS_REGEXP; }

int jsos_is_regexp(jsval v) {
  if (!js_is_object(v)) return 0;
  jsval m = jsos_get(v, jsos_well_known_symbol("match"));
  if (m != JS_UNDEFINED) return jsos_truthy(m);
  return is_regexp_object(v);
}

// ToLength.
static uint64_t to_length(jsval v) {
  double d = jsos_to_integer(v);
  if (d <= 0) return 0;
  return d > 9007199254740991.0 ? 9007199254740991ull : (uint64_t)d;
}

static uint64_t advance(jsval s, uint64_t i, int unicode) {
  if (!unicode || i + 1 >= jsos_string_length(s)) return i + 1;
  uint16_t c = jsos_string_at(s, (uint32_t)i), d = jsos_string_at(s, (uint32_t)i + 1);
  return c >= 0xD800 && c < 0xDC00 && d >= 0xDC00 && d < 0xE000 ? i + 2 : i + 1;
}

static void set_last_index(jsval re, uint64_t i) { jsos_set(re, JSOS_STR(s_last_index), jsos_num((double)i)); }

// RegExpBuiltinExec.
static jsval builtin_exec(jsval re, jsval s) {
  jsval flags = jsos_slots(re)[RE_FLAGS];
  int global = string_has(flags, 'g'), sticky = string_has(flags, 'y'), indices = string_has(flags, 'd');
  uint64_t last = to_length(jsos_get(re, JSOS_STR(s_last_index)));
  if (!global && !sticky) last = 0;
  uint32_t len = jsos_string_length(s);

  const uint32_t *code = (const uint32_t *)jsos_cell_bytes(js_as_cell(jsos_slots(re)[RE_CODE]));
  uint32_t ngroups = code[0], nregs = code[1];
  matcher m = {0};
  m.code = code;
  jsos_cell *sc = js_as_cell(s);
  if (sc->kind == JSOS_CELL_STR8) m.s8 = jsos_cell_bytes(sc);
  else m.s16 = (const uint16_t *)jsos_cell_bytes(sc);
  m.len = len;
  m.unicode = (int)code[2];
  // Matching runs no JS, so it never re-enters: the buffers are reused.
  uint32_t ncaps = 2 * ngroups + nregs + 1;
  if (js_as_cell(scratch_caps)->count < ncaps * 8)
    scratch_caps = js_from_cell(jsos_gc_alloc(JSOS_CELL_BYTES, ncaps * 8));
  m.caps = (int64_t *)jsos_cell_bytes(js_as_cell(scratch_caps));
  m.regs = m.caps + 2 * ngroups;
  m.stack = (int64_t *)jsos_cell_bytes(js_as_cell(scratch_stack));
  m.cap = js_as_cell(scratch_stack)->count / 8;

  // A pattern starting with a literal character: skip to where it occurs.
  int first = (code[HDR] & 0xFF) == OP_CHAR && !(code[HDR] & (F_ICASE | F_BACK)) ? (int)code[HDR + 1] : -1;
  if (first > 0xFFFF) first = -1;
  int64_t end;
  for (;;) {
    if (last > len) {
      if (global || sticky) set_last_index(re, 0);
      return JS_NULL;
    }
    if (first >= 0 && !sticky)
      while (last < len && at(&m, (int64_t)last) != (uint32_t)first) last++;
    for (uint32_t k = 0; k < 2 * ngroups; k++) m.caps[k] = -1;
    m.sp = 0;
    end = run(&m, HDR, (int64_t)last);
    if (end >= 0) break;
    if (sticky) {
      set_last_index(re, 0);
      return JS_NULL;
    }
    last = advance(s, last, m.unicode);
  }
  m.caps[0] = (int64_t)last;
  m.caps[1] = end;
  // Keep a stack that grew (up to 1 MiB), so the next exec needn't grow it.
  if (m.cap * 8 <= (1u << 20)) scratch_stack = js_from_cell((jsos_cell *)m.stack - 1);
  if (global || sticky) set_last_index(re, (uint64_t)end);

  jsval a = jsos_array_new(0);
  for (uint32_t g = 0; g < ngroups; g++) {
    int64_t from = m.caps[2 * g], to = m.caps[2 * g + 1];
    jsos_array_init(a, g, from < 0 || to < 0 ? JS_UNDEFINED : jsos_substring(s, (uint64_t)from, (uint64_t)to));
  }
  jsos_set(a, JSOS_STR(s_index), jsos_num((double)last));
  jsos_set(a, JSOS_STR(s_input), s);
  jsval names = jsos_slots(re)[RE_NAMES], groups = JS_UNDEFINED;
  if (names != JS_UNDEFINED) {
    groups = jsos_object_create(JS_NULL);
    for (uint32_t g = 1; g < ngroups; g++) {
      jsval name = jsos_array_at_raw(names, g);
      if (name != JS_UNDEFINED) jsos_set(groups, name, jsos_array_at_raw(a, g));
    }
  }
  jsos_set(a, JSOS_STR(s_groups), groups);
  if (indices) {
    jsval ind = jsos_array_new(0), igroups = JS_UNDEFINED;
    for (uint32_t g = 0; g < ngroups; g++) {
      int64_t from = m.caps[2 * g], to = m.caps[2 * g + 1];
      jsval pair = JS_UNDEFINED;
      if (from >= 0 && to >= 0) {
        pair = jsos_array_new(0);
        jsos_array_init(pair, 0, jsos_num((double)from));
        jsos_array_init(pair, 1, jsos_num((double)to));
      }
      jsos_array_init(ind, g, pair);
    }
    if (names != JS_UNDEFINED) {
      igroups = jsos_object_create(JS_NULL);
      for (uint32_t g = 1; g < ngroups; g++) {
        jsval name = jsos_array_at_raw(names, g);
        if (name != JS_UNDEFINED) jsos_set(igroups, name, jsos_array_at_raw(ind, g));
      }
    }
    jsos_set(ind, JSOS_STR(s_groups), igroups);
    jsos_set(a, JSOS_STR(s_indices), ind);
  }
  return a;
}

// RegExpExec: a user-defined `exec` if there is one.
static jsval regexp_exec_generic(jsval re, jsval s) {
  jsval exec = jsos_get(re, JSOS_STR(s_exec));
  if (exec == regexp_exec_fn && is_regexp_object(re)) return builtin_exec(re, s);
  if (js_is_function(exec)) {
    jsval r = jsos_call(exec, re, 1, &s);
    if (!js_is_object(r) && r != JS_NULL)
      jsos_throw_message("TypeError: object null is not a function");  // V8 is no clearer
    return r;
  }
  if (!is_regexp_object(re))
    jsos_throw_with("TypeError: Method RegExp.prototype.exec called on incompatible receiver ", re, "");
  return builtin_exec(re, s);
}

// ================================================================ RegExp

static jsval make(jsval source, jsval flags, jsval proto) {
  if (!jsos_string_length(source)) source = JSOS_STR(s_empty_pattern);
  flags = canonical_flags(flags);
  compiled c = compile(source, flags);
  jsval re = jsos_new_object(JSOS_CLASS_REGEXP, RE_SLOTS, proto);
  jsos_slot_set(re, RE_SOURCE, source);
  jsos_slot_set(re, RE_FLAGS, flags);
  jsos_slot_set(re, RE_CODE, c.code);
  jsos_slot_set(re, RE_NAMES, c.names);
  jsos_define(re, JSOS_STR(s_last_index), jsos_num(0), JSOS_ATTR_WRITABLE);
  return re;
}

// A regular expression literal: the source text between the slashes, as is.
// TODO: compile each literal once, not on every evaluation.
jsval jsos_regexp_new(jsval source, jsval flags) { return make(source, flags, proto_regexp); }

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
  if (is_regexp_object(pattern)) {
    source = jsos_slots(pattern)[RE_SOURCE];
    if (flags == JS_UNDEFINED) flags = jsos_slots(pattern)[RE_FLAGS];
  } else {
    source = pattern == JS_UNDEFINED ? JSOS_STR(s_empty_str) : escape_pattern(jsos_to_string(pattern));
  }
  return make(source, flags == JS_UNDEFINED ? JSOS_STR(s_empty_str) : jsos_to_string(flags), proto_regexp);
}

static jsval new_regexp(jsval pattern, jsval flags) {
  jsval args[2] = {pattern, flags};
  return construct(2, args);
}

NATIVE_CTOR(regexp_call, "RegExp", 2, regexp_construct) {
  // RegExp(re) without flags returns re itself.
  if (is_regexp_object(ARG(0)) && ARG(1) == JS_UNDEFINED) return ARG(0);
  return construct(argc, argv);
}
static jsval regexp_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  return construct(argc, argv);
}

NATIVE(regexp_species, "get [Symbol.species]", 0) { return self; }

static jsval this_regexp(jsval self, const char *getter) {
  if (is_regexp_object(self)) return self;
  static JSOS_AGENT char buf[128];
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
  return js_bool(string_has(jsos_slots(this_regexp(self, getter))[RE_FLAGS], (uint16_t)flag));
}

NATIVE(regexp_source, "get source", 0) {
  if (self == proto_regexp) return JSOS_STR(s_empty_pattern);
  return jsos_slots(this_regexp(self, "source"))[RE_SOURCE];
}
NATIVE(regexp_flags, "get flags", 0) {
  if (self == proto_regexp) return JSOS_STR(s_empty_str);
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

static void require_object(jsval self, const char *method) {
  if (js_is_object(self)) return;
  static JSOS_AGENT char buf[128];
  size_t n = 0;
  const char *parts[] = {"TypeError: Method RegExp.prototype.", method, " called on incompatible receiver "};
  for (int p = 0; p < 3; p++)
    for (const char *s = parts[p]; *s && n < sizeof buf - 1; s++) buf[n++] = *s;
  buf[n] = 0;
  jsos_throw_with(buf, self, "");
}

NATIVE(regexp_to_string, "toString", 0) {
  require_object(self, "toString");
  JSOS_STATIC_STRING(s_source, "source");
  jsval s = jsos_string_concat(JSOS_STR(s_slash), jsos_to_string(jsos_get(self, JSOS_STR(s_source))));
  s = jsos_string_concat(s, JSOS_STR(s_slash));
  return jsos_string_concat(s, jsos_to_string(jsos_get(self, JSOS_STR(s_flags_key))));
}

NATIVE(regexp_exec, "exec", 1) {
  if (!is_regexp_object(self))
    jsos_throw_with("TypeError: Method RegExp.prototype.exec called on incompatible receiver ", self, "");
  return builtin_exec(self, jsos_to_string(ARG(0)));
}
NATIVE(regexp_test, "test", 1) {
  require_object(self, "test");
  return js_bool(regexp_exec_generic(self, jsos_to_string(ARG(0))) != JS_NULL);
}

static jsval get_flags(jsval rx) { return jsos_to_string(jsos_get(rx, JSOS_STR(s_flags_key))); }
static int full_unicode(jsval flags) { return string_has(flags, 'u') || string_has(flags, 'v'); }
static jsval match_string(jsval result) { return jsos_to_string(jsos_get(result, jsos_num(0))); }

NATIVE(regexp_match, "[Symbol.match]", 1) {
  require_object(self, "@@match");
  jsval s = jsos_to_string(ARG(0)), flags = get_flags(self);
  if (!string_has(flags, 'g')) return regexp_exec_generic(self, s);
  int unicode = full_unicode(flags);
  set_last_index(self, 0);
  jsval a = jsos_array_new(0);
  for (uint64_t n = 0;; n++) {
    jsval r = regexp_exec_generic(self, s);
    if (r == JS_NULL) return n ? a : JS_NULL;
    jsval str = match_string(r);
    jsos_array_init(a, n, str);
    if (!jsos_string_length(str))
      set_last_index(self, advance(s, to_length(jsos_get(self, JSOS_STR(s_last_index))), unicode));
  }
}

NATIVE(regexp_search, "[Symbol.search]", 1) {
  require_object(self, "@@search");
  jsval s = jsos_to_string(ARG(0));
  jsval prev = jsos_get(self, JSOS_STR(s_last_index)), zero = jsos_num(0);
  if (!js_is_number(prev) || prev != zero) jsos_set(self, JSOS_STR(s_last_index), zero);
  jsval r = regexp_exec_generic(self, s);
  jsval cur = jsos_get(self, JSOS_STR(s_last_index));
  if (cur != prev) jsos_set(self, JSOS_STR(s_last_index), prev);
  return r == JS_NULL ? jsos_num(-1) : jsos_get(r, JSOS_STR(s_index));
}

// A string being built, in a growable UTF-16 buffer (concatenating would
// copy the whole result for every piece).
typedef struct {
  uint16_t *p;
  uint32_t n, cap;
} builder;

static void append(builder *b, jsval s, uint64_t from, uint64_t to) {
  uint32_t k = (uint32_t)(to - from);
  if (!k) return;
  if ((uint64_t)b->n + k > JSOS_STRING_MAX) jsos_throw_message("RangeError: Invalid string length");
  if (b->n + k > b->cap) {
    uint32_t cap = b->cap ? b->cap * 2 : 64;
    while (cap < b->n + k) cap *= 2;
    uint16_t *np = (uint16_t *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, cap * 2));
    for (uint32_t i = 0; i < b->n; i++) np[i] = b->p[i];
    b->p = np;
    b->cap = cap;
  }
  jsos_cell *c = js_as_cell(s);
  if (c->kind == JSOS_CELL_STR8) {
    const uint8_t *u = jsos_cell_bytes(c) + from;
    for (uint32_t i = 0; i < k; i++) b->p[b->n + i] = u[i];
  } else {
    const uint16_t *u = (const uint16_t *)jsos_cell_bytes(c) + from;
    for (uint32_t i = 0; i < k; i++) b->p[b->n + i] = u[i];
  }
  b->n += k;
}
static void append_all(builder *b, jsval s) { append(b, s, 0, jsos_string_length(s)); }
static jsval build(builder *b) { return jsos_string_utf16(b->p, b->n); }

// GetSubstitution: appends `replacement` with $$, $&, $`, $', $n and
// $<name> replaced.
static void substitute(builder *b, jsval matched, jsval s, uint64_t position, jsval captures, jsval groups,
                       jsval replacement) {
  uint32_t len = jsos_string_length(replacement), slen = jsos_string_length(s);
  uint64_t m = jsos_length_of(captures);
  uint64_t tail = position + jsos_string_length(matched);
  if (tail > slen) tail = slen;
  uint32_t lit = 0;  // start of the pending literal run
  for (uint32_t i = 0; i < len; i++) {
    if (jsos_string_at(replacement, i) != '$' || i + 1 >= len) continue;
    uint16_t c = jsos_string_at(replacement, i + 1);
    jsval piece;
    uint64_t from = 0, to = 0;  // piece[from, to)
    uint32_t used = 2;
    if (c == '$') piece = replacement, from = i, to = i + 1;
    else if (c == '&') piece = matched, to = jsos_string_length(matched);
    else if (c == '`') piece = s, to = position;
    else if (c == '\'') piece = s, from = tail, to = slen;
    else if (c >= '0' && c <= '9') {
      uint64_t n = c - '0';
      uint16_t d = i + 2 < len ? jsos_string_at(replacement, i + 2) : 0;
      if (d >= '0' && d <= '9' && n * 10 + (d - '0') >= 1 && n * 10 + (d - '0') <= m) {
        n = n * 10 + (d - '0');
        used = 3;
      }
      if (n < 1 || n > m) continue;
      piece = jsos_array_at_raw(captures, n - 1);
      if (piece == JS_UNDEFINED) piece = JSOS_STR(s_empty_str);
      to = jsos_string_length(piece);
    } else if (c == '<') {
      if (groups == JS_UNDEFINED) continue;
      int64_t close = -1;
      for (uint32_t k = i + 2; k < len; k++)
        if (jsos_string_at(replacement, k) == '>') {
          close = k;
          break;
        }
      if (close < 0) continue;
      jsval v = jsos_get(groups, jsos_substring(replacement, i + 2, (uint64_t)close));
      piece = v == JS_UNDEFINED ? JSOS_STR(s_empty_str) : jsos_to_string(v);
      to = jsos_string_length(piece);
      used = (uint32_t)close - i + 1;
    } else {
      continue;
    }
    append(b, replacement, lit, i);
    append(b, piece, from, to);
    i += used - 1;
    lit = i + 1;
  }
  append(b, replacement, lit, len);
}

NATIVE(regexp_replace, "[Symbol.replace]", 2) {
  require_object(self, "@@replace");
  jsval s = jsos_to_string(ARG(0)), replace = ARG(1);
  uint32_t slen = jsos_string_length(s);
  int functional = js_is_function(replace);
  if (!functional) replace = jsos_to_string(replace);
  jsval flags = get_flags(self);
  int global = string_has(flags, 'g'), unicode = 0;
  if (global) {
    unicode = full_unicode(flags);
    set_last_index(self, 0);
  }
  jsval results = jsos_array_new(0);
  for (uint64_t n = 0;; n++) {
    jsval r = regexp_exec_generic(self, s);
    if (r == JS_NULL) break;
    jsos_array_init(results, n, r);
    if (!global) break;
    if (!jsos_string_length(match_string(r)))
      set_last_index(self, advance(s, to_length(jsos_get(self, JSOS_STR(s_last_index))), unicode));
  }
  builder out = {0};
  uint64_t next = 0;
  for (uint64_t k = 0, nr = jsos_length_of(results); k < nr; k++) {
    jsval r = jsos_array_at_raw(results, k);
    uint64_t ncaps = jsos_length_of(r);
    ncaps = ncaps ? ncaps - 1 : 0;
    jsval matched = match_string(r);
    double pd = jsos_to_integer(jsos_get(r, JSOS_STR(s_index)));
    uint64_t position = pd < 0 ? 0 : pd > slen ? slen : (uint64_t)pd;
    jsval captures = jsos_array_new(0);
    for (uint64_t i = 1; i <= ncaps; i++) {
      jsval c = jsos_get(r, jsos_num((double)i));
      jsos_array_init(captures, i - 1, c == JS_UNDEFINED ? c : jsos_to_string(c));
    }
    jsval groups = jsos_get(r, JSOS_STR(s_groups));
    jsval replacement = JS_UNDEFINED;
    if (functional) {
      uint32_t argc2 = (uint32_t)ncaps + 3 + (groups != JS_UNDEFINED);
      jsval *args = jsos_cell_values(jsos_gc_alloc(JSOS_CELL_VALUES, argc2));
      args[0] = matched;
      for (uint64_t i = 0; i < ncaps; i++) args[1 + i] = jsos_array_at_raw(captures, i);
      args[ncaps + 1] = jsos_num((double)position);
      args[ncaps + 2] = s;
      if (groups != JS_UNDEFINED) args[ncaps + 3] = groups;
      replacement = jsos_to_string(jsos_call(replace, JS_UNDEFINED, argc2, args));
    }
    // Matches that went backwards (a user-defined exec) are skipped.
    if (position < next) continue;
    append(&out, s, next, position);
    if (functional) append_all(&out, replacement);
    else substitute(&out, matched, s, position, captures, groups, replace);
    next = position + jsos_string_length(matched);
  }
  if (next < slen) append(&out, s, next, slen);
  return build(&out);
}

// SpeciesConstructor(rx, %RegExp%), then `new C(rx, flags)`.
static jsval species_new(jsval rx, jsval flags) {
  jsval c = jsos_get(rx, JSOS_STR(s_constructor));
  if (c != JS_UNDEFINED) {
    if (!js_is_object(c)) jsos_throw_message("TypeError: object.constructor is not a constructor");
    c = jsos_get(c, jsos_well_known_symbol("species"));
  }
  if (js_is_nullish(c) || c == jsos_global_RegExp) return new_regexp(rx, flags);
  jsval args[2] = {rx, flags};
  return jsos_construct(c, 2, args, "object.constructor[Symbol.species]");
}

NATIVE(regexp_split, "[Symbol.split]", 2) {
  require_object(self, "@@split");
  jsval s = jsos_to_string(ARG(0)), flags = get_flags(self);
  int unicode = full_unicode(flags);
  jsval new_flags = string_has(flags, 'y') ? flags : jsos_string_concat(flags, jsos_string_latin1((const uint8_t *)"y", 1));
  jsval splitter = species_new(self, new_flags);
  jsval a = jsos_array_new(0);
  uint64_t n = 0;
  double lim = ARG(1) == JS_UNDEFINED ? 4294967295.0 : (double)(uint32_t)js_to_number(ARG(1));
  if (lim == 0) return a;
  uint32_t size = jsos_string_length(s);
  if (!size) {
    if (regexp_exec_generic(splitter, s) == JS_NULL) jsos_array_init(a, 0, s);
    return a;
  }
  uint64_t p = 0, q = 0;
  while (q < size) {
    set_last_index(splitter, q);
    jsval z = regexp_exec_generic(splitter, s);
    if (z == JS_NULL) {
      q = advance(s, q, unicode);
      continue;
    }
    uint64_t e = to_length(jsos_get(splitter, JSOS_STR(s_last_index)));
    if (e > size) e = size;
    if (e == p) {
      q = advance(s, q, unicode);
      continue;
    }
    jsos_array_init(a, n++, jsos_substring(s, p, q));
    if (n == lim) return a;
    p = e;
    uint64_t ncaps = jsos_length_of(z);
    for (uint64_t i = 1; i < ncaps; i++) {
      jsos_array_init(a, n++, jsos_get(z, jsos_num((double)i)));
      if (n == lim) return a;
    }
    q = p;
  }
  jsos_array_init(a, n, jsos_substring(s, p, size));
  return a;
}

// %RegExpStringIteratorPrototype%: IT_TARGET the matcher, IT_INDEX the
// string, IT_KIND global | unicode << 1 | done << 2.
NATIVE(regexp_string_iterator_next, "next", 0) {
  if (!js_is_object(self) || jsos_class(self) != JSOS_CLASS_ITERATOR ||
      jsos_slots(self)[OBJ_PROTO] != proto_regexp_string_iterator)
    jsos_throw_with("TypeError: Method %RegExpStringIterator%.prototype.next called on incompatible receiver ", self, "");
  jsval *sl = jsos_slots(self);
  uint64_t kind = sl[IT_KIND];
  if (kind & 4) return jsos_iter_result(JS_UNDEFINED, 1);
  jsval rx = sl[IT_TARGET], s = sl[IT_INDEX];
  jsval r = regexp_exec_generic(rx, s);
  if (r == JS_NULL) {
    sl[IT_KIND] = kind | 4;
    return jsos_iter_result(JS_UNDEFINED, 1);
  }
  if (!(kind & 1)) {
    sl[IT_KIND] = kind | 4;
    return jsos_iter_result(r, 0);
  }
  if (!jsos_string_length(match_string(r)))
    set_last_index(rx, advance(s, to_length(jsos_get(rx, JSOS_STR(s_last_index))), (kind & 2) != 0));
  return jsos_iter_result(r, 0);
}

NATIVE(regexp_match_all, "[Symbol.matchAll]", 1) {
  require_object(self, "@@matchAll");
  jsval s = jsos_to_string(ARG(0)), flags = get_flags(self);
  jsval matcher = species_new(self, flags);
  set_last_index(matcher, to_length(jsos_get(self, JSOS_STR(s_last_index))));
  jsval it = jsos_iterator_new(proto_regexp_string_iterator, matcher, 0);
  jsos_slot_set(it, IT_INDEX, s);  // here the string
  jsos_slots(it)[IT_KIND] = (uint64_t)string_has(flags, 'g') | (uint64_t)full_unicode(flags) << 1;
  return it;
}

// ================================================================ String methods

// Calls searchValue[@@name](O, extra) if searchValue has that method;
// returns JS_HOLE if it doesn't.
static jsval dispatch(jsval value, const char *name, jsval o, jsval extra, int nargs) {
  if (js_is_nullish(value)) return JS_HOLE;
  jsval method = jsos_get(value, jsos_well_known_symbol(name));
  if (js_is_nullish(method)) return JS_HOLE;
  jsval args[2] = {o, extra};
  if (!js_is_function(method)) jsos_throw_with("TypeError: ", method, " is not a function");
  return jsos_call(method, value, (uint64_t)nargs, args);
}

static void require_coercible(jsval self, const char *method) {
  if (!js_is_nullish(self)) return;
  static JSOS_AGENT char buf[128];
  size_t n = 0;
  const char *parts[] = {"TypeError: String.prototype.", method, " called on null or undefined"};
  for (int p = 0; p < 3; p++)
    for (const char *c = parts[p]; *c && n < sizeof buf - 1; c++) buf[n++] = *c;
  buf[n] = 0;
  jsos_throw_message(buf);
}

static jsval invoke(jsval rx, const char *name, jsval s) {
  jsval f = jsos_get(rx, jsos_well_known_symbol(name));
  return jsos_call(f, rx, 1, &s);
}

NATIVE(string_match, "match", 1) {
  require_coercible(self, "match");
  jsval r = dispatch(ARG(0), "match", self, JS_UNDEFINED, 1);
  if (r != JS_HOLE) return r;
  jsval s = jsos_to_string(self);
  return invoke(new_regexp(ARG(0), JS_UNDEFINED), "match", s);
}

NATIVE(string_search, "search", 1) {
  require_coercible(self, "search");
  jsval r = dispatch(ARG(0), "search", self, JS_UNDEFINED, 1);
  if (r != JS_HOLE) return r;
  jsval s = jsos_to_string(self);
  return invoke(new_regexp(ARG(0), JS_UNDEFINED), "search", s);
}

static void require_global(jsval v, const char *method) {
  if (!jsos_is_regexp(v)) return;
  jsval flags = jsos_get(v, JSOS_STR(s_flags_key));
  if (js_is_nullish(flags)) jsos_throw_message("TypeError: String.prototype.matchAll called on null or undefined");
  if (string_has(jsos_to_string(flags), 'g')) return;
  static JSOS_AGENT char buf[128];
  size_t n = 0;
  const char *parts[] = {"TypeError: String.prototype.", method, " called with a non-global RegExp argument"};
  for (int p = 0; p < 3; p++)
    for (const char *c = parts[p]; *c && n < sizeof buf - 1; c++) buf[n++] = *c;
  buf[n] = 0;
  jsos_throw_message(buf);
}

NATIVE(string_match_all, "matchAll", 1) {
  require_coercible(self, "matchAll");
  if (!js_is_nullish(ARG(0))) require_global(ARG(0), "matchAll");
  jsval r = dispatch(ARG(0), "matchAll", self, JS_UNDEFINED, 1);
  if (r != JS_HOLE) return r;
  jsval s = jsos_to_string(self);
  return invoke(new_regexp(ARG(0), JSOS_STR(s_g)), "matchAll", s);
}

NATIVE(string_replace, "replace", 2) {
  require_coercible(self, "replace");
  jsval r = dispatch(ARG(0), "replace", self, ARG(1), 2);
  if (r != JS_HOLE) return r;
  jsval s = jsos_to_string(self), search = jsos_to_string(ARG(0)), replace = ARG(1);
  int functional = js_is_function(replace);
  if (!functional) replace = jsos_to_string(replace);
  int64_t pos = jsos_string_find(s, search, 0);
  if (pos < 0) return s;
  builder out = {0};
  if (functional) {
    jsval args[3] = {search, jsos_num((double)pos), s};
    jsval replacement = jsos_to_string(jsos_call(replace, JS_UNDEFINED, 3, args));
    append(&out, s, 0, (uint64_t)pos);
    append_all(&out, replacement);
  } else {
    append(&out, s, 0, (uint64_t)pos);
    substitute(&out, search, s, (uint64_t)pos, jsos_array_new(0), JS_UNDEFINED, replace);
  }
  append(&out, s, (uint64_t)pos + jsos_string_length(search), jsos_string_length(s));
  return build(&out);
}

NATIVE(string_replace_all, "replaceAll", 2) {
  require_coercible(self, "replaceAll");
  if (!js_is_nullish(ARG(0))) require_global(ARG(0), "replaceAll");
  jsval r = dispatch(ARG(0), "replace", self, ARG(1), 2);
  if (r != JS_HOLE) return r;
  jsval s = jsos_to_string(self), search = jsos_to_string(ARG(0)), replace = ARG(1);
  int functional = js_is_function(replace);
  if (!functional) replace = jsos_to_string(replace);
  uint32_t slen = jsos_string_length(s), m = jsos_string_length(search);
  uint64_t step = m ? m : 1;
  builder out = {0};
  uint64_t end = 0;
  for (int64_t pos = jsos_string_find(s, search, 0); pos >= 0;
       pos = (uint64_t)pos + step > slen ? -1 : jsos_string_find(s, search, (uint64_t)pos + step)) {
    if (functional) {
      jsval args[3] = {search, jsos_num((double)pos), s};
      jsval replacement = jsos_to_string(jsos_call(replace, JS_UNDEFINED, 3, args));
      append(&out, s, end, (uint64_t)pos);
      append_all(&out, replacement);
    } else {
      append(&out, s, end, (uint64_t)pos);
      substitute(&out, search, s, (uint64_t)pos, jsos_array_new(0), JS_UNDEFINED, replace);
    }
    end = (uint64_t)pos + m;
  }
  if (end < slen) append(&out, s, end, slen);
  return build(&out);
}

NATIVE(string_split, "split", 2) {
  require_coercible(self, "split");
  jsval r = dispatch(ARG(0), "split", self, ARG(1), 2);
  if (r != JS_HOLE) return r;
  jsval s = jsos_to_string(self);
  double lim = ARG(1) == JS_UNDEFINED ? 4294967295.0 : (double)(uint32_t)js_to_number(ARG(1));
  jsval sep = jsos_to_string(ARG(0));
  jsval out = jsos_array_new(0);
  if (lim == 0) return out;
  if (ARG(0) == JS_UNDEFINED) {
    jsos_array_init(out, 0, s);
    return out;
  }
  uint32_t len = jsos_string_length(s), m = jsos_string_length(sep);
  uint64_t n = 0;
  if (m == 0) {
    for (uint32_t i = 0; i < len && n < lim; i++) jsos_array_init(out, n++, jsos_substring(s, i, i + 1));
    return out;
  }
  uint64_t p = 0;
  for (int64_t q; (q = jsos_string_find(s, sep, p)) >= 0 && n < lim; p = (uint64_t)q + m)
    jsos_array_init(out, n++, jsos_substring(s, p, (uint64_t)q));
  if (n < lim) jsos_array_init(out, n, jsos_substring(s, p, len));
  return out;
}

// ================================================================ setup

static void symbol_method(jsval o, const char *sym, const jsos_fn_desc *d) {
  jsos_define(o, jsos_well_known_symbol(sym), jsos_closure_new(d, JS_UNDEFINED), JSOS_ATTR_BUILTIN);
}

void jsos_regexp_init(void) {
  jsval *roots[] = {&proto_regexp, &jsos_global_RegExp, &proto_regexp_string_iterator, &regexp_exec_fn,
                    &scratch_caps, &scratch_stack};
  for (size_t i = 0; i < sizeof roots / sizeof roots[0]; i++) {
    *roots[i] = JS_UNDEFINED;
    jsos_gc_add_root(roots[i]);
  }
  scratch_caps = js_from_cell(jsos_gc_alloc(JSOS_CELL_BYTES, 64 * 8));
  scratch_stack = js_from_cell(jsos_gc_alloc(JSOS_CELL_BYTES, 1024 * 8));
  jsval p = proto_regexp = jsos_object_new();
  jsos_global_RegExp = jsos_make_constructor(&regexp_call_desc, p);
  jsos_define_getter(jsos_global_RegExp, jsos_well_known_symbol("species"),
                     jsos_closure_new(&regexp_species_desc, JS_UNDEFINED), JSOS_ATTR_CONFIGURABLE);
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
  regexp_exec_fn = jsos_method(p, &regexp_exec_desc);
  jsos_method(p, &regexp_test_desc);
  jsos_method(p, &regexp_to_string_desc);
  symbol_method(p, "match", &regexp_match_desc);
  symbol_method(p, "matchAll", &regexp_match_all_desc);
  symbol_method(p, "replace", &regexp_replace_desc);
  symbol_method(p, "search", &regexp_search_desc);
  symbol_method(p, "split", &regexp_split_desc);

  proto_regexp_string_iterator = jsos_object_create(jsos_proto_iterator);
  jsos_method(proto_regexp_string_iterator, &regexp_string_iterator_next_desc);
  jsos_to_string_tag(proto_regexp_string_iterator, "RegExp String Iterator");

  const jsos_fn_desc *string_methods[] = {
      &string_match_desc,   &string_match_all_desc, &string_replace_desc,
      &string_replace_all_desc, &string_search_desc, &string_split_desc,
  };
  for (size_t i = 0; i < sizeof string_methods / sizeof string_methods[0]; i++)
    jsos_method(jsos_proto_string, string_methods[i]);
}
