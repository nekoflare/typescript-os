// A GPU by virgl's commands (src/gpu/virgl.ts) on the host, for the tests:
// virglrenderer's own test server (virgl_test_server), which draws with the
// host's GPU, spoken to over its socket (vtest_protocol.h). Commands and
// shaders are carried out as QEMU's virtio-gpu-gl does, by the same library.
//
//   const gpu = await openVtest();
//   ...
//   gpu.close();
//
// What the server complains of (a shader GLSL won't take) is on its standard
// error; `complaints` has it.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResourceDesc, Transfer } from "../../src/posix/renderer.ts";
import type { GpuMemory, Virgl } from "../../src/gpu/virgl.ts";

const RESOURCE_CREATE = 2;
const RESOURCE_UNREF = 3;
const TRANSFER_GET = 4;
const TRANSFER_PUT = 5;
const SUBMIT_CMD = 6;
const RESOURCE_BUSY_WAIT = 7;
const CREATE_RENDERER = 8;
const GET_CAPS2 = 9;

class Vtest implements Virgl {
  capabilities: Uint8Array = new Uint8Array(0);
  /** (The server doesn't have our memory.) */
  readonly copies = false;
  readonly show = null;
  /** What the server said on its standard error. */
  complaints = "";
  private readonly resources = new Map<
    number,
    { desc: ResourceDesc; memory: GpuMemory | undefined }
  >();
  private last = 0;
  /** What came and nobody took yet, and how much that is. */
  private got: Buffer[] = [];
  private there = 0;
  private wanted: { bytes: number; take: (b: Buffer) => void }[] = [];
  private broken: Error | null = null;
  private failed: ((e: Error) => void)[] = [];

  constructor(
    private readonly socket: Socket,
    private readonly server: ChildProcess,
    private readonly folder: string,
  ) {
    server.stderr!.on("data", (d: Buffer) => (this.complaints += d));
    server.stdout!.on("data", (d: Buffer) => (this.complaints += d));
    socket.on("data", (d) => {
      this.got.push(d as Buffer);
      this.there += d.length;
      while (this.wanted.length > 0 && this.there >= this.wanted[0].bytes) {
        const { bytes, take } = this.wanted.shift()!;
        take(this.next(bytes));
      }
    });
    const end = (): void => {
      this.broken ??= new Error(`the test server hung up: ${this.complaints}`);
      for (const f of this.failed) f(this.broken);
    };
    socket.on("close", end);
    socket.on("error", end);
  }

  private send(id: number, words: ArrayLike<number>, data?: Uint8Array): void {
    if (this.broken !== null) return;
    // (A creation's length is the name's, in bytes; the others' are in words.)
    const more = data === undefined ? 0 : Math.ceil(data.length / 4);
    const head = Uint32Array.from([words.length + more, id]);
    this.socket.write(new Uint8Array(head.buffer));
    this.socket.write(new Uint8Array(Uint32Array.from(words).buffer));
    // (What's transferred isn't rounded up to words.)
    if (data !== undefined) this.socket.write(data.slice());
  }
  /** The next bytes of what came: put together once, when there are enough. */
  private next(bytes: number): Buffer {
    const all = this.got.length === 1 ? this.got[0] : Buffer.concat(this.got);
    this.got = [all.subarray(bytes)];
    this.there -= bytes;
    return all.subarray(0, bytes);
  }
  private receive(bytes: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      if (this.broken !== null) return reject(this.broken);
      this.failed.push(reject);
      const take = (b: Buffer): void => {
        this.failed.splice(this.failed.indexOf(reject), 1);
        resolve(Buffer.from(b));
      };
      if (this.wanted.length === 0 && this.there >= bytes)
        take(this.next(bytes));
      else this.wanted.push({ bytes, take });
    });
  }

  async start(): Promise<void> {
    const name = new TextEncoder().encode("tsos\0");
    this.socket.write(
      new Uint8Array(Uint32Array.from([name.length, CREATE_RENDERER]).buffer),
    );
    this.socket.write(name);
    this.send(GET_CAPS2, []);
    const head = await this.receive(8);
    this.capabilities = new Uint8Array(
      await this.receive((head.readUInt32LE(0) - 1) * 1),
    );
  }

  memory(bytes: number): GpuMemory {
    return { bytes: new Uint8Array(Math.ceil(bytes / 4096) * 4096) };
  }
  free(): void {}

  create(d: ResourceDesc, memory?: GpuMemory): number {
    const n = ++this.last;
    this.resources.set(n, { desc: d, memory });
    this.send(RESOURCE_CREATE, [
      n,
      d.target,
      d.format,
      d.bind,
      d.width,
      d.height,
      d.depth,
      d.layers,
      d.lastLevel,
      d.samples,
    ]);
    return n;
  }
  destroy(n: number): void {
    if (this.resources.delete(n)) this.send(RESOURCE_UNREF, [n]);
  }
  submit(commands: Uint32Array): void {
    this.send(SUBMIT_CMD, commands);
  }

  /** How much of the memory a transfer takes: strides of 0 are only a buffer's here. */
  private extent(n: number, t: Transfer): [Uint8Array, number] {
    const r = this.resources.get(n);
    if (r?.memory === undefined) throw new Error(`resource ${n} has no memory`);
    const { box: b, stride, layerStride } = t;
    let bytes = b.w;
    if (r.desc.target !== 0) {
      if (stride === 0) throw new Error("a texture's transfer has a stride");
      bytes = b.d > 1 ? (layerStride || stride * b.h) * b.d : stride * b.h;
      // (The last row ends where the box does, and not a stride on.)
      const rest = r.memory.bytes.length - t.offset;
      if (b.d === 1 && bytes - stride < rest) bytes = Math.min(bytes, rest);
    }
    if (t.offset + bytes > r.memory.bytes.length)
      throw new Error(`resource ${n}: a transfer past its memory's end`);
    return [r.memory.bytes, bytes];
  }
  private transfer(id: number, n: number, t: Transfer, bytes: number) {
    const { box: b, level, stride, layerStride } = t;
    const words = [n, level, stride, layerStride];
    words.push(b.x, b.y, b.z, b.w, b.h, b.d, bytes);
    return { id, words };
  }
  upload(n: number, t: Transfer): void {
    const [memory, bytes] = this.extent(n, t);
    const { id, words } = this.transfer(TRANSFER_PUT, n, t, bytes);
    this.send(id, words, memory.subarray(t.offset, t.offset + bytes));
  }
  async download(n: number, t: Transfer): Promise<void> {
    const [memory, bytes] = this.extent(n, t);
    const { id, words } = this.transfer(TRANSFER_GET, n, t, bytes);
    this.send(id, words);
    memory.set(await this.receive(bytes), t.offset);
  }
  async finished(): Promise<void> {
    this.send(RESOURCE_BUSY_WAIT, [0, 1]);
    await this.receive(12);
  }
  hide(): void {}
  close(): void {
    this.broken = new Error("closed");
    this.socket.destroy();
    this.server.kill();
    rmSync(this.folder, { recursive: true, force: true });
  }
}

/** Starts a server and speaks to it; throws if there's none (virglrenderer's virgl_test_server), or no GPU. */
export async function openVtest(): Promise<Vtest> {
  const folder = mkdtempSync(join(tmpdir(), "vtest-"));
  const path = join(folder, "socket");
  const server = spawn(
    "virgl_test_server",
    ["--no-fork", "--use-egl-surfaceless", "--socket-path", path],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } },
  );
  // (A test that's cut short, or that fails, leaves none behind.)
  const end = (): void => {
    server.kill();
    rmSync(folder, { recursive: true, force: true });
  };
  process.on("exit", end);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(signal, () => process.exit(1));
  let gone = false;
  server.on("error", () => (gone = true));
  server.on("exit", () => (gone = true));
  for (let i = 0; !existsSync(path); i++) {
    if (gone || i > 500) throw new Error("virgl_test_server didn't start");
    await new Promise((r) => setTimeout(r, 10));
  }
  const socket = connect(path);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  const v = new Vtest(socket, server, folder);
  await v.start();
  return v;
}
export type { Vtest };
