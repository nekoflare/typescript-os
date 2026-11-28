// The npm packages in the kernel, put in by the build (kernel/Makefile,
// tools/packages.mjs, from esbuild's metafile and package-lock.json).

type NpmPackage = {
  name: string;
  version: string;
  license: string;
  description: string;
  author: string;
  homepage: string;
  /** Packages (or "jsos-kernel") that depend on it. */
  dependents: string[];
};

type BundledPackage = NpmPackage & {
  /** Bytes of the bundle that are this package's code. */
  bytes: number;
  /** How many of its files went in. */
  files: number;
};

declare const __JSOS_PACKAGES__: {
  /** Compiled into the kernel, biggest first. */
  bundled: BundledPackage[];
  /** What builds the kernel (devDependencies and theirs). */
  build: NpmPackage[];
  /** Bytes of the bundle that are the kernel's own code. */
  ownBytes: number;
  totalBytes: number;
};
