// A Wayland client (kernel/src/wayland), to whom the desktop is main.ts.
#include "../sys.h"

typedef uint32_t u32;

static int fd;
static u32 out[256];
static int outfd = -1;
static u32 last_id = 1;
static u32 new_id(void) { return ++last_id; }

/** Sends a request: its arguments are words. */
static void request(u32 object, u32 opcode, int n, const u32 *args) {
  out[0] = object;
  out[1] = ((8 + 4 * n) << 16) | opcode;
  for (int i = 0; i < n; i++) out[2 + i] = args[i];
  struct iovec v = {out, 8 + 4 * n};
  struct msghdr m;
  memset(&m, 0, sizeof m);
  m.msg_iov = &v;
  m.msg_iovlen = 1;
  struct {
    struct cmsghdr h;
    int pad, fd;
  } __attribute__((aligned(8))) c;
  if (outfd >= 0) {
    c.h.cmsg_len = 20;
    c.h.cmsg_level = SOL_SOCKET;
    c.h.cmsg_type = SCM_RIGHTS;
    c.fd = outfd;
    m.msg_control = &c;
    m.msg_controllen = sizeof c;
    outfd = -1;
  }
  sys(sendmsg, fd, &m, 0);
}
#define REQUEST(object, opcode, ...) \
  do { \
    u32 a_[] = {__VA_ARGS__}; \
    request(object, opcode, sizeof a_ / 4, a_); \
  } while (0)
#define REQUEST0(object, opcode) request(object, opcode, 0, 0)
/** Puts a string's words at `w`; how many. */
static int words(u32 *w, const char *s) {
  int n = length(s) + 1;
  w[0] = n;
  for (int i = 0; i < (n + 3) / 4; i++) w[1 + i] = 0;
  memcpy(w + 1, s, n);
  return 1 + (n + 3) / 4;
}

// What there is.
static u32 registry, compositor, subcompositor, shm, seat, wm_base, decorations, viewporter, colors;
static u32 bind(u32 name, const char *interface, u32 version) {
  u32 a[32];
  a[0] = name;
  int n = 1 + words(a + 1, interface);
  u32 id = new_id();
  a[n++] = version;
  a[n++] = id;
  request(registry, 0, n, a);
  return id;
}

// Objects, by what they're called when they say something.
static struct {
  u32 id;
  const char *name;
} names[64];
static int named;
static u32 called(u32 id, const char *name) {
  names[named].id = id;
  names[named++].name = name;
  return id;
}
static const char *name_of(u32 id) {
  for (int i = 0; i < named; i++)
    if (names[i].id == id) return names[i].name;
  return "?";
}

static u32 pending[4096];
static int have;
static u32 sync_id;
static int done, framed;
static u32 got_fd_size;
static int received = -1;

static int equal(const char *a, const char *b) {
  while (*a && *a == *b) a++, b++;
  return *a == *b;
}

/** Acts on one event. */
static void event(u32 id, u32 op, u32 *a, int n) {
  if (id == 1 && op == 0) {
    put("error on ");
    put(name_of(a[0]));
    show(", code", a[1]);
    put("  ");
    put((char *)(a + 3));
    put("\n");
    return;
  }
  if (id == 1) return;  // delete_id
  if (id == sync_id) {
    done = 1;
    return;
  }
  if (id == registry) {
    const char *s = (char *)(a + 2);
    u32 version = a[2 + (a[1] + 3) / 4];
    if (equal(s, "wl_compositor")) compositor = called(bind(a[0], s, 5), "compositor");
    if (equal(s, "wl_subcompositor")) subcompositor = called(bind(a[0], s, 1), "subcompositor");
    if (equal(s, "wl_shm")) shm = called(bind(a[0], s, 1), "shm");
    if (equal(s, "wl_seat")) seat = called(bind(a[0], s, 5), "seat");
    if (equal(s, "xdg_wm_base")) wm_base = called(bind(a[0], s, 3), "wm_base");
    if (equal(s, "zxdg_decoration_manager_v1")) decorations = called(bind(a[0], s, 1), "decorations");
    if (equal(s, "wp_viewporter")) viewporter = called(bind(a[0], s, 1), "viewporter");
    if (equal(s, "wp_single_pixel_buffer_manager_v1")) colors = called(bind(a[0], s, 1), "colors");
    (void)version;
    return;
  }
  const char *who = name_of(id);
  put(who);
  put(" event ");
  dec(op);
  // Serials and times are whatever they are.
  if (equal(who, "xdg_surface") || equal(who, "popup's xdg_surface")) {
    REQUEST(id, 4, a[0]);
    n = 0;
  }
  if (equal(who, "keyboard") && op == 0) {
    put(" keymap");
    got_fd_size = a[1];
    n = 0;
  }
  int skip[2] = {-1, -1};
  if (equal(who, "pointer")) {
    if (op == 0 || op == 1) skip[0] = 0;
    if (op == 2 || op == 4) skip[0] = 0;
    if (op == 3) skip[0] = 0, skip[1] = 1;
  }
  if (equal(who, "keyboard")) {
    if (op == 1 || op == 2 || op == 4) skip[0] = 0;
    if (op == 3) skip[0] = 0, skip[1] = 1;
  }
  if (equal(who, "frame")) skip[0] = 0, framed = 1;
  for (int i = 0; i < n; i++) {
    if (i == skip[0] || i == skip[1]) continue;
    put(" ");
    dec((int)a[i]);
  }
  put("\n");
}

/** Reads events, and acts on those that are whole. */
static void read_events(void) {
  char control[64];
  struct iovec v = {(char *)pending + have, sizeof pending - have};
  struct msghdr m;
  memset(&m, 0, sizeof m);
  m.msg_iov = &v;
  m.msg_iovlen = 1;
  m.msg_control = control;
  m.msg_controllen = sizeof control;
  i64 n = sys(recvmsg, fd, &m, 0);
  if (n <= 0) {
    show("the server hung up", n);
    quit(0);
  }
  if (m.msg_controllen >= 20) received = *(int *)(control + 16);
  have += n;
  int at = 0;
  while (have - at >= 8) {
    u32 *w = pending + at / 4;
    int size = w[1] >> 16;
    if (have - at < size) break;
    event(w[0], w[1] & 0xffff, w + 2, (size - 8) / 4);
    at += size;
  }
  for (int i = at; i < have; i++) ((char *)pending)[i - at] = ((char *)pending)[i];
  have -= at;
}
/** Everything sent so far was acted on. */
static void roundtrip(void) {
  sync_id = new_id();
  REQUEST(1, 0, sync_id);
  done = 0;
  while (!done) read_events();
}
/** Waits for events for some time (the desktop answers). */
static void listen(int ms) {
  struct pollfd p = {fd, POLLIN, 0};
  while (sys(poll, &p, 1, ms * 1000000L, 0) > 0) read_events();
}

static u32 *pixels;
static u32 pool;
static u32 buffer(int offset, int w, int h, u32 format) {
  u32 id = new_id();
  REQUEST(pool, 0, id, offset, w, h, w * 4, format);
  return id;
}

int main(int argc, char **argv) {
  fd = sys(socket, AF_UNIX, SOCK_STREAM, 0);
  struct {
    unsigned short family;
    char path[32];
  } addr = {AF_UNIX, "/run/user/0/wayland-0"};
  show("connect", sys(connect, fd, &addr, 2 + length(addr.path) + 1));
  registry = new_id();
  REQUEST(1, 1, registry);
  roundtrip();
  roundtrip();

  // A window.
  u32 surface = called(new_id(), "surface");
  REQUEST(compositor, 0, surface);
  u32 xdg = called(new_id(), "xdg_surface");
  REQUEST(wm_base, 2, xdg, surface);
  u32 toplevel = called(new_id(), "toplevel");
  REQUEST(xdg, 1, toplevel);
  u32 w[16];
  int n = words(w, "A window");
  request(toplevel, 2, n, w);
  u32 deco = called(new_id(), "decoration");
  REQUEST(decorations, 1, deco, toplevel);
  REQUEST0(surface, 6);
  roundtrip();

  int file = sys(shm_open, "/pixels", O_RDWR | O_CREAT | O_EXCL, 0600);
  sys(shm_unlink, "/pixels");
  sys(truncate, file, 0, 1 << 20);
  pixels = (u32 *)sys(mmap, 0, 1 << 20, PROT_READ | PROT_WRITE, MAP_SHARED, file, 0);
  pool = called(new_id(), "pool");
  outfd = file;
  REQUEST(shm, 0, pool, 1 << 20);
  u32 red = called(buffer(0, 64, 48, 0), "red");
  for (int i = 0; i < 64 * 48; i++) pixels[i] = 0xffff0000;
  u32 frame = called(new_id(), "frame");
  REQUEST(surface, 1, red, 0, 0);
  REQUEST(surface, 2, 0, 0, 64, 48);
  REQUEST(surface, 3, frame);
  REQUEST0(surface, 6);
  while (!framed) read_events();
  u32 pointer = called(new_id(), "pointer"), keyboard = called(new_id(), "keyboard");
  REQUEST(seat, 0, pointer);
  REQUEST(seat, 1, keyboard);
  listen(300);
  char *map = (char *)sys(mmap, 0, got_fd_size, PROT_READ, MAP_PRIVATE, received, 0);
  if ((i64)map > 0 && equal(map + got_fd_size - 1, "")) {
    map[0] == 'x' ? put("a keymap\n") : put("no keymap\n");
  }

  // Part of it is another color; a subsurface is over it, half transparent, and one color is stretched over a corner.
  for (int y = 0; y < 8; y++)
    for (int x = 0; x < 8; x++) pixels[y * 64 + x] = 0xff00ff00;
  REQUEST(surface, 1, red, 0, 0);
  REQUEST(surface, 2, 0, 0, 8, 8);
  u32 child = called(new_id(), "child");
  REQUEST(compositor, 0, child);
  u32 sub = called(new_id(), "subsurface");
  REQUEST(subcompositor, 1, sub, child, surface);
  REQUEST(sub, 1, 16, 8);
  u32 half = called(buffer(65536, 4, 4, 0), "half");
  for (int i = 0; i < 16; i++) pixels[16384 + i] = 0x80000080;
  REQUEST(child, 1, half, 0, 0);
  REQUEST0(child, 6);
  u32 corner = called(new_id(), "corner");
  REQUEST(compositor, 0, corner);
  u32 sub2 = called(new_id(), "subsurface 2");
  REQUEST(subcompositor, 1, sub2, corner, surface);
  REQUEST(sub2, 1, 56, 40);
  u32 one = called(new_id(), "one");
  REQUEST(colors, 1, one, 0, 0, 0xffffffff, 0xffffffff);
  u32 viewport = new_id();
  REQUEST(viewporter, 1, viewport, corner);
  REQUEST(viewport, 2, 8, 8);
  REQUEST(corner, 1, one, 0, 0);
  REQUEST0(corner, 6);
  REQUEST0(surface, 6);
  listen(300);

  // As big as the desktop wants it now.
  u32 big = called(buffer(131072, 80, 60, 1), "big");
  for (int i = 0; i < 80 * 60; i++) pixels[32768 + i] = 0x00112233;
  REQUEST(surface, 1, big, 0, 0);
  REQUEST(surface, 2, 0, 0, 80, 60);
  REQUEST0(surface, 6);
  listen(300);

  // A popup.
  u32 positioner = new_id();
  REQUEST(wm_base, 1, positioner);
  REQUEST(positioner, 1, 20, 10);
  REQUEST(positioner, 2, 5, 6, 10, 4);
  REQUEST(positioner, 3, 6);  // anchor: bottom left
  REQUEST(positioner, 4, 8);  // gravity: bottom right
  u32 popup_surface = called(new_id(), "popup surface");
  REQUEST(compositor, 0, popup_surface);
  u32 popup_xdg = called(new_id(), "popup's xdg_surface");
  REQUEST(wm_base, 2, popup_xdg, popup_surface);
  u32 popup = called(new_id(), "popup");
  REQUEST(popup_xdg, 2, popup, xdg, positioner);
  REQUEST(popup, 1, seat, 0);
  REQUEST0(popup_surface, 6);
  roundtrip();
  u32 blue = called(buffer(262144, 20, 10, 0), "blue");
  for (int i = 0; i < 200; i++) pixels[65536 + i] = 0xff0000ff;
  REQUEST(popup_surface, 1, blue, 0, 0);
  REQUEST(popup_surface, 2, 0, 0, 20, 10);
  REQUEST0(popup_surface, 6);
  listen(300);
  REQUEST0(popup, 0);
  REQUEST0(popup_xdg, 0);
  REQUEST0(popup_surface, 0);

  // The window goes; then a mistake.
  REQUEST(surface, 1, 0, 0, 0);
  REQUEST0(surface, 6);
  listen(100);
  REQUEST(pool, 0, new_id(), 0, 64, 48, 4, 0);
  listen(1000);
  return 0;
}
