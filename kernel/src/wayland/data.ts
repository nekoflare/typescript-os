// What clients give each other: the clipboard, the primary selection, and
// drag and drop. The data itself goes from one to the other through a file
// (a pipe) that the taker sends along.
import type { OpenFile } from "@/posix/vfs";
import type {
  wl_data_device,
  wl_data_device_manager,
  wl_data_offer,
  wl_data_source,
  zwp_primary_selection_device_manager_v1,
  zwp_primary_selection_device_v1,
  zwp_primary_selection_source_v1,
} from "./protocols";
import {
  wl_data_device as deviceType,
  wl_data_offer as offerType,
  wl_data_source as sourceType,
  zwp_primary_selection_device_v1 as primaryDeviceType,
  zwp_primary_selection_offer_v1 as primaryOfferType,
  zwp_primary_selection_source_v1 as primarySourceType,
} from "./protocols";
import { CursorRole } from "./seat";
import type { Grab, Seat } from "./seat";
import type { Server } from "./server";
import { Surface } from "./surface";
import type { Client, Resource } from "./wire";

// Drag and drop's actions.
const COPY = 1;
const MOVE = 2;
const ASK = 4;
/** wl_data_device's and wl_data_source's errors. */
const ROLE = 0;
const INVALID_ACTION_MASK = 0;
/** Types one source can have. */
const TYPES = 256;

type Device = Resource<typeof wl_data_device>;
type Offer = Resource<typeof wl_data_offer>;

/** What a client has to give. */
class Source {
  readonly types: string[] = [];
  actions = 0;
  constructor(
    readonly resource:
      | Resource<typeof wl_data_source>
      | Resource<typeof zwp_primary_selection_source_v1>,
  ) {
    resource.data = this;
  }
  offer(type: string): void {
    if (this.types.length >= TYPES)
      this.resource.client.refuse("too many types");
    this.types.push(type);
  }
  /** Writes it, as that type, into a file. */
  send(type: string, file: OpenFile): void {
    this.resource.client.event(this.resource as unknown as Resource, "send", [
      type,
      file,
    ]);
  }
  cancelled(): void {
    if (this.resource.alive)
      this.resource.client.event(
        this.resource as unknown as Resource,
        "cancelled",
        [],
      );
  }
  /** Drag and drop's. */
  get drag(): Resource<typeof wl_data_source> {
    return this.resource as Resource<typeof wl_data_source>;
  }
}

export class Data {
  private selection: Source | null = null;
  private primary: Source | null = null;

  constructor(private readonly server: Server) {}

  bind(r: Resource<typeof wl_data_device_manager>): void {
    r.on({
      create_data_source: (id) => {
        const s: Resource<typeof wl_data_source> = r.make(sourceType, id);
        const source = new Source(s);
        s.on({
          offer: (t) => source.offer(t),
          set_actions: (a) => {
            if (a & ~(COPY | MOVE | ASK))
              s.error(INVALID_ACTION_MASK, "invalid actions");
            source.actions = a;
          },
        }).onEnd(() => {
          if (this.selection === source) this.setSelection(null);
        });
      },
      get_data_device: (id, seat) => {
        const d: Device = r.make(deviceType, id, seat.data);
        d.on({
          set_selection: (s, _serial) =>
            this.select(r.client, s === null ? null : s.as(Source), (x) =>
              this.setSelection(x),
            ),
          start_drag: (s, origin, icon, _serial) =>
            this.startDrag(
              d,
              s === null ? null : s.as(Source),
              origin.as(Surface),
              icon === null ? null : icon.as(Surface),
            ),
        });
        if (this.server.seat.keysClient === r.client) this.sendSelection(d);
      },
    });
  }
  bindPrimary(
    r: Resource<typeof zwp_primary_selection_device_manager_v1>,
  ): void {
    r.on({
      create_source: (id) => {
        const s: Resource<typeof zwp_primary_selection_source_v1> = r.make(
          primarySourceType,
          id,
        );
        const source = new Source(s);
        s.on({ offer: (t) => source.offer(t) }).onEnd(() => {
          if (this.primary === source) this.setPrimary(null);
        });
      },
      get_device: (id, _seat) => {
        const d: Resource<typeof zwp_primary_selection_device_v1> = r.make(
          primaryDeviceType,
          id,
        );
        d.on({
          set_selection: (s, _serial) =>
            this.select(r.client, s === null ? null : s.as(Source), (x) =>
              this.setPrimary(x),
            ),
        });
        if (this.server.seat.keysClient === r.client) this.sendPrimary(d);
      },
    });
  }

  // ------------------------------------------------------------ selections

  /** Only who has the keyboard changes a selection. */
  private select(
    c: Client,
    s: Source | null,
    set: (s: Source | null) => void,
  ): void {
    if (this.server.seat.keysClient === c) set(s);
    else s?.cancelled();
  }
  private setSelection(s: Source | null): void {
    if (s === this.selection) return;
    this.selection?.cancelled();
    this.selection = s;
    const c = this.server.seat.keysClient;
    if (c !== null)
      for (const d of [...c.all(deviceType)]) this.sendSelection(d);
  }
  private setPrimary(s: Source | null): void {
    if (s === this.primary) return;
    this.primary?.cancelled();
    this.primary = s;
    const c = this.server.seat.keysClient;
    if (c !== null)
      for (const d of [...c.all(primaryDeviceType)]) this.sendPrimary(d);
  }
  /** A client has the keyboard: it's told what there is. */
  focused(c: Client): void {
    for (const d of [...c.all(deviceType)]) this.sendSelection(d);
    for (const d of [...c.all(primaryDeviceType)]) this.sendPrimary(d);
  }
  private sendSelection(d: Device): void {
    const s = this.selection;
    if (s === null) return d.send("selection", null);
    const o: Offer = d.client.makeOwn(offerType, d.version);
    o.on({ receive: (t, f) => this.give(s, t, f) });
    d.send("data_offer", o.id);
    for (const t of s.types) o.send("offer", t);
    d.send("selection", o as unknown as Resource);
  }
  private sendPrimary(
    d: Resource<typeof zwp_primary_selection_device_v1>,
  ): void {
    const s = this.primary;
    if (s === null) return d.send("selection", null);
    const o = d.client.makeOwn(primaryOfferType, d.version);
    o.on({ receive: (t, f) => this.give(s, t, f) });
    d.send("data_offer", o.id);
    for (const t of s.types) o.send("offer", t);
    d.send("selection", o as unknown as Resource);
  }
  private give(s: Source, type: string, file: OpenFile): void {
    if (s.resource.alive) s.send(type, file);
    file.unref();
  }

  // ------------------------------------------------------------ drag and drop

  private startDrag(
    d: Device,
    source: Source | null,
    origin: Surface,
    icon: Surface | null,
  ): void {
    const seat = this.server.seat;
    let role: CursorRole | null = null;
    if (icon !== null) {
      role = new CursorRole(seat, icon, "wl_data_device-icon");
      icon.setRole(role, () => d.error(ROLE, "the icon has another role"));
    }
    if (!seat.mayDrag(origin)) {
      source?.cancelled();
      return;
    }
    seat.startGrab(
      new Drag(this.server, seat, source, origin.resource.client),
      role,
    );
  }
  /** Hands a file to a source, for a drag's offer. */
  static give(s: Source, type: string, file: OpenFile): void {
    if (s.resource.alive) s.send(type, file);
    file.unref();
  }
}

/** Something's being dragged. */
class Drag implements Grab {
  private target: Surface | null = null;
  private offer: Offer | null = null;
  /** What the target makes of it. */
  private accepted = false;
  private action = 0;

  constructor(
    private readonly server: Server,
    private readonly seat: Seat,
    private readonly source: Source | null,
    /** Whose it is, where nobody else gets it. */
    private readonly owner: Client,
  ) {}

  private devices(): Device[] {
    return this.target === null
      ? []
      : [...this.target.resource.client.all(deviceType)];
  }
  motion(surface: Surface | null, x: number, y: number): void {
    const to =
      surface !== null &&
      surface.alive &&
      (this.source !== null || surface.resource.client === this.owner)
        ? surface
        : null;
    if (to !== this.target) {
      this.leave();
      this.target = to;
      if (to === null) return;
      const serial = this.server.serial();
      for (const d of this.devices())
        d.send(
          "enter",
          serial,
          to.resource as unknown as Resource,
          x,
          y,
          this.makeOffer(d) as unknown as Resource | null,
        );
      return;
    }
    const t = Math.floor(this.server.now()) >>> 0;
    for (const d of this.devices()) d.send("motion", t, x, y);
  }
  private makeOffer(d: Device): Offer | null {
    const s = this.source;
    if (s === null || !s.resource.alive) return null;
    const o: Offer = d.client.makeOwn(offerType, d.version);
    this.offer = o;
    this.accepted = false;
    this.action = 0;
    o.on({
      accept: (_serial, type) => {
        if (this.offer !== o) return;
        this.accepted = type !== null;
        if (s.resource.alive) s.drag.send("target", type);
      },
      receive: (t, f) => Data.give(s, t, f),
      set_actions: (actions, preferred) => {
        const both = actions & s.actions;
        const action =
          both & preferred
            ? preferred
            : both & COPY
              ? COPY
              : both & MOVE
                ? MOVE
                : both & ASK
                  ? ASK
                  : 0;
        if (action === this.action) return;
        this.action = action;
        o.send("action", action);
        if (s.resource.alive) s.drag.send("action", action);
      },
      finish: () => {
        if (s.resource.alive) s.drag.send("dnd_finished");
      },
    }).onEnd(() => {
      if (this.offer === o) this.offer = null;
    });
    d.send("data_offer", o.id);
    for (const t of s.types) o.send("offer", t);
    o.send("source_actions", s.actions);
    return o;
  }
  private leave(): void {
    for (const d of this.devices()) d.send("leave");
    this.target = null;
    this.offer = null;
    if (this.source !== null && this.source.resource.alive)
      this.source.drag.send("target", null);
  }
  drop(): void {
    const s = this.source;
    const version = s?.resource.version ?? 0;
    const takes =
      this.target !== null &&
      this.target.alive &&
      (s === null || (this.accepted && (version < 3 || this.action !== 0)));
    if (takes) {
      for (const d of this.devices()) d.send("drop");
      if (s !== null && s.resource.alive) s.drag.send("dnd_drop_performed");
      for (const d of this.devices()) d.send("leave");
    } else {
      this.leave();
      s?.cancelled();
    }
    this.seat.endGrab();
  }
}
