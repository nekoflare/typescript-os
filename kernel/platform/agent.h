// Agents (agent.c): each is a JS world of its own (its heap, built-ins,
// module instances: the runtime's thread-local state, runtime/src/tls.h)
// with its own stack, run by a preemptive scheduler on the one CPU.
#ifndef JSOS_AGENT_H
#define JSOS_AGENT_H

#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/tls.h"

// Vectors the scheduler owns: the LAPIC timer (src/hw/irq.ts programs it,
// in TSC-deadline mode, for this vector) and the software interrupt an
// agent gives the CPU up with.
#define JSOS_TIMER_VECTOR 0x40
#define JSOS_YIELD_VECTOR 0xF0

// Shared C state (the platform allocator, malloc, serial) is guarded by
// turning interrupts off: on one CPU nothing else then runs.
static inline uint64_t jsos_irq_save(void) {
  uint64_t flags;
  __asm__ volatile("pushfq; pop %0; cli" : "=r"(flags)::"memory");
  return flags;
}
static inline void jsos_irq_restore(uint64_t flags) {
  if (flags & 0x200) __asm__ volatile("sti" ::: "memory");
}

// Boot: what runs now is agent 0 (the kernel's main program: drivers and
// the desktop), on kernel_stack, with the TLS block whose thread pointer is
// tp (made from img).
void jsos_agents_init(const struct jsos_tls_image *img, uintptr_t tp);

// The interrupt entry's last step (irq.c), with the interrupted frame on the
// current agent's stack: the stack pointer of the frame to resume, this
// agent's or another's. `timer`: the LAPIC timer fired.
uint64_t jsos_schedule(uint64_t frame, int timer);
// A device interrupt was recorded: agents waiting for one may run.
void jsos_agents_irq(void);

// A new agent running the module with this ID (a worker's entry): its id
// (> 0), or -1 if there is no such module.
int jsos_agent_spawn(const char *module, size_t len);
// Whether agent `id` is still running (its module, then its jobs).
int jsos_agent_alive(int id);
// Gives the CPU up until the TSC reaches `deadline` (0: no deadline) or,
// with on_irq, a device interrupt has been recorded.
void jsos_agent_wait(uint64_t deadline, int on_irq);
// The current agent's stack.
void jsos_agent_stack(uint64_t *lo, uint64_t *hi);

#endif
