// USB sticks, disks and card readers: the Mass Storage class's Bulk-Only
// Transport (1.0), with SCSI commands (block/scsi.ts knows those).
//
// A command is a 31-byte wrapper (CBW) on the bulk OUT endpoint, then its data
// on either, then a 13-byte status (CSW) on the bulk IN one; a device has one
// under way at a time, whichever of its logical units it's for. Where the two
// disagree an endpoint is stalled, and cleared; what can't go on otherwise gets
// a reset recovery (the class's reset, and both endpoints cleared).
import { print } from "jsos:intrinsics";
import { REQUEST_SENSE, SENSE_BYTES, ScsiDrive, senseError } from "../block/scsi";
import type { Direction, ScsiTransport } from "../block/scsi";
import type { Driver, DriverInstance } from "../hw/device";
import { RECIPIENT_INTERFACE, TYPE_CLASS } from "./core";
import type { UsbDevice } from "./core";
import type { Interface } from "./descriptors";
import { UsbError, XFER_BULK } from "./hcd";

const CLASS_STORAGE = 0x08;
const SUBCLASS_SCSI = 0x06;
const PROTOCOL_BULK_ONLY = 0x50;
// Class requests.
const BULK_ONLY_RESET = 0xff;
const GET_MAX_LUN = 0xfe;

const CBW_SIGNATURE = 0x43425355;
const CBW_BYTES = 31;
const CBW_IN = 0x80;
const CSW_SIGNATURE = 0x53425355;
const CSW_BYTES = 13;
const STATUS_PASSED = 0;
const STATUS_FAILED = 1;

/** What one command may move: what a controller takes as one transfer. */
const MAX_BYTES = 65536;

class BulkOnly {
  private readonly endpointIn: number;
  private readonly endpointOut: number;
  private tag = 0;
  /** One command at a time. */
  private busy: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly usb: UsbDevice,
    private readonly iface: Interface,
  ) {
    const bulk = (dir: number) => iface.endpoints.find((e) => e.type === XFER_BULK && (e.address & 0x80) === dir);
    const [i, o] = [bulk(0x80), bulk(0)];
    if (i === undefined || o === undefined) throw new Error("it has no two bulk endpoints");
    this.endpointIn = i.address;
    this.endpointOut = o.address;
  }

  /** How many logical units it has. */
  async units(): Promise<number> {
    try {
      const b = await this.usb.controlIn(TYPE_CLASS | RECIPIENT_INTERFACE, GET_MAX_LUN, 0, this.iface.number, 1);
      return b.length < 1 ? 1 : Math.min(b[0] & 0xf, 15) + 1;
    } catch (e) {
      // (One that has only one may stall.)
      if (e instanceof UsbError && e.status === "stall") return 1;
      throw e;
    }
  }

  unit(lun: number): ScsiTransport {
    return {
      where: `USB ${this.usb.name}${lun > 0 ? ` unit ${lun}` : ""}`,
      maxBytes: MAX_BYTES,
      command: (cdb, dir, data, ms) => {
        const run = (): Promise<number> => this.checked(lun, cdb, dir, data, ms);
        const next = this.busy.then(run, run);
        this.busy = next.catch(() => undefined);
        return next;
      },
    };
  }

  /** A command; what it failed of (REQUEST SENSE says it) is thrown. */
  private async checked(lun: number, cdb: Uint8Array, dir: Direction, data: Uint8Array | null, ms: number): Promise<number> {
    const r = await this.recovered(lun, cdb, dir, data, ms);
    if (r.passed) return r.done;
    const sense = new Uint8Array(SENSE_BYTES);
    const c = new Uint8Array(6);
    c[0] = REQUEST_SENSE;
    c[4] = sense.length;
    if (!(await this.recovered(lun, c, "in", sense, ms)).passed) throw new Error("the command failed, and it doesn't say why");
    throw senseError(sense);
  }
  private async recovered(lun: number, cdb: Uint8Array, dir: Direction, data: Uint8Array | null, ms: number): Promise<{ passed: boolean; done: number }> {
    try {
      return await this.run(lun, cdb, dir, data, ms);
    } catch (e) {
      if (!this.usb.gone) await this.reset().catch(() => {});
      throw e;
    }
  }

  private async run(lun: number, cdb: Uint8Array, dir: Direction, data: Uint8Array | null, ms: number): Promise<{ passed: boolean; done: number }> {
    const length = data === null ? 0 : data.length;
    const tag = (this.tag = (this.tag + 1) >>> 0);
    const cbw = new Uint8Array(CBW_BYTES);
    const v = new DataView(cbw.buffer);
    v.setUint32(0, CBW_SIGNATURE, true);
    v.setUint32(4, tag, true);
    v.setUint32(8, length, true);
    cbw[12] = dir === "in" ? CBW_IN : 0;
    cbw[13] = lun;
    cbw[14] = cdb.length;
    cbw.set(cdb, 15);
    await this.usb.transfer(this.endpointOut, cbw, ms);
    if (data !== null && length > 0) {
      const endpoint = dir === "in" ? this.endpointIn : this.endpointOut;
      try {
        if (dir === "in") data.set(await this.usb.transfer(endpoint, length, ms));
        else await this.usb.transfer(endpoint, data, ms);
      } catch (e) {
        // (It has no more to say, or takes no more: the status says how much counted.)
        if (!(e instanceof UsbError && e.status === "stall")) throw e;
        await this.usb.clearHalt(endpoint);
      }
    }
    const csw = await this.status(ms);
    const s = new DataView(csw.buffer, csw.byteOffset, csw.length);
    if (csw.length !== CSW_BYTES || s.getUint32(0, true) !== CSW_SIGNATURE || s.getUint32(4, true) !== tag) throw new Error("its status makes no sense");
    const left = s.getUint32(8, true);
    if (csw[12] !== STATUS_PASSED && csw[12] !== STATUS_FAILED) throw new Error("a phase error");
    if (left > length) throw new Error(`its status says ${left} of ${length} bytes are left`);
    return { passed: csw[12] === STATUS_PASSED, done: length - left };
  }
  private async status(ms: number): Promise<Uint8Array> {
    try {
      return await this.usb.transfer(this.endpointIn, CSW_BYTES, ms);
    } catch (e) {
      if (!(e instanceof UsbError && e.status === "stall")) throw e;
      await this.usb.clearHalt(this.endpointIn);
      return this.usb.transfer(this.endpointIn, CSW_BYTES, ms);
    }
  }

  /** The reset recovery. */
  private async reset(): Promise<void> {
    await this.usb.controlOut(TYPE_CLASS | RECIPIENT_INTERFACE, BULK_ONLY_RESET, 0, this.iface.number);
    await this.usb.clearHalt(this.endpointIn);
    await this.usb.clearHalt(this.endpointOut);
  }
}

export const storageDriver: Driver = {
  name: "usb-storage",
  matches: [{ usb: { class: CLASS_STORAGE, subclass: SUBCLASS_SCSI, protocol: PROTOCOL_BULK_ONLY } }],
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const { device, interface: iface } = link;
    const bulk = new BulkOnly(device, iface);
    const drives: ScsiDrive[] = [];
    let state = "starting";
    const ready = (async () => {
      const units = await bulk.units();
      for (let lun = 0; lun < units; lun++) {
        const drive = new ScsiDrive(bulk.unit(lun), device.serial);
        drives.push(drive);
        await drive.start(dev);
      }
      state = "";
    })().catch((e: unknown) => {
      state = `failed: ${e instanceof Error ? e.message : String(e)}`;
      dev.problem = `usb-storage: ${e instanceof Error ? e.message : String(e)}`;
      print(`usb-storage ${dev.name}: ${dev.problem}`);
    });
    return {
      status: () => state || drives.map((d) => d.status()).join("; "),
      remove: () => {
        for (const d of drives) d.stop();
      },
      ready,
    };
  },
};
