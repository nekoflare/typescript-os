/* mount [-r] [-o options] [-t type] source directory: mounts a filesystem; without operands: what's mounted. */
#include <errno.h>
#include <mntent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <unistd.h>

/* What's tried, where it isn't said what there is on a device. */
static const char *const types[] = { MOUNT_EXT2FS, MOUNT_MSDOSFS };

static int usage(void) {
	fputs("usage: mount [-r] [-o options] [-t type] source directory\n", stderr);
	return 2;
}

static int list(void) {
	FILE *f = setmntent(MOUNTED, "r");
	struct mntent *m;

	if (f == NULL) {
		perror("mount: " MOUNTED);
		return 1;
	}
	while ((m = getmntent(f)) != NULL)
		printf("%s on %s type %s (%s)\n", m->mnt_fsname, m->mnt_dir, m->mnt_type, m->mnt_opts);
	endmntent(f);
	return 0;
}

/* Takes what's mount()'s flags out of what -o said; the rest is the filesystem's. */
static int flags_of(char *options, char *rest) {
	static const struct { const char *name; int set, clear; } known[] = {
		{ "defaults", 0, 0 }, { "ro", MNT_RDONLY, 0 }, { "rw", 0, MNT_RDONLY },
		{ "nosuid", MNT_NOSUID, 0 }, { "suid", 0, MNT_NOSUID }, { "nodev", MNT_NODEV, 0 }, { "dev", 0, MNT_NODEV },
	};
	int flags = 0;

	for (char *o = strtok(options, ","); o != NULL; o = strtok(NULL, ",")) {
		size_t i;
		for (i = 0; i < sizeof known / sizeof *known; i++)
			if (strcmp(o, known[i].name) == 0) {
				flags = (flags & ~known[i].clear) | known[i].set;
				break;
			}
		if (i < sizeof known / sizeof *known)
			continue;
		if (*rest != '\0')
			strcat(rest, ",");
		strcat(rest, o);
	}
	return flags;
}

int main(int argc, char **argv) {
	const char *type = NULL;
	char *options = strdup("");
	int c, flags, error = 0;

	while ((c = getopt(argc, argv, "o:rt:")) != -1) {
		const char *more = c == 'r' ? "ro" : optarg;
		char *all;
		switch (c) {
		case 'o':
		case 'r':
			if (options == NULL || (all = malloc(strlen(options) + strlen(more) + 2)) == NULL) {
				perror("mount");
				return 1;
			}
			sprintf(all, "%s%s%s", options, *options != '\0' ? "," : "", more);
			free(options);
			options = all;
			break;
		case 't':
			type = optarg;
			break;
		default:
			return usage();
		}
	}
	if (argc == 1)
		return list();
	if (argc - optind != 2 || options == NULL)
		return usage();

	char *rest = calloc(strlen(options) + 1, 1);
	if (rest == NULL) {
		perror("mount");
		return 1;
	}
	flags = flags_of(options, rest);
	struct mount_args args = { argv[optind], rest };
	if (type != NULL)
		error = mount(type, argv[optind + 1], flags, &args) == 0 ? 0 : errno;
	else
		for (size_t i = 0; i < sizeof types / sizeof *types; i++) {
			error = mount(types[i], argv[optind + 1], flags, &args) == 0 ? 0 : errno;
			if (error != EINVAL)
				break;
		}
	if (error == 0)
		return 0;
	fprintf(stderr, "mount: %s on %s: %s\n", argv[optind], argv[optind + 1], type == NULL && error == EINVAL ? "nothing there that's known" : strerror(error));
	return 1;
}
