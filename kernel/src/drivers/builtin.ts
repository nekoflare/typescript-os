// The drivers of ../../../drivers/ that are in this kernel, each in an agent
// of its own: where they aren't files (kernel/libraries.json), the build
// puts them here, with what they say they match (tools/drivers.mjs). There
// are none on the web.
import type { AgentDrivers } from "@/hw/agent";

export const builtIn: AgentDrivers[] = [];
