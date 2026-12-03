// Randomness: a ChaCha20 generator per agent, seeded from the platform's
// entropy (jsos_platform_entropy), behind `crypto.getRandomValues`,
// `crypto.randomUUID` and Math.random's seed. Freestanding.
//
// The generator is Bernstein's fast-key-erasure one: each refill runs
// ChaCha20 under the key for a batch of blocks, the first 32 bytes become
// the next key and the rest are handed out (and wiped as they go), so what
// a later look at memory finds can't give back earlier output.
//
// Seeding happens on an agent's first use. The seed material is absorbed by
// a ChaCha20 compression (key ^= 32 bytes; key = the first half of the block
// under that key), so low-density sources like timing jitter count in full.
// When the platform says the run must be reproducible (the kernel's scripted
// test session), the key stays all zeros and Math.random keeps its old fixed
// seed: every boot makes the same numbers, as tests need.
#include "builtins.h"
#include "platform.h"

#define ROTL(x, n) ((x) << (n) | (x) >> (32 - (n)))
#define QR(a, b, c, d)                                                       \
  (a += b, d ^= a, d = ROTL(d, 16), c += d, b ^= c, b = ROTL(b, 12), a += b, \
   d ^= a, d = ROTL(d, 8), c += d, b ^= c, b = ROTL(b, 7))

// One ChaCha20 block (RFC 8439): key, a 64-bit block counter, a zero nonce.
static void chacha20_block(const uint32_t key[8], uint64_t counter, uint32_t out[16]) {
  uint32_t s[16] = {0x61707865, 0x3320646e, 0x79622d32, 0x6b206574, key[0], key[1], key[2], key[3],
                    key[4],     key[5],     key[6],     key[7],     (uint32_t)counter, (uint32_t)(counter >> 32), 0, 0};
  uint32_t x[16];
  for (int i = 0; i < 16; i++) x[i] = s[i];
  for (int i = 0; i < 10; i++) {
    QR(x[0], x[4], x[8], x[12]), QR(x[1], x[5], x[9], x[13]), QR(x[2], x[6], x[10], x[14]), QR(x[3], x[7], x[11], x[15]);
    QR(x[0], x[5], x[10], x[15]), QR(x[1], x[6], x[11], x[12]), QR(x[2], x[7], x[8], x[13]), QR(x[3], x[4], x[9], x[14]);
  }
  for (int i = 0; i < 16; i++) out[i] = x[i] + s[i];
}

// Wiped through a volatile pointer, so clang can't drop it as a dead store.
static void wipe(void *p, size_t n) {
  volatile uint8_t *b = p;
  while (n--) *b++ = 0;
}

enum { BATCH = 8 };  // blocks per refill: 32 bytes of key, 480 of output
static JSOS_AGENT uint32_t key[8];
static JSOS_AGENT uint8_t pool[BATCH * 64];
static JSOS_AGENT uint32_t pool_pos = sizeof pool;  // what's been handed out (or is the next key)
static JSOS_AGENT uint8_t seeded;                  // 1 seeded, 2 reproducible (zero key)

static void absorb(const uint8_t *data, size_t n) {
  uint32_t block[16];
  while (n > 0) {
    size_t m = n < 32 ? n : 32;
    for (size_t i = 0; i < m; i++) key[i / 4] ^= (uint32_t)data[i] << (i % 4 * 8);
    chacha20_block(key, 0, block);
    for (int i = 0; i < 8; i++) key[i] = block[i];
    data += m, n -= m;
  }
  wipe(block, sizeof block);
}

static void seed(void) {
  uint8_t material[256];
  int real = jsos_platform_entropy(material, sizeof material);
  if (real) absorb(material, sizeof material);
  wipe(material, sizeof material);
  seeded = real ? 1 : 2;
}

static void refill(void) {
  uint32_t block[16];
  for (int b = 0; b < BATCH; b++) {
    chacha20_block(key, (uint64_t)b, block);
    for (int i = 0; i < 16; i++)
      for (int k = 0; k < 4; k++) pool[b * 64 + i * 4 + k] = (uint8_t)(block[i] >> (k * 8));
  }
  wipe(block, sizeof block);
  for (int i = 0; i < 8; i++)
    key[i] = (uint32_t)pool[i * 4] | (uint32_t)pool[i * 4 + 1] << 8 | (uint32_t)pool[i * 4 + 2] << 16 | (uint32_t)pool[i * 4 + 3] << 24;
  wipe(pool, 32);
  pool_pos = 32;
}

int jsos_random_bytes(void *buf, size_t n) {
  if (!seeded) seed();
  uint8_t *out = buf;
  while (n > 0) {
    if (pool_pos == sizeof pool) refill();
    size_t m = sizeof pool - pool_pos;
    if (m > n) m = n;
    for (size_t i = 0; i < m; i++) out[i] = pool[pool_pos + i];
    wipe(pool + pool_pos, m);
    pool_pos += (uint32_t)m, out += m, n -= m;
  }
  return seeded == 1;
}

// ---------------------------------------------------------------- crypto

JSOS_AGENT jsval jsos_global_crypto;
JSOS_STATIC_STRING(s_name, "name");

// A DOMException-like error: an Error with its own name, as browsers and
// node throw (there's no DOMException class yet).
_Noreturn static void throw_named(const char *name, const char *message) {
  extern JSOS_AGENT jsval jsos_global_Error;
  uint32_t n = 0;
  while (message[n]) n++;
  jsval m = jsos_string_latin1((const uint8_t *)message, n);
  jsval e = jsos_construct(jsos_global_Error, 1, &m, "Error");
  n = 0;
  while (name[n]) n++;
  jsos_define(e, JSOS_STR(s_name), jsos_string_latin1((const uint8_t *)name, n), JSOS_ATTR_BUILTIN);
  jsos_throw(e);
}

// getRandomValues(typedArray): fills an integer typed array, at most 65536
// bytes, and returns it.
NATIVE(crypto_get_random_values, "getRandomValues", 1) {
  jsval t = ARG(0);
  static const uint8_t size[JSOS_TA_KINDS] = {1, 1, 1, 2, 2, 4, 4, 0, 0};
  if (!jsos_is_typed_array(t))
    jsos_throw_message("TypeError: The \"typedArray\" argument must be an instance of Int8Array, Int16Array, Int32Array, Uint8Array, Uint16Array, Uint32Array, or Uint8ClampedArray");
  if (!size[jsos_slots(t)[TA_KIND]])
    throw_named("TypeMismatchError", "The data argument must be an integer-type TypedArray");
  uint64_t bytes = jsos_ta_length(t) * size[jsos_slots(t)[TA_KIND]];
  if (bytes > 65536) throw_named("QuotaExceededError", "The ArrayBufferView's byte length exceeds the number of bytes of entropy available via this API (65536)");
  jsos_random_bytes(jsos_ta_data(t), bytes);
  return t;
}

// randomUUID(): a version 4 UUID, "xxxxxxxx-xxxx-4xxx-[89ab]xxx-xxxxxxxxxxxx".
NATIVE(crypto_random_uuid, "randomUUID", 0) {
  uint8_t r[16], s[36];
  jsos_random_bytes(r, sizeof r);
  r[6] = (uint8_t)(r[6] & 0x0F) | 0x40;
  r[8] = (uint8_t)(r[8] & 0x3F) | 0x80;
  static const char hex[] = "0123456789abcdef";
  uint32_t n = 0;
  for (int i = 0; i < 16; i++) {
    if (i == 4 || i == 6 || i == 8 || i == 10) s[n++] = '-';
    s[n++] = (uint8_t)hex[r[i] >> 4];
    s[n++] = (uint8_t)hex[r[i] & 15];
  }
  return jsos_string_latin1(s, n);
}

void jsos_crypto_init(void) {
  jsos_gc_add_root(&jsos_global_crypto);
  jsval c = jsos_global_crypto = jsos_object_new();
  jsos_method(c, &crypto_get_random_values_desc);
  jsos_method(c, &crypto_random_uuid_desc);
  jsos_to_string_tag(c, "Crypto");
}
