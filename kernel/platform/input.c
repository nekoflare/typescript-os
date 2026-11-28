// Keyboard and mouse: the PS/2 controller (i8042), polled (there is no IDT
// yet), and QEMU's VMware-compatible absolute pointer (vmmouse) when the VM
// has one, so the pointer follows the host's without grabbing it.
//
// Bytes are decoded into events as they are read: keys by KeyboardEvent.code
// name (scancode set 1, which the controller translates to), the pointer by
// screen position and buttons. inputPoll() hands them to JS one at a time;
// inputWait() spins until there is input or a deadline passes.
#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/object.h"
#include "fb.h"
#include "io.h"
#include "machine.h"

#define PS2_DATA 0x60
#define PS2_STATUS 0x64  // read
#define PS2_COMMAND 0x64 // write
#define STATUS_OUTPUT 0x01
#define STATUS_INPUT 0x02
#define STATUS_AUX 0x20

// ---------------------------------------------------------------- events

enum { EV_POINTER = 1, EV_KEY = 2 };
typedef struct {
  uint8_t type;
  uint8_t down;     // keys
  uint8_t buttons;  // pointer: bit 0 left, 1 right, 2 middle
  int8_t wheel;     // pointer: + is towards the user (scroll down)
  int16_t x, y;     // pointer
  const char *code; // keys
} event;

#define QUEUE 256
static event queue[QUEUE];
static unsigned head, tail;  // tail - head events queued

static void push(event e) {
  if (tail - head == QUEUE) head++;  // full: drop the oldest
  queue[tail++ % QUEUE] = e;
}

static int pointer_x, pointer_y, screen_w = 1, screen_h = 1;
static uint8_t pointer_buttons;

static void pointer_event(int x, int y, uint8_t buttons, int wheel) {
  if (x < 0) x = 0;
  if (y < 0) y = 0;
  if (x >= screen_w) x = screen_w - 1;
  if (y >= screen_h) y = screen_h - 1;
  if (x == pointer_x && y == pointer_y && buttons == pointer_buttons && !wheel) return;
  pointer_x = x, pointer_y = y, pointer_buttons = buttons;
  // Consecutive moves with the same buttons merge: only the latest matters.
  if (tail != head && !wheel) {
    event *last = &queue[(tail - 1) % QUEUE];
    if (last->type == EV_POINTER && last->buttons == buttons && !last->wheel) {
      last->x = (int16_t)x, last->y = (int16_t)y;
      return;
    }
  }
  push((event){.type = EV_POINTER, .buttons = buttons, .wheel = (int8_t)wheel, .x = (int16_t)x, .y = (int16_t)y});
}

// ---------------------------------------------------------------- keyboard

// Scancode set 1 to KeyboardEvent.code; E0-prefixed codes separately.
static const char *const keys[0x59] = {
    [0x01] = "Escape",      [0x02] = "Digit1",      [0x03] = "Digit2",       [0x04] = "Digit3",
    [0x05] = "Digit4",      [0x06] = "Digit5",      [0x07] = "Digit6",       [0x08] = "Digit7",
    [0x09] = "Digit8",      [0x0A] = "Digit9",      [0x0B] = "Digit0",       [0x0C] = "Minus",
    [0x0D] = "Equal",       [0x0E] = "Backspace",   [0x0F] = "Tab",          [0x10] = "KeyQ",
    [0x11] = "KeyW",        [0x12] = "KeyE",        [0x13] = "KeyR",         [0x14] = "KeyT",
    [0x15] = "KeyY",        [0x16] = "KeyU",        [0x17] = "KeyI",         [0x18] = "KeyO",
    [0x19] = "KeyP",        [0x1A] = "BracketLeft", [0x1B] = "BracketRight", [0x1C] = "Enter",
    [0x1D] = "ControlLeft", [0x1E] = "KeyA",        [0x1F] = "KeyS",         [0x20] = "KeyD",
    [0x21] = "KeyF",        [0x22] = "KeyG",        [0x23] = "KeyH",         [0x24] = "KeyJ",
    [0x25] = "KeyK",        [0x26] = "KeyL",        [0x27] = "Semicolon",    [0x28] = "Quote",
    [0x29] = "Backquote",   [0x2A] = "ShiftLeft",   [0x2B] = "Backslash",    [0x2C] = "KeyZ",
    [0x2D] = "KeyX",        [0x2E] = "KeyC",        [0x2F] = "KeyV",         [0x30] = "KeyB",
    [0x31] = "KeyN",        [0x32] = "KeyM",        [0x33] = "Comma",        [0x34] = "Period",
    [0x35] = "Slash",       [0x36] = "ShiftRight",  [0x37] = "NumpadMultiply", [0x38] = "AltLeft",
    [0x39] = "Space",       [0x3A] = "CapsLock",    [0x3B] = "F1",           [0x3C] = "F2",
    [0x3D] = "F3",          [0x3E] = "F4",          [0x3F] = "F5",           [0x40] = "F6",
    [0x41] = "F7",          [0x42] = "F8",          [0x43] = "F9",           [0x44] = "F10",
    [0x45] = "NumLock",     [0x46] = "ScrollLock",  [0x47] = "Numpad7",      [0x48] = "Numpad8",
    [0x49] = "Numpad9",     [0x4A] = "NumpadSubtract", [0x4B] = "Numpad4",   [0x4C] = "Numpad5",
    [0x4D] = "Numpad6",     [0x4E] = "NumpadAdd",   [0x4F] = "Numpad1",      [0x50] = "Numpad2",
    [0x51] = "Numpad3",     [0x52] = "Numpad0",     [0x53] = "NumpadDecimal", [0x56] = "IntlBackslash",
    [0x57] = "F11",         [0x58] = "F12",
};
static const char *const e0_keys[0x5E] = {
    [0x1C] = "NumpadEnter", [0x1D] = "ControlRight", [0x35] = "NumpadDivide", [0x38] = "AltRight",
    [0x47] = "Home",        [0x48] = "ArrowUp",      [0x49] = "PageUp",       [0x4B] = "ArrowLeft",
    [0x4D] = "ArrowRight",  [0x4F] = "End",          [0x50] = "ArrowDown",    [0x51] = "PageDown",
    [0x52] = "Insert",      [0x53] = "Delete",       [0x5B] = "MetaLeft",     [0x5C] = "MetaRight",
    [0x5D] = "ContextMenu",
};

static int kbd_prefix;  // 0, 0xE0, or 0xE1 (Pause: its bytes are skipped)
static int kbd_skip;

static void keyboard_byte(uint8_t b) {
  if (kbd_skip) {
    kbd_skip--;
    return;
  }
  if (b == 0xE0) {
    kbd_prefix = 0xE0;
    return;
  }
  if (b == 0xE1) {
    kbd_skip = 5;  // Pause: E1 1D 45 E1 9D C5
    return;
  }
  int e0 = kbd_prefix == 0xE0;
  kbd_prefix = 0;
  uint8_t sc = b & 0x7F;
  // E0 2A / E0 AA (and E0 36 / E0 B6) are fake shifts around some keys.
  if (e0 && (sc == 0x2A || sc == 0x36)) return;
  const char *code = e0 ? (sc < sizeof e0_keys / sizeof *e0_keys ? e0_keys[sc] : 0)
                        : (sc < sizeof keys / sizeof *keys ? keys[sc] : 0);
  if (code) push((event){.type = EV_KEY, .down = !(b & 0x80), .code = code});
}

// ---------------------------------------------------------------- PS/2 mouse

static uint8_t packet[4];
static int packet_len, packet_size = 3;  // 4 with a scroll wheel
static int vmmouse;

// With vmmouse on, QEMU still sends PS/2 packets: empty ones to say vmmouse
// has data, and relative motion from frontends that only have that (the
// monitor's mouse_move). Their motion counts; their buttons don't.
static void mouse_byte(uint8_t b) {
  if (packet_len == 0 && !(b & 0x08)) return;  // not the first byte of a packet: resync
  packet[packet_len++] = b;
  if (packet_len < packet_size) return;
  packet_len = 0;
  if (packet[0] & 0xC0) return;  // overflow: drop
  int dx = packet[1] - ((packet[0] << 4) & 0x100);
  int dy = packet[2] - ((packet[0] << 3) & 0x100);
  int wheel = packet_size == 4 ? (int8_t)(packet[3] << 4) >> 4 : 0;
  if (vmmouse) {
    if (dx || dy) pointer_event(pointer_x + dx, pointer_y - dy, pointer_buttons, 0);
    return;
  }
  pointer_event(pointer_x + dx, pointer_y - dy, packet[0] & 7, wheel);
}

// ---------------------------------------------------------------- vmmouse

#define VMPORT_MAGIC 0x564D5868
#define VMPORT 0x5658
enum { VM_GETVERSION = 10, VM_DATA = 39, VM_STATUS = 40, VM_COMMAND = 41 };
#define VMMOUSE_ENABLE 0x45414552
#define VMMOUSE_REQUEST_ABSOLUTE 0x53424152
#define VMMOUSE_VERSION_ID 0x3442554a

static void vmport(uint32_t cmd, uint32_t arg, uint32_t r[4]) {
  __asm__ volatile("inl %%dx, %%eax"
                   : "=a"(r[0]), "=b"(r[1]), "=c"(r[2]), "=d"(r[3])
                   : "a"(VMPORT_MAGIC), "b"(arg), "c"(cmd), "d"(VMPORT));
}

static void vmmouse_init(void) {
  uint32_t r[4];
  vmport(VM_GETVERSION, 0, r);
  if (r[1] != VMPORT_MAGIC) return;
  vmport(VM_COMMAND, VMMOUSE_ENABLE, r);
  vmport(VM_STATUS, 0, r);
  if ((r[0] & 0xFFFF) == 0) return;
  vmport(VM_DATA, 1, r);
  if (r[0] != VMMOUSE_VERSION_ID) return;
  vmport(VM_COMMAND, VMMOUSE_REQUEST_ABSOLUTE, r);
  vmmouse = 1;
}

static void vmmouse_poll(void) {
  uint32_t r[4];
  for (;;) {
    vmport(VM_STATUS, 0, r);
    if ((r[0] & 0xFFFF0000) == 0xFFFF0000) {  // error: start again
      vmmouse = 0;
      vmmouse_init();
      return;
    }
    if ((r[0] & 0xFFFF) < 4) return;
    vmport(VM_DATA, 4, r);
    uint8_t buttons = (r[0] & 0x20 ? 1 : 0) | (r[0] & 0x10 ? 2 : 0) | (r[0] & 0x08 ? 4 : 0);
    int x = (int)((uint64_t)(r[1] & 0xFFFF) * (uint64_t)screen_w / 0x10000);
    int y = (int)((uint64_t)(r[2] & 0xFFFF) * (uint64_t)screen_h / 0x10000);
    pointer_event(x, y, buttons, (int8_t)r[3]);
  }
}

// ---------------------------------------------------------------- the controller

// Reads whatever the controller has, decoding it.
static void pump(void) {
  int aux = 0;
  for (int n = 0; n < 64; n++) {
    uint8_t s = inb(PS2_STATUS);
    if (!(s & STATUS_OUTPUT)) break;
    uint8_t b = inb(PS2_DATA);
    if (!(s & STATUS_AUX)) keyboard_byte(b);
    else {
      aux = 1;
      mouse_byte(b);
    }
  }
  if (vmmouse && aux) vmmouse_poll();
}

static int wait_input_clear(void) {
  for (int i = 0; i < 100000; i++)
    if (!(inb(PS2_STATUS) & STATUS_INPUT)) return 1;
  return 0;
}

static int read_data(uint8_t *out) {
  double until = jsos_time_ms() + 50;
  while (jsos_time_ms() < until)
    if (inb(PS2_STATUS) & STATUS_OUTPUT) {
      *out = inb(PS2_DATA);
      return 1;
    }
  return 0;
}

static void command(uint8_t c) {
  wait_input_clear();
  outb(PS2_COMMAND, c);
}

static void write_data(uint8_t b) {
  wait_input_clear();
  outb(PS2_DATA, b);
}

// A byte to the mouse; returns its answer (0xFA when acknowledged).
static uint8_t mouse_command(uint8_t b) {
  command(0xD4);
  write_data(b);
  uint8_t r = 0;
  read_data(&r);
  return r;
}

void jsos_input_init(void) {
  jsos_fb_size(&screen_w, &screen_h);
  if (screen_w < 1) screen_w = 1;
  if (screen_h < 1) screen_h = 1;
  pointer_x = screen_w / 2, pointer_y = screen_h / 2;

  command(0xAD);  // keyboard port off
  command(0xA7);  // mouse port off
  uint8_t junk;
  while (inb(PS2_STATUS) & STATUS_OUTPUT) junk = inb(PS2_DATA);
  (void)junk;
  command(0x20);  // read the configuration byte
  uint8_t cfg = 0;
  if (!read_data(&cfg)) return;  // no controller
  // Interrupts off (we poll), both clocks on, scancode translation on.
  cfg = (uint8_t)((cfg & ~0x33) | 0x40);
  command(0x60);
  write_data(cfg);
  command(0xAE);  // keyboard port on
  command(0xA8);  // mouse port on

  mouse_command(0xF6);  // defaults
  // The IntelliMouse knock: sample rates 200, 100, 80 turn on the wheel.
  uint8_t id = 0;
  if (mouse_command(0xF3) == 0xFA && mouse_command(200) == 0xFA && mouse_command(0xF3) == 0xFA &&
      mouse_command(100) == 0xFA && mouse_command(0xF3) == 0xFA && mouse_command(80) == 0xFA &&
      mouse_command(0xF2) == 0xFA && read_data(&id) && id == 3)
    packet_size = 4;
  mouse_command(0xF4);  // reporting on
  vmmouse_init();
  head = tail = 0;
}

// ---------------------------------------------------------------- intrinsics

JSOS_STATIC_STRING(s_type, "type");
JSOS_STATIC_STRING(s_pointer, "pointer");
JSOS_STATIC_STRING(s_key, "key");
JSOS_STATIC_STRING(s_x, "x");
JSOS_STATIC_STRING(s_y, "y");
JSOS_STATIC_STRING(s_buttons, "buttons");
JSOS_STATIC_STRING(s_wheel, "wheel");
JSOS_STATIC_STRING(s_code, "code");
JSOS_STATIC_STRING(s_down, "down");

// inputPoll(): the next event, or undefined:
//   {type: "pointer", x, y, buttons, wheel}   buttons: 1 left, 2 right, 4 middle
//   {type: "key", code, down}                 code as KeyboardEvent.code
jsval jsos_intrinsic_inputPoll(void) {
  pump();
  if (head == tail) return JS_UNDEFINED;
  event e = queue[head++ % QUEUE];
  jsval o = jsos_object_new();
  if (e.type == EV_POINTER) {
    jsos_define(o, JSOS_STR(s_type), JSOS_STR(s_pointer), JSOS_ATTR_DEFAULT);
    jsos_define(o, JSOS_STR(s_x), js_from_double(e.x), JSOS_ATTR_DEFAULT);
    jsos_define(o, JSOS_STR(s_y), js_from_double(e.y), JSOS_ATTR_DEFAULT);
    jsos_define(o, JSOS_STR(s_buttons), js_from_double(e.buttons), JSOS_ATTR_DEFAULT);
    jsos_define(o, JSOS_STR(s_wheel), js_from_double(e.wheel), JSOS_ATTR_DEFAULT);
  } else {
    size_t n = 0;
    while (e.code[n]) n++;
    jsos_define(o, JSOS_STR(s_type), JSOS_STR(s_key), JSOS_ATTR_DEFAULT);
    jsos_define(o, JSOS_STR(s_code), jsos_string_latin1((const uint8_t *)e.code, (uint32_t)n), JSOS_ATTR_DEFAULT);
    jsos_define(o, JSOS_STR(s_down), js_bool(e.down), JSOS_ATTR_DEFAULT);
  }
  return o;
}

// inputWait(until): returns once there is input, or at `until` (timeNow()
// milliseconds; Infinity to wait for input only).
jsval jsos_intrinsic_inputWait(jsval vuntil) {
  double until = js_to_number(vuntil);
  for (;;) {
    pump();
    if (head != tail || jsos_time_ms() >= until) return JS_UNDEFINED;
    for (int i = 0; i < 64; i++) cpu_relax();
  }
}
