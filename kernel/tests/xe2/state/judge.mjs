// Whether a batch makes sense: what Mesa's decoder read in it (mesa.mjs), held
// against what's in the GPU's memory (gpu.mjs) and what the shaders it names
// have to be told. The decoder only reads; what's missing, leads nowhere or
// doesn't go together is found here.
//
// Nothing of src/gfx/xe2/ is used: fields are by the decoder's names.
import { sizeOf } from "./tiles.mjs";

export function parse(text) {
  const commands = [];
  let command = null;
  let at = 0; // of the word that's being told of
  let state = 0; // and of the structure it's in
  for (const line of text.split("\n")) {
    let m;
    if ((m = /^0x([0-9a-f]+): {2}0x([0-9a-f]+): {2}(\S+)/.exec(line))) {
      command = {
        name: m[3],
        address: parseInt(m[1], 16),
        words: 1,
        fields: {},
        list: [],
        states: new Map(),
      };
      commands.push(command);
    } else if (
      (m = /^0x([0-9a-f]+): {2}0x[0-9a-f]+ : Dword (\d+)/.exec(line))
    ) {
      at = parseInt(m[1], 16);
      state = at - Number(m[2]) * 4;
    } else if (
      command !== null &&
      (m = /^ {4}(\S.*?): (-?[\w.]+)(?: \((.*)\))?$/.exec(line))
    ) {
      const value =
        m[3] ??
        (m[2] === "true" ? true : m[2] === "false" ? false : Number(m[2]));
      if (m[1] === "DWord Length") command.words = value + 2;
      if (at >= command.address && at < command.address + command.words * 4) {
        command.fields[m[1]] ??= value;
        command.list.push([m[1], value]);
      } else {
        let s = command.states.get(state);
        if (s === undefined) command.states.set(state, (s = {}));
        s[m[1]] ??= value;
      }
    } else if (
      /unknown (instruction|command)|bad (pointer|count)|unavailable/i.test(
        line,
      )
    )
      throw new Error(`the decoder: ${line}`);
  }
  return commands;
}

/**
 * What has to have been said before anything's drawn: a context may come from
 * anywhere. Mesa's decoder doesn't miss what isn't there, so this list is made
 * by what Mesa's drivers send (iris_state.c, anv's genX_*.c). Of that, ours
 * leaves out on purpose:
 *
 * - 3DSTATE_CPS_POINTERS: only anv sends it; no pixels are shaded coarsely
 *   (3DSTATE_PS_EXTRA doesn't say so).
 * - 3DSTATE_BTD, STATE_COMPUTE_MODE: ray tracing's and compute shaders'.
 * - CS_DEBUG_MODE2 (a register): how constants that are pushed are addressed;
 *   nothing's pushed.
 * - 3DSTATE_POLY_STIPPLE_PATTERN, 3DSTATE_LINE_STIPPLE: nothing's stippled
 *   (3DSTATE_WM, which is needed, says so).
 */
const NEEDED = `
  STATE_BASE_ADDRESS 3DSTATE_BINDING_TABLE_POOL_ALLOC
  STATE_SYSTEM_MEM_FENCE_ADDRESS 3DSTATE_3D_MODE
  3DSTATE_DRAWING_RECTANGLE_FAST 3DSTATE_SAMPLE_PATTERN
  3DSTATE_AA_LINE_PARAMETERS 3DSTATE_WM_CHROMAKEY 3DSTATE_WM_HZ_OP
  3DSTATE_POLY_STIPPLE_OFFSET 3DSTATE_MESH_CONTROL 3DSTATE_TASK_CONTROL
  3DSTATE_PUSH_CONSTANT_ALLOC_VS 3DSTATE_PUSH_CONSTANT_ALLOC_HS
  3DSTATE_PUSH_CONSTANT_ALLOC_DS 3DSTATE_PUSH_CONSTANT_ALLOC_GS
  3DSTATE_CONSTANT_ALL 3DSTATE_BINDING_TABLE_POINTERS_VS
  3DSTATE_BINDING_TABLE_POINTERS_HS 3DSTATE_BINDING_TABLE_POINTERS_DS
  3DSTATE_BINDING_TABLE_POINTERS_GS 3DSTATE_BINDING_TABLE_POINTERS_PS
  3DSTATE_VIEWPORT_STATE_POINTERS_CC 3DSTATE_VIEWPORT_STATE_POINTERS_SF_CLIP
  3DSTATE_URB_ALLOC_VS 3DSTATE_URB_ALLOC_HS 3DSTATE_URB_ALLOC_DS
  3DSTATE_URB_ALLOC_GS 3DSTATE_BLEND_STATE_POINTERS 3DSTATE_CC_STATE_POINTERS
  3DSTATE_MULTISAMPLE 3DSTATE_SAMPLE_MASK 3DSTATE_VS 3DSTATE_HS 3DSTATE_TE
  3DSTATE_DS 3DSTATE_GS 3DSTATE_PS 3DSTATE_PS_EXTRA 3DSTATE_STREAMOUT
  3DSTATE_CLIP 3DSTATE_RASTER 3DSTATE_SF 3DSTATE_WM 3DSTATE_SBE
  3DSTATE_SBE_SWIZ 3DSTATE_PS_BLEND 3DSTATE_WM_DEPTH_STENCIL
  3DSTATE_DEPTH_BOUNDS 3DSTATE_SCISSOR_STATE_POINTERS 3DSTATE_DEPTH_BUFFER
  3DSTATE_STENCIL_BUFFER 3DSTATE_HIER_DEPTH_BUFFER 3DSTATE_VF_TOPOLOGY
  3DSTATE_VERTEX_ELEMENTS 3DSTATE_VF_INSTANCING 3DSTATE_VF_SGVS
  3DSTATE_VF_SGVS_2 3DSTATE_VF_STATISTICS 3DSTATE_VF 3DSTATE_VFG
  3DSTATE_PRIMITIVE_REPLICATION`
  .trim()
  .split(/\s+/);

/**
 * `shaders`: all there are that may be drawn with. Gives what's drawn, for
 * each draw the names its shaders may have; throws at the first thing that's wrong.
 */
export function judge(commands, gpu, shaders) {
  const now = new Map();
  const draws = [];
  let dirty = false; // whether something was drawn that isn't written back
  const drawnTo = new Set();
  // (What a batch that's refused says of the memory isn't so.)
  const lays = gpu.lays.copy();
  const no = (what) => {
    throw new Error(`${what} (draw ${draws.length + 1})`);
  };
  /** A command's fields; one the decoder doesn't know by that name is an error of ours. */
  const known = (c) =>
    new Proxy(c.fields, {
      get: (f, name) =>
        name in f
          ? f[name]
          : no(`${c.name} has no ${String(name)}: ${Object.keys(f)}`),
      has: (f, name) => name in f,
    });
  const get = (name) =>
    now.has(name) ? known(now.get(name)) : no(`no ${name}`);
  const code = new Map(
    shaders.map((s) => [
      s,
      Buffer.from(s.code.buffer, s.code.byteOffset, s.code.byteLength),
    ]),
  );
  /** Those it may be: some have the same code. */
  const shadersAt = (address, stage) => {
    const there = gpu.at(address) ?? no(`no memory at ${address}`);
    const all = [...code].filter(
      ([s, bytes]) =>
        s.stage === stage && there.subarray(0, bytes.length).equals(bytes),
    );
    if (all.length === 0)
      no(`no ${stage} shader is at 0x${address.toString(16)}`);
    return all.map(([s]) => s);
  };
  /** That all of it is bound. */
  const covered = (address, size, what) => {
    const there = gpu.at(address);
    if (there === null || there.length < size)
      no(
        `${what}: ${size} bytes at 0x${address.toString(16)} aren't all there`,
      );
  };
  /** That a picture lies as the hardware has them, all of it there, and as everybody else says it does. */
  const lies = (p, what) => {
    if (p.bytes === undefined) no(`${what}: texels of format ${p.format}`);
    covered(p.address, sizeOf(p), what);
    if (gpu.where(p.address) !== "vram") no(`${what} isn't in video memory`);
    lays.say(p);
  };

  for (const c of commands) {
    now.set(c.name, c);
    if (c.name === "PIPE_CONTROL") {
      const f = known(c);
      // (One command that does both forgets first.)
      if (f["Texture Cache Invalidation Enable"] && !dirty) drawnTo.clear();
      // It's in memory only once something that's written after it is.
      if (
        f["Render Target Cache Flush Enable"] &&
        f["Command Streamer Stall Enable"] &&
        f["Post Sync Operation"] === "Write Immediate Data"
      )
        dirty = false;
      if (f["Post Sync Operation"] !== "No Write")
        covered(f.Address, 8, "a pipe control's write");
      continue;
    }
    if (c.name === "MI_STORE_REGISTER_MEM")
      covered(known(c)["Memory Address"], 4, "a register's");
    if (!c.name.startsWith("3DPRIMITIVE")) continue;

    // ------------------------------------------------ a draw
    for (const name of NEEDED) if (!now.has(name)) no(`nobody said ${name}`);
    const base = get("STATE_BASE_ADDRESS");
    const dynamic = base["Dynamic State Base Address"];
    const surfaces = base["Surface State Base Address"];
    const instructions = base["Instruction Base Address"];
    const pool = get("3DSTATE_BINDING_TABLE_POOL_ALLOC");
    const tables = pool["Binding Table Pool Base Address"];
    const room = pool["Binding Table Pool Buffer Size"] * 4096;
    for (const [address, what] of [
      [dynamic, "dynamic state"],
      [surfaces, "surfaces"],
      [tables, "binding tables"],
      [instructions, "instructions"],
    ])
      if (address % 4096 !== 0 || gpu.at(address) === null)
        no(`${what} at ${address}`);
    const state = (offset, size, align, what) => {
      if (offset % align !== 0) no(`${what} at ${offset}`);
      if (offset + size > base["Dynamic State Buffer Size"] * 4096)
        no(`${what} beyond the dynamic state`);
      covered(dynamic + offset, size, what);
      return gpu.at(dynamic + offset);
    };
    const [vs, ps, extra, sbe, clip, urb, ms] = [
      "3DSTATE_VS",
      "3DSTATE_PS",
      "3DSTATE_PS_EXTRA",
      "3DSTATE_SBE",
      "3DSTATE_CLIP",
      "3DSTATE_URB_ALLOC_VS",
      "3DSTATE_MULTISAMPLE",
    ].map(get);
    const vertices = shadersAt(
      instructions + vs["Kernel Start Pointer"],
      "vertex",
    );
    const fragments = shadersAt(
      instructions + ps["Kernel Start Pointer 0"],
      "fragment",
    );
    const [[v], [p]] = [vertices, fragments];
    const samples = 2 ** Number(ms["Number of Multisamples"]);
    const same = (what, a, b) => {
      if (a !== b)
        no(`${what}: ${a}, not ${b} (${v.entryPoint}, ${p.entryPoint})`);
    };

    // The vertex shader: its threads begin as its code expects.
    same("VS Enable", vs.Enable, true);
    same("VS start", vs["Dispatch GRF Start Register For URB Data"], v.start);
    same("VS table", vs["Binding Table Entry Count"], v.surfaces.length);
    const { attributes, system, outputs, entrySlots } = v.vertex;
    const elements = now
      .get("3DSTATE_VERTEX_ELEMENTS")
      .list.filter(([k]) => k === "Source Element Format").length;
    same(
      "elements",
      elements,
      Math.max(1, attributes.length + (system ? 1 : 0)),
    );
    same(
      "VS reads",
      vs["Vertex URB Entry Read Length"],
      Math.ceil(elements / 2),
    );
    if (v.mesa !== undefined)
      same(
        "Mesa's length",
        vs["Vertex URB Entry Read Length"],
        v.mesa.urb_read_length,
      );
    const [ids, more] = [get("3DSTATE_VF_SGVS"), get("3DSTATE_VF_SGVS_2")];
    for (const [f, enable, offset] of [
      [ids, "VertexID Enable", "VertexID Element Offset"],
      [ids, "InstanceID Enable", "InstanceID Element Offset"],
      [more, "XP0 Enable", "XP0 Element Offset"],
      [more, "XP1 Enable", "XP1 Element Offset"],
    ]) {
      if (f[enable] === undefined)
        no(`the decoder has no ${enable}: ${Object.keys(f)}`);
      same(enable, Boolean(f[enable]), system);
      if (system) same(offset, f[offset], attributes.length);
    }
    const [size, entries, start] = [
      urb["VS URB Entry Allocation Size"] + 1,
      urb["VS Number of URB Entries Slice0"],
      urb["VS URB Starting Address Slice0"],
    ];
    if (size * 4 < entrySlots)
      no(`vertices of ${size} * 64 bytes for ${entrySlots} slots`);
    if (entries < 64 || start * 8192 + entries * size * 64 > 768 * 1024)
      no(`${entries} vertices from ${start}`);

    // The fragment shader.
    const f = p.fragment;
    same("PS kernel", ps["Kernel 0 Enable"], true);
    same("PS width", ps["Kernel[0] : SIMD Width"], "SIMD16");
    same(
      "PS start",
      ps["Dispatch GRF Start Register For Constant/Setup Data 0"],
      p.start,
    );
    same("PS table", ps["Binding Table Entry Count"], p.surfaces.length);
    same("PS valid", extra["Pixel Shader Valid"], true);
    same("kills", extra["Pixel Shader Kills Pixel"], f.kills);
    same("omask", extra["oMask Present to Render Target"], f.sampleMask);
    same("z", extra["Pixel Shader Uses Source Depth"], f.depth);
    same("w", extra["Pixel Shader Uses Source W"], f.w);
    const bary = now
      .get("3DSTATE_WM")
      .list.find(([k]) => k === "Barycentric Interpolation Mode")[1];
    const modes = { 0: 0, BIM_PERSPECTIVE_PIXEL: 1, BIM_LINEAR_PIXEL: 8 };
    same(
      "barycentrics",
      modes[bary] ?? bary,
      (f.perspective ? 1 : 0) | (f.linear ? 8 : 0),
    );
    same("linear", clip["Non-Perspective Barycentric Enable"], f.linear);
    // (The yardstick's code does that, as xe2c.c doesn't have Mesa leave it out: it mustn't run on the card.)
    if (f.sampleMask && samples === 1 && p.mesa === undefined)
      no("a sample mask for one sample");
    same("varyings", sbe["Number of SF Output Attributes"], f.inputs.length);
    const sources = now
      .get("3DSTATE_SBE_SWIZ")
      .list.filter(([k]) => k === "Source Attribute");
    f.inputs.forEach(({ location, flat }, i) => {
      const source = sources[i][1];
      const slot = 2 + outputs.indexOf(location);
      if (slot < 2) no(`varying ${location} isn't written`);
      const from = sbe["Vertex URB Entry Read Offset"] * 2;
      same(`varying ${location}`, source + from, slot);
      if (slot >= from + sbe["Vertex URB Entry Read Length"] * 2)
        no(`varying ${location} isn't read`);
      same(
        "flat",
        Math.floor(sbe["Constant Interpolation Enable"] / 2 ** i) % 2 === 1,
        flat,
      );
    });

    // What's bound: every entry of both tables.
    const targets = [];
    for (const [stage, s] of [
      ["VS", v],
      ["PS", p],
    ]) {
      if (s.surfaces.length > 0) {
        const pointer = get(`3DSTATE_BINDING_TABLE_POINTERS_${stage}`)[
          `Pointer to ${stage} Binding Table`
        ];
        const size = s.surfaces.length * 4;
        if (pointer + size > room) no("a binding table beyond the pool");
        covered(tables + pointer, size, "a binding table");
        const table = gpu.at(tables + pointer);
        s.surfaces.forEach((use, i) => {
          const offset = table.readUInt32LE(i * 4);
          if (offset === 0 || offset % 64 !== 0)
            no(`${stage}'s surface ${i} at ${offset}`);
          covered(surfaces + offset, 64, "a surface's state");
          const t = surface(gpu.at(surfaces + offset));
          const what = `${stage}'s ${use.kind} ${i}`;
          const buffer = use.kind === "uniform" || use.kind === "storage";
          if (use.kind === "target" && t.type === 7)
            return void targets.push(null);
          same(`${what}: type`, t.type, buffer ? 4 : 1);
          same(`${what}: MOCS`, t.mocs, 2);
          if (buffer) covered(t.address, t.elements, what);
          else lies(t, what);
          if (use.kind === "target") {
            targets.push(t);
            same(`${what}: samples`, t.samples, samples);
            dirty = true;
            drawnTo.add(t.address);
          } else if (!buffer && drawnTo.has(t.address))
            no(
              `${what} is read, and its caches weren't written back since it was drawn`,
            );
        });
      }
      if (s.samplers.length > 0) {
        const pointer = get(`3DSTATE_SAMPLER_STATE_POINTERS_${stage}`)[
          `Pointer to ${stage} Sampler State`
        ];
        state(pointer, 16 * s.samplers.length, 32, "samplers");
      }
      const scratch = (stage === "VS" ? vs : ps)["Scratch Space Buffer"];
      same(
        `${stage} scratch`,
        scratch !== undefined && (scratch > 0 || s.scratch > 0),
        s.scratch > 0,
      );
      if (s.scratch > 0) {
        const t = surface(gpu.at(surfaces + scratch * 64));
        same("scratch type", t.type, 6);
        if (t.pitch < s.scratch || t.pitch % 64 !== 0)
          no(`threads have ${t.pitch} bytes, not ${s.scratch}`);
        same("scratch threads", t.elements, 20 * 128);
        covered(t.address, t.pitch * t.elements, "scratch memory");
      }
    }
    const [first] = targets;

    // Depth, where there's a test of it, of the same size.
    const depth = get("3DSTATE_DEPTH_BUFFER");
    const test = get("3DSTATE_WM_DEPTH_STENCIL");
    if (test["Depth Test Enable"]) {
      same("depth", depth["Surface Type"], "SURFTYPE_2D");
      same("depth's width", depth.Width + 1, first?.width);
      same("depth's height", depth.Height + 1, first?.height);
    }
    if (depth["Surface Type"] === "SURFTYPE_2D")
      lies(
        {
          ...{ bytes: 4, samples, between: true },
          tiling: depth["Tiled Mode"],
          pitch: depth["Surface Pitch"] + 1,
          layer: depth["Surface QPitch"] * 4,
          width: depth.Width + 1,
          height: depth.Height + 1,
          address: depth["Surface Base Address"],
        },
        "depth",
      );
    // (They're drawn to at once, a pixel of one with that of another.)
    for (const t of targets)
      if (t !== null) {
        same("a target's width", t.width, first?.width);
        same("a target's height", t.height, first?.height);
      }
    if (test["Depth Buffer Write Enable"] && !test["Depth Test Enable"])
      no("depth is written without a test");

    // The rest of what's in the dynamic state.
    state(
      get("3DSTATE_VIEWPORT_STATE_POINTERS_CC")["CC Viewport Pointer"],
      8,
      32,
      "the depths there are",
    );
    const view = state(
      get("3DSTATE_VIEWPORT_STATE_POINTERS_SF_CLIP")[
        "SF Clip Viewport Pointer"
      ],
      64,
      64,
      "the viewport",
    );
    if (first != null) {
      same("viewport's width", view.readFloatLE(13 * 4), first.width - 1);
      same("viewport's height", view.readFloatLE(15 * 4), first.height - 1);
    }
    state(
      get("3DSTATE_SCISSOR_STATE_POINTERS")["Scissor Rect Pointer"],
      8,
      64,
      "the scissor",
    );
    state(
      get("3DSTATE_CC_STATE_POINTERS")["Color Calc State Pointer"],
      24,
      64,
      "the blend constants",
    );
    state(
      get("3DSTATE_BLEND_STATE_POINTERS")["Blend State Pointer"],
      4 + 8 * Math.max(1, targets.length),
      64,
      "blending",
    );

    // What's drawn is in the buffers it's drawn from.
    const d = known(c);
    const [count, from] = [
      d["Vertex Count Per Instance"],
      d["Start Vertex Location"],
    ];
    let last = from + count - 1;
    if (d["Vertex Access Type"] === "RANDOM") {
      const ib = get("3DSTATE_INDEX_BUFFER");
      if (count * 4 > ib["Buffer Size"])
        no(`${count} indices of ${ib["Buffer Size"]} bytes`);
      covered(ib["Buffer Starting Address"], ib["Buffer Size"], "indices");
      const all = gpu.at(ib["Buffer Starting Address"]);
      last = 0;
      for (let i = 0; i < count; i++)
        last = Math.max(last, all.readUInt32LE(i * 4));
    }
    same("first vertex", d["Extended Parameter 0"], from);
    if (attributes.length > 0) {
      const vb = get("3DSTATE_VERTEX_BUFFERS");
      covered(vb["Buffer Starting Address"], vb["Buffer Size"], "vertices");
      if ((last + 1) * vb["Buffer Pitch"] > vb["Buffer Size"])
        no(`vertex ${last} is beyond ${vb["Buffer Size"]} bytes`);
    }
    if (count < 1 || d["Instance Count"] < 1) no("nothing's drawn");
    draws.push(
      vertices.flatMap((a) =>
        fragments.map((b) => `${a.entryPoint} ${b.entryPoint} ${samples}`),
      ),
    );
  }
  if (commands.at(-1)?.name !== "MI_BATCH_BUFFER_END")
    no("the batch has no end");
  if (dirty) no("what was drawn isn't written back at the end");
  gpu.lays = lays;
  return draws;
}

/** Bytes of a texel, by its format's number. */
const BYTES = { 0: 16, 2: 16, 132: 8, 192: 4, 207: 4, 216: 4, 320: 1 };
/** A surface's state, by the hardware's own layout: as far as it's needed here (a picture's as tiles.mjs has them). */
function surface(b) {
  const w = (i) => b.readUInt32LE(i * 4);
  const [width, height] = [(w(2) & 0x3fff) + 1, ((w(2) >>> 16) & 0x3fff) + 1];
  const format = (w(0) >>> 18) & 0x1ff;
  return {
    type: w(0) >>> 29,
    format,
    bytes: BYTES[format],
    mocs: (w(1) >>> 24) & 0x7f,
    tiling: ["LINEAR", "TILE64", "XMAJOR", "TILE4"][(w(0) >>> 12) & 3],
    width,
    height,
    pitch: (w(3) & 0x3ffff) + 1,
    layer: (w(1) & 0x7fff) * 4,
    samples: 2 ** ((w(4) >>> 3) & 7),
    between: false,
    elements: width - 1 + (height - 1) * 128 + (w(3) >>> 21) * 2 ** 21 + 1,
    address: w(8) + w(9) * 2 ** 32,
  };
}
