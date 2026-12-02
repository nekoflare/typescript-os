// The block layer (disk.ts, cache.ts, partition.ts): started before the
// drivers that add disks.
import { onPowerDown } from "@/hw/power";
import { anyDirty, syncAll } from "./cache";
import { allDisks } from "./disk";
import { startPartitions } from "./partition";

export function startBlock(): void {
  startPartitions();
  // What the caches hold goes to the disks before the power does; then they're stopped (spun down), where they can be.
  onPowerDown(async () => {
    if (anyDirty()) await syncAll();
    for (const d of allDisks())
      if (d.parent === null && !d.gone) await d.stop().catch(() => {});
  });
}
