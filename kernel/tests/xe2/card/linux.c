/* The real card, by Linux's xe driver. This is the only file here that opens
 * anything of /dev/dri, and it does so only as long as CARD-OK is there: the
 * user has said "now", and whoever they said it to has made that file. */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

#include "card.h"

/* There's no option for another file, on purpose. */
#define OK "/.cache/jsos-staged/arc-notes/CARD-OK"
/* The card is busy for a moment now and then: it's asked again for so long
 * (ms), and no longer. */
#define BUSY 3000

static const char *ok_file(void) {
  static char path[4096];
  const char *home = getenv("HOME");
  snprintf(path, sizeof path, "%s" OK, home == NULL ? "" : home);
  return path;
}

const unsigned card_life = 20;

const char *card_forbidden(void) { return forbidden_by(ok_file()); }

/* A file of /sys has this in it. */
static int says(const char *node, const char *name, const char *what) {
  char path[512], text[64] = "";
  snprintf(path, sizeof path, "/sys/class/drm/%s/device/%s", node, name);
  FILE *f = fopen(path, "r");
  if (f == NULL) return 0;
  char *got = fgets(text, sizeof text, f);
  fclose(f);
  return got != NULL && strncmp(text, what, strlen(what)) == 0;
}

int card_open(const char **why) {
  /* One at a time, whoever runs it. (Kept until the program ends.) */
  int lock = open(ok_file(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (lock < 0 || flock(lock, LOCK_EX | LOCK_NB) != 0) {
    *why = "somebody else is running something on the card";
    return -1;
  }
  char path[300] = "";
  int found = 0;
  DIR *d = opendir("/sys/class/drm");
  if (d != NULL) {
    for (struct dirent *e; (e = readdir(d)) != NULL;)
      if (strncmp(e->d_name, "renderD", 7) == 0 &&
          says(e->d_name, "vendor", "0x8086") &&
          says(e->d_name, "device", "0xe20b")) {
        snprintf(path, sizeof path, "/dev/dri/%s", e->d_name);
        found++;
      }
    closedir(d);
  }
  if (found != 1) {
    *why = found == 0 ? "there's no Arc B580" : "there's more than one";
    return -1;
  }
  if ((*why = card_forbidden()) != NULL) return -1;
  int fd = open(path, O_RDWR | O_CLOEXEC);
  if (fd < 0) *why = strerror(errno);
  return fd;
}

int card_ioctl(int fd, unsigned long request, void *arg) {
  for (int ms = 0;; ms++) {
    int r = ioctl(fd, request, arg);
    if (r != -1 || (errno != EINTR && errno != EAGAIN) || ms == BUSY) return r;
    int e = errno;
    usleep(1000);
    errno = e;
  }
}

void *card_map(int fd, size_t size, uint64_t offset) {
  void *at = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd,
                  (off_t)offset);
  return at == MAP_FAILED ? NULL : at;
}
void card_unmap(void *at, size_t size) { munmap(at, size); }
