// JS objects: plain objects, arrays, arguments objects. See object.c.
#ifndef JSOS_OBJECT_H
#define JSOS_OBJECT_H

#include <stdint.h>
#include "gc.h"

enum jsos_object_class {
  JSOS_CLASS_OBJECT = 0,
  JSOS_CLASS_ARRAY = 1,
  JSOS_CLASS_ARGUMENTS = 2,
};

static inline int js_is_object(jsval v) {
  return js_is_cell(v) && js_as_cell(v)->kind == JSOS_CELL_OBJECT;
}

jsval jsos_object_new(void);
jsval jsos_array_new(uint64_t len);      // `len` holes
jsval jsos_arguments_new(uint64_t len);  // filled in with jsos_array_init
void jsos_array_init(jsval a, uint64_t i, jsval v);

// o[key] and o[key] = v, with ToPropertyKey(key). Trap on null/undefined.
jsval jsos_get(jsval o, jsval key);
void jsos_set(jsval o, jsval key, jsval v);

// {...src}: copies src's own enumerable properties into target.
void jsos_object_spread(jsval target, jsval src);
// The keys `for (k in v)` visits, as an array of strings.
jsval jsos_for_in_keys(jsval v);
uint64_t jsos_array_length_raw(jsval a);
jsval jsos_array_at_raw(jsval a, uint64_t i);

jsval jsos_array_is_array(jsval v);  // Array.isArray
jsval jsos_object_keys(jsval v);     // Object.keys

// ToString of an object (its default toString: no user methods exist yet).
jsval jsos_object_to_string(jsval o);

#endif
