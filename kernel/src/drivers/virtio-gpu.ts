// A driver's agent (hw/driver-agent.ts): virtio's GPU (hw/display/virtio-gpu.ts).
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { virtioGpuDriver } from "@/hw/display/virtio-gpu";

serveDrivers([virtioGpuDriver]);
