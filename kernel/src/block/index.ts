// The block layer (disk.ts, cache.ts, partition.ts): started before the
// drivers that add disks.
import { onPowerDown } from "../hw/power";
import { anyDirty, syncAll } from "./cache";
import { startPartitions } from "./partition";

export function startBlock(): void {
  startPartitions();
  // What the caches hold goes to the disks before the power does.
  onPowerDown(() => (anyDirty() ? syncAll() : null));
}
