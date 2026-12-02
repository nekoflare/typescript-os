// A driver's agent (hw/driver-agent.ts): virtio's network device (hw/net/virtio-net.ts).
import "@/globals";
import { serveDrivers } from "@/hw/driver-agent";
import { virtioNetDriver } from "@/hw/net/virtio-net";

serveDrivers([virtioNetDriver]);
