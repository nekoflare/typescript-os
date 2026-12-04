// uACPI's side of acpi.js's benchmarks (bench/run.mjs --uacpi): the same
// tables (bench/aml/) and cases, timed the same way, printed as JSON for
// run.mjs to put beside its own. uACPI is built as a kernel would build it
// (-O2, no sanitizers, no checking of frees) on its own test runner's host
// (tests/runner/interface_impl.c, which scripts/bench-uacpi.mjs compiles
// with malloc and calloc counted, for what a call allocates).
//
//   uacpi-bench AML_DIR [--time MS] [--rounds N] [--filter SUBSTRING]
#include <regex.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <uacpi/context.h>
#include <uacpi/internal/context.h>
#include <uacpi/internal/resources.h>
#include <uacpi/resources.h>
#include <uacpi/tables.h>
#include <uacpi/uacpi.h>
#include <uacpi/utilities.h>

#include "helpers.h"

/** Bytes malloc and calloc gave the host (interface_impl.c's are these). */
static size_t allocated;

void *bench_malloc(size_t n)
{
    allocated += n;
    return malloc(n);
}

void *bench_calloc(size_t n, size_t size)
{
    allocated += n * size;
    return calloc(n, size);
}

static double now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

static void check(uacpi_status st, const char *what)
{
    if (st != UACPI_STATUS_OK)
        error("%s: %s", what, uacpi_status_to_string(st));
}

// The tables, as bench/run.mjs's host sees memory: GNVS (at 2 MiB) says
// OSYS is 2015's and enables three PCI devices of every four. The runner's
// host gives each physical address zeroed memory of its own the first time
// it's mapped; GNVS is mapped here first, so the region's mapping is this.
#define GNVS 0x200000
#define GNVS_LENGTH 0x200
#define PCI_DEVICES 160

static void set_up_memory(void)
{
    uint8_t *gnvs;
    int i;

    g_expect_virtual_addresses = false;
    gnvs = uacpi_kernel_map(GNVS, GNVS_LENGTH);
    gnvs[0] = 0xdf;
    gnvs[1] = 0x07;
    for (i = 0; i < PCI_DEVICES; i++)
        gnvs[0x10 + i] = i % 4 ? 1 : 0;
}

struct table {
    blob_t blob;
    struct acpi_rsdp rsdp;
    struct full_xsdt *xsdt;
};

static struct table load_table(const char *dir, const char *name)
{
    struct table t = { 0 };
    char path[4096];

    snprintf(path, sizeof(path), "%s/%s.aml", dir, name);
    t.blob = read_entire_file(path, sizeof(struct acpi_sdt_hdr));
    return t;
}

/**
 * uACPI brought up anew with `t` as the DSDT, as the test runner does it:
 * the tables are where the host put them, regions' memory is the host's.
 */
static void bring_up(struct table *t, bool initialize)
{
    uacpi_table tbl;

    uacpi_state_reset();
    if (t->xsdt == NULL)
        t->xsdt = make_xsdt_blob(&t->rsdp, t->blob.data, t->blob.size);
    g_rsdp = (uacpi_phys_addr)(uintptr_t)&t->rsdp;
    g_expect_virtual_addresses = true;
    uacpi_context_set_log_level(UACPI_LOG_WARN);
    check(uacpi_initialize(UACPI_FLAG_NO_ACPI_MODE), "uacpi_initialize");
    // Mapped now, while the host takes addresses for its own (the tables').
    check(uacpi_table_find_by_signature(ACPI_DSDT_SIGNATURE, &tbl), "DSDT");
    g_expect_virtual_addresses = false;
    check(uacpi_namespace_load(), "uacpi_namespace_load");
    if (initialize)
        check(uacpi_namespace_initialize(), "uacpi_namespace_initialize");
}

#define MAX_NODES 2048

struct nodes {
    uacpi_namespace_node *at[MAX_NODES];
    size_t count;
};

static uacpi_iteration_decision add_node(
    void *user, uacpi_namespace_node *node, uacpi_u32 depth
)
{
    struct nodes *nodes = user;

    (void)depth;
    if (nodes->count == MAX_NODES)
        error("more than %d devices", MAX_NODES);
    nodes->at[nodes->count++] = node;
    return UACPI_ITERATION_DECISION_CONTINUE;
}

static struct nodes devices;
static uacpi_object *crs[MAX_NODES];
static uacpi_data_view crs_views[MAX_NODES];
static size_t crs_count;
static uacpi_namespace_node *dsms[MAX_NODES];
static size_t dsm_count;
static uacpi_object_array dsm_args;
static struct table tables[8];

static void find_devices(void)
{
    devices.count = 0;
    check(
        uacpi_namespace_for_each_child(
            uacpi_namespace_root(), add_node, UACPI_NULL,
            UACPI_OBJECT_DEVICE_BIT, UACPI_MAX_DEPTH_ANY, &devices
        ),
        "devices"
    );
}

// The cases, as bench/run.mjs has them: set_up() isn't timed, run() is.

static void run_main(void)
{
    uacpi_object *ret = UACPI_NULL;

    check(uacpi_eval(UACPI_NULL, "\\MAIN", UACPI_NULL, &ret), "\\MAIN");
    uacpi_object_unref(ret);
}

static struct table *platform;

static void set_up_nothing(void) { }

static void run_load(void)
{
    bring_up(platform, false);
}

static void run_load_initialize(void)
{
    bring_up(platform, true);
}

static void set_up_enumerate(void)
{
    bring_up(platform, true);
    find_devices();
}

/** Every device's _HID, _ADR, _STA and _CRS, as the kernel's enumerate.ts. */
static void run_enumerate(void)
{
    size_t i;

    for (i = 0; i < devices.count; i++) {
        uacpi_namespace_node *d = devices.at[i];
        uacpi_id_string *hid;
        uacpi_resources *res;
        uacpi_u64 adr;
        uacpi_u32 sta;

        if (uacpi_eval_hid(d, &hid) == UACPI_STATUS_OK)
            uacpi_free_id_string(hid);
        uacpi_eval_adr(d, &adr);
        if (uacpi_eval_sta(d, &sta) != UACPI_STATUS_OK || !(sta & 1))
            continue;
        if (uacpi_get_current_resources(d, &res) == UACPI_STATUS_OK)
            uacpi_free_resources(res);
    }
}

static void set_up_decode(void)
{
    size_t i;

    bring_up(platform, false);
    find_devices();
    crs_count = 0;
    for (i = 0; i < devices.count; i++) {
        uacpi_object *o;

        if (uacpi_eval_typed(
                devices.at[i], "_CRS", UACPI_NULL, UACPI_OBJECT_BUFFER_BIT, &o
            ) != UACPI_STATUS_OK)
            continue;
        crs[crs_count] = o;
        check(uacpi_object_get_buffer(o, &crs_views[crs_count]), "_CRS");
        crs_count++;
    }
}

static void run_decode(void)
{
    size_t i;

    for (i = 0; i < crs_count; i++) {
        uacpi_resources *res;

        check(uacpi_native_resources_from_aml(crs_views[i], &res), "decode");
        uacpi_free_resources(res);
    }
}

static void set_up_dsm(void)
{
    static const uint8_t uuid[16] = {
        // e5c937d0-3553-4d7a-9117-ea4d19c3434d, as ToUUID lays it out
        0xd0, 0x37, 0xc9, 0xe5, 0x53, 0x35, 0x7a, 0x4d,
        0x91, 0x17, 0xea, 0x4d, 0x19, 0xc3, 0x43, 0x4d,
    };
    static uacpi_object *args[4];
    uacpi_data_view view = { .const_bytes = uuid, .length = sizeof(uuid) };
    uacpi_object_array none = { 0 };
    size_t i;

    bring_up(platform, false);
    find_devices();
    dsm_count = 0;
    for (i = 0; i < devices.count; i++) {
        uacpi_namespace_node *m;

        if (uacpi_namespace_node_find(devices.at[i], "_DSM", &m) ==
            UACPI_STATUS_OK)
            dsms[dsm_count++] = m;
    }
    args[0] = uacpi_object_create_buffer(view);
    args[1] = uacpi_object_create_integer(0);
    args[2] = uacpi_object_create_integer(1);
    args[3] = uacpi_object_create_package(none);
    dsm_args.objects = args;
    dsm_args.count = 4;
}

static void run_dsm(void)
{
    size_t i;

    for (i = 0; i < dsm_count; i++) {
        uacpi_object *ret = UACPI_NULL;

        check(uacpi_eval(dsms[i], UACPI_NULL, &dsm_args, &ret), "_DSM");
        uacpi_object_unref(ret);
    }
}

struct bench_case {
    const char *name;
    /** For a workload: its table, set up by bring_up(). */
    int table;
    void (*set_up)(void);
    void (*run)(void);
    // Results
    double *samples;
    size_t sample_count, sample_capacity;
    double round_medians[64];
    size_t batch;
    size_t bytes_per_call;
    /** AML opcodes a call executes, as uACPI counts them. */
    uacpi_u64 opcodes_per_call;
};

static const char *const WORKLOADS[] = {
    "arith", "calls", "strings", "buffers", "packages", "fields", "names",
};
#define WORKLOAD_COUNT (sizeof(WORKLOADS) / sizeof(WORKLOADS[0]))

static struct bench_case cases[] = {
    { "arith", 0, NULL, run_main },
    { "calls", 1, NULL, run_main },
    { "strings", 2, NULL, run_main },
    { "buffers", 3, NULL, run_main },
    { "packages", 4, NULL, run_main },
    { "fields", 5, NULL, run_main },
    { "names", 6, NULL, run_main },
    { "platform: load", -1, set_up_nothing, run_load },
    { "platform: load + initialize", -1, set_up_nothing, run_load_initialize },
    { "platform: enumerate", -1, set_up_enumerate, run_enumerate },
    { "platform: decode _CRS", -1, set_up_decode, run_decode },
    { "platform: _DSM", -1, set_up_dsm, run_dsm },
};
#define CASE_COUNT (sizeof(cases) / sizeof(cases[0]))

#define BATCH_MS 2.0
#define MIN_SAMPLES 3

static void set_up(struct bench_case *c)
{
    if (c->set_up != NULL)
        c->set_up();
    else
        bring_up(&tables[c->table], false);
}

static int compare_doubles(const void *a, const void *b)
{
    double x = *(const double*)a, y = *(const double*)b;
    return x < y ? -1 : x > y;
}

static double median_of(double *xs, size_t n)
{
    double *sorted = malloc(n * sizeof(*sorted));
    double m;

    memcpy(sorted, xs, n * sizeof(*sorted));
    qsort(sorted, n, sizeof(*sorted), compare_doubles);
    m = sorted[n / 2];
    free(sorted);
    return m;
}

static int compare_sizes(const void *a, const void *b)
{
    size_t x = *(const size_t*)a, y = *(const size_t*)b;
    return x < y ? -1 : x > y;
}

/** Warms a case up, and finds its batch and what a call allocates. */
static void prepare(struct bench_case *c, double warmup_ms)
{
    size_t allocs[7];
    double t0;
    size_t i;

    for (t0 = now_ms(); now_ms() - t0 < warmup_ms;)
        c->run();
    for (i = 0; i < 7; i++) {
        size_t before = allocated;
        c->run();
        allocs[i] = allocated - before;
    }
    qsort(allocs, 7, sizeof(allocs[0]), compare_sizes);
    c->bytes_per_call = allocs[3];
    // Counted from 0: the platform's load cases bring uACPI up anew, which
    // zeroes the count, so what's there afterwards is the call's.
    g_uacpi_rt_ctx.opcodes_executed = 0;
    c->run();
    c->opcodes_per_call = g_uacpi_rt_ctx.opcodes_executed;
    for (c->batch = 1;; c->batch *= 2) {
        t0 = now_ms();
        for (i = 0; i < c->batch; i++)
            c->run();
        if (now_ms() - t0 >= BATCH_MS)
            break;
    }
}

static void measure(struct bench_case *c, size_t round, double ms)
{
    size_t first = c->sample_count;
    double start = now_ms();
    size_t i;

    while (now_ms() - start < ms || c->sample_count - first < MIN_SAMPLES) {
        double t0 = now_ms();

        for (i = 0; i < c->batch; i++)
            c->run();
        if (c->sample_count == c->sample_capacity) {
            c->sample_capacity = c->sample_capacity ? 2 * c->sample_capacity
                                                    : 256;
            c->samples = realloc(
                c->samples, c->sample_capacity * sizeof(*c->samples)
            );
        }
        c->samples[c->sample_count++] = (now_ms() - t0) / c->batch;
    }
    c->round_medians[round] = median_of(
        c->samples + first, c->sample_count - first
    );
}

int main(int argc, char *argv[])
{
    const char *dir = NULL, *filter = NULL;
    double time_ms = 2000;
    size_t rounds = 5, round, i;
    bool first = true;
    regex_t re;

    for (i = 1; i < (size_t)argc; i++) {
        if (strcmp(argv[i], "--time") == 0 && i + 1 < (size_t)argc)
            time_ms = atof(argv[++i]);
        else if (strcmp(argv[i], "--rounds") == 0 && i + 1 < (size_t)argc)
            rounds = strtoul(argv[++i], NULL, 10);
        else if (strcmp(argv[i], "--filter") == 0 && i + 1 < (size_t)argc)
            filter = argv[++i];
        else if (dir == NULL)
            dir = argv[i];
        else
            error("usage: %s AML_DIR [--time MS] [--rounds N] [--filter RE]",
                  argv[0]);
    }
    if (dir == NULL || rounds == 0 || rounds > 64)
        error("usage: %s AML_DIR [--time MS] [--rounds N] [--filter RE]",
              argv[0]);
    if (filter != NULL && regcomp(&re, filter, REG_EXTENDED | REG_NOSUB) != 0)
        error("bad --filter: %s", filter);

    set_up_memory();
    for (i = 0; i < WORKLOAD_COUNT; i++)
        tables[i] = load_table(dir, WORKLOADS[i]);
    tables[WORKLOAD_COUNT] = load_table(dir, "platform");
    platform = &tables[WORKLOAD_COUNT];

    // What's measured is what acpi.js's run does: check that the tables
    // came up the same (GNVS read as run.mjs's host has it).
    bring_up(platform, true);
    {
        uacpi_namespace_node *n;
        uacpi_u32 sta;

        check(uacpi_namespace_node_find(UACPI_NULL, "\\_SB.PCI0.P000", &n),
              "P000");
        check(uacpi_eval_sta(n, &sta), "P000._STA");
        if (sta != 0)
            error("\\_SB.PCI0.P000._STA is %u, not 0: GNVS isn't set up", sta);
        check(uacpi_namespace_node_find(UACPI_NULL, "\\_SB.D000", &n), "D000");
        check(uacpi_eval_sta(n, &sta), "D000._STA");
        if (sta != 0x0f)
            error("\\_SB.D000._STA is %u, not 15: OSYS isn't set up", sta);
    }

    for (round = 0; round < rounds; round++) {
        for (i = 0; i < CASE_COUNT; i++) {
            struct bench_case *c = &cases[i];

            if (filter != NULL && regexec(&re, c->name, 0, NULL, 0) != 0)
                continue;
            set_up(c);
            prepare(c, round == 0 ? 300 : 20);
            measure(c, round, time_ms / rounds);
        }
    }

    printf("{\"cases\": {");
    for (i = 0; i < CASE_COUNT; i++) {
        struct bench_case *c = &cases[i];
        double median, lo, hi, min;
        size_t r, s;

        if (c->sample_count == 0)
            continue;
        median = median_of(c->samples, c->sample_count);
        lo = hi = c->round_medians[0];
        for (r = 1; r < rounds; r++) {
            if (c->round_medians[r] < lo)
                lo = c->round_medians[r];
            if (c->round_medians[r] > hi)
                hi = c->round_medians[r];
        }
        min = c->samples[0];
        for (s = 1; s < c->sample_count; s++) {
            if (c->samples[s] < min)
                min = c->samples[s];
        }
        printf(
            "%s\n  \"%s\": {\"median\": %.9g, \"spread\": %.6g, \"min\": %.9g, "
            "\"bytesPerCall\": %zu, \"opcodesPerCall\": %llu, \"calls\": %zu}",
            first ? "" : ",", c->name, median, (hi - lo) / 2 / median, min,
            c->bytes_per_call, (unsigned long long)c->opcodes_per_call,
            c->sample_count * c->batch
        );
        first = false;
    }
    printf("\n}}\n");
    uacpi_state_reset();
    return 0;
}
