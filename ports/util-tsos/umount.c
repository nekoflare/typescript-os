/* umount directory-or-device...: unmounts filesystems. */
#include <mntent.h>
#include <stdio.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <unistd.h>

/* Where a device is mounted (NULL: nowhere). */
static const char *place(const char *device) {
	FILE *f = setmntent(MOUNTED, "r");
	const struct mntent *m;
	const char *dir = NULL;

	if (f == NULL)
		return NULL;
	while (dir == NULL && (m = getmntent(f)) != NULL)
		if (strcmp(m->mnt_fsname, device) == 0)
			dir = strdup(m->mnt_dir);
	endmntent(f);
	return dir;
}

int main(int argc, char **argv) {
	int failed = 0;

	if (getopt(argc, argv, "") != -1 || optind == argc) {
		fputs("usage: umount directory-or-device...\n", stderr);
		return 2;
	}
	for (int i = optind; i < argc; i++) {
		const char *dir = argv[i];
		struct stat st;
		if (stat(dir, &st) == 0 && S_ISBLK(st.st_mode) && (dir = place(argv[i])) == NULL) {
			fprintf(stderr, "umount: %s: not mounted\n", argv[i]);
			failed = 1;
		} else if (unmount(dir, 0) != 0) {
			fprintf(stderr, "umount: ");
			perror(argv[i]);
			failed = 1;
		}
	}
	return failed;
}
