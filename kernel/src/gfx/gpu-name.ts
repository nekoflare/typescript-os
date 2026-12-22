// What OpenGL says of a GPU (GL_RENDERER), taken apart. Of a browser it's
// UNMASKED_RENDERER_WEBGL, as WebGPU keeps to the vendor and the chip's
// family: the card's name, in ANGLE's form ("ANGLE (VENDOR, RENDERER,
// DRIVER)") or plain. Of a virgl GPU it's the host's, plain.
export type GpuName = {
  name: string;
  vendor: string | null;
  /** The chip, where the driver puts it in the name. */
  chip: string | null;
  /** The PCI device ID, four hex digits. */
  deviceId: string | null;
  driver: string | null;
};

/** At commas that aren't inside parentheses. */
function parts(s: string): string[] {
  const out = [""];
  let depth = 0;
  for (const c of s) {
    if (c === "(") depth++;
    else if (c === ")") depth--;
    if (c === "," && depth === 0) out.push("");
    else out[out.length - 1] += c;
  }
  return out.map((p) => p.trim());
}

export function parseRenderer(text: string): GpuName {
  let name = text.trim();
  let vendor: string | null = null;
  let driver: string | null = null;
  const angle = /^ANGLE \((.*)\)$/.exec(name);
  if (angle !== null) {
    const p = parts(angle[1]);
    if (p.length >= 3) {
      vendor = p[0] || null;
      driver = p[p.length - 1] || null;
      name = p.slice(1, -1).join(", ");
    } else name = angle[1];
  }
  // "Vulkan 1.3.242 (NVIDIA NVIDIA GeForce RTX 3080 (0x00002206))"
  const vulkan = /^(Vulkan [\d.]+) \((.*)\)$/.exec(name);
  if (vulkan !== null) {
    name = vulkan[2];
    driver = driver === null ? vulkan[1] : `${vulkan[1]}, ${driver}`;
  }
  let deviceId: string | null = null;
  const id = /\s*\(0x0*([0-9a-f]{1,4})\)/i.exec(name);
  if (id !== null) {
    deviceId = id[1].toUpperCase().padStart(4, "0");
    name = name.replace(id[0], "");
  }
  // "Direct3D11 vs_5_0 ps_5_0": which API it is.
  const d3d = /\s*(Direct3D\S+)( vs_\S+ ps_\S+)?/.exec(name);
  if (d3d !== null) {
    name = name.replace(d3d[0], "");
    driver = driver === null || driver === "D3D11" ? d3d[1] : driver;
  }
  name = name
    .replace(/^ANGLE Metal Renderer:\s*/, "")
    .replace(/^Mesa\s+/, "")
    .replace(/\/PCIe(\/SSE2)?/, "")
    .replace(/\((R|TM)\)/gi, "")
    .replace(/^(\S+) \1\b/, "$1");
  if (driver === "Unspecified Version") driver = null;
  // Mesa's: "(KBL GT2)", "(radeonsi, navi21, LLVM 15.0.7, DRM 3.49)".
  let chip: string | null = null;
  const tail = /\s*\(([^()]*)\)$/.exec(name);
  if (tail !== null) {
    const t = parts(tail[1]);
    chip = (t[0] === "radeonsi" && t.length > 1 ? t[1] : t[0]) || null;
    name = name.slice(0, -tail[0].length);
  }
  return {
    name: name.replace(/\s+/g, " ").trim(),
    vendor,
    chip,
    deviceId,
    driver,
  };
}

/** Whether the GPU WebGL has may be the one of WebGPU's `vendor` (""; it doesn't say): a computer may have two. */
export function sameVendor(vendor: string, text: string): boolean {
  if (vendor === "") return true;
  const t = text.toLowerCase();
  const also: Record<string, string[]> = {
    amd: ["radeon", "ati "],
    arm: ["mali"],
    google: ["swiftshader"],
    qualcomm: ["adreno"],
    "img-tec": ["powervr", "imagination"],
  };
  const v = vendor.toLowerCase();
  return [v, ...(also[v] ?? [])].some((x) => t.includes(x));
}
