// RAM disks: a Disk over bytes in memory, for tests (and, later, for
// images loaded whole). ram0, ram1, ...
import { addDisk } from "./disk";
import type { Disk } from "./disk";

/** Adds a RAM disk over `bytes` (a multiple of `sectorSize`): reads and writes go to them. */
export function addRamDisk(
  bytes: Uint8Array,
  sectorSize = 512,
  readOnly = false,
): Disk {
  if (bytes.length % sectorSize !== 0)
    throw new RangeError(
      `a RAM disk of ${bytes.length} bytes isn't whole ${sectorSize}-byte sectors`,
    );
  return addDisk(null, "ram", {
    sectorSize,
    sectors: bytes.length / sectorSize,
    readOnly,
    model: "RAM disk",
    read: async (lba, count, into) => {
      into.set(bytes.subarray(lba * sectorSize, (lba + count) * sectorSize));
    },
    write: async (lba, count, data) => {
      bytes.set(data.subarray(0, count * sectorSize), lba * sectorSize);
    },
    describe: () => "RAM disk",
  });
}
