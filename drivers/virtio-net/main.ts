// The driver's agent (hw/driver-agent.ts): virtio's network device (virtio-net.ts).
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { virtioNetDriver } from "./virtio-net";

serveDrivers([virtioNetDriver]);
