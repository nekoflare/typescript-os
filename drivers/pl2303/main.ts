// Prolific's USB serial converters (pl2303.ts), which join the USB controllers' agent (hw/driver-agent.ts).
import { serveDrivers } from "@/hw/driver-agent";
import { pl2303Driver } from "./pl2303";

serveDrivers([pl2303Driver]);
