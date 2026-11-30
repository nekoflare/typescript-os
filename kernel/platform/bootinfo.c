// jsos_boot (bootinfo.h): one for every boot route, filled by the one that ran.
#include "bootinfo.h"

struct jsos_boot_info jsos_boot;

void jsos_boot_set_cmdline(const char *s, uint64_t max) {
  uint32_t n = 0;
  while (n < max && s[n] && n < sizeof jsos_boot.cmdline - 1) jsos_boot.cmdline[n] = s[n], n++;
  jsos_boot.cmdline[n] = 0;
}

int jsos_boot_cmdline_value(const char *name, const char **value) {
  for (const char *p = jsos_boot.cmdline; *p;) {
    while (*p == ' ') p++;
    const char *n = name;
    const char *w = p;
    while (*n && *w == *n) w++, n++;
    while (*p && *p != ' ') p++;
    if (*n || *w != '=') continue;
    *value = w + 1;
    return (int)(p - *value);
  }
  return -1;
}
