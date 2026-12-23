// Agents and the scheduler (agent.h). One CPU, preemptive.
//
// An agent's state is its TLS block (the runtime's and the compiled
// modules' variables), its stack, and, while it isn't running, the frame
// an interrupt left on that stack plus its FP/SIMD registers (x86-64:
// XSAVE; aarch64: q0-q31, FPCR, FPSR; loongarch64: in the frame). Every
// interrupt ends here (jsos_schedule): the entry stub saved the general-purpose registers on the
// interrupted agent's stack, and resuming another agent is restoring its
// FP/SIMD registers, pointing the thread pointer (cpu.h) at its TLS block
// and returning its frame for the stub to pop. An agent that waits
// (jsos_agent_wait) gives the CPU up the same way, with a software
// interrupt (int 0xF0; svc).
//
// Agents share no JS values. They talk in messages: bytes (a structured
// clone, src/clone.ts) queued in the receiver's mailbox, which wakes it.
// An agent ends when its module and event loop are done or it's
// terminated; its heap goes back with it (jsos_runtime_teardown, run in
// its own TLS context even when another agent ends it).
//
// Policy: the runnable agent with the highest priority runs; equals take
// turns, a slice each on the timer (x86-64: the LAPIC's; aarch64: the
// generic timer's virtual one), also armed for the
// earliest deadline an agent waits for. Agent 0 (the desktop, and the
// buses and interrupt controllers) outranks workers, so a worker that
// computes for seconds never delays it: an interrupt it waits for switches
// to it at once. Drivers' agents come next (an interrupt for one switches
// to it unless agent 0 runs), then services (the filesystem): what a
// worker asks of one is done while it waits, and then its turn goes on
// where it was. With nothing runnable the idle agent halts the CPU.
//
// Built with -mgeneral-regs-only, like the interrupt entry: this runs inside interrupts,
// with the interrupted agent's FP/SIMD registers live until they're saved.
#include <memory.h>
#include "agent.h"
#include "../runtime/src/builtins.h"
#include "../runtime/src/exception.h"
#include "../runtime/src/gc.h"
#include "../runtime/src/jsstring.h"
#include "../runtime/src/library.h"
#include "../runtime/src/platform.h"
#include "arch.h"
#include "bootinfo.h"
#include "cpu.h"
#include "libc.h"
#include "irq.h"
#include "machine.h"

#define FP_STATE_MAX 1024
#define AGENT_STACK ((size_t)2 << 20)
// What an agent's heap takes to start (its modules instantiated: ~15 MiB).
#define WORKER_ROOM ((size_t)16 << 20)
#define IDLE_STACK 16384
#define STACK_RESERVE 8192
#define SLICE_MS 10
enum { RUNNABLE, WAITING, DEAD };
enum { PRIORITY_IDLE, PRIORITY_WORKER, PRIORITY_SERVICE, PRIORITY_DRIVER, PRIORITY_MAIN, PRIORITIES };

typedef struct agent {
  uint8_t fpstate[FP_STATE_MAX];  // first: XSAVE wants 64-byte alignment
  uint64_t frame;                 // its frame, while it isn't running
  uintptr_t tp;              // its thread pointer
  uint8_t *stack;
  size_t stack_bytes;
  void *tls;  // 0 for agent 0 and idle (not freed)
  size_t tls_bytes;
  void *tls_at;  // where it's mapped
  int id, state, priority;
  int app;  // an app's, or started by one: kept out of the reserve (machine.h)
  uint64_t slice_left;  // of its turn, when one with a higher priority ran in between (ticks; 0: its turn begins)
  uint64_t wake_at;  // WAITING: the deadline (cpu.h ticks), or 0
  int wake_on_irq;   // WAITING: a device interrupt wakes it (a message always does)
  int parent;        // the agent that started it (-1: none)
  int64_t next_timer;  // on the virtual clock: when its next timer is due (µs; -1: none)
  struct jsos_message *mail, **mail_tail;
  void (*init)(void);
  const char *module;
  struct agent *next;  // agents, or zombies
} agent;
_Static_assert(sizeof(agent) <= 4096, "an agent is one page");

static agent agent0 __attribute__((aligned(64)));
static agent idle __attribute__((aligned(64)));
static __attribute__((aligned(16))) uint8_t idle_stack[IDLE_STACK];
static agent *current = &agent0;
static agent *agents = &agent0;  // all but idle
static agent *zombies;           // dead, freed once off their stack
static agent *turn[PRIORITIES];  // whose turn it is among equals (0: nobody's)
static int next_id = 1;
static struct jsos_tls_image tls_image;
static uint64_t slice_end, ticks_hz_cached;
static uint64_t armed;       // what the timer is set for (0: nothing)
static uint64_t user_until;  // when the program that runs is to stop (0: no time, or none runs)

// ---------------------------------------------------------------- the architecture's part
//
// Saving and restoring an agent's FP/SIMD registers, the timer, giving the
// CPU up, idling, and a fresh agent's first frame (the time and the thread
// pointer are cpu.h's).
#if defined(__x86_64__)
#include "x86_64/fpu.h"

// Agents' code uses x87 and SSE alone (it's compiled for x86-64's baseline):
// that's what's kept of an agent, by XSAVE (in its standard format) or
// FXSAVE. What else programs have the POSIX agent saves (x86_64/user.c).
static void fp_init(void) {}
static void fp_save(agent *a) {
  if (jsos_x86_xcr0)
    __asm__ volatile("xsave64 %0" : "+m"(a->fpstate) : "a"(3), "d"(0) : "memory");
  else
    __asm__ volatile("fxsave64 %0" : "+m"(a->fpstate)::"memory");
}
static void fp_restore(agent *a) {
  if (jsos_x86_xcr0)
    __asm__ volatile("xrstor64 %0" ::"m"(a->fpstate), "a"(3), "d"(0) : "memory");
  else
    __asm__ volatile("fxrstor64 %0" ::"m"(a->fpstate) : "memory");
}
_Static_assert(JSOS_X86_FP_MIN <= FP_STATE_MAX, "FP/SIMD state");
static void timer_set(uint64_t at) { jsos_x86_timer_set(at); }  // 0 disarms
static inline void yield(void) { __asm__ volatile("int %0" ::"i"(JSOS_YIELD_VECTOR) : "memory"); }

// A frame as the entry stub (x86_64/irq.c) leaves it: what iretq resumes.
typedef struct {
  uint64_t r15, r14, r13, r12, r11, r10, r9, r8, rbp, rdi, rsi, rdx, rcx, rbx, rax;
  uint64_t vector, error;
  uint64_t rip, cs, rflags, rsp, ss;
} frame;

// A fresh agent's registers: everything zero, FP/SIMD in their initial
// state (fpu.c's: the x87 control word and MXCSR their defaults); its first frame resumes `entry` on an empty stack, as
// if called, with interrupts on.
static void prepare(agent *a, void (*entry)(void)) {
  memcpy(a->fpstate, jsos_x86_fp_initial, JSOS_X86_FP_MIN);
  uint64_t top = (uint64_t)(a->stack + a->stack_bytes);
  frame *f = (frame *)(top - 64 - sizeof(frame));
  memset(f, 0, sizeof *f);
  uint16_t cs, ss;
  __asm__ volatile("mov %%cs, %0; mov %%ss, %1" : "=r"(cs), "=r"(ss));
  f->rip = (uint64_t)entry;
  f->cs = cs;
  f->rflags = 0x202;  // IF
  f->rsp = top - 8;   // as after a call: 16-aligned plus the return address
  f->ss = ss;
  a->frame = (uint64_t)f;
}

static void idle_loop(void) {
  for (;;) __asm__ volatile("sti; hlt" ::: "memory");
}
#elif defined(__aarch64__)
#include "aarch64/frame.h"

// q0-q31, then FPCR and FPSR (aarch64/vectors.S: agent.c can't name them).
void jsos_aarch64_fp_save(uint8_t *area);
void jsos_aarch64_fp_restore(const uint8_t *area);

static void fp_init(void) {}
static void fp_save(agent *a) { jsos_aarch64_fp_save(a->fpstate); }
static void fp_restore(agent *a) { jsos_aarch64_fp_restore(a->fpstate); }
_Static_assert(JSOS_FP_STATE_BYTES <= FP_STATE_MAX, "FP/SIMD state");

// The generic timer's virtual timer: it fires when the virtual count
// (jsos_ticks) reaches CNTV_CVAL_EL0. Its interrupt is a PPI the device
// tree's /timer names, which the interrupt controller delivers.
static void timer_set(uint64_t at) {
  if (!at) {
    __asm__ volatile("msr cntv_ctl_el0, xzr; isb" ::: "memory");  // disabled
    return;
  }
  __asm__ volatile("msr cntv_cval_el0, %0; msr cntv_ctl_el0, %1; isb" ::"r"(at), "r"(1ull) : "memory");  // enabled, unmasked
}
static inline void yield(void) { __asm__ volatile("svc #0" ::: "memory"); }

// A fresh agent's registers: everything zero (FP/SIMD too: FPCR 0 is
// round to nearest, no traps); its first frame resumes `entry` at EL1 on
// SP_EL1, the stack empty above the frame, with interrupts on.
static void prepare(agent *a, void (*entry)(void)) {
  memset(a->fpstate, 0, sizeof a->fpstate);
  uint64_t top = (uint64_t)(a->stack + a->stack_bytes);
  jsos_frame *f = (jsos_frame *)(top - sizeof(jsos_frame));
  memset(f, 0, sizeof *f);
  f->elr = (uint64_t)entry;
  f->spsr = JSOS_SPSR_EL1H;
  a->frame = (uint64_t)f;
}

static void idle_loop(void) {
  for (;;) __asm__ volatile("wfi" ::: "memory");
}
#elif defined(__loongarch__)
#include "loongarch64/frame.h"

// The FP registers are in every frame (loongarch64/vectors.S): an agent's
// are where it was interrupted.
static void fp_init(void) {}
static void fp_save(agent *a) { (void)a; }
static void fp_restore(agent *a) { (void)a; }

// The CPU's timer counts down from TCFG's InitVal (a multiple of 4) at the
// stable counter's rate, and interrupts at 0: one-shot, set to the distance
// to `at`.
static void timer_set(uint64_t at) {
  uint64_t tcfg = 0;  // off
  if (at) {
    uint64_t now = jsos_ticks(), d = at > now ? at - now : 4;
    if (d > (1ull << 46)) d = 1ull << 46;
    tcfg = ((d + 3) & ~3ull) | 1;  // InitVal, enabled
  }
  __asm__ volatile("csrwr %0, 0x41" : "+r"(tcfg)::"memory");  // TCFG
}
static inline void yield(void) { __asm__ volatile("syscall 0" ::: "memory"); }

// A fresh agent's registers: everything zero (FCSR 0 is round to nearest,
// no traps) but its thread pointer; its first frame resumes `entry` at PLV0,
// the stack empty above the frame, with interrupts on.
static void prepare(agent *a, void (*entry)(void)) {
  uint64_t top = (uint64_t)(a->stack + a->stack_bytes);
  jsos_frame *f = (jsos_frame *)(top - sizeof(jsos_frame));
  memset(f, 0, sizeof *f);
  f->era = (uint64_t)entry;
  f->prmd = 1 << 2;  // PIE
  f->r[2] = a->tp;
  f->r[3] = top;
  a->frame = (uint64_t)f;
}

static void idle_loop(void) {
  for (;;) __asm__ volatile("idle 0" ::: "memory");
}
#else
#error "agent.c: this architecture's FP/SIMD save and restore, timer, yield, idle and first frame"
#endif

// How far down an agent's stack may go: there's a page, which agent 0's
// hasn't, and room for what exceptions need. JavaScript stops short of it
// (jsos_stack_floor: a RangeError, JSOS_STACK_RESERVE above).
static uint64_t stack_limit(const agent *a) { return a == &idle ? 0 : (uint64_t)a->stack + 4096 + STACK_RESERVE; }

void jsos_agents_init(const struct jsos_tls_image *img, uintptr_t tp) {
  tls_image = *img;
  fp_init();
  agent0 = (agent){.tp = tp, .stack = kernel_stack, .stack_bytes = KERNEL_STACK_SIZE, .id = 0,
                   .state = RUNNABLE, .priority = PRIORITY_MAIN, .parent = -1, .next_timer = -1, .module = "main"};
  agent0.mail_tail = &agent0.mail;
  idle = (agent){.tp = tp, .stack = idle_stack, .stack_bytes = IDLE_STACK, .id = -1,
                 .state = RUNNABLE, .priority = PRIORITY_IDLE, .parent = -1, .module = "idle"};
  prepare(&idle, idle_loop);
  jsos_arch_guard_page(kernel_stack);
  jsos_set_stack_limit(stack_limit(&agent0));
}

void *jsos_agent0_stack_floor(void) { return (void *)stack_limit(&agent0); }

void jsos_agent_stack(uint64_t *lo, uint64_t *hi) {
  *lo = (uint64_t)current->stack;
  *hi = *lo + current->stack_bytes;
}

// ---------------------------------------------------------------- stacks
//
// Each is mapped above a page that isn't, so that running out of one is an
// exception and not somebody else's memory. Those of agents that ended are
// kept, mapped, for the next ones: the lowest word of one leads to the next.

static uint8_t *free_stacks;

static uint8_t *take_stack(void) {
  uint64_t flags = jsos_irq_save();
  uint8_t *s = free_stacks;
  if (s) free_stacks = *(uint8_t **)s;
  jsos_irq_restore(flags);
  if (s) return s;
  void *memory = jsos_platform_alloc(AGENT_STACK, 4096);
  if (!memory) return 0;
  flags = jsos_irq_save();
  s = jsos_arch_map_stack((uint64_t)memory - jsos_boot.hhdm, AGENT_STACK);
  jsos_irq_restore(flags);
  return s ? s : memory;
}

// (Interrupts are off.)
static void give_stack(uint8_t *s) {
  *(uint8_t **)s = free_stacks;
  free_stacks = s;
}

// ---------------------------------------------------------------- scheduling

static void reap(void) {
  for (agent **link = &zombies; *link;) {
    agent *z = *link;
    if (z == current) {
      link = &z->next;
      continue;
    }
    *link = z->next;
    give_stack(z->stack);
    jsos_arch_unmap_tls(z->tls_at);
    jsos_platform_free(z->tls, z->tls_bytes);
    jsos_platform_free(z, 4096);
  }
}

static void wake(agent *a) {
  a->state = RUNNABLE;
  a->wake_at = 0;
  a->wake_on_irq = 0;
}

void jsos_agents_irq(void) {
  for (agent *a = agents; a; a = a->next)
    if (a->state == WAITING && a->wake_on_irq && jsos_irq_pending_for(a->id)) wake(a);
}

static int top_priority(void) {
  int best = PRIORITY_IDLE;
  for (agent *a = agents; a; a = a->next)
    if (a->state == RUNNABLE && a->priority > best) best = a->priority;
  return best;
}

// Whether another runnable agent than `a` has its priority (they take turns).
static int has_peer(agent *a) {
  for (agent *b = agents; b; b = b->next)
    if (b != a && b->state == RUNNABLE && b->priority == a->priority) return 1;
  return 0;
}

static agent *pick(int rotate) {
  int best = top_priority();
  if (best == PRIORITY_IDLE) return &idle;
  // Whose turn it is goes on with it, whoever ran in between.
  agent *t = turn[best];
  if (t && t->state == RUNNABLE && !(rotate && t == current)) return t;
  // The next one with that priority after it, round the list.
  agent *start = t ? t->next : agents;
  for (int pass = 0; pass < 2; pass++)
    for (agent *a = pass ? agents : start; a; a = a->next)
      if (a->state == RUNNABLE && a->priority == best) {
        a->slice_left = 0;
        return turn[best] = a;
      }
  return &idle;
}

// The timer: the earliest deadline an agent waits for and, while the
// current agent has a peer, the end of its slice. The profiler (make perf)
// takes the timer over; it calls jsos_schedule on its ticks too.
static void arm_timer(uint64_t now) {
  if (jsos_profiling()) return;
  uint64_t at = 0;
  for (agent *a = agents; a; a = a->next)
    if (a->state == WAITING && a->wake_at && (!at || a->wake_at < at)) at = a->wake_at;
  if (current != &idle && has_peer(current) && (!at || slice_end < at)) at = slice_end;
  if (user_until && (!at || user_until < at)) at = user_until;
  if (at && at <= now) at = now + 1;
  // Written every time rather than when it changes: a deadline that fired
  // (a slice that ended without a switch) reads the same as one pending.
  armed = at;
  timer_set(at);  // 0 disarms
}

void jsos_agent_user(uint64_t until) {
  uint64_t now = jsos_ticks();
  user_until = until && until <= now ? now + 1 : until;
  // (Setting it is slow under a hypervisor. One that comes too early is nothing but an interrupt.)
  if (user_until && !jsos_profiling() && (!armed || armed <= now || armed > user_until)) timer_set(armed = user_until);
}

uintptr_t jsos_agent_thread_pointer(void) { return current->tp; }

uint64_t jsos_schedule(uint64_t f, int timer) {
  agent *cur = current;
  cur->frame = f;
  user_until = 0;
  if (timer) armed = 0;
  reap();
  uint64_t now = jsos_ticks();
  int woke_waiter = 0;
  for (agent *a = agents; a; a = a->next)
    if (a->state == WAITING && a->wake_at && a->wake_at <= now) {
      if (a->wake_on_irq && a == &agent0) woke_waiter = 1;
      wake(a);
    }
  // What agent 0's irqWait waited for: the timer went off (the TypeScript side counts it).
  if (woke_waiter) __atomic_fetch_or(&jsos_irq_pending[JSOS_TIMER_VECTOR >> 6], 1ull << (JSOS_TIMER_VECTOR & 63), __ATOMIC_SEQ_CST);
  agent *next = pick(timer && now >= slice_end);
  if (next != cur) {
    cur->slice_left = cur->state == RUNNABLE && slice_end > now ? slice_end - now : 0;
    fp_save(cur);
    fp_restore(next);
    if (next->tp != cur->tp) jsos_set_thread_pointer(next->tp);
    jsos_set_stack_limit(stack_limit(next));
    current = next;
    if (!ticks_hz_cached) ticks_hz_cached = jsos_ticks_hz();
    slice_end = now + (next->slice_left ? next->slice_left : ticks_hz_cached / 1000 * SLICE_MS);
  }
  arm_timer(now);
  return next->frame;
}

void jsos_agent_wait(uint64_t deadline, int on_irq) {
  uint64_t flags = jsos_irq_save();
  if (current->mail || (on_irq && jsos_irq_pending_for(current->id)) || (deadline && deadline <= jsos_ticks())) {
    jsos_irq_restore(flags);
    return;
  }
  current->state = WAITING;
  current->wake_at = deadline;
  current->wake_on_irq = on_irq;
  yield();
  jsos_irq_restore(flags);
}

// ---------------------------------------------------------------- messages

static agent *find(int id) {
  for (agent *a = agents; a; a = a->next)
    if (a->id == id && a->state != DEAD) return a;
  return 0;
}

int jsos_agent_id(void) { return current->id; }
int jsos_agent_parent(void) { return current->parent; }

static jsos_message *new_message(int kind, const void *bytes, uint32_t len) {
  jsos_message *m = malloc(sizeof(jsos_message) + len);
  if (!m) jsos_out_of_memory("out of memory (message)");
  m->next = 0;
  m->from = current->id;
  m->kind = kind;
  m->len = len;
  memcpy(m->bytes, bytes, len);
  return m;
}

// (Interrupts are off.) Whether `to` was there to take it.
static int deliver(int to, jsos_message *m) {
  agent *a = find(to);
  if (!a) {
    free(m);
    return 0;
  }
  *a->mail_tail = m;
  a->mail_tail = &m->next;
  if (a->state == WAITING) wake(a);
  return 1;
}

int jsos_agent_post(int to, int kind, const void *bytes, uint32_t len) {
  jsos_message *m = new_message(kind, bytes, len);
  uint64_t flags = jsos_irq_save();
  int sent = deliver(to, m);
  // An agent that outranks this one runs now (a worker's reply to agent 0).
  if (sent && find(to)->priority > current->priority) yield();
  jsos_irq_restore(flags);
  return sent;
}

jsos_message *jsos_agent_take(void) {
  uint64_t flags = jsos_irq_save();
  jsos_message *m = current->mail;
  if (m) {
    current->mail = m->next;
    if (!current->mail) current->mail_tail = &current->mail;
  }
  jsos_irq_restore(flags);
  return m;
}

int jsos_agent_has_mail(void) { return current->mail != 0; }

int jsos_agents_quiet(void) {
  for (agent *a = agents; a; a = a->next)
    if (a != current && (a->state != WAITING || a->wake_at || a->mail)) return 0;
  return 1;
}

// ---------------------------------------------------------------- the virtual clock
//
// The scripted boot runs on a virtual clock (src/globals.ts): agent 0
// moves it from timer to timer. Workers then keep their timers on it too,
// so they fire in the same order every run: a worker waiting for one is
// idle (jsos_agents_quiet), says when it's due, and moving the clock past
// that wakes it. One that waited for another clock when this one began is
// woken then, to look again.
static int virtual_clock;
static int64_t virtual_now;  // µs

int jsos_clock_virtual(void) { return virtual_clock; }
int64_t jsos_clock_now(void) { return virtual_now; }

void jsos_clock_set(int64_t now) {
  uint64_t flags = jsos_irq_save();
  if (!virtual_clock)
    for (agent *a = agents; a; a = a->next)
      if (a->state == WAITING && a->wake_at) wake(a);
  virtual_clock = 1;
  if (now > virtual_now) virtual_now = now;
  for (agent *a = agents; a; a = a->next)
    if (a->state == WAITING && a->next_timer >= 0 && a->next_timer <= virtual_now) {
      a->next_timer = -1;
      wake(a);
    }
  jsos_irq_restore(flags);
}

void jsos_agent_next_timer(int64_t at) { current->next_timer = at; }

int64_t jsos_agents_next_timer(void) {
  int64_t at = -1;
  uint64_t flags = jsos_irq_save();
  for (agent *a = agents; a; a = a->next)
    if (a != current && a->next_timer >= 0 && (at < 0 || a->next_timer < at)) at = a->next_timer;
  jsos_irq_restore(flags);
  return at;
}

int jsos_agents_busy(int *out, int max) {
  int n = 0;
  uint64_t flags = jsos_irq_save();
  for (agent *a = agents; a; a = a->next)
    if (a != current && (a->state != WAITING || a->wake_at || a->mail) && n < max) out[n++] = a->id;
  jsos_irq_restore(flags);
  return n;
}

static void drop_mail(agent *a) {
  for (jsos_message *m = a->mail, *next; m; m = next) {
    next = m->next;
    free(m);
  }
  a->mail = 0;
  a->mail_tail = &a->mail;
}

// ---------------------------------------------------------------- spawning and ending

static JSOS_AGENT jsval event_loop;  // what runs after the module (agentLoop)

void jsos_agent_set_loop(jsval fn) { event_loop = fn; }

// An exception nothing caught: to the parent, as an error message with its
// string conversion (the Worker's error event), or on serial without one.
static void report(agent *a, jsval e) {
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsos_serial_puts("(an exception whose string conversion throws)\n");
    return;
  }
  jsval s = jsos_to_string(e);
  size_t n = jsos_string_to_utf8(s, 0);
  char *text = (char *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)n + 1));
  jsos_string_to_utf8(s, text);
  if (!jsos_agent_post(a->parent, JSOS_MESSAGE_ERROR, text, (uint32_t)n)) {
    jsos_serial_puts("Uncaught (in worker ");
    jsos_serial_puts(a->module);
    jsos_serial_puts(") ");
    text[n] = 0;
    jsos_serial_puts(text);
    jsos_serial_puts("\n");
  }
  JSOS_TRY_END(&h);
}

// Out of the agent list, its mail dropped: it never runs again.
static void unlink_agent(agent *a) {
  a->state = DEAD;
  // Its interrupts are agent 0's again (whose irq.ts frees them).
  for (int v = 0; v < JSOS_IRQ_VECTORS; v++)
    if (jsos_irq_owner[v] == a->id) jsos_irq_owner[v] = 0;
  if (turn[a->priority] == a) turn[a->priority] = 0;
  for (agent **link = &agents; *link; link = &(*link)->next)
    if (*link == a) {
      *link = a->next;
      break;
    }
  drop_mail(a);
}

// An agent's workers end with it (and theirs), as when a worker is
// terminated in a browser.
static void kill_children(int parent) {
  for (;;) {
    agent *c = agents;
    while (c && c->parent != parent) c = c->next;
    if (!c) return;
    jsos_agent_kill(c->id);
  }
}

// Ends the current agent; with `error`, its parent gets that as an error
// message once it's gone (agentAlive says no), as an exception it didn't
// catch: the agent ran out of memory.
static _Noreturn void end(const char *error) {
  agent *a = current;
  if (a == &agent0) jsos_trap("agent 0 ended");
  kill_children(a->id);
  jsos_runtime_teardown();
  uint32_t n = 0;
  while (error && error[n]) n++;
  jsos_message *m = error ? new_message(JSOS_MESSAGE_ERROR, error, n) : 0;  // its heap is free now
  jsos_irq_save();
  unlink_agent(a);
  if (m) deliver(a->parent, m);
  a->next = zombies;
  zombies = a;
  yield();
  jsos_trap("a dead agent was resumed");
}

_Noreturn void jsos_agent_exit(void) { end(0); }

// The runtime's (platform.h): agent 0 can't go on, any other agent ends,
// wherever it is, as End Task would end it.
_Noreturn void jsos_out_of_memory(const char *what) {
  agent *a = current;
  if (a == &agent0) jsos_trap(what);
  jsos_serial_puts("jsos: ");
  jsos_serial_puts(a->module);
  jsos_serial_puts(" (an agent): ");
  jsos_serial_puts(what);
  jsos_serial_puts("; it ends\n");
  end("RangeError: Out of memory");
}

// The runtime's (platform.h).
int jsos_platform_tls_room(void *at, size_t bytes) { return jsos_arch_tls_room(at, bytes); }

int jsos_agent_may_use_reserve(void) { return !current->app; }

int jsos_agent_kill(int id) {
  if (id == current->id) jsos_agent_exit();
  uint64_t flags = jsos_irq_save();
  agent *a = find(id);
  if (!a || a == &agent0) {
    jsos_irq_restore(flags);
    return 0;
  }
  unlink_agent(a);
  kill_children(id);
  // Its runtime's variables are in its TLS block: borrow it to give its
  // heap back. It isn't running, so its stack can go at once too.
  jsos_set_thread_pointer(a->tp);
  jsos_runtime_teardown();
  jsos_set_thread_pointer(current->tp);
  give_stack(a->stack);
  jsos_arch_unmap_tls(a->tls_at);
  jsos_platform_free(a->tls, a->tls_bytes);
  jsos_platform_free(a, 4096);
  jsos_irq_restore(flags);
  return 1;
}

// Where a new agent starts, on its own stack with its TLS block current:
// a runtime of its own, every module instantiated (those of the library its
// module is in, too, if it's in one), then its module, the
// jobs that queued and the event loop the module registered (globals.ts).
// An exception none of those catches goes to the parent, and the agent ends.
static void agent_start(void) {
  agent *a = current;
  void *lo, *hi;
  jsos_tls_block_range(&tls_image, a->tp, &lo, &hi);
  jsos_gc_init(a->stack + a->stack_bytes, lo, hi);
  jsos_stack_floor((void *)stack_limit(a));
  event_loop = JS_UNDEFINED;
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    report(a, jsos_caught());
  } else {
    jsos_modules_start();
    const struct jsos_library *lib = jsos_library_of(a->init);  // its module is one that was loaded
    if (lib && !jsos_library_attach(lib)) jsos_trap("an agent's library isn't registered");
    a->init();
    jsos_intrinsic_runMicrotasks();
    if (js_is_function(event_loop)) jsos_call(event_loop, JS_UNDEFINED, 0, 0);
    JSOS_TRY_END(&h);
  }
  jsos_agent_exit();
}

int jsos_agent_spawn(const char *module, size_t len, int priority, int app) {
  void (*init)(void) = jsos_module_init(module, len);
  if (!init) return -1;
  // Static strings interned from now on are per agent (jsstring.c).
  jsos_intern_freeze();
  size_t tls_bytes = (jsos_tls_block_size(&tls_image) + 4095) & ~(size_t)4095;
  // An app's doesn't start where what it needs to (its stack, its TLS
  // block and a first heap) would come out of the reserve.
  app = app || current->app;
  if (app && jsos_memory_free() < jsos_memory_reserve() + AGENT_STACK + tls_bytes + WORKER_ROOM) return -2;
  agent *a = jsos_platform_alloc(4096, 4096);
  if (!a) return -2;
  a->stack_bytes = AGENT_STACK;
  a->stack = take_stack();
  a->tls_bytes = tls_bytes;
  size_t align = jsos_tls_block_align(&tls_image);
  a->tls = jsos_platform_alloc(a->tls_bytes, align < 4096 ? 4096 : align);
  if (a->tls) a->tls_at = jsos_arch_map_tls(a->tls, a->tls_bytes);
  if (!a->stack || !a->tls_at) {
    uint64_t flags = jsos_irq_save();
    if (a->stack) give_stack(a->stack);
    jsos_irq_restore(flags);
    if (a->tls_at) jsos_arch_unmap_tls(a->tls_at);
    if (a->tls) jsos_platform_free(a->tls, a->tls_bytes);
    jsos_platform_free(a, 4096);
    return -2;
  }
  a->tp = jsos_tls_block_init(&tls_image, a->tls_at);
  a->priority = priority == JSOS_AGENT_DRIVER ? PRIORITY_DRIVER : priority == JSOS_AGENT_SERVICE ? PRIORITY_SERVICE : PRIORITY_WORKER;
  a->app = app;
  a->state = RUNNABLE;
  a->parent = current->id;
  a->next_timer = -1;
  a->mail_tail = &a->mail;
  a->init = init;
  a->module = jsos_module_id(init);
  prepare(a, agent_start);
  uint64_t flags = jsos_irq_save();
  a->id = next_id++;
  agent **link = &agents;
  while (*link) link = &(*link)->next;
  *link = a;
  jsos_irq_restore(flags);
  return a->id;
}

int jsos_agent_alive(int id) { return find(id) != 0; }
