/* A made-up card, in place of linux.c: what the xe driver would check of a
 * call is checked here (as Linux 6.12's drivers/gpu/drm/xe/ has it, no more
 * and no less than card.c has use for), and a batch is run by the simulated
 * card, a program of its own: $XE2_STAND_IN FILE, where FILE is a job
 * (job.mjs) of all that's bound, whose bytes it changes as the batch would.
 *
 * Nothing here opens a device. $XE2_STAND_IN_OK is what CARD-OK is to the
 * real one, and $XE2_STAND_IN_FAULT is what goes wrong:
 *
 *   hang      batches never end; the driver doesn't notice
 *   deaf      nor can they be taken off the card
 *   reset     the driver stops them after 100 ms
 *   refuse    the queue is banned already
 *   memory    there's none left
 *   other     it's another card
 *   stuck     a call that never comes back, as the driver's may
 *   wrong     what comes back isn't quite right */
#define _GNU_SOURCE
#include <errno.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include <drm/drm.h>
#include <drm/xe_drm.h>

#include "card.h"

#define FD 1000
#define MANY 300
static const char *setting(const char *name) {
  const char *v = getenv(name);
  return v == NULL ? "" : v;
}
static int wrong(const char *what) {
  return strcmp(setting("XE2_STAND_IN_FAULT"), what) == 0;
}

/* (The simulated card is slow.) */
const unsigned card_life = 300;

const char *card_forbidden(void) {
  return forbidden_by(setting("XE2_STAND_IN_OK"));
}
int card_open(const char **why) {
  (void)why;
  return FD;
}

/* What the driver would refuse is said, as nobody else knows which it was. */
static int no(int e, const char *what) {
  fprintf(stderr, "the stand-in: %s\n", what);
  errno = e;
  return -1;
}
#define CHECK(x) \
  do \
    if (!(x)) return no(EINVAL, #x); \
  while (0)

static struct {
  uint64_t size;
  uint32_t vram, vm;
  uint8_t *bytes;
  int mapped;
} buffers[MANY];
static struct {
  struct drm_xe_vm_bind_op op;
} bound[MANY];
static uint32_t n_buffers = 1, n_bound = 0, vms = 0, queues = 0, syncs = 0;
static int live_vm = 0, live_queue = 0, banned = 0, copying = 0;
/* When each is signalled (ms); below 0: never was given to anything. */
static double signals[16];
static double now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static int give(struct drm_xe_device_query *q, const void *all, uint32_t size) {
  CHECK(q->extensions == 0 && q->reserved[0] == 0 && q->reserved[1] == 0);
  if (q->size == 0) {
    q->size = size;
    return 0;
  }
  CHECK(q->size == size);
  memcpy((void *)(uintptr_t)q->data, all, size);
  return 0;
}
static int query(struct drm_xe_device_query *q) {
  if (q->query == DRM_XE_DEVICE_QUERY_CONFIG) {
    uint64_t c[1 + 5] = {5, wrong("other") ? 0x56a0 : 0xe20b, 1, 0x10000, 48, 1};
    return give(q, c, sizeof c);
  }
  if (q->query == DRM_XE_DEVICE_QUERY_GT_LIST) {
    struct {
      struct drm_xe_query_gt_list l;
      struct drm_xe_gt gt[2];
    } g = {.l.num_gt = 2,
           .gt = {{.type = DRM_XE_QUERY_GT_TYPE_MAIN,
                   .reference_clock = 19200000,
                   .ip_ver_major = 20,
                   .ip_ver_minor = 1,
                   .ip_ver_rev = 4},
                  {.type = DRM_XE_QUERY_GT_TYPE_MEDIA, .gt_id = 1}}};
    return give(q, &g, sizeof g);
  }
  if (q->query == DRM_XE_DEVICE_QUERY_ENGINES) {
    struct {
      struct drm_xe_query_engines l;
      struct drm_xe_engine e[2];
    } e = {.l.num_engines = 2,
           .e = {{.instance.engine_class = DRM_XE_ENGINE_CLASS_COPY},
                 {.instance.engine_class = DRM_XE_ENGINE_CLASS_RENDER}}};
    return give(q, &e, sizeof e);
  }
  if (q->query == DRM_XE_DEVICE_QUERY_MEM_REGIONS) {
    struct {
      struct drm_xe_query_mem_regions l;
      struct drm_xe_mem_region r[2];
    } m = {.l.num_mem_regions = 2,
           .r = {{.min_page_size = 4096, .total_size = 1ull << 34},
                 {.mem_class = DRM_XE_MEM_REGION_CLASS_VRAM,
                  .instance = 1,
                  .min_page_size = 0x10000,
                  .total_size = 1ull << 33}}};
    return give(q, &m, sizeof m);
  }
  if (q->query == DRM_XE_DEVICE_QUERY_HWCONFIG) {
    /* (steps.mjs gives it: what the tests' GPU says of itself.) */
    static uint8_t table[4096];
    const char *h = setting("XE2_STAND_IN_TABLE");
    uint32_t n = 0;
    for (unsigned x; n < sizeof table && sscanf(h + n * 2, "%2x", &x) == 1;)
      table[n++] = (uint8_t)x;
    return give(q, table, n);
  }
  if (q->query == DRM_XE_DEVICE_QUERY_GT_TOPOLOGY) {
    uint8_t all[3 * 16];
    const uint32_t masks[3] = {0xf0fff, 0xf0fff, 0xff};
    const uint16_t types[3] = {DRM_XE_TOPO_DSS_GEOMETRY,
                               DRM_XE_TOPO_DSS_COMPUTE,
                               DRM_XE_TOPO_SIMD16_EU_PER_DSS};
    for (int i = 0; i < 3; i++) {
      struct drm_xe_query_topology_mask m = {.type = types[i], .num_bytes = 8};
      memset(all + i * 16, 0, 16);
      memcpy(all + i * 16, &m, sizeof m);
      memcpy(all + i * 16 + 8, &masks[i], 4);
    }
    return give(q, all, sizeof all);
  }
  return no(EINVAL, "a query it doesn't know");
}

static int create(struct drm_xe_gem_create *c) {
  if (wrong("memory") && n_buffers > 1) return no(ENOMEM, "no memory");
  CHECK(c->extensions == 0 && c->reserved[0] == 0 && c->reserved[1] == 0);
  CHECK(c->pad[0] == 0 && c->pad[1] == 0 && c->pad[2] == 0);
  CHECK(c->placement == 1 || c->placement == 2);
  int vram = c->placement == 2;
  CHECK(c->size > 0 && c->size % (vram ? 0x10000 : 4096) == 0);
  CHECK((c->flags & ~DRM_XE_GEM_CREATE_FLAG_NEEDS_VISIBLE_VRAM) == 0);
  CHECK(vram || c->flags == 0);
  CHECK(c->handle == 0);
  CHECK(c->cpu_caching == DRM_XE_GEM_CPU_CACHING_WC ||
        (c->cpu_caching == DRM_XE_GEM_CPU_CACHING_WB && !vram));
  CHECK(c->vm_id == 0 || (live_vm && c->vm_id == vms));
  CHECK(n_buffers < MANY);
  uint8_t *b = mmap(NULL, c->size, PROT_READ | PROT_WRITE,
                    MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (b == MAP_FAILED) return -1;
  buffers[n_buffers].size = c->size;
  buffers[n_buffers].vram = (uint32_t)vram;
  buffers[n_buffers].bytes = b;
  c->handle = n_buffers++;
  return 0;
}

static int signal_by(const struct drm_xe_sync *s, uint32_t n, double when) {
  CHECK(n == 1 && s != NULL && s->extensions == 0);
  CHECK(s->type == DRM_XE_SYNC_TYPE_SYNCOBJ);
  CHECK(s->flags == DRM_XE_SYNC_FLAG_SIGNAL);
  CHECK(s->reserved[0] == 0 && s->reserved[1] == 0);
  CHECK(s->handle > 0 && s->handle <= syncs);
  signals[s->handle] = when;
  return 0;
}

static int bind(struct drm_xe_vm_bind *b) {
  CHECK(b->extensions == 0 && b->pad == 0 && b->pad2 == 0);
  CHECK(b->reserved[0] == 0 && b->reserved[1] == 0);
  CHECK(live_vm && b->vm_id == vms && b->exec_queue_id == 0);
  CHECK(b->num_binds > 0 && b->num_binds < MANY);
  const struct drm_xe_vm_bind_op *ops =
      b->num_binds == 1 ? &b->bind : (const void *)(uintptr_t)b->vector_of_binds;
  for (uint32_t i = 0; i < b->num_binds; i++) {
    const struct drm_xe_vm_bind_op *o = &ops[i];
    CHECK(o->extensions == 0 && o->pad == 0 && o->pad2 == 0);
    CHECK(o->op == DRM_XE_VM_BIND_OP_MAP);
    CHECK((o->flags & ~DRM_XE_VM_BIND_FLAG_READONLY) == 0);
    CHECK(o->prefetch_mem_region_instance == 0);
    CHECK(o->obj > 0 && o->obj < n_buffers);
    uint32_t page = buffers[o->obj].vram ? 0x10000 : 4096;
    CHECK(o->range > 0 && o->range % page == 0 && o->addr % page == 0);
    CHECK(o->obj_offset % page == 0);
    CHECK(o->range <= buffers[o->obj].size);
    CHECK(o->obj_offset <= buffers[o->obj].size - o->range);
    CHECK(o->addr + o->range <= 1ull << 48);
    /* PAT 0 doesn't see the CPU's caches; 1 does. (What else there is, card.c
     * has no use for.) */
    CHECK(o->pat_index <= 1);
    CHECK(buffers[o->obj].vram || o->pat_index == 1);
    for (uint32_t k = 0; k < n_bound; k++)
      CHECK(o->addr >= bound[k].op.addr + bound[k].op.range ||
            bound[k].op.addr >= o->addr + o->range);
    bound[n_bound++].op = *o;
  }
  return signal_by((const void *)(uintptr_t)b->syncs, b->num_syncs, now() + 1);
}

static int queue(struct drm_xe_exec_queue_create *q) {
  CHECK(q->flags == 0 && q->reserved[0] == 0 && q->reserved[1] == 0);
  CHECK(q->width == 1 && q->num_placements == 1);
  CHECK(live_vm && q->vm_id == vms && !live_queue);
  const struct drm_xe_engine_class_instance *e =
      (const void *)(uintptr_t)q->instances;
  copying = e->engine_class == DRM_XE_ENGINE_CLASS_COPY;
  CHECK(copying || e->engine_class == DRM_XE_ENGINE_CLASS_RENDER);
  CHECK(e->engine_instance == 0 && e->gt_id == 0 && e->pad == 0);
  const struct drm_xe_ext_set_property *x =
      (const void *)(uintptr_t)q->extensions;
  if (x != NULL) {
    CHECK(x->base.name == DRM_XE_EXEC_QUEUE_EXTENSION_SET_PROPERTY);
    CHECK(x->base.next_extension == 0 && x->base.pad == 0 && x->pad == 0);
    CHECK(x->property == DRM_XE_EXEC_QUEUE_SET_PROPERTY_PRIORITY);
    if (x->value > 1) return no(EPERM, "that priority is root's");
  }
  live_queue = 1;
  q->exec_queue_id = ++queues;
  banned = wrong("refuse");
  return 0;
}

/* All that's bound, as a job: job.mjs has the format. */
static int batch(uint64_t address) {
  char path[] = "/tmp/xe2-stand-in-XXXXXX";
  int f = mkstemp(path);
  if (f < 0) return -1;
  uint64_t head[3] = {0x334a4558ull | 1000ull << 32,
                      n_bound | (uint64_t)copying << 32, address};
  int ok = write(f, head, sizeof head) == sizeof head;
  for (uint32_t i = 0; i < n_bound; i++) {
    const struct drm_xe_vm_bind_op *o = &bound[i].op;
    uint64_t p[6] = {o->addr, o->range, o->range, 0,
                     (uint64_t)!buffers[o->obj].vram |
                         (uint64_t)o->pat_index << 32,
                     1};
    ok &= write(f, p, sizeof p) == sizeof p;
  }
  off_t from = lseek(f, 0, SEEK_CUR);
  for (uint32_t i = 0; i < n_bound; i++) {
    const struct drm_xe_vm_bind_op *o = &bound[i].op;
    ok &= write(f, buffers[o->obj].bytes + o->obj_offset, o->range) ==
          (ssize_t)o->range;
  }
  char line[4200];
  snprintf(line, sizeof line, "%s '%s'", setting("XE2_STAND_IN"), path);
  ok = ok && system(line) == 0;
  lseek(f, from, SEEK_SET);
  for (uint32_t i = 0; ok && i < n_bound; i++) {
    const struct drm_xe_vm_bind_op *o = &bound[i].op;
    ok &= read(f, buffers[o->obj].bytes + o->obj_offset, o->range) ==
          (ssize_t)o->range;
  }
  close(f);
  unlink(path);
  if (!ok) return no(EIO, "the simulated card has failed");
  if (wrong("wrong"))
    for (uint32_t i = 0; i < n_bound; i++)
      if (buffers[bound[i].op.obj].vram)
        for (uint64_t k = 0; k < bound[i].op.range; k += 4)
          buffers[bound[i].op.obj].bytes[k] ^= 0x40;
  return 0;
}

static int run(struct drm_xe_exec *x) {
  CHECK(x->extensions == 0 && x->reserved[0] == 0 && x->reserved[1] == 0);
  CHECK(x->pad[0] == 0 && x->pad[1] == 0 && x->pad[2] == 0);
  CHECK(live_queue && x->exec_queue_id == queues);
  CHECK(x->num_batch_buffer == 1 && x->address % 8 == 0);
  if (banned) return no(ECANCELED, "the queue is banned");
  if (wrong("stuck")) {
    alarm(1);
    for (;;) pause();
  }
  double when = now();
  if (wrong("hang") || wrong("deaf"))
    when = 1e300;
  else if (wrong("reset")) {
    when += 100;
    banned = 1;
  } else if (batch(x->address) != 0)
    return -1;
  return signal_by((const void *)(uintptr_t)x->syncs, x->num_syncs, when);
}

static int wait_on(struct drm_syncobj_wait *w) {
  CHECK(w->count_handles == 1 && w->flags == 0 && w->pad == 0);
  uint32_t h = *(const uint32_t *)(uintptr_t)w->handles;
  CHECK(h > 0 && h <= syncs && signals[h] >= 0);
  double limit = (double)w->timeout_nsec / 1e6;
  double until = signals[h] < limit ? signals[h] : limit;
  double ms = until - now();
  if (ms > 0) usleep((useconds_t)(ms * 1000));
  if (signals[h] <= limit) return 0;
  errno = ETIME;
  return -1;
}

int card_ioctl(int fd, unsigned long request, void *arg) {
  CHECK(fd == FD);
  switch (request) {
    case DRM_IOCTL_VERSION: {
      struct drm_version *v = arg;
      if (v->name_len >= 2) memcpy(v->name, "xe", 2);
      return 0;
    }
    case DRM_IOCTL_XE_DEVICE_QUERY:
      return query(arg);
    case DRM_IOCTL_XE_VM_CREATE: {
      struct drm_xe_vm_create *c = arg;
      CHECK(c->extensions == 0 && c->reserved[0] == 0 && c->reserved[1] == 0);
      CHECK(c->flags == DRM_XE_VM_CREATE_FLAG_SCRATCH_PAGE && !live_vm);
      live_vm = 1;
      c->vm_id = ++vms;
      return 0;
    }
    case DRM_IOCTL_XE_VM_DESTROY: {
      struct drm_xe_vm_destroy *d = arg;
      CHECK(live_vm && d->vm_id == vms && !live_queue && d->pad == 0);
      live_vm = 0;
      return 0;
    }
    case DRM_IOCTL_XE_GEM_CREATE:
      return create(arg);
    case DRM_IOCTL_XE_GEM_MMAP_OFFSET: {
      struct drm_xe_gem_mmap_offset *o = arg;
      CHECK(o->extensions == 0 && o->flags == 0);
      CHECK(o->handle > 0 && o->handle < n_buffers);
      o->offset = (uint64_t)o->handle << 32;
      return 0;
    }
    case DRM_IOCTL_XE_VM_BIND:
      return bind(arg);
    case DRM_IOCTL_XE_EXEC_QUEUE_CREATE:
      return queue(arg);
    case DRM_IOCTL_XE_EXEC_QUEUE_DESTROY: {
      struct drm_xe_exec_queue_destroy *d = arg;
      CHECK(live_queue && d->exec_queue_id == queues && d->pad == 0);
      live_queue = 0;
      /* What it had to do is over by that. */
      if (!wrong("deaf"))
        for (uint32_t i = 1; i <= syncs; i++)
          if (signals[i] > now()) signals[i] = now() + 50;
      return 0;
    }
    case DRM_IOCTL_XE_EXEC_QUEUE_GET_PROPERTY: {
      struct drm_xe_exec_queue_get_property *p = arg;
      CHECK(p->extensions == 0 && p->reserved[0] == 0 && p->reserved[1] == 0);
      CHECK(live_queue && p->exec_queue_id == queues);
      CHECK(p->property == DRM_XE_EXEC_QUEUE_GET_PROPERTY_BAN);
      p->value = (uint64_t)banned;
      return 0;
    }
    case DRM_IOCTL_XE_EXEC:
      return run(arg);
    case DRM_IOCTL_SYNCOBJ_CREATE: {
      struct drm_syncobj_create *c = arg;
      CHECK(c->flags == 0 && syncs + 1 < 16);
      signals[c->handle = ++syncs] = -1;
      return 0;
    }
    case DRM_IOCTL_SYNCOBJ_WAIT:
      return wait_on(arg);
  }
  return no(ENOTTY, "a call it doesn't know");
}

void *card_map(int fd, size_t size, uint64_t offset) {
  uint32_t h = (uint32_t)(offset >> 32);
  if (fd != FD || h == 0 || h >= n_buffers || size != buffers[h].size ||
      (offset & 0xffffffff) != 0) {
    no(EINVAL, "a map of what isn't there");
    return NULL;
  }
  buffers[h].mapped++;
  return buffers[h].bytes;
}
void card_unmap(void *at, size_t size) {
  (void)at;
  (void)size;
}
