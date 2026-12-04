// What uACPI makes of a machine's tables, for scripts/real-tables.mjs to
// compare acpi.js's with: the namespace, once loaded and initialised, and
// what each device's identifying and resource objects evaluate to, as JSON.
//
//   dump IMAGE
//
// IMAGE is the machine's tables in memory, as scripts/real-tables.mjs lays
// them out: records of an address (u64), a length (u32) and that many
// bytes, little-endian, the RSDP's among them. The hardware is what the
// script gives acpi.js: physical memory that's zero but for the tables, I/O
// ports and PCI configuration spaces that are zero, all of which keep
// what's written; a clock that moves a millisecond each time it's read; one
// thread. The address spaces with no handler of uACPI's own
// (EmbeddedControl, ...) have none.
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

#include <uacpi/context.h>
#include <uacpi/kernel_api.h>
#include <uacpi/namespace.h>
#include <uacpi/uacpi.h>
#include <uacpi/utilities.h>

/** Physical memory that can be reached: below 1 TiB. */
#define PHYS_LIMIT (1ull << 40)
/** PCI configuration space: 256 buses of 32 devices of 8 functions, 4 KiB each (segment 0's). */
#define PCI_SIZE (256ull * 32 * 8 * 4096)

static uint8_t *phys;
static uint8_t *pci;
static uint8_t ports[0x10000];
static uacpi_phys_addr rsdp;
/** Nanoseconds; see uacpi_kernel_get_nanoseconds_since_boot. */
static uint64_t clock_ns;

static void die(const char *fmt, ...)
{
    va_list ap;

    va_start(ap, fmt);
    vfprintf(stderr, fmt, ap);
    va_end(ap);
    fputc('\n', stderr);
    exit(2);
}

static void *reserve(size_t size)
{
    void *p = mmap(NULL, size, PROT_READ | PROT_WRITE,
                   MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);

    if (p == MAP_FAILED)
        die("mmap: %s", strerror(errno));
    return p;
}

static void load_image(const char *path)
{
    FILE *f = fopen(path, "rb");
    uint8_t head[12];

    if (f == NULL)
        die("%s: %s", path, strerror(errno));
    while (fread(head, 1, sizeof(head), f) == sizeof(head)) {
        uint64_t addr = 0;
        uint32_t len = 0;
        int i;

        for (i = 7; i >= 0; i--)
            addr = addr << 8 | head[i];
        for (i = 11; i >= 8; i--)
            len = len << 8 | head[i];
        if (addr >= PHYS_LIMIT || len > PHYS_LIMIT - addr)
            die("a table at 0x%llx is out of reach", (unsigned long long)addr);
        if (fread(phys + addr, 1, len, f) != len)
            die("%s: truncated", path);
        if (len >= 8 && memcmp(phys + addr, "RSD PTR ", 8) == 0)
            rsdp = addr;
    }
    fclose(f);
    if (rsdp == 0)
        die("%s: no RSDP", path);
}

// The kernel API, as the comment at the top has it.

uacpi_status uacpi_kernel_get_rsdp(uacpi_phys_addr *out)
{
    *out = rsdp;
    return UACPI_STATUS_OK;
}

void *uacpi_kernel_map(uacpi_phys_addr addr, uacpi_size len)
{
    if (addr >= PHYS_LIMIT || len > PHYS_LIMIT - addr)
        return UACPI_MAP_FAILED;
    return phys + addr;
}

void uacpi_kernel_unmap(void *addr, uacpi_size len)
{
    (void)addr;
    (void)len;
}

void uacpi_kernel_log(uacpi_log_level level, const uacpi_char *text)
{
    (void)level;
    fprintf(stderr, "%s", text);
}

uacpi_status uacpi_kernel_pci_device_open(
    uacpi_pci_address address, uacpi_handle *out
)
{
    if (address.segment != 0 || address.device >= 32 || address.function >= 8)
        return UACPI_STATUS_NOT_FOUND;
    *out = pci + ((uint64_t)address.bus << 20 | address.device << 15 |
                  address.function << 12);
    return UACPI_STATUS_OK;
}

void uacpi_kernel_pci_device_close(uacpi_handle h)
{
    (void)h;
}

#define ACCESSORS(kind, bits, limit)                                        \
    uacpi_status uacpi_kernel_##kind##_read##bits(                          \
        uacpi_handle h, uacpi_size offset, uacpi_u##bits *out               \
    )                                                                       \
    {                                                                       \
        if (offset + bits / 8 > limit)                                      \
            return UACPI_STATUS_INVALID_ARGUMENT;                           \
        memcpy(out, (uint8_t*)h + offset, bits / 8);                        \
        return UACPI_STATUS_OK;                                             \
    }                                                                       \
    uacpi_status uacpi_kernel_##kind##_write##bits(                         \
        uacpi_handle h, uacpi_size offset, uacpi_u##bits value              \
    )                                                                       \
    {                                                                       \
        if (offset + bits / 8 > limit)                                      \
            return UACPI_STATUS_INVALID_ARGUMENT;                           \
        memcpy((uint8_t*)h + offset, &value, bits / 8);                     \
        return UACPI_STATUS_OK;                                             \
    }

ACCESSORS(pci, 8, 4096)
ACCESSORS(pci, 16, 4096)
ACCESSORS(pci, 32, 4096)

uacpi_status uacpi_kernel_io_map(
    uacpi_io_addr base, uacpi_size len, uacpi_handle *out
)
{
    if (base > sizeof(ports) || len > sizeof(ports) - base)
        return UACPI_STATUS_INVALID_ARGUMENT;
    *out = ports + base;
    return UACPI_STATUS_OK;
}

void uacpi_kernel_io_unmap(uacpi_handle h)
{
    (void)h;
}

// An I/O handle's limit is the end of the ports, not of what was mapped.
#define PORTS_LEFT ((size_t)(ports + sizeof(ports) - (uint8_t*)h))
ACCESSORS(io, 8, PORTS_LEFT)
ACCESSORS(io, 16, PORTS_LEFT)
ACCESSORS(io, 32, PORTS_LEFT)

void *uacpi_kernel_alloc(uacpi_size size)
{
    return malloc(size);
}

void uacpi_kernel_free(void *mem)
{
    free(mem);
}

uacpi_u64 uacpi_kernel_get_nanoseconds_since_boot(void)
{
    clock_ns += 1000000;
    return clock_ns;
}

void uacpi_kernel_stall(uacpi_u8 usec)
{
    clock_ns += usec * 1000ull;
}

void uacpi_kernel_sleep(uacpi_u64 msec)
{
    clock_ns += msec * 1000000ull;
}

// One thread: a semaphore is its count, and waiting for one that has none
// times out at once (as acpi.js's Acquire and Wait do).

uacpi_handle uacpi_kernel_create_semaphore(uacpi_u32 units)
{
    uacpi_u32 *s = malloc(sizeof(*s));

    *s = units;
    return s;
}

void uacpi_kernel_free_semaphore(uacpi_handle s)
{
    free(s);
}

uacpi_status uacpi_kernel_wait_for_semaphore(uacpi_handle h, uacpi_u16 ms)
{
    uacpi_u32 *s = h;

    if (*s == 0) {
        clock_ns += ms * 1000000ull;
        return UACPI_STATUS_TIMEOUT;
    }
    --*s;
    return UACPI_STATUS_OK;
}

void uacpi_kernel_signal_semaphore(uacpi_handle h)
{
    ++*(uacpi_u32*)h;
}

uacpi_thread_id uacpi_kernel_get_thread_id(void)
{
    return (uacpi_thread_id)1;
}

uacpi_interrupt_state uacpi_kernel_disable_interrupts(void)
{
    return 0;
}

void uacpi_kernel_restore_interrupts(uacpi_interrupt_state state)
{
    (void)state;
}

uacpi_status uacpi_kernel_handle_firmware_request(uacpi_firmware_request *r)
{
    (void)r;
    return UACPI_STATUS_OK;
}

uacpi_status uacpi_kernel_install_interrupt_handler(
    uacpi_u32 irq, uacpi_interrupt_handler handler, uacpi_handle ctx,
    uacpi_handle *out
)
{
    (void)irq;
    (void)handler;
    (void)ctx;
    *out = (uacpi_handle)1;
    return UACPI_STATUS_OK;
}

uacpi_status uacpi_kernel_uninstall_interrupt_handler(
    uacpi_interrupt_handler handler, uacpi_handle h
)
{
    (void)handler;
    (void)h;
    return UACPI_STATUS_OK;
}

uacpi_handle uacpi_kernel_create_spinlock(void)
{
    return (uacpi_handle)1;
}

void uacpi_kernel_free_spinlock(uacpi_handle h)
{
    (void)h;
}

uacpi_cpu_flags uacpi_kernel_lock_spinlock(uacpi_handle h)
{
    (void)h;
    return 0;
}

void uacpi_kernel_unlock_spinlock(uacpi_handle h, uacpi_cpu_flags flags)
{
    (void)h;
    (void)flags;
}

// Notifications and GPEs are never run: acpi.js's host here has no handlers.

uacpi_handle uacpi_kernel_create_work_item(void)
{
    return (uacpi_handle)1;
}

void uacpi_kernel_free_work_item(uacpi_handle h)
{
    (void)h;
}

void uacpi_kernel_schedule_work(
    uacpi_work_type type, uacpi_handle item, uacpi_work_handler handler,
    uacpi_handle ctx
)
{
    (void)type;
    (void)item;
    (void)handler;
    (void)ctx;
}

uacpi_status uacpi_kernel_wait_for_work_completion(void)
{
    return UACPI_STATUS_OK;
}

// JSON

static void json_string(const char *s, size_t n)
{
    size_t i;

    putchar('"');
    for (i = 0; i < n; i++) {
        unsigned char c = s[i];

        if (c == '"' || c == '\\')
            printf("\\%c", c);
        else if (c < 0x20 || c >= 0x7f)
            printf("\\u%04x", c);
        else
            putchar(c);
    }
    putchar('"');
}

static void json_path(uacpi_namespace_node *n)
{
    const uacpi_char *p = uacpi_namespace_node_generate_absolute_path(n);

    json_string(p, strlen(p));
    uacpi_free_absolute_path(p);
}

static void json_hex(const uint8_t *b, size_t n)
{
    size_t i;

    putchar('"');
    for (i = 0; i < n; i++)
        printf("%02x", b[i]);
    putchar('"');
}

/**
 * A value: {"i": hex} an Integer, {"s": text} a String, {"b": hex} a
 * Buffer, {"p": [...]} a Package, {"n": path} a name in a package (the
 * absolute path of what it names, from `scope`, or as it's written if it
 * names nothing), and {"t": type} anything else.
 */
static void json_object(uacpi_object *o, uacpi_namespace_node *scope)
{
    uacpi_object_type t = uacpi_object_get_type(o);
    uacpi_data_view v;

    switch (t) {
    case UACPI_OBJECT_INTEGER: {
        uacpi_u64 i;

        uacpi_object_get_integer(o, &i);
        printf("{\"i\":\"%llx\"}", (unsigned long long)i);
        return;
    }
    case UACPI_OBJECT_STRING:
        uacpi_object_get_string_or_buffer(o, &v);
        if (uacpi_object_is_aml_namepath(o)) {
            uacpi_namespace_node *to;

            printf("{\"n\":");
            if (uacpi_object_resolve_as_aml_namepath(o, scope, &to) ==
                UACPI_STATUS_OK)
                json_path(to);
            else
                json_string(v.text, strlen(v.text));
            putchar('}');
            return;
        }
        printf("{\"s\":");
        // A String's length counts its NUL.
        json_string(v.text, v.length ? strnlen(v.text, v.length) : 0);
        putchar('}');
        return;
    case UACPI_OBJECT_BUFFER:
        uacpi_object_get_string_or_buffer(o, &v);
        printf("{\"b\":");
        json_hex(v.bytes, v.length);
        putchar('}');
        return;
    case UACPI_OBJECT_PACKAGE: {
        uacpi_object_array a;
        size_t i;

        uacpi_object_get_package(o, &a);
        printf("{\"p\":[");
        for (i = 0; i < a.count; i++) {
            if (i)
                putchar(',');
            json_object(a.objects[i], scope);
        }
        printf("]}");
        return;
    }
    default:
        break;
    }
    printf("{\"t\":%d}", t);
}

static const char *const METHODS[] = {
    "_STA", "_HID", "_CID", "_UID", "_ADR", "_BBN", "_SEG",
    "_CRS", "_PRS", "_PRT", "_DDN", "_STR", "_HRV", "_CLS",
};

static uacpi_iteration_decision print_node(
    void *user, uacpi_namespace_node *n, uacpi_u32 depth
)
{
    uacpi_object_type t;
    bool *first = user;

    (void)depth;
    uacpi_namespace_node_type(n, &t);
    printf("%s\n  [", *first ? "" : ",");
    json_path(n);
    printf(", %d]", t);
    *first = false;
    return UACPI_ITERATION_DECISION_CONTINUE;
}

static uacpi_iteration_decision print_device(
    void *user, uacpi_namespace_node *n, uacpi_u32 depth
)
{
    bool *first = user;
    size_t i;

    (void)depth;
    printf("%s\n  {\"path\": ", *first ? "" : ",");
    json_path(n);
    *first = false;
    for (i = 0; i < sizeof(METHODS) / sizeof(METHODS[0]); i++) {
        uacpi_namespace_node *m;
        uacpi_object *ret = UACPI_NULL;
        uacpi_status st;

        if (uacpi_namespace_node_find(n, METHODS[i], &m) != UACPI_STATUS_OK)
            continue;
        printf(", \"%s\": ", METHODS[i]);
        st = uacpi_eval(m, UACPI_NULL, UACPI_NULL, &ret);
        if (st != UACPI_STATUS_OK) {
            printf("{\"error\":");
            json_string(uacpi_status_to_string(st),
                        strlen(uacpi_status_to_string(st)));
            putchar('}');
        } else if (ret == UACPI_NULL) {
            printf("null");
        } else {
            uacpi_object_type t;

            // A name in a package is relative to the scope it was made in:
            // a method's own, or a Name's device's (as far as can be told
            // here: uACPI doesn't keep which).
            uacpi_namespace_node_type(m, &t);
            json_object(ret, t == UACPI_OBJECT_METHOD ? m : n);
        }
        uacpi_object_unref(ret);
    }
    putchar('}');
    return UACPI_ITERATION_DECISION_CONTINUE;
}

int main(int argc, char *argv[])
{
    uacpi_status st;
    bool first = true;

    if (argc != 2)
        die("usage: %s IMAGE", argv[0]);
    phys = reserve(PHYS_LIMIT);
    pci = reserve(PCI_SIZE);
    load_image(argv[1]);

    uacpi_context_set_log_level(UACPI_LOG_WARN);
    uacpi_context_set_loop_timeout(1);
    st = uacpi_initialize(UACPI_FLAG_NO_ACPI_MODE);
    if (st != UACPI_STATUS_OK)
        die("uacpi_initialize: %s", uacpi_status_to_string(st));
    st = uacpi_namespace_load();
    printf("{\"load\": \"%s\"", uacpi_status_to_string(st));
    if (st == UACPI_STATUS_OK) {
        st = uacpi_namespace_initialize();
        printf(", \"initialize\": \"%s\"", uacpi_status_to_string(st));
    }
    printf(",\n\"nodes\": [");
    uacpi_namespace_for_each_child(
        uacpi_namespace_root(), print_node, UACPI_NULL,
        UACPI_OBJECT_ANY_BIT, UACPI_MAX_DEPTH_ANY, &first
    );
    printf("],\n\"devices\": [");
    first = true;
    uacpi_namespace_for_each_child(
        uacpi_namespace_root(), print_device, UACPI_NULL,
        UACPI_OBJECT_DEVICE_BIT, UACPI_MAX_DEPTH_ANY, &first
    );
    printf("]}\n");
    return 0;
}
