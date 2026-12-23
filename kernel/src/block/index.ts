// The block layer (disk.ts, cache.ts, partition.ts): started before the
// drivers that add disks.
import { onPowerDown } from "@/hw/power";
import { anyDirty, syncAll } from "./cache";
import { stopDisks } from "./disk";
import { startPartitions } from "./partition";

export function startBlock(): void {
  startPartitions();
  // What the caches hold goes to the disks before the power does; then they're stopped (spun down), where they can be.
  // (An SSD may say it needs a minute for that, and a hard disk takes some seconds.)
  onPowerDown(async () => {
    try {
      if (anyDirty()) await syncAll();
    } finally {
      await stopDisks();
    }
  }, 60000);
}
