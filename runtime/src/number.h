// Number formatting shared by every platform layer.
#ifndef JSOS_NUMBER_H
#define JSOS_NUMBER_H

#include <stddef.h>

// The longest output is 25 characters ("-1.2345678901234567e-308"), plus NUL.
#define JSOS_NUMBER_BUF 32

// ECMAScript Number::toString(x) (radix 10). Writes a NUL-terminated string
// into buf (at least JSOS_NUMBER_BUF bytes) and returns its length.
size_t jsos_number_to_string(double x, char *buf);

#endif
