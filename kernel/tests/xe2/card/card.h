/* What card.c needs of a computer: linux.c is the real one's, stand-in.c
 * a made-up card's. Which of the two is linked is all the difference there
 * is: a program with stand-in.c has no way to a real card. */
#pragma once
#include <stddef.h>
#include <stdint.h>

/* The card is the user's desktop. NULL if it may be used now; else why not. */
const char *card_forbidden(void);
/* The same, by the file that says so (allowed.c). */
const char *forbidden_by(const char *path);
/* The B580, opened; -1 (and why) if there's none, or somebody else has it for
 * tests. */
int card_open(const char **why);
/* How long the program may be there (s): more than all that card.c waits for,
 * one after the other (5 s until memory's bound, 9 for the batch, 3 until it's
 * off the card). */
extern const unsigned card_life;
/* 0, or -1 and errno. */
int card_ioctl(int fd, unsigned long request, void *arg);
/* NULL if it can't be. */
void *card_map(int fd, size_t size, uint64_t offset);
void card_unmap(void *at, size_t size);
