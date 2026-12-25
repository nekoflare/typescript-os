// Made by kernel/tools/sdk.mjs of packages/driver-sdk/ (abi.txt, api/).
// Declared once more, so that a function whose declaration in the runtime's
// headers has changed doesn't compile: what abi.txt says is a promise.
jsval jsos_add(jsval a, jsval b);
jsval jsos_arguments_new(uint64_t argc, const jsval *argv);
jsval jsos_array_at_raw(jsval a, uint64_t i);
jsval jsos_array_from(const jsval *values, uint64_t count);
void jsos_array_init(jsval a, uint64_t i, jsval v);
uint64_t jsos_array_length_raw(jsval a);
jsval jsos_array_new(uint64_t length);
int jsos_array_pattern_fast(jsval v);
void jsos_array_push(jsval a, jsval v);
void jsos_array_push_hole(jsval a);
jsval jsos_array_rest_from(jsval a, uint64_t start);
void jsos_async_reject(void *frame, jsval reason);
void jsos_async_resolve(void *frame, jsval v);
jsval jsos_async_start(void *frame);
void jsos_await(void *frame, jsval v);
jsval jsos_await_result(void *frame);
jsval tsos_bigint(const char *digits);
jsval jsos_bit_and(jsval a, jsval b);
jsval jsos_bit_not(jsval v);
jsval jsos_bit_or(jsval a, jsval b);
jsval jsos_bit_xor(jsval a, jsval b);
jsval jsos_box_new(void);
void tsos_caches(uint64_t *caches, uint64_t count);
jsval jsos_call(jsval f, jsval self, uint64_t argc, const jsval *argv);
jsval jsos_call_spread(jsval f, jsval self, jsval args, const char *what);
jsval jsos_caught(void);
void jsos_class_extend(jsval c, jsval proto, jsval parent);
jsval tsos_class_new(const void *function, jsval env, jsval fields);
jsval jsos_closure_env(jsval f);
jsval tsos_closure_new(const void *function, jsval env);
jsval jsos_construct(jsval f, uint64_t argc, const jsval *argv, const char *what);
jsval jsos_construct_spread(jsval f, jsval args, const char *what);
void *jsos_coro_alloc(uint64_t size);
jsval jsos_dec(jsval v);
void jsos_define(jsval o, jsval key, jsval v, uint64_t attributes);
void tsos_define_cached(jsval o, jsval key, jsval v, uint64_t attributes, uint64_t *cache);
void jsos_define_getter(jsval o, jsval key, jsval getter, uint64_t attributes);
void jsos_define_setter(jsval o, jsval key, jsval setter, uint64_t attributes);
jsval jsos_delete(jsval o, jsval key);
jsval jsos_derived_return(jsval v, jsval self);
void jsos_destructure_check(jsval v);
jsval jsos_div(jsval a, jsval b);
jsval jsos_env_new(uint64_t count);
jsval jsos_exp(jsval a, jsval b);
jsval jsos_for_in_keys(jsval v);
void jsos_for_of_close(jsval iterator, uint64_t *position);
void jsos_for_of_close_quietly(jsval iterator, uint64_t *position);
jsval jsos_for_of_next(jsval iterator, jsval next, uint64_t *position);
jsval jsos_for_of_start(jsval v, const char *what, uint64_t *position, jsval *next);
const void *tsos_function(jsos_code code, jsval name, jsval source, uint32_t length, uint32_t flags);
jsval jsos_ge(jsval a, jsval b);
void jsos_generator_return(void *frame, jsval v);
jsval jsos_generator_start(void *frame, jsval callee);
void jsos_generator_throw(void *frame, jsval v);
jsval jsos_get(jsval o, jsval key);
jsval tsos_get_cached(jsval o, jsval key, uint64_t *cache);
jsval jsos_get_keyed(jsval o, jsval key);
jsval tsos_global(const char *name);
jsval jsos_global_get(jsval name, const char *message);
void jsos_global_set(jsval name, jsval v, const char *message);
jsval jsos_global_typeof(jsval name);
jsval jsos_gt(jsval a, jsval b);
jsval jsos_in(jsval key, jsval o);
jsval jsos_inc(jsval v);
jsval jsos_instanceof(jsval v, jsval constructor);
jsval tsos_invoke(jsval f, jsval self, uint64_t argc, const jsval *argv, const char *what);
int jsos_is_nullish(jsval v);
jsval jsos_iterator_next_method(jsval iterator);
jsval jsos_le(jsval a, jsval b);
jsval jsos_loose_eq(jsval a, jsval b);
jsval jsos_loose_ne(jsval a, jsval b);
jsval jsos_lt(jsval a, jsval b);
double jsos_math_replaced(jsval f, uint64_t argc, const jsval *argv, const char *what, const char *not_number);
jsval jsos_mod(jsval a, jsval b);
jsval jsos_mul(jsval a, jsval b);
jsval jsos_neg(jsval v);
jsval tsos_object_literal(const jsval *keys, const jsval *values, uint64_t count);
void jsos_object_literal_proto(jsval o, jsval proto);
jsval jsos_object_new(void);
jsval jsos_object_rest(jsval o, jsval excluded);
void jsos_object_spread(jsval to, jsval from);
void jsos_private_brand_add(jsval o, jsval brand);
void jsos_private_brand_check(jsval o, jsval brand);
void jsos_private_define(jsval o, jsval name, jsval v);
jsval jsos_private_get(jsval o, jsval name);
jsval jsos_private_in(jsval name, jsval o, jsval text);
jsval jsos_private_name(jsval text);
void jsos_private_set(jsval o, jsval name, jsval v);
void jsos_private_static_check(jsval o, jsval c, jsval name);
jsval jsos_regexp_new(jsval source, jsval flags);
jsval jsos_rest_array(uint64_t argc, const jsval *argv, uint64_t start);
uint64_t jsos_resume_mode(void *frame);
jsval jsos_resume_value(void *frame);
jsval jsos_sar(jsval a, jsval b);
void tsos_set_cached(jsval o, jsval key, jsval v, uint64_t *cache);
void jsos_set_keyed(jsval o, jsval key, jsval v);
jsval jsos_shl(jsval a, jsval b);
jsval jsos_shr(jsval a, jsval b);
jsval *tsos_slots(jsval cell);
void jsos_spread_into(jsval a, jsval iterable, const char *what);
void jsos_stack_overflow(void);
jsval jsos_strict_eq(jsval a, jsval b);
jsval jsos_strict_ne(jsval a, jsval b);
jsval tsos_string(const void *units, uint64_t length, int wide);
jsval jsos_string_concat(jsval a, jsval b);
jsval jsos_sub(jsval a, jsval b);
jsval jsos_super_bind(jsval c, jsval o, jsval before);
jsval jsos_super_construct(jsval c, jsval target, uint64_t argc, const jsval *argv);
jsval jsos_super_construct_spread(jsval c, jsval target, jsval args);
jsval jsos_super_get(jsval home, jsval key, jsval receiver);
jsval tsos_template_object(jsval *site, const jsval *cooked, const jsval *raw, uint64_t count);
void jsos_throw(jsval v);
void jsos_throw_message(const char *message);
jsval jsos_to_number(jsval v);
double jsos_to_number_mix(jsval v);
double jsos_to_number_ushr(jsval v);
jsval jsos_to_numeric(jsval v);
jsval jsos_to_string(jsval v);
int jsos_truthy(jsval v);
int tsos_try(uint64_t *handler);
void tsos_try_end(uint64_t *handler);
jsval jsos_typeof(jsval v);
int tsos_view(jsval v, uint32_t max_kind, struct tsos_view *out);
void tsos_wrote(jsval cell);
void jsos_yield(void *frame, jsval v);
jsval jsos_yield_star_iterator(jsval v);
uint64_t jsos_yield_star_step(void *frame, jsval iterator, jsval next, uint64_t mode, jsval received);
extern JSOS_AGENT uintptr_t jsos_stack_limit;
extern JSOS_AGENT uint8_t jsos_math_pristine;

// By name (strcmp's order), F(name, function); and variables, V(name, variable).
#define JSOS_SDK_FUNCTIONS(F) \
  F("add", jsos_add) \
  F("arguments_new", jsos_arguments_new) \
  F("array_at_raw", jsos_array_at_raw) \
  F("array_from", jsos_array_from) \
  F("array_init", jsos_array_init) \
  F("array_length_raw", jsos_array_length_raw) \
  F("array_new", jsos_array_new) \
  F("array_pattern_fast", jsos_array_pattern_fast) \
  F("array_push", jsos_array_push) \
  F("array_push_hole", jsos_array_push_hole) \
  F("array_rest_from", jsos_array_rest_from) \
  F("async_reject", jsos_async_reject) \
  F("async_resolve", jsos_async_resolve) \
  F("async_start", jsos_async_start) \
  F("await", jsos_await) \
  F("await_result", jsos_await_result) \
  F("bigint", tsos_bigint) \
  F("bit_and", jsos_bit_and) \
  F("bit_not", jsos_bit_not) \
  F("bit_or", jsos_bit_or) \
  F("bit_xor", jsos_bit_xor) \
  F("box_new", jsos_box_new) \
  F("caches", tsos_caches) \
  F("call", jsos_call) \
  F("call_spread", jsos_call_spread) \
  F("caught", jsos_caught) \
  F("class_extend", jsos_class_extend) \
  F("class_new", tsos_class_new) \
  F("closure_env", jsos_closure_env) \
  F("closure_new", tsos_closure_new) \
  F("construct", jsos_construct) \
  F("construct_spread", jsos_construct_spread) \
  F("coro_alloc", jsos_coro_alloc) \
  F("dec", jsos_dec) \
  F("define", jsos_define) \
  F("define_cached", tsos_define_cached) \
  F("define_getter", jsos_define_getter) \
  F("define_setter", jsos_define_setter) \
  F("delete", jsos_delete) \
  F("derived_return", jsos_derived_return) \
  F("destructure_check", jsos_destructure_check) \
  F("div", jsos_div) \
  F("env_new", jsos_env_new) \
  F("exp", jsos_exp) \
  F("for_in_keys", jsos_for_in_keys) \
  F("for_of_close", jsos_for_of_close) \
  F("for_of_close_quietly", jsos_for_of_close_quietly) \
  F("for_of_next", jsos_for_of_next) \
  F("for_of_start", jsos_for_of_start) \
  F("function", tsos_function) \
  F("ge", jsos_ge) \
  F("generator_return", jsos_generator_return) \
  F("generator_start", jsos_generator_start) \
  F("generator_throw", jsos_generator_throw) \
  F("get", jsos_get) \
  F("get_cached", tsos_get_cached) \
  F("get_keyed", jsos_get_keyed) \
  F("global", tsos_global) \
  F("global_get", jsos_global_get) \
  F("global_set", jsos_global_set) \
  F("global_typeof", jsos_global_typeof) \
  F("gt", jsos_gt) \
  F("in", jsos_in) \
  F("inc", jsos_inc) \
  F("instanceof", jsos_instanceof) \
  F("invoke", tsos_invoke) \
  F("is_nullish", jsos_is_nullish) \
  F("iterator_next_method", jsos_iterator_next_method) \
  F("le", jsos_le) \
  F("loose_eq", jsos_loose_eq) \
  F("loose_ne", jsos_loose_ne) \
  F("lt", jsos_lt) \
  F("math_replaced", jsos_math_replaced) \
  F("mod", jsos_mod) \
  F("mul", jsos_mul) \
  F("neg", jsos_neg) \
  F("object_literal", tsos_object_literal) \
  F("object_literal_proto", jsos_object_literal_proto) \
  F("object_new", jsos_object_new) \
  F("object_rest", jsos_object_rest) \
  F("object_spread", jsos_object_spread) \
  F("private_brand_add", jsos_private_brand_add) \
  F("private_brand_check", jsos_private_brand_check) \
  F("private_define", jsos_private_define) \
  F("private_get", jsos_private_get) \
  F("private_in", jsos_private_in) \
  F("private_name", jsos_private_name) \
  F("private_set", jsos_private_set) \
  F("private_static_check", jsos_private_static_check) \
  F("regexp_new", jsos_regexp_new) \
  F("rest_array", jsos_rest_array) \
  F("resume_mode", jsos_resume_mode) \
  F("resume_value", jsos_resume_value) \
  F("sar", jsos_sar) \
  F("set_cached", tsos_set_cached) \
  F("set_keyed", jsos_set_keyed) \
  F("shl", jsos_shl) \
  F("shr", jsos_shr) \
  F("slots", tsos_slots) \
  F("spread_into", jsos_spread_into) \
  F("stack_overflow", jsos_stack_overflow) \
  F("strict_eq", jsos_strict_eq) \
  F("strict_ne", jsos_strict_ne) \
  F("string", tsos_string) \
  F("string_concat", jsos_string_concat) \
  F("sub", jsos_sub) \
  F("super_bind", jsos_super_bind) \
  F("super_construct", jsos_super_construct) \
  F("super_construct_spread", jsos_super_construct_spread) \
  F("super_get", jsos_super_get) \
  F("template_object", tsos_template_object) \
  F("throw", jsos_throw) \
  F("throw_message", jsos_throw_message) \
  F("to_number", jsos_to_number) \
  F("to_number_mix", jsos_to_number_mix) \
  F("to_number_ushr", jsos_to_number_ushr) \
  F("to_numeric", jsos_to_numeric) \
  F("to_string", jsos_to_string) \
  F("truthy", jsos_truthy) \
  F("try", tsos_try) \
  F("try_end", tsos_try_end) \
  F("typeof", jsos_typeof) \
  F("view", tsos_view) \
  F("wrote", tsos_wrote) \
  F("yield", jsos_yield) \
  F("yield_star_iterator", jsos_yield_star_iterator) \
  F("yield_star_step", jsos_yield_star_step)
#define JSOS_SDK_VARIABLES(V) \
  V("stack_limit", jsos_stack_limit) \
  V("math_pristine", jsos_math_pristine)
