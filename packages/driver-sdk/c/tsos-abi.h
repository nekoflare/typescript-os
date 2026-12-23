// Made by kernel/tools/sdk.mjs of packages/driver-sdk/ (abi.txt, api/).
// What a driver's code has of the kernel: abi.txt says what each promises.
// Those that came after interface TSOS_INTERFACE aren't here.

#if TSOS_INTERFACE >= 1
jsval tsos_add(jsval a, jsval b);
jsval tsos_sub(jsval a, jsval b);
jsval tsos_mul(jsval a, jsval b);
jsval tsos_div(jsval a, jsval b);
jsval tsos_mod(jsval a, jsval b);
jsval tsos_exp(jsval a, jsval b);
jsval tsos_lt(jsval a, jsval b);
jsval tsos_gt(jsval a, jsval b);
jsval tsos_le(jsval a, jsval b);
jsval tsos_ge(jsval a, jsval b);
jsval tsos_strict_eq(jsval a, jsval b);
jsval tsos_strict_ne(jsval a, jsval b);
jsval tsos_loose_eq(jsval a, jsval b);
jsval tsos_loose_ne(jsval a, jsval b);
jsval tsos_bit_and(jsval a, jsval b);
jsval tsos_bit_or(jsval a, jsval b);
jsval tsos_bit_xor(jsval a, jsval b);
jsval tsos_shl(jsval a, jsval b);
jsval tsos_sar(jsval a, jsval b);
jsval tsos_shr(jsval a, jsval b);
jsval tsos_bit_not(jsval v);
jsval tsos_neg(jsval v);
jsval tsos_inc(jsval v);
jsval tsos_dec(jsval v);
jsval tsos_in(jsval key, jsval o);
jsval tsos_instanceof(jsval v, jsval constructor);
jsval tsos_typeof(jsval v);
int tsos_truthy(jsval v);
int tsos_is_nullish(jsval v);
jsval tsos_to_number(jsval v);
double tsos_to_number_mix(jsval v);
double tsos_to_number_ushr(jsval v);
jsval tsos_to_numeric(jsval v);
jsval tsos_to_string(jsval v);
jsval tsos_string_concat(jsval a, jsval b);
double tsos_math_replaced(jsval f, uint64_t argc, const jsval *argv, const char *what, const char *not_number);
jsval tsos_get(jsval o, jsval key);
jsval tsos_get_keyed(jsval o, jsval key);
void tsos_set_keyed(jsval o, jsval key, jsval v);
void tsos_define(jsval o, jsval key, jsval v, uint64_t attributes);
void tsos_define_getter(jsval o, jsval key, jsval getter, uint64_t attributes);
void tsos_define_setter(jsval o, jsval key, jsval setter, uint64_t attributes);
jsval tsos_delete(jsval o, jsval key);
jsval tsos_super_get(jsval home, jsval key, jsval receiver);
jsval tsos_object_new(void);
void tsos_object_literal_proto(jsval o, jsval proto);
jsval tsos_object_rest(jsval o, jsval excluded);
void tsos_object_spread(jsval to, jsval from);
jsval tsos_regexp_new(jsval source, jsval flags);
jsval tsos_for_in_keys(jsval v);
jsval tsos_global_get(jsval name, const char *message);
void tsos_global_set(jsval name, jsval v, const char *message);
jsval tsos_global_typeof(jsval name);
jsval tsos_array_new(uint64_t length);
void tsos_array_init(jsval a, uint64_t i, jsval v);
jsval tsos_array_from(const jsval *values, uint64_t count);
void tsos_array_push(jsval a, jsval v);
void tsos_array_push_hole(jsval a);
uint64_t tsos_array_length_raw(jsval a);
jsval tsos_array_at_raw(jsval a, uint64_t i);
int tsos_array_pattern_fast(jsval v);
jsval tsos_array_rest_from(jsval a, uint64_t start);
void tsos_spread_into(jsval a, jsval iterable, const char *what);
jsval tsos_arguments_new(uint64_t argc, const jsval *argv);
jsval tsos_rest_array(uint64_t argc, const jsval *argv, uint64_t start);
jsval tsos_call(jsval f, jsval self, uint64_t argc, const jsval *argv);
jsval tsos_call_spread(jsval f, jsval self, jsval args, const char *what);
jsval tsos_construct(jsval f, uint64_t argc, const jsval *argv, const char *what);
jsval tsos_construct_spread(jsval f, jsval args, const char *what);
jsval tsos_closure_env(jsval f);
void tsos_class_extend(jsval c, jsval proto, jsval parent);
jsval tsos_env_new(uint64_t count);
jsval tsos_box_new(void);
jsval tsos_derived_return(jsval v, jsval self);
jsval tsos_super_bind(jsval c, jsval o, jsval before);
jsval tsos_super_construct(jsval c, jsval target, uint64_t argc, const jsval *argv);
jsval tsos_super_construct_spread(jsval c, jsval target, jsval args);
void tsos_destructure_check(jsval v);
jsval tsos_private_name(jsval text);
void tsos_private_define(jsval o, jsval name, jsval v);
jsval tsos_private_get(jsval o, jsval name);
void tsos_private_set(jsval o, jsval name, jsval v);
jsval tsos_private_in(jsval name, jsval o, jsval text);
void tsos_private_static_check(jsval o, jsval c, jsval name);
void tsos_private_brand_add(jsval o, jsval brand);
void tsos_private_brand_check(jsval o, jsval brand);
jsval tsos_for_of_start(jsval v, const char *what, uint64_t *position, jsval *next);
jsval tsos_for_of_next(jsval iterator, jsval next, uint64_t *position);
void tsos_for_of_close(jsval iterator, uint64_t *position);
void tsos_for_of_close_quietly(jsval iterator, uint64_t *position);
jsval tsos_iterator_next_method(jsval iterator);
__attribute__((noreturn)) void tsos_throw(jsval v);
__attribute__((noreturn)) void tsos_throw_message(const char *message);
jsval tsos_caught(void);
__attribute__((noreturn)) void tsos_stack_overflow(void);
void *tsos_coro_alloc(uint64_t size);
jsval tsos_async_start(void *frame);
void tsos_async_resolve(void *frame, jsval v);
void tsos_async_reject(void *frame, jsval reason);
void tsos_await(void *frame, jsval v);
jsval tsos_await_result(void *frame);
jsval tsos_generator_start(void *frame, jsval callee);
void tsos_generator_return(void *frame, jsval v);
__attribute__((noreturn)) void tsos_generator_throw(void *frame, jsval v);
void tsos_yield(void *frame, jsval v);
uint64_t tsos_resume_mode(void *frame);
jsval tsos_resume_value(void *frame);
jsval tsos_yield_star_iterator(jsval v);
uint64_t tsos_yield_star_step(void *frame, jsval iterator, jsval next, uint64_t mode, jsval received);
jsval tsos_string(const void *units, uint64_t length, int wide);
jsval tsos_bigint(const char *digits);
const void *tsos_function(jsos_code code, jsval name, jsval source, uint32_t length, uint32_t flags);
jsval tsos_global(const char *name);
void tsos_caches(uint64_t *caches, uint64_t count);
jsval tsos_get_cached(jsval o, jsval key, uint64_t *cache);
void tsos_set_cached(jsval o, jsval key, jsval v, uint64_t *cache);
void tsos_define_cached(jsval o, jsval key, jsval v, uint64_t attributes, uint64_t *cache);
jsval tsos_invoke(jsval f, jsval self, uint64_t argc, const jsval *argv, const char *what);
__attribute__((const)) jsval *tsos_slots(jsval cell);
void tsos_wrote(jsval cell);
int tsos_view(jsval v, uint32_t max_kind, struct tsos_view *out);
jsval tsos_closure_new(const void *function, jsval env);
jsval tsos_class_new(const void *function, jsval env, jsval fields);
jsval tsos_object_literal(const jsval *keys, const jsval *values, uint64_t count);
jsval tsos_template_object(jsval *site, const jsval *cooked, const jsval *raw, uint64_t count);
__attribute__((returns_twice)) int tsos_try(uint64_t *handler);
void tsos_try_end(uint64_t *handler);
extern _Thread_local uintptr_t tsos_stack_limit __attribute__((tls_model("local-exec")));
extern _Thread_local uint8_t tsos_math_pristine __attribute__((tls_model("local-exec")));
#endif

#define jsos_add tsos_add
#define jsos_sub tsos_sub
#define jsos_mul tsos_mul
#define jsos_div tsos_div
#define jsos_mod tsos_mod
#define jsos_exp tsos_exp
#define jsos_lt tsos_lt
#define jsos_gt tsos_gt
#define jsos_le tsos_le
#define jsos_ge tsos_ge
#define jsos_strict_eq tsos_strict_eq
#define jsos_strict_ne tsos_strict_ne
#define jsos_loose_eq tsos_loose_eq
#define jsos_loose_ne tsos_loose_ne
#define jsos_bit_and tsos_bit_and
#define jsos_bit_or tsos_bit_or
#define jsos_bit_xor tsos_bit_xor
#define jsos_shl tsos_shl
#define jsos_sar tsos_sar
#define jsos_shr tsos_shr
#define jsos_bit_not tsos_bit_not
#define jsos_neg tsos_neg
#define jsos_inc tsos_inc
#define jsos_dec tsos_dec
#define jsos_in tsos_in
#define jsos_instanceof tsos_instanceof
#define jsos_typeof tsos_typeof
#define jsos_truthy tsos_truthy
#define jsos_is_nullish tsos_is_nullish
#define jsos_to_number tsos_to_number
#define jsos_to_number_mix tsos_to_number_mix
#define jsos_to_number_ushr tsos_to_number_ushr
#define jsos_to_numeric tsos_to_numeric
#define jsos_to_string tsos_to_string
#define jsos_string_concat tsos_string_concat
#define jsos_math_replaced tsos_math_replaced
#define jsos_get tsos_get
#define jsos_get_keyed tsos_get_keyed
#define jsos_set_keyed tsos_set_keyed
#define jsos_define tsos_define
#define jsos_define_getter tsos_define_getter
#define jsos_define_setter tsos_define_setter
#define jsos_delete tsos_delete
#define jsos_super_get tsos_super_get
#define jsos_object_new tsos_object_new
#define jsos_object_literal_proto tsos_object_literal_proto
#define jsos_object_rest tsos_object_rest
#define jsos_object_spread tsos_object_spread
#define jsos_regexp_new tsos_regexp_new
#define jsos_for_in_keys tsos_for_in_keys
#define jsos_global_get tsos_global_get
#define jsos_global_set tsos_global_set
#define jsos_global_typeof tsos_global_typeof
#define jsos_array_new tsos_array_new
#define jsos_array_init tsos_array_init
#define jsos_array_from tsos_array_from
#define jsos_array_push tsos_array_push
#define jsos_array_push_hole tsos_array_push_hole
#define jsos_array_length_raw tsos_array_length_raw
#define jsos_array_at_raw tsos_array_at_raw
#define jsos_array_pattern_fast tsos_array_pattern_fast
#define jsos_array_rest_from tsos_array_rest_from
#define jsos_spread_into tsos_spread_into
#define jsos_arguments_new tsos_arguments_new
#define jsos_rest_array tsos_rest_array
#define jsos_call tsos_call
#define jsos_call_spread tsos_call_spread
#define jsos_construct tsos_construct
#define jsos_construct_spread tsos_construct_spread
#define jsos_closure_env tsos_closure_env
#define jsos_class_extend tsos_class_extend
#define jsos_env_new tsos_env_new
#define jsos_box_new tsos_box_new
#define jsos_derived_return tsos_derived_return
#define jsos_super_bind tsos_super_bind
#define jsos_super_construct tsos_super_construct
#define jsos_super_construct_spread tsos_super_construct_spread
#define jsos_destructure_check tsos_destructure_check
#define jsos_private_name tsos_private_name
#define jsos_private_define tsos_private_define
#define jsos_private_get tsos_private_get
#define jsos_private_set tsos_private_set
#define jsos_private_in tsos_private_in
#define jsos_private_static_check tsos_private_static_check
#define jsos_private_brand_add tsos_private_brand_add
#define jsos_private_brand_check tsos_private_brand_check
#define jsos_for_of_start tsos_for_of_start
#define jsos_for_of_next tsos_for_of_next
#define jsos_for_of_close tsos_for_of_close
#define jsos_for_of_close_quietly tsos_for_of_close_quietly
#define jsos_iterator_next_method tsos_iterator_next_method
#define jsos_throw tsos_throw
#define jsos_throw_message tsos_throw_message
#define jsos_caught tsos_caught
#define jsos_stack_overflow tsos_stack_overflow
#define jsos_coro_alloc tsos_coro_alloc
#define jsos_async_start tsos_async_start
#define jsos_async_resolve tsos_async_resolve
#define jsos_async_reject tsos_async_reject
#define jsos_await tsos_await
#define jsos_await_result tsos_await_result
#define jsos_generator_start tsos_generator_start
#define jsos_generator_return tsos_generator_return
#define jsos_generator_throw tsos_generator_throw
#define jsos_yield tsos_yield
#define jsos_resume_mode tsos_resume_mode
#define jsos_resume_value tsos_resume_value
#define jsos_yield_star_iterator tsos_yield_star_iterator
#define jsos_yield_star_step tsos_yield_star_step
#define jsos_stack_limit tsos_stack_limit
#define jsos_math_pristine tsos_math_pristine
