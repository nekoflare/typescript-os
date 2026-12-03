/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _MACHINE_SEGMENTS_H
#define _MACHINE_SEGMENTS_H 1

/* A selector: a descriptor's index, whether it's the LDT's, and the
   privilege level it asks for (a program's).  */
#define SEL_UPL 3
#define SEL_LDT 4
#define GSEL(s, r) (((s) << 3) | (r))
#define LSEL(s, r) (((s) << 3) | SEL_LDT | (r))

/* Programs' segments in the GDT.  */
#define GUCODE32_SEL 7
#define GUCODE_SEL 9
#define GUDATA_SEL 10

/* A descriptor of an LDT's, as the CPU has it.  */
struct user_segment_descriptor {
	unsigned long sd_lolimit:16;
	unsigned long sd_lobase:24;
	unsigned long sd_type:5;
	unsigned long sd_dpl:2;
	unsigned long sd_p:1;
	unsigned long sd_hilimit:4;
	unsigned long sd_xx:1;
	unsigned long sd_long:1;
	unsigned long sd_def32:1;
	unsigned long sd_gran:1;
	unsigned long sd_hibase:8;
} __attribute__ ((__packed__));

#endif /* _MACHINE_SEGMENTS_H */
