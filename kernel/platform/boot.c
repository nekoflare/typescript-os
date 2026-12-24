// Kernel platform layer (the host's is runtime/host/host.c), whatever the
// architecture: memory for the GC heap, traps, print, and kmain, which the
// architecture's entry (platform/ARCH/) calls on kernel_stack. What the
// bootloader said is bootinfo.h's jsos_boot. The architecture's own part is
// arch.h's (its entry, exceptions, console) and cpu.h's; the framebuffer is
// fb.c, time and the machine machine.c, raw hardware access for the
// TypeScript drivers hw.c.
#include <stddef.h>
#include <stdint.h>
#include <memory.h>
#include "../runtime/src/exception.h"
#include "../runtime/src/gc.h"
#include "../runtime/src/jsstring.h"
#include "../runtime/src/object.h"
#include "../runtime/src/platform.h"
#include "../runtime/src/tls.h"
#include "../runtime/src/value.h"
#include "agent.h"
#include "arch.h"
#include "bootinfo.h"
#include "cpu.h"
#include "fb.h"
#include "hw.h"
#include "irq.h"
#include "machine.h"

void jsos_main(void);  // the compiled TypeScript

// ---------------------------------------------------------------- runtime hooks

// The console, and the last of what it was given, for machines where nobody
// hears it (kernelLog). With interrupts off, as agents print too.
#define LOG_BYTES (256u << 10)
static char log_ring[LOG_BYTES];
static uint64_t log_end;  // all there ever was: the last of it is before log_end % LOG_BYTES
static void console(const char *s, size_t n) {
  jsos_serial_write(s, n);
  for (size_t i = 0; i < n; i++) log_ring[log_end++ % LOG_BYTES] = s[i];
}

void jsos_serial_puts(const char *s) {
  size_t n = 0;
  while (s[n]) n++;
  uint64_t flags = jsos_irq_save();
  console(s, n);
  jsos_irq_restore(flags);
}

_Noreturn void jsos_trap(const char *msg) {
  jsos_irq_save();  // for good: no other agent draws over what's shown
  jsos_serial_puts("jsos trap: ");
  jsos_serial_puts(msg);
  jsos_serial_puts("\n");
  jsos_fb_trap(msg);
  jsos_arch_exit(1);
  jsos_halt();
}

// Prints ToString(v) as UTF-8 and a newline.
jsval jsos_intrinsic_print(jsval v) {
  jsval s = jsos_to_string(v);
  size_t n = jsos_string_to_utf8(s, 0);
  // A GC'd buffer: it stays alive while on our stack and is reclaimed after.
  char *buf = (char *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)n + 1));
  jsos_string_to_utf8(s, buf);
  buf[n] = '\n';
  uint64_t flags = jsos_irq_save();  // agents print too: whole lines
  console(buf, n + 1);
  jsos_irq_restore(flags);
  return JS_UNDEFINED;
}

// kernelLogged(): how many bytes were ever printed.
jsval jsos_intrinsic_kernelLogged(void) { return js_from_double((double)log_end); }

// kernelLog(from, to): the bytes from..to of all that was printed, as UTF-8,
// in a new Uint8Array: as far as they're kept (the last 256 KiB), so it's the
// first of them that are missing.
jsval jsos_intrinsic_kernelLog(jsval vfrom, jsval vto) {
  double first = js_to_number(vfrom), last = js_to_number(vto);
  uint64_t end = log_end, kept = end > LOG_BYTES ? end - LOG_BYTES : 0;
  if (last < (double)end) end = last > 0 ? (uint64_t)last : 0;
  uint64_t from = first > 0 ? (uint64_t)first : 0;
  if (from < kept) from = kept;
  if (from > end) from = end;
  jsval bytes = jsos_typed_array_new(JSOS_TA_UINT8, end - from);
  uint8_t *out = jsos_ta_data(bytes);
  uint64_t flags = jsos_irq_save();
  // (Another agent may have printed since: what that took the place of is spaces.)
  for (uint64_t i = from; i < end; i++)
    out[i - from] = i + LOG_BYTES < log_end ? ' ' : (uint8_t)log_ring[i % LOG_BYTES];
  jsos_irq_restore(flags);
  return bytes;
}

// The GC heap is carved out of the largest usable region of physical memory,
// reached through the higher-half direct map: a bump pointer, and the
// ranges given back on a free list (address order, neighbours merged) that
// allocation searches first (first fit).
static uintptr_t heap_next, heap_end;
static uint64_t free_bytes, reserve_bytes;

// A free range; the header lives in the range itself (all are >= 4 KiB).
typedef struct free_range {
  size_t bytes;
  struct free_range *next;
} free_range;
static free_range *free_list;

// Memory for devices with few address bits (dmaAlloc): the heap is often all
// above 4 GiB, where they reach nothing, or passes it. It's the largest usable
// range below that isn't the heap's; if the heap passes 4 GiB and that's small, or
// there's none, the heap's own beginning, where that's below. Given out from its beginning, and never back.
static uintptr_t low_next, low_end;
#define LOW_LIMIT 0x100000000ull
#define LOW_BYTES (32ull << 20)

static void low_init(uint64_t *heap, uint64_t *heap_len) {
  uint64_t base = 0, len = 0;
  for (uint32_t i = 0; i < jsos_boot.memmap_count; i++) {
    const struct jsos_mem_range *e = &jsos_boot.memmap[i];
    if (e->type != JSOS_MEM_USABLE || e->base == *heap || e->base >= LOW_LIMIT) continue;
    uint64_t n = e->base + e->length > LOW_LIMIT ? LOW_LIMIT - e->base : e->length;
    if (n > len) base = e->base, len = n;
  }
  // (Of a heap that ends below 4 GiB all will do for 32 bits: what's kept is for fewer.)
  uint64_t want = *heap + *heap_len > LOW_LIMIT ? LOW_BYTES : len ? 0 : LOW_BYTES / 4;
  if (want > *heap_len / 64) want = (*heap_len / 64) & ~4095ull;
  if (len < want && *heap + want <= LOW_LIMIT) {
    base = *heap, len = want;
    *heap += len;
    *heap_len -= len;
  }
  low_next = ((base + 4095) & ~4095ull) + jsos_boot.hhdm;
  low_end = ((base + len) & ~4095ull) + jsos_boot.hhdm;
}

static void heap_init(void) {
  uint64_t best_base = 0, best_len = 0;
  for (uint32_t i = 0; i < jsos_boot.memmap_count; i++) {
    const struct jsos_mem_range *e = &jsos_boot.memmap[i];
    if (e->type == JSOS_MEM_USABLE) jsos_usable_memory += e->length;
    if (e->type == JSOS_MEM_USABLE && e->length > best_len) {
      best_base = e->base;
      best_len = e->length;
    }
  }
  if (!best_len) jsos_trap("no usable memory");
  low_init(&best_base, &best_len);
  jsos_heap_memory = best_len;
  heap_next = best_base + jsos_boot.hhdm;
  heap_end = heap_next + best_len;
  free_bytes = heap_end - heap_next;
  reserve_bytes = free_bytes / 8;
}

uint64_t jsos_memory_free(void) { return free_bytes; }
uint64_t jsos_memory_reserve(void) { return reserve_bytes; }

// Puts [p, p + bytes) on the free list, merged with free neighbours.
static void release(uintptr_t p, size_t bytes) {
  if (!bytes) return;
  free_range **link = &free_list;
  while (*link && (uintptr_t)*link < p) link = &(*link)->next;
  free_range *next = *link;
  free_range *r = (free_range *)p;
  r->bytes = bytes;
  r->next = next;
  if (next && p + bytes == (uintptr_t)next) {  // merge with the one after
    r->bytes += next->bytes;
    r->next = next->next;
  }
  *link = r;
  // Merge with the one before (link points into it unless r is first).
  if (link != &free_list) {
    free_range *prev = (free_range *)((char *)link - __builtin_offsetof(free_range, next));
    if ((uintptr_t)prev + prev->bytes == p) {
      prev->bytes += r->bytes;
      prev->next = r->next;
    }
  }
}

// Every agent allocates: interrupts are off inside (agent.h).
static void *alloc_locked(size_t bytes, size_t align);

void *jsos_memory_take(size_t bytes, size_t align) {
  uint64_t flags = jsos_irq_save();
  void *p = free_bytes < reserve_bytes + bytes && !jsos_agent_may_use_reserve() ? 0 : alloc_locked(bytes, align);
  if (p) free_bytes -= bytes;
  jsos_irq_restore(flags);
  return p;
}

// (Usable memory isn't zeroed by the bootloader, nor when it's given back.)
void *jsos_platform_alloc(size_t bytes, size_t align) {
  void *p = jsos_memory_take(bytes, align);
  return p ? memset(p, 0, bytes) : 0;
}

static void *alloc_locked(size_t bytes, size_t align) {
  for (free_range **link = &free_list; *link; link = &(*link)->next) {
    free_range *r = *link;
    uintptr_t start = (uintptr_t)r, end = start + r->bytes;
    uintptr_t p = (start + align - 1) & ~(uintptr_t)(align - 1);
    if (p < start || p > end || end - p < bytes) continue;
    *link = r->next;
    release(start, p - start);        // the part before the alignment
    release(p + bytes, end - p - bytes);  // and after the block
    return (void *)p;
  }
  uintptr_t p = (heap_next + align - 1) & ~(uintptr_t)(align - 1);
  if (p < heap_next || p > heap_end || heap_end - p < bytes) return 0;
  release(heap_next, p - heap_next);
  heap_next = p + bytes;
  return (void *)p;
}

void *jsos_low_alloc(size_t bytes, uint64_t limit) {
  // (What's kept is for those that the heap's memory may not do for.)
  if (heap_end - jsos_boot.hhdm <= limit) return jsos_platform_alloc(bytes, 4096);
  uint64_t flags = jsos_irq_save();
  uintptr_t p = low_next;
  int there = p < low_end && low_end - p >= bytes && p - jsos_boot.hhdm + bytes <= limit;
  if (there) low_next = p + bytes;
  jsos_irq_restore(flags);
  if (there) return memset((void *)p, 0, bytes);
  uint8_t *q = jsos_platform_alloc(bytes, 4096);
  if (q && (uintptr_t)q - jsos_boot.hhdm + bytes <= limit) return q;
  if (q) jsos_platform_free(q, bytes);
  return 0;
}

void jsos_platform_free(void *p, size_t bytes) {
  uint64_t flags = jsos_irq_save();
  release((uintptr_t)p, bytes);
  free_bytes += bytes;
  jsos_irq_restore(flags);
}

// ---------------------------------------------------------------- entry

// Agent 0's (irq.h). Not static: the entries switch to it by name. Its lowest
// page isn't there to be used (agent.c).
__attribute__((aligned(4096))) uint8_t kernel_stack[KERNEL_STACK_SIZE];

// The TLS image (kernel/linker-scripts/sections.lds; runtime/src/tls.h).
extern const uint8_t __tdata_start[], __tdata_end[], __tbss_end[], __tls_align[];

// The first agent's TLS block (its state: runtime/src/value.h JSOS_AGENT),
// made current (cpu.h: the FS base, TPIDR_EL0). Agent 0 is what runs now
// (agent.c).
static void tls_init(void **lo, void **hi) {
  struct jsos_tls_image img = {
      __tdata_start, (size_t)(__tdata_end - __tdata_start), (size_t)(__tbss_end - __tdata_start), (size_t)__tls_align};
  size_t bytes = (jsos_tls_block_size(&img) + 4095) & ~(size_t)4095, align = jsos_tls_block_align(&img);
  void *block = jsos_platform_alloc(bytes, align < 4096 ? 4096 : align);
  if (block) block = jsos_arch_map_tls(block, bytes);
  if (!block) jsos_trap("out of memory (TLS block)");
  uintptr_t tp = jsos_tls_block_init(&img, block);
  jsos_set_thread_pointer(tp);
  jsos_tls_block_range(&img, tp, lo, hi);
  jsos_agents_init(&img, tp);
}

// The architecture's entry calls this on kernel_stack, with the CPU set up
// for compiled code (x86-64: SSE; aarch64: FP/SIMD, the MMU).
// `boot_info` fills jsos_boot (Limine's: limine_boot.c), or is 0 if the
// entry did already (the Linux boot protocol's).
// It runs before the console: aarch64's is the device tree's.
__attribute__((used, noreturn)) void kmain(const char *(*boot_info)(void)) {
  const char *err = boot_info ? boot_info() : 0;
  jsos_serial_init();
  jsos_arch_init();
  if (err) jsos_trap(err);
  if (jsos_boot.warning) {
    jsos_serial_puts("boot: ");
    jsos_serial_puts(jsos_boot.warning);
    jsos_serial_puts("\n");
  }
  heap_init();
  void *tls_lo, *tls_hi;
  tls_init(&tls_lo, &tls_hi);
  jsos_hw_init(jsos_boot.hhdm);
  jsos_machine_init();
  jsos_fb_init();
  jsos_gc_init(kernel_stack + KERNEL_STACK_SIZE, tls_lo, tls_hi);
  jsos_stack_floor(jsos_agent0_stack_floor());
  jsos_main();
  jsos_arch_exit(0);
  jsos_halt();
}
