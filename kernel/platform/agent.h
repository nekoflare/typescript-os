// Agents (agent.c): each is a JS world of its own (its heap, built-ins,
// module instances: the runtime's thread-local state, runtime/src/tls.h)
// with its own stack, run by a preemptive scheduler on the one CPU.
#ifndef JSOS_AGENT_H
#define JSOS_AGENT_H

#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/tls.h"
#include "../../runtime/src/value.h"
#include "cpu.h"

// Vectors the scheduler owns: the LAPIC timer (src/hw/irq/x86_64/apic.ts programs it
// for this vector) and the software interrupt an
// agent gives the CPU up with. On aarch64 interrupts are the GIC's INTIDs,
// the timer is a PPI the GIC hides from TypeScript, and the timer's
// "vector" (what irqTake returns when a deadline woke agent 0) is 1020,
// the first INTID the GIC never delivers; an SVC yields. On loongarch64
// they're the EIOINTC's vectors (0-255), the timer's the CPU's own and its
// "vector" 256; a SYSCALL yields.
#if defined(__aarch64__)
#define JSOS_TIMER_VECTOR 1020
#elif defined(__loongarch__)
#define JSOS_TIMER_VECTOR 256
#else
#define JSOS_TIMER_VECTOR 0x40
#define JSOS_YIELD_VECTOR 0xF0
#endif

#if defined(__x86_64__)
// The timer is to fire at a count of the TSC (0: not to) (x86_64/irq.c).
void jsos_x86_timer_set(uint64_t at);
#endif

// Shared C state (the platform allocator, malloc, serial) is guarded by
// turning interrupts off: cpu.h's jsos_irq_save/jsos_irq_restore.

// Boot: what runs now is agent 0 (the kernel's main program: the desktop,
// buses and interrupt controllers), on kernel_stack, with the TLS block whose thread pointer is
// tp (made from img).
void jsos_agents_init(const struct jsos_tls_image *img, uintptr_t tp);

// The interrupt entry's last step (irq.c), with the interrupted frame on the
// current agent's stack: the stack pointer of the frame to resume, this
// agent's or another's. `timer`: the LAPIC timer fired.
uint64_t jsos_schedule(uint64_t frame, int timer);
// A device interrupt was recorded: agents waiting for one may run.
void jsos_agents_irq(void);

// A new agent running the module with this ID (a worker's entry), the
// current agent its parent: its id (> 0), or -1 if there is no such module.
// A service outranks workers, a driver services (agent 0 outranks all).
enum { JSOS_AGENT_WORKER = 0, JSOS_AGENT_SERVICE = 1, JSOS_AGENT_DRIVER = 2 };
// Its number; -1 when there's no such module, -2 when there's no memory
// for it (for an app's, `app`, or one an app starts: what's left past the
// reserve, machine.h).
int jsos_agent_spawn(const char *module, size_t len, int priority, int app);
// Whether what the current agent allocates may come out of the reserve
// (machine.h): apps' agents' (and those they start) may not.
int jsos_agent_may_use_reserve(void);
// Whether agent `id` is still running (its module, then its event loop).
int jsos_agent_alive(int id);
// Ends agent `id` (the current one: doesn't return) and frees all it had.
// 0 if there's no such agent (or it's agent 0).
int jsos_agent_kill(int id);
_Noreturn void jsos_agent_exit(void);
// What the current agent runs after its module: its event loop.
void jsos_agent_set_loop(jsval fn);
// Gives the CPU up until the TSC reaches `deadline` (0: no deadline), a
// message arrives or, with on_irq, a device interrupt has been recorded.
void jsos_agent_wait(uint64_t deadline, int on_irq);

int jsos_agent_id(void);      // the current agent's: 0 for agent 0
int jsos_agent_parent(void);  // its parent's, -1 for agent 0

// Messages: bytes, copied into the receiver's mailbox (malloc'd).
enum { JSOS_MESSAGE_DATA = 0, JSOS_MESSAGE_ERROR = 1 };
typedef struct jsos_message {
  struct jsos_message *next;
  int from, kind;
  uint32_t len;
  uint8_t bytes[];
} jsos_message;
// Queues a copy for agent `to` and wakes it: 0 if there's no such agent.
int jsos_agent_post(int to, int kind, const void *bytes, uint32_t len);
// The current agent's oldest message (free() it), or 0.
jsos_message *jsos_agent_take(void);
// Whether there is one.
int jsos_agent_has_mail(void);
// Whether every other agent waits for a message, with none queued and no
// deadline: nothing will happen until someone posts one.
int jsos_agents_quiet(void);
// The other agents that aren't (jsos_agents_quiet's sense): up to max ids
// into out; how many.
int jsos_agents_busy(int *out, int max);

// The scripted boot's virtual clock (µs), which agent 0 moves and workers'
// timers follow: whether it's in use, where it is, moving it (which wakes
// agents whose next timer is due), the current agent's next timer on it
// (-1: none), and the earliest of the other agents'.
int jsos_clock_virtual(void);
int64_t jsos_clock_now(void);
void jsos_clock_set(int64_t now);
void jsos_agent_next_timer(int64_t at);
int64_t jsos_agents_next_timer(void);
// A program is about to run (user.c), until `until` at the most (ticks; 0: as
// long as it likes): the timer sees to that. (Interrupts are off.)
void jsos_agent_user(uint64_t until);
// The current agent's thread pointer, which a program's takes the place of meanwhile.
uintptr_t jsos_agent_thread_pointer(void);
// The current agent's stack.
void jsos_agent_stack(uint64_t *lo, uint64_t *hi);
// How far down agent 0's stack may go (boot.c's jsos_stack_floor).
void *jsos_agent0_stack_floor(void);

#endif
