# piecemeal.js

A tree of files, served as small pieces that are fetched as they're read: for
running a system's programs in a browser without downloading the system. It
depends on nothing: no packages, no Node.js, no DOM.

A packer makes the pieces of a tar archive, once. They're plain files, for any
web server to serve. The client has every name there is at once, from one small
file (the index), and the files' bytes as they're asked for. TypeScriptOS'
userland, 1.8 GB in 40,000 files, has an index of 0.4 MB, and Bash begins with
2 MB.

## Use

```sh
piecemeal pack --skip=boot rootfs.tar public/root
piecemeal serve --delay=50 --rate=10000 public/root # to try it: localhost only
```

```ts
import { find, openTree } from "piecemeal.js";

const pieces = await openTree({
  fetch: async (path) => {
    const r = await fetch(`root/${path}`);
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
  },
  inflate, // (bytes) => what they were before deflate, fflate's inflateSync, say
});

const bash = find(pieces.tree, "/bin/bash"); // a File, with its mode, size, ...
pieces.begin(bash); // it's about to run: what that takes comes all at once

let bytes;
while ((bytes = pieces.read(bash, 0, 4096)) instanceof Promise) await bytes;
```

`read` gives the bytes if they're in memory, and else a promise for when to
ask again, so that a filesystem's or an emulator's code needn't be
asynchronous where nothing has to be waited for.

- `cache` is where pieces stay for the next time. Without one, a browser's own
  has them: they never change, so serve them as `immutable` (but the index).
- `ahead` fetches part of a file for later, and what's read in order is
  fetched ahead by itself.
- `stats` says how much was fetched, and how often something had to wait.

## How it's laid out

Files of more than 64 KiB are a blob each, cut into pieces of 128 KiB. Smaller
ones share blobs of one piece, in the tree's order, so that a directory of them
is a request or two. A blob is named by its SHA-256 (the first 64 bits), so what
doesn't change from one version to the next isn't fetched or uploaded again.
Pieces are deflated, unless that doesn't help.

The packer looks into programs (ELF, and scripts' first line) for their loader
and libraries, and `begin` fetches those with them.

## What there isn't

- Writing. What's changed has to be kept somewhere else, on top.
- Devices, sockets and extended attributes: they're left out.
- Checking pieces against their names: whoever serves them is trusted. One
  that's cut short is noticed.
- Removing pieces that no index names any more: pack into an empty directory.

## License

MIT
