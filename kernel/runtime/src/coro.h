// Coroutine frames (async.c, generator.c), shared by the async functions
// and generators jsosc compiles to coroutines (compiler/src/cbuild.ts).
// Internal.
//
// A frame is a JSOS_CELL_FRAME cell, scanned conservatively: a 3-word
// header, then the compiled code's frame, where the coroutine handle points
// (its first word is the function that resumes it). The header leaves that
// frame 16-byte aligned; what its words mean is up to the kind of
// coroutine.
#ifndef JSOS_CORO_H
#define JSOS_CORO_H
#include "builtins.h"

#ifdef JSOS_SCRAMBLE  // (object.h)
enum { CORO_H2, CORO_H0, CORO_H1, CORO_HEADER_WORDS = 5 };
#else
enum { CORO_H0, CORO_H1, CORO_H2, CORO_HEADER_WORDS };
#endif
#define CORO_HEADER (CORO_HEADER_WORDS * 8)

static inline jsval *coro_header(void *hdl) { return (jsval *)((uint8_t *)hdl - CORO_HEADER); }
static inline jsos_cell *coro_cell(void *hdl) { return (jsos_cell *)((uint8_t *)hdl - CORO_HEADER) - 1; }
static inline void *coro_handle(jsos_cell *frame) { return jsos_cell_bytes(frame) + CORO_HEADER; }
// Runs the coroutine until it next suspends or finishes.
static inline void coro_resume(void *hdl) { (*(void (**)(void *))hdl)(hdl); }

#endif
