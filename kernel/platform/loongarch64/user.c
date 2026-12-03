// Programs in user mode (user.h): not on loongarch64. The POSIX kernel and
// its programs are x86-64's and aarch64's (DESIGN.md), so the CPU says it
// can't run them, and nothing asks for the rest.
#include <stdint.h>
#include "../../../runtime/src/platform.h"
#include "../user.h"

uint32_t jsos_arch_user_init(void) { return 0; }

static _Noreturn void none(void) { jsos_trap("programs don't run on loongarch64"); }

void jsos_arch_user_root(uint64_t *table) {
  (void)table;
  none();
}
void jsos_arch_user_run(struct jsos_user *u, uint64_t root) {
  (void)u, (void)root;
  none();
}
void jsos_arch_user_forget(uint64_t root) { (void)root; }
void jsos_arch_user_flush(uint64_t address) { (void)address; }
void jsos_arch_user_flush_all(void) {}
void jsos_arch_user_code(uint64_t page) { (void)page; }
