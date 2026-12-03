// Devices: a disk (257 sectors of 512 bytes), memory's, a pseudo-terminal's master,
// sound and a serial port; and filesystems mounted, on the disk and elsewhere. (It's
// started by root.)
#include "../sys.h"
#include "../../../../ports/abi/sys/ioccom.h"

#define SECTOR 512
#define SIZE (257 * SECTOR)

static i64 open_(const char *path, int flags) { return sys(open, AT_FDCWD, path, flags, 0); }
static void try_open(const char *what, const char *path, int flags) {
  i64 fd = open_(path, flags);
  show(what, fd < 0 ? fd : 0);
  if (fd >= 0) sys(close, fd);
}
/** What's on the disk at first. */
static unsigned char first(u64 at) { return at < SECTOR ? 0 : (unsigned char)(at * 7 + (at >> 9)); }
static int matches(const unsigned char *b, u64 at, i64 n) {
  for (i64 i = 0; i < n; i++)
    if (b[i] != first(at + i)) return 0;
  return 1;
}

static unsigned char b[SIZE + 4096];

static void disk(void) {
  struct stat st;
  show("stat", sys(stat, AT_FDCWD, "/dev/sda", &st, 0));
  show("block device", (st.st_mode & S_IFMT) == S_IFBLK);
  show("mode", st.st_mode & 0777);
  show("has a number", st.st_rdev != 0);
  i64 fd = open_("/dev/sda", O_RDWR | O_TRUNC);
  show("end", sys(seek, fd, 0, SEEK_END));
  show("all of it", sys(pread, fd, b, sizeof b, 0));
  show("as it is", matches(b, 0, SIZE));
  show("part of it", sys(pread, fd, b, 1000, 70001));
  show("as it is", matches(b, 70001, 1000));
  show("after it", sys(pread, fd, b, 10, SIZE));
  show("written", sys(pwrite, fd, "hello", 5, 5001));
  show("written at the end", sys(pwrite, fd, "0123456789", 10, SIZE - 4));
  show("after it", sys(pwrite, fd, "x", 1, SIZE));
  show("longer", sys(truncate, fd, 0, SIZE + 1));
  show("shorter", sys(truncate, fd, 0, 0));
  sys(pread, fd, b, 7, 5000);
  b[7] = 0;
  show("read again", b[0] == first(5000) && b[1] == 'h' && b[5] == 'o' && b[6] == first(5006));

  unsigned int sector = 0;
  off_t size = 0;
  show("DIOCGSECTORSIZE", sys(ioctl, fd, DIOCGSECTORSIZE, &sector));
  show("a sector", sector);
  show("DIOCGMEDIASIZE", sys(ioctl, fd, DIOCGMEDIASIZE, &size));
  show("of it", size);
  show("DIOCGFLUSH", sys(ioctl, fd, DIOCGFLUSH, 0));
  show("something else", sys(ioctl, fd, _IOR('d', 200, int), &sector));
  show("to nowhere", sys(ioctl, fd, DIOCGMEDIASIZE, 8));
  show("no file", sys(ioctl, 99, DIOCGMEDIASIZE, &size));
  show("a terminal", sys(ioctl, 1, DIOCGMEDIASIZE, &size));

  // Where it's mapped.
  unsigned char *m = (unsigned char *)sys(mmap, 0, 8192, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 8192);
  show("mapped", matches(m, 8192, 8192));
  m[100] = 'M';
  show("msync", sys(msync, m, 8192, MS_SYNC));
  sys(pread, fd, b, 1, 8292);
  show("read", b[0]);
  sys(munmap, m, 8192);

  // Nobody else may write it as something else while it's open for writing.
  struct mount_args args = {"/dev/sda", 0};
  sys(mkdir, AT_FDCWD, "/tmp/disk", 0755);
  show("mount while it's written", sys(mount, "slotfs", "/tmp/disk", 0, &args));
  sys(close, fd);
  show("mount", sys(mount, "slotfs", "/tmp/disk", 0, &args));
  struct stat disk, on_it, elsewhere;
  sys(stat, AT_FDCWD, "/dev/sda", &disk, 0);
  sys(stat, AT_FDCWD, "/tmp/disk", &on_it, 0);
  sys(stat, AT_FDCWD, "/tmp", &elsewhere, 0);
  show("the disk's number", on_it.st_dev == disk.st_rdev);
  show("nobody's number", elsewhere.st_dev >> 8 == 0 && elsewhere.st_dev != disk.st_dev);
  show("mount again", sys(mount, "slotfs", "/tmp/disk", 0, &args));
  try_open("written while it's mounted", "/dev/sda", O_WRONLY);
  fd = open_("/dev/sda", O_RDONLY);
  sys(pread, fd, b, 16, 0);
  show("its first byte", b[0]);
  i64 file = sys(open, AT_FDCWD, "/tmp/disk/note", O_WRONLY | O_CREAT, 0644);
  show("a file on it", sys(write, file, "note's text", 11));
  show("unmount while it's open", sys(unmount, "/tmp/disk", 0));
  sys(close, file);
  show("unmount", sys(unmount, "/tmp/disk", 0));
  show("unmount again", sys(unmount, "/tmp/disk", 0));
  sys(pread, fd, b, SECTOR + 16, 0);
  b[4] = b[SECTOR + 11] = 0;
  put((char *)b);
  put(": ");
  put((char *)b + SECTOR);
  put("\n");
  sys(close, fd);
  fd = open_("/dev/sda", O_WRONLY);
  memset(b, 0, SECTOR);
  show("cleared", sys(write, fd, b, SECTOR));
  for (int i = 0; i < SECTOR; i++) b[i] = first(SECTOR + i);
  sys(write, fd, b, SECTOR);
  // (As it was, for who runs this after.)
  for (int i = 0; i < 4; i++) b[i] = first(SIZE - 4 + i);
  sys(pwrite, fd, b, 4, SIZE - 4);
  sys(close, fd);
  try_open("as a directory", "/dev/sda", O_RDONLY | O_DIRECTORY);
  show("run", sys(exec, AT_FDCWD, "/dev/sda", 0, 0));
}

static void memory(void) {
  i64 fd = open_("/dev/full", O_RDWR);
  show("/dev/full written", sys(write, fd, "x", 1));
  b[0] = b[1] = 1;
  show("read", sys(read, fd, b, 2));
  show("zeros", b[0] == 0 && b[1] == 0);
  sys(close, fd);
  fd = open_("/dev/zero", O_RDWR);
  b[0] = 1;
  show("/dev/zero", sys(read, fd, b, 100) == 100 && b[0] == 0 && sys(write, fd, b, 100) == 100);
  sys(close, fd);
  fd = open_("/dev/null", O_RDWR);
  show("/dev/null", sys(read, fd, b, 100) == 0 && sys(write, fd, b, 100) == 100);
  show("ioctl", sys(ioctl, fd, DIOCGFLUSH, 0));
  sys(close, fd);
  i64 master = open_("/dev/ptmx", O_RDWR | O_NOCTTY);
  show("/dev/ptmx", sys(ptsname, master, b, 100) == 0 && sys(unlockpt, master) == 0);
  i64 slave = open_((char *)b, O_RDWR | O_NOCTTY);
  show("typed", sys(write, master, "line\n", 5));
  show("read", sys(read, slave, b, 100));
  sys(close, slave);
  sys(close, master);
}

static void mounts(void) {
  struct mount_args args = {"things", "mode=750"};
  struct statvfs v;
  struct stat st;
  sys(mkdir, AT_FDCWD, "/tmp/there", 0755);
  show("tmpfs", sys(mount, "tmpfs", "/tmp/there", MNT_NOSUID | MNT_NODEV, &args));
  sys(stat, AT_FDCWD, "/tmp/there", &st, 0);
  show("its mode", st.st_mode & 0777);
  sys(statvfs, AT_FDCWD, "/tmp/there", &v);
  show("set-ID bits count", !(v.f_flag & 2));
  show("a directory in use", (sys(chdir, AT_FDCWD, "/tmp/there"), sys(unmount, "/tmp/there", 0)));
  sys(chdir, AT_FDCWD, "/");
  show("on itself", sys(unmount, "/tmp/there", 0));
  show("read-only", sys(mount, "tmpfs", "/tmp/there", MNT_RDONLY, 0));
  show("a file there", sys(open, AT_FDCWD, "/tmp/there/x", O_WRONLY | O_CREAT, 0644));
  show("unmount", sys(unmount, "/tmp/there", 0));
  show("a flag nobody knows", sys(mount, "tmpfs", "/tmp/there", 1 << 20, 0));
  show("no such type", sys(mount, "nofs", "/tmp/there", 0, 0));
  show("nowhere", sys(mount, "tmpfs", "/tmp/nowhere", 0, 0));
  show("from nowhere", sys(mount, "tmpfs", (char *)8, 0, 0));
  args.fspec = "/dev/sdb";
  show("no such disk", sys(mount, "slotfs", "/tmp/there", 0, &args));
  show("with a flag", sys(unmount, "/tmp/there", 1));
  i64 pid = fork();
  if (pid == 0) {
    sys(set_ids, 0, 1000, 1000, 1000);
    show("a user's", sys(mount, "tmpfs", "/tmp/there", 0, 0));
    show("a user's", sys(unmount, "/tmp", 0));
    try_open("a user's disk", "/dev/sda", O_RDONLY);
    try_open("a user's sound", "/dev/dsp", O_WRONLY);
    quit(0);
  }
  wait_for(pid);
}

typedef struct {
  int fragments, fragstotal, fragsize, bytes;
} audio_buf_info;
typedef struct {
  long samples;
  int fifo_samples, filler[32];
} oss_count_t;
#define OSS_GETVERSION _IOR('M', 118, int)
#define SNDCTL_DSP_HALT _IO('P', 0)
#define SNDCTL_DSP_SYNC _IO('P', 1)
#define SNDCTL_DSP_SPEED _IOWR('P', 2, int)
#define SNDCTL_DSP_SETFMT _IOWR('P', 5, int)
#define SNDCTL_DSP_CHANNELS _IOWR('P', 6, int)
#define SNDCTL_DSP_SETFRAGMENT _IOWR('P', 10, int)
#define SNDCTL_DSP_GETFMTS _IOR('P', 11, int)
#define SNDCTL_DSP_GETOSPACE _IOR('P', 12, audio_buf_info)
#define SNDCTL_DSP_SETTRIGGER _IOW('P', 16, int)
#define SNDCTL_DSP_GETODELAY _IOR('P', 23, int)
#define SNDCTL_DSP_SETPLAYVOL _IOWR('P', 24, int)
#define SNDCTL_DSP_CURRENT_OPTR _IOR('P', 36, oss_count_t)
#define SNDCTL_ENGINEINFO _IOWR('X', 12, char[1180])
_Static_assert(sizeof(audio_buf_info) == 16 && sizeof(oss_count_t) == 144, "OSS");

static i64 set(i64 fd, u64 request, int v) {
  i64 r = sys(ioctl, fd, request, &v);
  return r < 0 ? r : v;
}

static void sound(void) {
  try_open("to record", "/dev/dsp", O_RDONLY);
  i64 fd = open_("/dev/dsp", O_WRONLY);
  showx("version", set(fd, OSS_GETVERSION, 0));
  show("rate", set(fd, SNDCTL_DSP_SPEED, 0));
  show("rate", set(fd, SNDCTL_DSP_SPEED, 48000));
  show("channels", set(fd, SNDCTL_DSP_CHANNELS, 2));
  show("a format nobody knows", set(fd, SNDCTL_DSP_SETFMT, 0x400));
  show("format", set(fd, SNDCTL_DSP_SETFMT, 0x10));
  showx("formats", set(fd, SNDCTL_DSP_GETFMTS, 0));
  show("something else", set(fd, _IOWR('P', 99, int), 0));
  show("a disk's", set(fd, DIOCGSECTORSIZE, 0));
  show("read", sys(read, fd, b, 10));
  static short s[4000];
  for (int i = 0; i < 4000; i++) s[i] = (short)(i & 1 ? 3 : -1);
  for (int i = 0; i < 5; i++) sys(write, fd, (char *)s + 1600 * i, 1600);
  // (In pieces that aren't whole frames.)
  sys(write, fd, s, 3);
  sys(write, fd, (char *)s + 3, 5);
  show("sync", sys(ioctl, fd, SNDCTL_DSP_SYNC, 0));
  show("to be heard", set(fd, SNDCTL_DSP_GETODELAY, -1));
  oss_count_t at;
  show("CURRENT_OPTR", sys(ioctl, fd, SNDCTL_DSP_CURRENT_OPTR, &at));
  show("frames", at.samples);

  // Its buffer, full.
  show("fragments", set(fd, SNDCTL_DSP_SETFRAGMENT, (4 << 16) | 10));
  show("paused", sys(ioctl, fd, SNDCTL_DSP_SETTRIGGER, &(int){0}));
  audio_buf_info space;
  sys(ioctl, fd, SNDCTL_DSP_GETOSPACE, &space);
  show("free", space.bytes);
  show("pieces", space.fragments);
  sys(fcntl, fd, F_SETFL, O_WRONLY | O_NONBLOCK);
  show("written", sys(write, fd, s, 8000));
  show("written", sys(write, fd, s, 8000));
  struct pollfd p = {(int)fd, POLLOUT, 0};
  show("poll", sys(poll, &p, 1, 0, 0));
  show("to be heard", set(fd, SNDCTL_DSP_GETODELAY, -1));
  sys(ioctl, fd, SNDCTL_DSP_SETTRIGGER, &(int){2});
  show("poll", sys(poll, &p, 1, -1, 0));
  sys(fcntl, fd, F_SETFL, O_WRONLY);
  show("written, waiting", sys(write, fd, s, 8000));
  show("volume", set(fd, SNDCTL_DSP_SETPLAYVOL, 50 | 50 << 8));
  sys(close, fd);

  // Other formats, one after another; and what's halted.
  fd = open_("/dev/dsp", O_WRONLY);
  memset(b, 128 + 2, 100);
  show("U8", sys(write, fd, b, 100));
  set(fd, SNDCTL_DSP_SETFMT, 0x4000);
  float f[10];
  for (int i = 0; i < 10; i++) f[i] = 0.5f;
  show("float", sys(write, fd, f, sizeof f));
  set(fd, SNDCTL_DSP_SETFMT, 0x20);
  show("S16_BE", sys(write, fd, "\1\0\1\0", 4));
  show("halt", sys(ioctl, fd, SNDCTL_DSP_HALT, 0));
  static char info[1180];
  *(int *)info = 0;
  show("ENGINEINFO", sys(ioctl, fd, SNDCTL_ENGINEINFO, info));
  put(info + 4);
  put("\n");
  *(int *)info = 1;
  show("no such engine", sys(ioctl, fd, SNDCTL_ENGINEINFO, info));
  sys(close, fd);

  // Whoever is killed is heard no more.
  i64 pid = fork();
  if (pid == 0) {
    fd = open_("/dev/dsp", O_WRONLY);
    sys(write, fd, s, 800);
    for (;;) sys(poll, 0, 0, -1, 0);
  }
  sys(poll, 0, 0, 30000000, 0);
  sys(kill, pid, 9, 0);
  wait_for(pid);
  show("killed", waited.si_status);
}

/** A while, for what the port says to come (30 ms). */
static void pause_(void) { sys(poll, 0, 0, 30000000, 0); }

static void serial(void) {
  i64 fd = open_("/dev/ttyUSB0", O_RDWR | O_NOCTTY);
  show("a serial port", fd < 0 ? fd : 0);
  try_open("one that isn't there", "/dev/ttyUSB1", O_RDWR | O_NOCTTY);
  struct termios t;
  show("tcgetattr", sys(tcgetattr, fd, &t));
  show("speed", t.c_ospeed);
  show("HUPCL and CLOCAL", (t.c_cflag & (HUPCL | CLOCAL)) == (HUPCL | CLOCAL));
  t.c_iflag = t.c_oflag = t.c_lflag = 0;
  t.c_cflag = CS8 | CREAD | CLOCAL | HUPCL;
  t.c_cc[VMIN] = 1;
  t.c_cc[VTIME] = 0;
  t.c_ispeed = t.c_ospeed = 115200;
  show("raw, 115200", sys(tcsetattr, fd, TCSANOW, &t));
  pause_();
  int lines = 0, dtr = TIOCM_DTR;
  show("TIOCMGET", sys(ioctl, fd, TIOCMGET, &lines));
  showx("lines", lines);
  show("TIOCMBIC", sys(ioctl, fd, TIOCMBIC, &dtr));
  pause_();
  sys(ioctl, fd, TIOCMGET, &lines);
  showx("without DTR", lines);
  show("TIOCSDTR", sys(ioctl, fd, TIOCSDTR, 0));
  pause_();
  sys(ioctl, fd, TIOCMGET, &lines);
  showx("with it", lines);
  // (A loopback plug: what's written comes back.)
  show("written", sys(write, fd, "ping", 4));
  show("drained", sys(tcdrain, fd));
  memset(b, 0, 16);
  show("read", sys(read, fd, b, 16));
  put((char *)b);
  put("\n");
  // A break comes back too: with neither IGNBRK nor BRKINT, it's read as a NUL.
  show("TIOCSBRK", sys(ioctl, fd, TIOCSBRK, 0));
  show("TIOCCBRK", sys(ioctl, fd, TIOCCBRK, 0));
  b[0] = 7;
  show("read", sys(read, fd, b, 16));
  show("a NUL", b[0] == 0);
  // A speed it can't do is put back.
  t.c_ispeed = t.c_ospeed = 12000000;
  show("12 MBaud", sys(tcsetattr, fd, TCSANOW, &t));
  pause_();
  sys(tcgetattr, fd, &t);
  show("put back", t.c_ospeed);
  show("ttyname", sys(ttyname, fd, b, 100));
  put((char *)b);
  put("\n");
  // A pseudo-terminal has no modem lines, and no line for a break.
  show("a terminal's lines", sys(ioctl, 1, TIOCMGET, &lines));
  show("a terminal's break", sys(ioctl, 1, TIOCSBRK, 0));
  sys(close, fd);
}

int main(int argc, char **argv) {
  disk();
  memory();
  mounts();
  sound();
  serial();
  return 0;
}
