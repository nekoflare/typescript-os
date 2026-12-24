/* Runs one batch on an Arc B580 under Linux, by the xe driver's interface, and
 * does nothing else: an address space and a queue of its own, memory with what
 * the job says in it, the batch, a time limit, and what's wanted of the memory
 * back. A tool for the build machine, not the system's. (README.md)
 *
 *   card --look          what card it is, as JSON: nothing's run
 *   card JOB BACK        runs JOB (job.mjs has its format); what's wanted is
 *                        put in BACK, one piece after the other
 *
 * It says how it ended in a line of JSON, {"end": ..., "why": ..., "ms": ...},
 * and with its status:
 *
 *   0 done       the batch came to its end
 *   2 forbidden  the card mustn't be used, or isn't there: nothing was run
 *   3 hung       it didn't end in time, or the driver stopped it
 *   4 failed     something couldn't be made, or the job makes no sense
 *   5 stopped    CARD-OK went while it ran
 *
 * How the interface is used is Mesa's way (src/intel/executor, src/intel/
 * vulkan/xe; MIT, Copyright © 2023-2025 Intel Corporation). */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <drm/drm.h>
#include <drm/xe_drm.h>

#include "card.h"

enum { DONE = 0, FORBIDDEN = 2, HUNG = 3, FAILED = 4, STOPPED = 5 };
static const char *const NAMES[] = {"done", "", "forbidden",
                                    "hung", "failed", "stopped"};

#define MAGIC 0x334a4558u /* "XEJ3" */
#define PIECES 256
#define TOTAL (512ull << 20)
#define KIB 1024ull
/* The kernel gives a job 5 s before it calls it hung; we wait a bit longer,
 * so that it's the one that says so, and writes down what it was. */
#define LONGEST 9000

struct job {
  uint32_t magic, limit; /* ms */
  uint32_t pieces, engine; /* 0 draws, 1 copies */
  uint64_t batch;
};
struct piece {
  uint64_t address, size;
  uint64_t length; /* bytes of the file's that it begins with; then zeros */
  uint64_t back;   /* bytes that are wanted afterwards */
  uint32_t system; /* the machine's memory, not the card's */
  uint32_t pat, write, pad;
};

static double now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}
static double took = 0;

static _Noreturn void end(int status, const char *why, ...) {
  char text[512];
  va_list a;
  va_start(a, why);
  vsnprintf(text, sizeof text, why, a);
  va_end(a);
  for (char *c = text; *c != 0; c++)
    if (*c == '"' || *c == '\\' || (unsigned char)*c < ' ') *c = '\'';
  printf("{\"end\":\"%s\",\"why\":\"%s\",\"ms\":%.3f}\n", NAMES[status], text,
         took);
  fflush(stdout);
  exit(status);
}

static int fd = -1;
static void must(unsigned long request, void *arg, const char *what) {
  if (card_ioctl(fd, request, arg) != 0)
    end(FAILED, "%s: %s", what, strerror(errno));
}
/* What a query gives: its size first, and then it. */
static void *query(uint32_t which, uint32_t *size, const char *what) {
  struct drm_xe_device_query q = {.query = which};
  must(DRM_IOCTL_XE_DEVICE_QUERY, &q, what);
  if (q.size == 0 || q.size > 1u << 20) end(FAILED, "%s: %u bytes", what, q.size);
  void *data = calloc(1, q.size);
  if (data == NULL) end(FAILED, "no memory");
  q.data = (uintptr_t)data;
  must(DRM_IOCTL_XE_DEVICE_QUERY, &q, what);
  if (size != NULL) *size = q.size;
  return data;
}

/* ------------------------------------------------------------- the card */

/* As a job has them. */
#define ENGINES 2
static const uint16_t CLASSES[ENGINES] = {DRM_XE_ENGINE_CLASS_RENDER,
                                          DRM_XE_ENGINE_CLASS_COPY};
static struct drm_xe_engine_class_instance engines[ENGINES];
static uint32_t in_vram, in_system, vram_page = 4096;
static uint32_t device_id, revision, version, timer;

static void look(void) {
  char name[8] = "";
  struct drm_version v = {.name = name, .name_len = sizeof name - 1};
  must(DRM_IOCTL_VERSION, &v, "the driver's name");
  if (strcmp(name, "xe") != 0) end(FORBIDDEN, "its driver is %s, not xe", name);

  struct drm_xe_query_config *c =
      query(DRM_XE_DEVICE_QUERY_CONFIG, NULL, "its configuration");
  if (c->num_params <= DRM_XE_QUERY_CONFIG_VA_BITS)
    end(FAILED, "its configuration has %u parts", c->num_params);
  device_id = c->info[DRM_XE_QUERY_CONFIG_REV_AND_DEVICE_ID] & 0xffff;
  revision = (c->info[DRM_XE_QUERY_CONFIG_REV_AND_DEVICE_ID] >> 16) & 0xff;
  if (device_id != 0xe20b)
    end(FORBIDDEN, "it's 8086:%04x, no Arc B580", device_id);

  struct drm_xe_query_gt_list *g =
      query(DRM_XE_DEVICE_QUERY_GT_LIST, NULL, "its parts");
  int main_gt = -1;
  for (uint32_t i = 0; i < g->num_gt; i++)
    if (g->gt_list[i].type == DRM_XE_QUERY_GT_TYPE_MAIN && main_gt < 0) {
      main_gt = g->gt_list[i].gt_id;
      version = g->gt_list[i].ip_ver_major * 100u + g->gt_list[i].ip_ver_minor;
      timer = g->gt_list[i].reference_clock;
    }
  if (version != 2001) end(FORBIDDEN, "its graphics are %u, not 2001", version);

  struct drm_xe_query_engines *e =
      query(DRM_XE_DEVICE_QUERY_ENGINES, NULL, "its engines");
  for (uint32_t k = 0; k < ENGINES; k++) {
    int found = 0;
    for (uint32_t i = 0; i < e->num_engines && !found; i++) {
      const struct drm_xe_engine_class_instance *x = &e->engines[i].instance;
      found = x->engine_class == CLASSES[k] && x->engine_instance == 0 &&
              x->gt_id == main_gt;
      if (found) engines[k] = *x;
    }
    if (!found) end(FAILED, "nothing there %s", k == 0 ? "draws" : "copies");
  }

  struct drm_xe_query_mem_regions *m =
      query(DRM_XE_DEVICE_QUERY_MEM_REGIONS, NULL, "its memory");
  for (uint32_t i = 0; i < m->num_mem_regions; i++) {
    const struct drm_xe_mem_region *r = &m->mem_regions[i];
    if (r->mem_class == DRM_XE_MEM_REGION_CLASS_VRAM && in_vram == 0) {
      in_vram = 1u << r->instance;
      vram_page = r->min_page_size;
    } else if (r->mem_class == DRM_XE_MEM_REGION_CLASS_SYSMEM)
      in_system = 1u << r->instance;
  }
  if (in_vram == 0 || in_system == 0) end(FAILED, "its memory isn't known");
}

static void hex(const uint8_t *b, uint32_t n) {
  for (uint32_t i = 0; i < n; i++) printf("%02x", b[i]);
}
static void tell(void) {
  uint32_t size;
  printf("{\"end\":\"done\",\"device\":%u,\"revision\":%u,\"graphics\":%u,"
         "\"clock\":%u,\"table\":\"",
         device_id, revision, version, timer);
  uint8_t *table = query(DRM_XE_DEVICE_QUERY_HWCONFIG, &size, "its table");
  hex(table, size);
  printf("\",\"topology\":[");
  uint8_t *t = query(DRM_XE_DEVICE_QUERY_GT_TOPOLOGY, &size, "its cores");
  const char *comma = "";
  for (uint32_t at = 0; at + sizeof(struct drm_xe_query_topology_mask) <= size;) {
    struct drm_xe_query_topology_mask m;
    memcpy(&m, t + at, sizeof m);
    at += sizeof m;
    if (m.num_bytes > size - at) break;
    printf("%s{\"gt\":%u,\"type\":%u,\"mask\":\"", comma, m.gt_id, m.type);
    hex(t + at, m.num_bytes);
    printf("\"}");
    comma = ",";
    at += m.num_bytes;
  }
  printf("]}\n");
}

/* ------------------------------------------------------------- a job */

static const struct job *job;
static const struct piece *pieces;
static const uint8_t *data;

/* Nothing's taken for granted of the file. */
static void read_job(const char *path) {
  struct stat s;
  int f = open(path, O_RDONLY | O_CLOEXEC);
  if (f < 0 || fstat(f, &s) != 0) end(FAILED, "%s: %s", path, strerror(errno));
  size_t size = (size_t)s.st_size;
  if (size < sizeof *job) end(FAILED, "%s is no job", path);
  const uint8_t *all = mmap(NULL, size, PROT_READ, MAP_PRIVATE, f, 0);
  if (all == MAP_FAILED) end(FAILED, "%s: %s", path, strerror(errno));
  close(f);
  job = (const void *)all;
  if (job->magic != MAGIC || job->pieces == 0 || job->pieces > PIECES ||
      size < sizeof *job + job->pieces * sizeof *pieces)
    end(FAILED, "%s is no job", path);
  if (job->engine >= ENGINES) end(FAILED, "engine %u", job->engine);
  if (job->limit == 0 || job->limit > LONGEST)
    end(FAILED, "a limit of %u ms", job->limit);
  pieces = (const void *)(all + sizeof *job);
  data = all + sizeof *job + job->pieces * sizeof *pieces;
  uint64_t rest = size - (uint64_t)(data - all), total = 0, before = 0;
  int batch = 0;
  for (uint32_t i = 0; i < job->pieces; i++) {
    const struct piece *p = &pieces[i];
    uint64_t page = p->system ? 4 * KIB : 64 * KIB;
    /* (In order, each beyond the one before; and nothing near 0.) */
    if (p->address % page != 0 || p->size % page != 0 || p->size == 0 ||
        p->address < 1ull << 32 || p->address < before ||
        p->size > TOTAL || p->address > (1ull << 46))
      end(FAILED, "piece %u: %llx bytes at %llx", i, (long long)p->size,
          (long long)p->address);
    if (p->length > p->size || p->length > rest || p->back > p->size)
      end(FAILED, "piece %u: %llu bytes of %llu", i, (long long)p->length,
          (long long)p->size);
    /* Written back; and seeing the CPU's caches, for the machine's. Nothing
     * else is ours to use: not what's compressed, above all. */
    if (p->pat != (p->system ? 1u : 0u)) end(FAILED, "piece %u: PAT %u", i, p->pat);
    if (job->batch >= p->address && job->batch < p->address + p->length)
      batch = job->batch % 8 == 0;
    before = p->address + p->size;
    rest -= p->length;
    total += p->size;
  }
  if (!batch) end(FAILED, "its batch is nowhere");
  if (total > TOTAL) end(FAILED, "%llu bytes are too much", (long long)total);
}

static uint32_t syncobj(void) {
  struct drm_syncobj_create c = {0};
  must(DRM_IOCTL_SYNCOBJ_CREATE, &c, "something to wait for");
  return c.handle;
}
/* 0: it's done; else ETIME, or what went wrong. */
static int wait_for(uint32_t handle, double ms) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  struct drm_syncobj_wait w = {
      .handles = (uintptr_t)&handle,
      .count_handles = 1,
      .timeout_nsec = t.tv_sec * 1000000000ll + t.tv_nsec + (int64_t)(ms * 1e6),
  };
  return card_ioctl(fd, DRM_IOCTL_SYNCOBJ_WAIT, &w) == 0 ? 0 : errno;
}

static int run(const char *back) {
  struct drm_xe_vm_create vm = {.flags = DRM_XE_VM_CREATE_FLAG_SCRATCH_PAGE};
  must(DRM_IOCTL_XE_VM_CREATE, &vm, "an address space");

  static uint8_t *at[PIECES];
  static struct drm_xe_vm_bind_op binds[PIECES];
  for (uint32_t i = 0; i < job->pieces; i++) {
    const struct piece *p = &pieces[i];
    if (!p->system && p->size % vram_page != 0)
      end(FAILED, "the card's pages have %u bytes", vram_page);
    struct drm_xe_gem_create c = {
        .size = p->size,
        .placement = p->system ? in_system : in_vram,
        .flags = p->system ? 0 : DRM_XE_GEM_CREATE_FLAG_NEEDS_VISIBLE_VRAM,
        .vm_id = vm.vm_id,
        .cpu_caching =
            p->system ? DRM_XE_GEM_CPU_CACHING_WB : DRM_XE_GEM_CPU_CACHING_WC,
    };
    must(DRM_IOCTL_XE_GEM_CREATE, &c, "memory");
    struct drm_xe_gem_mmap_offset o = {.handle = c.handle};
    must(DRM_IOCTL_XE_GEM_MMAP_OFFSET, &o, "where memory is");
    if ((at[i] = card_map(fd, p->size, o.offset)) == NULL)
      end(FAILED, "memory isn't mapped: %s", strerror(errno));
    /* (The kernel gives it all zeros.) */
    memcpy(at[i], data, p->length);
    data += p->length;
    binds[i] = (struct drm_xe_vm_bind_op){
        .obj = c.handle,
        .pat_index = (uint16_t)p->pat,
        .range = p->size,
        .addr = p->address,
        .op = DRM_XE_VM_BIND_OP_MAP,
        .flags = p->write ? 0 : DRM_XE_VM_BIND_FLAG_READONLY,
    };
  }
  __sync_synchronize();
  __builtin_ia32_sfence();

  struct drm_xe_sync bound = {.type = DRM_XE_SYNC_TYPE_SYNCOBJ,
                              .flags = DRM_XE_SYNC_FLAG_SIGNAL,
                              .handle = syncobj()};
  struct drm_xe_vm_bind b = {.vm_id = vm.vm_id,
                             .num_binds = job->pieces,
                             .num_syncs = 1,
                             .syncs = (uintptr_t)&bound};
  if (job->pieces == 1)
    b.bind = binds[0];
  else
    b.vector_of_binds = (uintptr_t)binds;
  must(DRM_IOCTL_XE_VM_BIND, &b, "binding memory");
  int e = wait_for(bound.handle, 5000);
  if (e != 0) end(FAILED, "memory wasn't bound: %s", strerror(e));

  /* The lowest priority there is: the desktop's own drawing goes first. */
  struct drm_xe_ext_set_property low = {
      .base = {.name = DRM_XE_EXEC_QUEUE_EXTENSION_SET_PROPERTY},
      .property = DRM_XE_EXEC_QUEUE_SET_PROPERTY_PRIORITY,
      .value = 0,
  };
  struct drm_xe_exec_queue_create q = {.extensions = (uintptr_t)&low,
                                       .width = 1,
                                       .num_placements = 1,
                                       .vm_id = vm.vm_id,
                                       .instances =
                                           (uintptr_t)&engines[job->engine]};
  must(DRM_IOCTL_XE_EXEC_QUEUE_CREATE, &q, "a queue");

  const char *no = card_forbidden();
  if (no != NULL) end(STOPPED, "%s: the batch wasn't run", no);
  struct drm_xe_sync done = {.type = DRM_XE_SYNC_TYPE_SYNCOBJ,
                             .flags = DRM_XE_SYNC_FLAG_SIGNAL,
                             .handle = syncobj()};
  struct drm_xe_exec x = {.exec_queue_id = q.exec_queue_id,
                          .num_syncs = 1,
                          .syncs = (uintptr_t)&done,
                          .address = job->batch,
                          .num_batch_buffer = 1};
  double start = now();
  must(DRM_IOCTL_XE_EXEC, &x, "running it");
  do {
    e = wait_for(done.handle, 20);
    took = now() - start;
    no = card_forbidden();
  } while (e == ETIME && took < job->limit && no == NULL);

  /* It's also "done" when the driver has thrown it off the card. */
  struct drm_xe_exec_queue_get_property ban = {
      .exec_queue_id = q.exec_queue_id,
      .property = DRM_XE_EXEC_QUEUE_GET_PROPERTY_BAN};
  int asked = card_ioctl(fd, DRM_IOCTL_XE_EXEC_QUEUE_GET_PROPERTY, &ban);

  /* The queue goes at once, and what it still did with it. */
  struct drm_xe_exec_queue_destroy gone = {.exec_queue_id = q.exec_queue_id};
  int left = card_ioctl(fd, DRM_IOCTL_XE_EXEC_QUEUE_DESTROY, &gone);
  if (e == ETIME) {
    int after = wait_for(done.handle, 3000);
    const char *then = after == 0 && left == 0
                           ? "it was taken off the card"
                           : "AND IT CAN'T BE TAKEN OFF THE CARD";
    if (no != NULL) end(STOPPED, "%s; %s", no, then);
    end(HUNG, "it didn't end within %u ms; %s", job->limit, then);
  }
  if (e != 0) end(FAILED, "waiting: %s", strerror(e));
  if (asked != 0 || ban.value != 0)
    end(HUNG, "the driver stopped it (%llu)", (long long)ban.value);

  int f = open(back, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  if (f < 0) end(FAILED, "%s: %s", back, strerror(errno));
  for (uint32_t i = 0; i < job->pieces; i++) {
    /* (By way of memory of ours: the card's isn't cached.) */
    uint8_t *copy = malloc(pieces[i].back + 1);
    if (copy == NULL) end(FAILED, "no memory");
    memcpy(copy, at[i], pieces[i].back);
    for (uint64_t n = 0; n < pieces[i].back;) {
      ssize_t w = write(f, copy + n, pieces[i].back - n);
      if (w <= 0) end(FAILED, "%s: %s", back, strerror(errno));
      n += (uint64_t)w;
    }
    free(copy);
  }
  if (close(f) != 0) end(FAILED, "%s: %s", back, strerror(errno));
  for (uint32_t i = 0; i < job->pieces; i++) card_unmap(at[i], pieces[i].size);
  struct drm_xe_vm_destroy v = {.vm_id = vm.vm_id};
  must(DRM_IOCTL_XE_VM_DESTROY, &v, "the address space's end");
  return DONE;
}

int main(int argc, char **argv) {
  int looks = argc == 2 && strcmp(argv[1], "--look") == 0;
  if (!looks && argc != 3) {
    fprintf(stderr, "card --look | card JOB BACK\n");
    return FAILED;
  }
  /* When the program ends, in whatever way, the driver takes off the card what
   * it had there. So it ends with whoever started it, and after card_life in
   * any case, should a call of the driver's not come back. */
  prctl(PR_SET_PDEATHSIG, SIGKILL);
  alarm(card_life);
  if (!looks) read_job(argv[1]);
  const char *why = card_forbidden();
  if (why != NULL) end(FORBIDDEN, "%s", why);
  if ((fd = card_open(&why)) < 0) end(FORBIDDEN, "%s", why);
  look();
  if (looks) {
    tell();
    return DONE;
  }
  end(run(argv[2]), "");
}
