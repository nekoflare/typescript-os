// The driver's agent (hw/driver-agent.ts): virtio's GPU (virtio-gpu.ts).
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { virtioGpuDriver } from "./virtio-gpu";

serveDrivers([virtioGpuDriver]);
