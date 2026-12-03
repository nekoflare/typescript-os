// Date. Freestanding.
//
// A Date is a JSOS_CLASS_DATE object holding its time value (milliseconds
// since 1970-01-01 UTC, NaN when invalid) in DATE_VALUE. The clock is the
// platform's (jsos_platform_wall_ms: in the kernel, the real-time clock read
// at boot plus the monotonic clock since). There are no time zones yet:
// local time is UTC, so the local and UTC methods agree and
// getTimezoneOffset() is 0. Calendar math is Howard Hinnant's
// days_from_civil/civil_from_days (proleptic Gregorian). Date.parse takes
// the ISO format and, like V8, the formats toString and toUTCString write,
// RFC 2822 and HTTP dates, and "month/day/year".
#include "builtins.h"

JSOS_AGENT jsval jsos_proto_date, jsos_global_Date;

#define MS_PER_DAY 86400000.0
#define NAN_ (__builtin_nan(""))

static int finite(double d) { return d == d && d != __builtin_inf() && d != -__builtin_inf(); }
static double trunc_(double d) { return __builtin_trunc(d) + 0.0; }  // + 0.0: never -0
static double floor_(double d) { return __builtin_floor(d); }

// ---------------------------------------------------------------- calendar

// Days from 1970-01-01 to y-m-d (m 1..12).
static int64_t days_from_civil(int64_t y, unsigned m, unsigned d) {
  y -= m <= 2;
  int64_t era = (y >= 0 ? y : y - 399) / 400;
  unsigned yoe = (unsigned)(y - era * 400);
  unsigned doy = (153 * (m > 2 ? m - 3 : m + 9) + 2) / 5 + d - 1;
  unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  return era * 146097 + (int64_t)doe - 719468;
}

static void civil_from_days(int64_t z, int64_t *y, unsigned *m, unsigned *d) {
  z += 719468;
  int64_t era = (z >= 0 ? z : z - 146096) / 146097;
  unsigned doe = (unsigned)(z - era * 146097);
  unsigned yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  unsigned doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  unsigned mp = (5 * doy + 2) / 153;
  *d = doy - (153 * mp + 2) / 5 + 1;
  *m = mp < 10 ? mp + 3 : mp - 9;
  *y = (int64_t)yoe + era * 400 + (*m <= 2);
}

// A time value's fields: month 0..11, weekday 0 (Sunday)..6.
typedef struct {
  int64_t year;
  int month, day, hours, minutes, seconds, ms, weekday;
} fields;

static fields decompose(double t) {
  fields f;
  double day = floor_(t / MS_PER_DAY);
  int64_t within = (int64_t)(t - day * MS_PER_DAY);
  int64_t y;
  unsigned m, d;
  civil_from_days((int64_t)day, &y, &m, &d);
  f.year = y;
  f.month = (int)m - 1;
  f.day = (int)d;
  f.hours = (int)(within / 3600000);
  f.minutes = (int)(within / 60000 % 60);
  f.seconds = (int)(within / 1000 % 60);
  f.ms = (int)(within % 1000);
  f.weekday = (int)((((int64_t)day % 7) + 11) % 7);  // 1970-01-01 was a Thursday
  return f;
}

static double make_time(double h, double m, double s, double ms) {
  if (!finite(h) || !finite(m) || !finite(s) || !finite(ms)) return NAN_;
  return trunc_(h) * 3600000.0 + trunc_(m) * 60000.0 + trunc_(s) * 1000.0 + trunc_(ms);
}

static double make_day(double year, double month, double date) {
  if (!finite(year) || !finite(month) || !finite(date)) return NAN_;
  double y = trunc_(year), m = trunc_(month), dt = trunc_(date);
  double ym = y + floor_(m / 12);
  if (ym < -400000 || ym > 400000) return NAN_;  // beyond any valid time value
  double mn = m - floor_(m / 12) * 12;
  return (double)days_from_civil((int64_t)ym, (unsigned)mn + 1, 1) + dt - 1;
}

static double make_date(double day, double time) {
  if (!finite(day) || !finite(time)) return NAN_;
  double t = day * MS_PER_DAY + time;
  return finite(t) ? t : NAN_;
}

static double time_clip(double t) {
  if (!finite(t) || t > 8.64e15 || t < -8.64e15) return NAN_;
  return trunc_(t);
}

static double now(void) { return floor_(jsos_platform_wall_ms()); }

// ---------------------------------------------------------------- Date objects

static int is_date(jsval v) { return js_is_object(v) && jsos_class(v) == JSOS_CLASS_DATE; }

static jsval date_new(double t) {
  jsval d = jsos_new_object(JSOS_CLASS_DATE, DATE_SLOTS, jsos_proto_date);
  jsos_slots(d)[DATE_VALUE] = js_from_double(t);
  return d;
}

static double this_time(jsval self) {
  if (!is_date(self)) jsos_throw_message("TypeError: this is not a Date object.");
  return js_as_double(jsos_slots(self)[DATE_VALUE]);
}

static double num_arg(uint64_t argc, const jsval *argv, uint64_t i) { return js_to_number(ARG(i)); }

// ---------------------------------------------------------------- formatting

typedef struct {
  char b[96];
  uint32_t n;
} buf;

static void put_str(buf *o, const char *s) {
  while (*s && o->n < sizeof o->b) o->b[o->n++] = *s++;
}

static void put_num(buf *o, int64_t v, int width) {
  char t[24];
  int n = 0;
  uint64_t u = v < 0 ? -(uint64_t)v : (uint64_t)v;
  do t[n++] = (char)('0' + u % 10), u /= 10;
  while (u);
  if (v < 0) put_str(o, "-");
  for (int i = n; i < width; i++) put_str(o, "0");
  while (n && o->n < sizeof o->b) o->b[o->n++] = t[--n];
}

static jsval buf_string(buf *o) { return jsos_string_latin1((const uint8_t *)o->b, o->n); }

static const char *const day_names[] = {"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"};
static const char *const month_names[] = {"Jan", "Feb", "Mar", "Apr", "May", "Jun",
                                          "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};

// "-0001" for negative years, as DateString pads them.
static void put_year(buf *o, int64_t y) {
  if (y < 0) put_str(o, "-");
  put_num(o, y < 0 ? -y : y, 4);
}

static void put_date(buf *o, fields f) {  // "Sun Nov 29 2026"
  put_str(o, day_names[f.weekday]);
  put_str(o, " ");
  put_str(o, month_names[f.month]);
  put_str(o, " ");
  put_num(o, f.day, 2);
  put_str(o, " ");
  put_year(o, f.year);
}

static void put_clock(buf *o, fields f) {  // "12:00:00"
  put_num(o, f.hours, 2);
  put_str(o, ":");
  put_num(o, f.minutes, 2);
  put_str(o, ":");
  put_num(o, f.seconds, 2);
}

static void put_zone(buf *o) { put_str(o, " GMT+0000 (Coordinated Universal Time)"); }

JSOS_STATIC_STRING(s_invalid_date, "Invalid Date");

// Date.prototype.toString's format.
static jsval date_string(double t) {
  if (t != t) return JSOS_STR(s_invalid_date);
  buf o = {.n = 0};
  fields f = decompose(t);
  put_date(&o, f);
  put_str(&o, " ");
  put_clock(&o, f);
  put_zone(&o);
  return buf_string(&o);
}

static jsval iso_string(double t) {
  if (t != t) jsos_throw_message("RangeError: Invalid time value");
  buf o = {.n = 0};
  fields f = decompose(t);
  if (f.year >= 0 && f.year <= 9999) {
    put_num(&o, f.year, 4);
  } else {
    put_str(&o, f.year < 0 ? "-" : "+");
    put_num(&o, f.year < 0 ? -f.year : f.year, 6);
  }
  put_str(&o, "-");
  put_num(&o, f.month + 1, 2);
  put_str(&o, "-");
  put_num(&o, f.day, 2);
  put_str(&o, "T");
  put_clock(&o, f);
  put_str(&o, ".");
  put_num(&o, f.ms, 3);
  put_str(&o, "Z");
  return buf_string(&o);
}

// en-US, as V8 writes it without a locale: "11/29/2026" and "12:00:00 PM".
static void put_locale_date(buf *o, fields f) {
  put_num(o, f.month + 1, 1);
  put_str(o, "/");
  put_num(o, f.day, 1);
  put_str(o, "/");
  put_num(o, f.year, 1);
}
static void put_locale_time(buf *o, fields f) {
  put_num(o, f.hours % 12 ? f.hours % 12 : 12, 1);
  put_str(o, ":");
  put_num(o, f.minutes, 2);
  put_str(o, ":");
  put_num(o, f.seconds, 2);
  put_str(o, f.hours < 12 ? " AM" : " PM");
}

// ---------------------------------------------------------------- parsing

typedef struct {
  jsval s;
  uint32_t i, n;
} cursor;

static int peek(cursor *c) { return c->i < c->n ? jsos_string_at(c->s, c->i) : -1; }
static int is_digit(int u) { return u >= '0' && u <= '9'; }

// Exactly `count` digits.
static int fixed_digits(cursor *c, int count, int64_t *out) {
  int64_t v = 0;
  for (int k = 0; k < count; k++) {
    int u = peek(c);
    if (!is_digit(u)) return 0;
    v = v * 10 + (u - '0');
    c->i++;
  }
  *out = v;
  return 1;
}

static int days_in_month(int64_t y, int64_t m) {  // m 1..12
  static const int days[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
  if (m == 2 && (y % 4 == 0 && (y % 100 != 0 || y % 400 == 0))) return 29;
  return days[m - 1];
}

// The ISO format (Date Time String Format, with V8's extensions: any number
// of fraction digits, a space for the T, offsets without the colon), or 0.
static int parse_iso(jsval s, double *out) {
  cursor c = {s, 0, jsos_string_length(s)};
  int64_t y, mo = 1, d = 1, h = 0, mi = 0, sec = 0, ms = 0;
  int u = peek(&c);
  if (u == '+' || u == '-') {
    c.i++;
    if (!fixed_digits(&c, 6, &y)) return 0;
    if (u == '-') {
      if (y == 0) return 0;  // -000000 isn't a year
      y = -y;
    }
  } else if (!fixed_digits(&c, 4, &y)) {
    return 0;
  }
  if (peek(&c) == '-') {
    c.i++;
    if (!fixed_digits(&c, 2, &mo)) return 0;
    if (peek(&c) == '-') {
      c.i++;
      if (!fixed_digits(&c, 2, &d)) return 0;
    }
  }
  if (mo < 1 || mo > 12 || d < 1 || d > days_in_month(y, mo)) return 0;
  double offset = 0;  // minutes; date-only forms are UTC, and local time is UTC
  u = peek(&c);
  if (u == 'T' || u == 't' || (u == ' ' && c.i + 1 < c.n && is_digit(jsos_string_at(s, c.i + 1)))) {
    c.i++;
    if (!fixed_digits(&c, 2, &h) || peek(&c) != ':') return 0;
    c.i++;
    if (!fixed_digits(&c, 2, &mi)) return 0;
    if (peek(&c) == ':') {
      c.i++;
      if (!fixed_digits(&c, 2, &sec)) return 0;
      if (peek(&c) == '.' || peek(&c) == ',') {
        c.i++;
        if (!is_digit(peek(&c))) return 0;
        int k = 0;
        while (is_digit(peek(&c))) {
          if (k < 3) ms = ms * 10 + (peek(&c) - '0');
          k++, c.i++;
        }
        for (; k < 3; k++) ms *= 10;
      }
    }
    if (h > 24 || mi > 59 || sec > 59 || (h == 24 && (mi || sec || ms))) return 0;
    u = peek(&c);
    if (u == 'Z' || u == 'z') {
      c.i++;
    } else if (u == '+' || u == '-') {
      c.i++;
      int64_t oh, om = 0;
      if (!fixed_digits(&c, 2, &oh)) return 0;
      if (peek(&c) == ':') c.i++;
      if (!fixed_digits(&c, 2, &om)) return 0;
      if (oh > 23 || om > 59) return 0;
      offset = (double)(oh * 60 + om) * (u == '-' ? -1 : 1);
    }
  }
  if (c.i != c.n) return 0;
  double t = make_date(make_day((double)y, (double)(mo - 1), (double)d), make_time((double)h, (double)mi, (double)sec, (double)ms));
  *out = time_clip(t - offset * 60000.0);
  return 1;
}

static int lower(int u) { return u >= 'A' && u <= 'Z' ? u + 32 : u; }
static int is_letter(int u) { return (u >= 'a' && u <= 'z') || (u >= 'A' && u <= 'Z'); }

// What V8's legacy parser accepts, in the forms that matter: "Sun Nov 29
// 2026 12:00:00 GMT+0000 (...)", "Sun, 29 Nov 2026 12:00:00 GMT", "Nov 29,
// 2026", "29 November 2026 10:00 PM", "11/29/2026 12:00". Without a zone the
// time is local (UTC).
static double parse_legacy(jsval s) {
  cursor c = {s, 0, jsos_string_length(s)};
  int64_t nums[3];
  int lens[3], nnum = 0, month = -1, pm = -1, have_time = 0, zone = 0;
  int64_t h = 0, mi = 0, sec = 0, ms = 0, offset = 0;
  while (c.i < c.n) {
    int u = peek(&c);
    if (u == ' ' || u == ',' || u == '\t' || u == '\n' || u == '\r') {
      c.i++;
    } else if (u == '(') {
      int depth = 0;
      do {
        u = peek(&c);
        depth += u == '(' ? 1 : u == ')' ? -1 : 0;
        c.i++;
      } while (depth > 0 && c.i < c.n);
    } else if (is_letter(u)) {
      char w[12];
      int n = 0;
      while (is_letter(peek(&c)) || peek(&c) == '.') {
        if (n < 11 && peek(&c) != '.') w[n++] = (char)lower(peek(&c));
        c.i++;
      }
      w[n] = 0;
      int found = 0;
      for (int k = 0; k < 12 && !found; k++) {
        const char *m = month_names[k];
        if (n >= 3 && w[0] == lower(m[0]) && w[1] == m[1] && w[2] == m[2]) month = k, found = 1;
      }
      for (int k = 0; k < 7 && !found; k++) {
        const char *d = day_names[k];
        if (n >= 3 && w[0] == lower(d[0]) && w[1] == d[1] && w[2] == d[2]) found = 1;
      }
      if (found) continue;
      if (n == 2 && w[1] == 'm' && (w[0] == 'a' || w[0] == 'p')) {
        pm = w[0] == 'p';
      } else if ((n == 3 && ((w[0] == 'g' && w[1] == 'm' && w[2] == 't') || (w[0] == 'u' && w[1] == 't' && w[2] == 'c'))) ||
                 (n == 2 && w[0] == 'u' && w[1] == 't') || (n == 1 && w[0] == 'z')) {
        zone = 1;
      } else {
        return NAN_;
      }
    } else if ((u == '+' || u == '-') && (zone || have_time) && c.i + 1 < c.n && is_digit(jsos_string_at(s, c.i + 1))) {
      c.i++;
      uint32_t from = c.i;
      int64_t v = 0;
      while (is_digit(peek(&c))) v = v * 10 + (peek(&c) - '0'), c.i++;
      int64_t oh = v, om = 0;
      if (c.i - from > 2) {
        oh = v / 100, om = v % 100;
      } else if (peek(&c) == ':') {
        c.i++;
        while (is_digit(peek(&c))) om = om * 10 + (peek(&c) - '0'), c.i++;
      }
      offset = (oh * 60 + om) * (u == '-' ? -1 : 1);
      zone = 1;
    } else if (u == '-' || u == '/') {
      c.i++;
    } else if (is_digit(u)) {
      uint32_t from = c.i;
      int64_t v = 0;
      while (is_digit(peek(&c))) {
        if (v < 1000000000) v = v * 10 + (peek(&c) - '0');
        c.i++;
      }
      if (peek(&c) == ':' && !have_time) {
        h = v;
        c.i++;
        if (!fixed_digits(&c, 2, &mi)) return NAN_;
        if (peek(&c) == ':') {
          c.i++;
          if (!fixed_digits(&c, 2, &sec)) return NAN_;
          if (peek(&c) == '.') {
            c.i++;
            int k = 0;
            while (is_digit(peek(&c))) {
              if (k < 3) ms = ms * 10 + (peek(&c) - '0');
              k++, c.i++;
            }
            for (; k < 3; k++) ms *= 10;
          }
        }
        have_time = 1;
      } else {
        if (nnum == 3) return NAN_;
        lens[nnum] = (int)(c.i - from);
        nums[nnum++] = v;
      }
    } else {
      return NAN_;
    }
  }
  int64_t year = -1, day = -1, mon = month;
  int year_len = 0;
  if (mon >= 0) {
    for (int k = 0; k < nnum; k++) {
      if (lens[k] >= 3 || nums[k] > 31 || day >= 0) {
        if (year >= 0) return NAN_;
        year = nums[k], year_len = lens[k];
      } else {
        day = nums[k];
      }
    }
  } else if (nnum == 3) {
    if (lens[0] >= 3) {
      year = nums[0], year_len = lens[0], mon = nums[1] - 1, day = nums[2];
    } else {
      mon = nums[0] - 1, day = nums[1], year = nums[2], year_len = lens[2];
    }
  } else {
    return NAN_;
  }
  if (year < 0 || day < 1 || day > 31 || mon < 0 || mon > 11) return NAN_;
  if (year_len <= 2) year += year < 50 ? 2000 : 1900;
  if (pm >= 0) {
    if (h > 12) return NAN_;
    if (pm && h < 12) h += 12;
    if (!pm && h == 12) h = 0;
  }
  if (h > 24 || mi > 59 || sec > 59) return NAN_;
  double t = make_date(make_day((double)year, (double)mon, (double)day), make_time((double)h, (double)mi, (double)sec, (double)ms));
  return time_clip(t - (double)offset * 60000.0);
}

static double parse(jsval s) {
  double t;
  if (parse_iso(s, &t)) return t;
  return parse_legacy(s);
}

// ---------------------------------------------------------------- the constructor

NATIVE_CTOR(date_call, "Date", 7, date_construct) { return date_string(now()); }

// Year, month[, day, hours, minutes, seconds, ms] as Date and Date.UTC take
// them (years 0-99 are 1900-1999).
static double from_fields(uint64_t argc, const jsval *argv) {
  double v[7] = {0, 0, 1, 0, 0, 0, 0};
  for (uint64_t i = 0; i < 7 && i < argc; i++) v[i] = js_to_number(argv[i]);
  if (!argc) v[0] = NAN_;
  if (finite(v[0])) {
    double yi = trunc_(v[0]);
    if (yi >= 0 && yi <= 99) v[0] = 1900 + yi;
  }
  return time_clip(make_date(make_day(v[0], v[1], v[2]), make_time(v[3], v[4], v[5], v[6])));
}

static jsval date_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  if (argc == 0) return date_new(now());
  if (argc == 1) {
    jsval v = argv[0];
    if (is_date(v)) return date_new(js_as_double(jsos_slots(v)[DATE_VALUE]));
    v = jsos_to_primitive(v, JSOS_HINT_DEFAULT);
    if (js_is_string(v)) return date_new(parse(v));
    return date_new(time_clip(js_to_number(v)));
  }
  return date_new(from_fields(argc, argv));
}

NATIVE(date_now, "now", 0) { return jsos_num(now()); }
NATIVE(date_parse, "parse", 1) { return jsos_num(parse(jsos_to_string(ARG(0)))); }
NATIVE(date_utc, "UTC", 7) { return jsos_num(from_fields(argc, argv)); }

// ---------------------------------------------------------------- getters

#define GETTER(id, jsname, expr)                         \
  NATIVE(id, jsname, 0) {                                \
    double t = this_time(self);                          \
    if (t != t) return jsos_num(NAN_);                   \
    fields f = decompose(t);                             \
    (void)f;                                             \
    return jsos_num((double)(expr));                     \
  }
GETTER(date_get_full_year, "getFullYear", f.year)
GETTER(date_get_month, "getMonth", f.month)
GETTER(date_get_date, "getDate", f.day)
GETTER(date_get_day, "getDay", f.weekday)
GETTER(date_get_hours, "getHours", f.hours)
GETTER(date_get_minutes, "getMinutes", f.minutes)
GETTER(date_get_seconds, "getSeconds", f.seconds)
GETTER(date_get_milliseconds, "getMilliseconds", f.ms)
GETTER(date_get_utc_full_year, "getUTCFullYear", f.year)
GETTER(date_get_utc_month, "getUTCMonth", f.month)
GETTER(date_get_utc_date, "getUTCDate", f.day)
GETTER(date_get_utc_day, "getUTCDay", f.weekday)
GETTER(date_get_utc_hours, "getUTCHours", f.hours)
GETTER(date_get_utc_minutes, "getUTCMinutes", f.minutes)
GETTER(date_get_utc_seconds, "getUTCSeconds", f.seconds)
GETTER(date_get_utc_milliseconds, "getUTCMilliseconds", f.ms)
GETTER(date_get_year, "getYear", f.year - 1900)
GETTER(date_get_timezone_offset, "getTimezoneOffset", 0)

NATIVE(date_get_time, "getTime", 0) { return jsos_num(this_time(self)); }
NATIVE(date_value_of, "valueOf", 0) { return jsos_num(this_time(self)); }

// ---------------------------------------------------------------- setters

// The setters from field `first` (0 year, 1 month, 2 date, 3 hours, 4
// minutes, 5 seconds, 6 ms) taking up to `max` of them.
static jsval set_fields(jsval self, uint64_t argc, const jsval *argv, int first, int max) {
  double t = this_time(self);
  double args[4];
  int given = argc < (uint64_t)max ? (int)argc : max;
  if (!given) given = 1;  // the first is ToNumber(undefined), NaN
  for (int i = 0; i < given; i++) args[i] = num_arg(argc, argv, (uint64_t)i);
  if (t != t) {
    if (first != 0) return jsos_num(NAN_);
    t = 0;  // setFullYear on an invalid date starts from +0
  }
  fields f = decompose(t);
  double v[7] = {(double)f.year, f.month, f.day, f.hours, f.minutes, f.seconds, f.ms};
  for (int i = 0; i < given; i++) v[first + i] = args[i];
  double u = time_clip(make_date(make_day(v[0], v[1], v[2]), make_time(v[3], v[4], v[5], v[6])));
  jsos_slots(self)[DATE_VALUE] = js_from_double(u);
  return jsos_num(u);
}

#define SETTER(id, jsname, len, first, max) \
  NATIVE(id, jsname, len) { return set_fields(self, argc, argv, first, max); }
SETTER(date_set_full_year, "setFullYear", 3, 0, 3)
SETTER(date_set_month, "setMonth", 2, 1, 2)
SETTER(date_set_date, "setDate", 1, 2, 1)
SETTER(date_set_hours, "setHours", 4, 3, 4)
SETTER(date_set_minutes, "setMinutes", 3, 4, 3)
SETTER(date_set_seconds, "setSeconds", 2, 5, 2)
SETTER(date_set_milliseconds, "setMilliseconds", 1, 6, 1)
SETTER(date_set_utc_full_year, "setUTCFullYear", 3, 0, 3)
SETTER(date_set_utc_month, "setUTCMonth", 2, 1, 2)
SETTER(date_set_utc_date, "setUTCDate", 1, 2, 1)
SETTER(date_set_utc_hours, "setUTCHours", 4, 3, 4)
SETTER(date_set_utc_minutes, "setUTCMinutes", 3, 4, 3)
SETTER(date_set_utc_seconds, "setUTCSeconds", 2, 5, 2)
SETTER(date_set_utc_milliseconds, "setUTCMilliseconds", 1, 6, 1)

NATIVE(date_set_time, "setTime", 1) {
  this_time(self);
  double u = time_clip(js_to_number(ARG(0)));
  jsos_slots(self)[DATE_VALUE] = js_from_double(u);
  return jsos_num(u);
}

// ---------------------------------------------------------------- strings

NATIVE(date_to_string, "toString", 0) { return date_string(this_time(self)); }

NATIVE(date_to_date_string, "toDateString", 0) {
  double t = this_time(self);
  if (t != t) return JSOS_STR(s_invalid_date);
  buf o = {.n = 0};
  put_date(&o, decompose(t));
  return buf_string(&o);
}

NATIVE(date_to_time_string, "toTimeString", 0) {
  double t = this_time(self);
  if (t != t) return JSOS_STR(s_invalid_date);
  buf o = {.n = 0};
  put_clock(&o, decompose(t));
  put_zone(&o);
  return buf_string(&o);
}

// "Sun, 29 Nov 2026 12:00:00 GMT" (also Date.prototype.toGMTString).
NATIVE(date_to_utc_string, "toUTCString", 0) {
  double t = this_time(self);
  if (t != t) return JSOS_STR(s_invalid_date);
  buf o = {.n = 0};
  fields f = decompose(t);
  put_str(&o, day_names[f.weekday]);
  put_str(&o, ", ");
  put_num(&o, f.day, 2);
  put_str(&o, " ");
  put_str(&o, month_names[f.month]);
  put_str(&o, " ");
  put_year(&o, f.year);
  put_str(&o, " ");
  put_clock(&o, f);
  put_str(&o, " GMT");
  return buf_string(&o);
}

NATIVE(date_to_iso_string, "toISOString", 0) { return iso_string(this_time(self)); }

NATIVE(date_to_locale_string, "toLocaleString", 0) {
  double t = this_time(self);
  if (t != t) return JSOS_STR(s_invalid_date);
  buf o = {.n = 0};
  fields f = decompose(t);
  put_locale_date(&o, f);
  put_str(&o, ", ");
  put_locale_time(&o, f);
  return buf_string(&o);
}
NATIVE(date_to_locale_date_string, "toLocaleDateString", 0) {
  double t = this_time(self);
  if (t != t) return JSOS_STR(s_invalid_date);
  buf o = {.n = 0};
  put_locale_date(&o, decompose(t));
  return buf_string(&o);
}
NATIVE(date_to_locale_time_string, "toLocaleTimeString", 0) {
  double t = this_time(self);
  if (t != t) return JSOS_STR(s_invalid_date);
  buf o = {.n = 0};
  put_locale_time(&o, decompose(t));
  return buf_string(&o);
}

JSOS_STATIC_STRING(s_to_iso_string, "toISOString");

// toJSON: null for a non-finite time value, else this.toISOString() (generic).
NATIVE(date_to_json, "toJSON", 1) {
  if (js_is_nullish(self)) jsos_throw_message("TypeError: Date.prototype.toJSON called on null or undefined");
  jsval tv = jsos_to_primitive(self, JSOS_HINT_NUMBER);
  if (js_is_number(tv) && !finite(js_as_double(tv))) return JS_NULL;
  jsval f = jsos_get(self, JSOS_STR(s_to_iso_string));
  if (!js_is_function(f)) jsos_throw_message("TypeError: toISOString is not a function");
  return jsos_call(f, self, 0, 0);
}

JSOS_STATIC_STRING(s_string, "string");
JSOS_STATIC_STRING(s_number, "number");
JSOS_STATIC_STRING(s_default, "default");

// Date.prototype[@@toPrimitive](hint): "default" is "string" for dates.
NATIVE(date_to_primitive, "[Symbol.toPrimitive]", 1) {
  if (!js_is_object(self)) jsos_throw_message("TypeError: Date.prototype [ @@toPrimitive ] called on non-object");
  jsval hint = ARG(0);
  if (js_is_string(hint) && (jsos_string_eq(hint, JSOS_STR(s_string)) || jsos_string_eq(hint, JSOS_STR(s_default))))
    return jsos_ordinary_to_primitive(self, 1);
  if (js_is_string(hint) && jsos_string_eq(hint, JSOS_STR(s_number))) return jsos_ordinary_to_primitive(self, 0);
  jsos_throw_with("TypeError: Invalid hint: ", hint, "");
}

void jsos_date_init(void) {
  jsval proto = jsos_proto_date = jsos_object_new();
  jsval date = jsos_global_Date = jsos_make_constructor(&date_call_desc, proto);
  jsos_method(date, &date_now_desc);
  jsos_method(date, &date_parse_desc);
  jsos_method(date, &date_utc_desc);
  const jsos_fn_desc *methods[] = {
      &date_get_full_year_desc,       &date_get_month_desc,           &date_get_date_desc,
      &date_get_day_desc,             &date_get_hours_desc,           &date_get_minutes_desc,
      &date_get_seconds_desc,         &date_get_milliseconds_desc,    &date_get_utc_full_year_desc,
      &date_get_utc_month_desc,       &date_get_utc_date_desc,        &date_get_utc_day_desc,
      &date_get_utc_hours_desc,       &date_get_utc_minutes_desc,     &date_get_utc_seconds_desc,
      &date_get_utc_milliseconds_desc, &date_get_year_desc,           &date_get_timezone_offset_desc,
      &date_get_time_desc,            &date_value_of_desc,            &date_set_full_year_desc,
      &date_set_month_desc,           &date_set_date_desc,            &date_set_hours_desc,
      &date_set_minutes_desc,         &date_set_seconds_desc,         &date_set_milliseconds_desc,
      &date_set_utc_full_year_desc,   &date_set_utc_month_desc,       &date_set_utc_date_desc,
      &date_set_utc_hours_desc,       &date_set_utc_minutes_desc,     &date_set_utc_seconds_desc,
      &date_set_utc_milliseconds_desc, &date_set_time_desc,           &date_to_string_desc,
      &date_to_date_string_desc,      &date_to_time_string_desc,      &date_to_iso_string_desc,
      &date_to_locale_string_desc,    &date_to_locale_date_string_desc, &date_to_locale_time_string_desc,
      &date_to_json_desc,
  };
  for (size_t i = 0; i < sizeof methods / sizeof methods[0]; i++) jsos_method(proto, methods[i]);
  jsval utc = jsos_method(proto, &date_to_utc_string_desc);
  JSOS_STATIC_STRING(s_to_gmt_string, "toGMTString");
  jsos_define(proto, JSOS_STR(s_to_gmt_string), utc, JSOS_ATTR_BUILTIN);  // the same function
  jsos_define(proto, jsos_well_known_symbol("toPrimitive"), jsos_closure_new(&date_to_primitive_desc, JS_UNDEFINED),
              JSOS_ATTR_CONFIGURABLE);
}
