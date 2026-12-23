// Number <-> string conversion (number.c and numparse.c). Freestanding.
#ifndef JSOS_NUMBER_H
#define JSOS_NUMBER_H

#include <stddef.h>

// The longest output is 25 characters ("-1.2345678901234567e-308"), plus NUL.
#define JSOS_NUMBER_BUF 32

// ECMAScript Number::toString(x) (radix 10). Writes a NUL-terminated string
// into buf (at least JSOS_NUMBER_BUF bytes) and returns its length.
size_t jsos_number_to_string(double x, char *buf);

// The longest toFixed output: a sign, 21 integer digits, the point and 100 decimals, plus NUL.
#define JSOS_TO_FIXED_BUF 128

// ECMAScript Number.prototype.toFixed's digits for a finite |x| < 1e21 and
// 0 <= f <= 100. Writes a NUL-terminated string into buf (at least
// JSOS_TO_FIXED_BUF bytes) and returns its length.
size_t jsos_number_to_fixed(double x, int f, char *buf);

// The longest toLocaleString output: a sign, 309 digits, a comma for every
// three, a point and 3 decimals, plus NUL.
#define JSOS_TO_LOCALE_BUF 432

// What V8's Number.prototype.toLocaleString() gives for a finite x (en-US):
// "-1,234.568". Writes a NUL-terminated string into buf (at least
// JSOS_TO_LOCALE_BUF bytes) and returns its length.
size_t jsos_number_to_locale(double x, char *buf);

// ECMAScript StringToNumber of `len` UTF-16 code units, stored one byte each
// (Latin-1) or, if `wide`, two. NaN when the text isn't a number.
double jsos_number_parse(const void *units, size_t len, int wide);

#endif
