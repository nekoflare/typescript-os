// acpi.js: an ACPI Machine Language interpreter, for any kernel that runs
// JavaScript. What it needs of the machine is a Host (host.ts).
//
//   const aml = new Interpreter(host);
//   aml.load(dsdt);                        // then each SSDT
//   initialize(aml);                       // _REG, _INI
//   const s5 = sleepType(aml, 5);          // [SLP_TYPa, SLP_TYPb]
//   const crs = evaluate(aml, "\\_SB.PCI0._CRS");
//   if (crs?.type === BUFFER) decodeResources(crs.data);

export type {
  AccessWidth,
  Host,
  PciAddress,
  RegionHandler,
  Table,
} from "./host.js";
export {
  AmlError,
  Interpreter,
  copy,
  describe,
  hardwareId,
} from "./interpreter.js";
export type { NotifyHandler } from "./interpreter.js";
export {
  STA_ENABLED,
  STA_FUNCTIONING,
  STA_PRESENT,
  STA_SHOWN,
  deviceStatus,
  evaluate,
  evaluateNode,
  initialize,
  integer,
  prepareForSleep,
  sleepType,
  wakeFromSleep,
} from "./namespace.js";
export type { InitResult } from "./namespace.js";
export {
  ACCESS_ANY,
  ACCESS_BUFFER,
  ACCESS_BYTE,
  ACCESS_DWORD,
  ACCESS_QWORD,
  ACCESS_WORD,
  BUFFER,
  BUFFER_FIELD,
  Buffer,
  BufferField,
  DDB_HANDLE,
  DEBUG,
  DEVICE,
  EVENT,
  Event,
  FIELD_BANK,
  FIELD_INDEX,
  FIELD_NORMAL,
  FIELD_UNIT,
  INTEGER,
  Integer,
  METHOD,
  MUTEX,
  Method,
  Mutex,
  Node,
  PACKAGE,
  POWER_RESOURCE,
  PROCESSOR,
  Package,
  REFERENCE,
  REF_ARG,
  REF_BYTE,
  REF_CHAR,
  REF_DEBUG,
  REF_ELEMENT,
  REF_LOCAL,
  REF_NAMED,
  REF_SLOT,
  REGION,
  Region,
  SPACE_CMOS,
  SPACE_EC,
  SPACE_FFIXEDHW,
  SPACE_GPIO,
  SPACE_GSB,
  SPACE_IO,
  SPACE_IPMI,
  SPACE_MEMORY,
  SPACE_PCC,
  SPACE_PCI,
  SPACE_PCI_BAR,
  SPACE_PRM,
  SPACE_SMBUS,
  SPACE_TABLE,
  STRING,
  Scoped,
  Slot,
  Str,
  THERMAL_ZONE,
  UNINIT,
  UNINITIALIZED,
  UPDATE_ONES,
  UPDATE_PRESERVE,
  UPDATE_ZEROS,
  namedRef,
  typeName,
  walk,
} from "./objects.js";
export type {
  ArgRef,
  BankFieldUnit,
  ByteRef,
  CharRef,
  DebugRef,
  ElementRef,
  FieldLayout,
  FieldUnit,
  IndexFieldUnit,
  LocalRef,
  NamedRef,
  NativeMethod,
  NormalFieldUnit,
  Obj,
  PowerResourceInfo,
  ProcessorInfo,
  Ref,
  SlotRef,
  Special,
} from "./objects.js";
export {
  DevicePower,
  batteryInfo,
  batteryStatus,
  routingTable,
  thermalZone,
  wakeInfo,
} from "./devices.js";
export type {
  BatteryInfo,
  BatteryStatus,
  RouteEntry,
  ThermalZone,
  WakeInfo,
} from "./devices.js";
export { deviceData, dsm, dsmSupported, osc, uuid } from "./properties.js";
export type { DeviceData, OscResult, PropertyValue } from "./properties.js";
export { spaceName } from "./regions.js";
export {
  UART_CTS,
  UART_DCD,
  UART_DSR,
  UART_DTR,
  UART_RI,
  UART_RTS,
  decodeConnections,
  decodeResourceChoices,
  decodeResources,
  irqTemplate,
} from "./resources.js";
export type {
  Connection,
  Irq,
  Polarity,
  Priority,
  Pull,
  Resource,
  ResourceChoice,
  ResourceChoices,
  Trigger,
} from "./resources.js";
export { U64, num as u64ToNumber, u64 } from "./u64.js";
