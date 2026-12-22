// The makers' badges GPUInfo has, where GPU-Z has the maker's logo: which
// one is a GPU's own, by what it's called. A GPU has none rather than
// another's: Iris Xe is what Intel calls some of its integrated GPUs, and
// Arc's cards had a new badge with their second generation (Battlemage, Xe2).
import type { AdapterDesc } from "@/gfx";

/** The badge's file, of src/image.ts's ART_FILES; null: there's none for it. */
export function badgeOf(
  a: Pick<AdapterDesc, "Vendor" | "Architecture" | "Description">,
): string | null {
  const name = a.Description;
  if (!/intel/i.test(`${a.Vendor} ${name}`)) return null;
  if (/\barc\b/i.test(name))
    return /\bXe[23]\b/.test(a.Architecture ?? "") || /\bB\d{2,3}\b/.test(name)
      ? "gpu/intel-arc-2.png"
      : "gpu/intel-arc.png";
  return /\biris\S*\s+xe\b/i.test(name) ? "gpu/intel-iris-xe.svg" : null;
}
