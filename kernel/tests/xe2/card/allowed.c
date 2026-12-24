/* Whether a yes is one: what linux.c asks of CARD-OK, and stand-in.c of what
 * it has in its place, so that the rehearsal goes by the same rules. */
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "card.h"

/* A yes is good for so long: one that was forgotten isn't one. */
#define SECONDS (3 * 60 * 60)

const char *forbidden_by(const char *path) {
  struct stat s;
  if (geteuid() == 0) return "root mustn't run this";
  if (lstat(path, &s) != 0) return "there's no CARD-OK";
  if (!S_ISREG(s.st_mode) || s.st_uid != geteuid())
    return "CARD-OK isn't a file of yours";
  if (time(NULL) - s.st_mtime > SECONDS) return "CARD-OK is hours old";
  return NULL;
}
