// The interfaces the server speaks: Wayland's own, and those of
// wayland-protocols that make sense here, each up to the version it's
// implemented in.
import { define } from "./wire";

// ------------------------------------------------------------ wayland

export const wl_display = define(
  "wl_display",
  1,
  {
    sync: ["new_id"],
    get_registry: ["new_id"],
  },
  {
    error: ["object", "uint", "string"],
    delete_id: ["uint"],
  },
);

export const wl_registry = define(
  "wl_registry",
  1,
  {
    bind: ["uint", "new"],
  },
  {
    global: ["uint", "string", "uint"],
    global_remove: ["uint"],
  },
);

export const wl_callback = define(
  "wl_callback",
  1,
  {},
  {
    done: ["uint"],
  },
);

export const wl_compositor = define(
  "wl_compositor",
  7,
  {
    create_surface: ["new_id"],
    create_region: ["new_id"],
    release: [],
  },
  {},
);

export const wl_shm_pool = define(
  "wl_shm_pool",
  3,
  {
    create_buffer: ["new_id", "int", "int", "int", "int", "uint"],
    destroy: [],
    resize: ["int"],
  },
  {},
);

export const wl_shm = define(
  "wl_shm",
  3,
  {
    create_pool: ["new_id", "fd", "int"],
    release: [],
  },
  {
    format: ["uint"],
  },
);

export const wl_buffer = define(
  "wl_buffer",
  1,
  {
    destroy: [],
  },
  {
    release: [],
  },
);

export const wl_data_offer = define(
  "wl_data_offer",
  4,
  {
    accept: ["uint", "string?"],
    receive: ["string", "fd"],
    destroy: [],
    finish: [],
    set_actions: ["uint", "uint"],
  },
  {
    offer: ["string"],
    source_actions: ["uint"],
    action: ["uint"],
  },
  ["destroy"],
  { source_actions: 3, action: 3 },
);

export const wl_data_source = define(
  "wl_data_source",
  4,
  {
    offer: ["string"],
    destroy: [],
    set_actions: ["uint"],
  },
  {
    target: ["string?"],
    send: ["string", "fd"],
    cancelled: [],
    dnd_drop_performed: [],
    dnd_finished: [],
    action: ["uint"],
  },
  ["destroy"],
  { dnd_drop_performed: 3, dnd_finished: 3, action: 3 },
);

export const wl_data_device = define(
  "wl_data_device",
  4,
  {
    start_drag: ["object?", "object", "object?", "uint"],
    set_selection: ["object?", "uint"],
    release: [],
  },
  {
    data_offer: ["new_id"],
    enter: ["uint", "object", "fixed", "fixed", "object?"],
    leave: [],
    motion: ["uint", "fixed", "fixed"],
    drop: [],
    selection: ["object?"],
  },
);

export const wl_data_device_manager = define(
  "wl_data_device_manager",
  4,
  {
    create_data_source: ["new_id"],
    get_data_device: ["new_id", "object"],
    release: [],
  },
  {},
);

export const wl_surface = define(
  "wl_surface",
  7,
  {
    destroy: [],
    attach: ["object?", "int", "int"],
    damage: ["int", "int", "int", "int"],
    frame: ["new_id"],
    set_opaque_region: ["object?"],
    set_input_region: ["object?"],
    commit: [],
    set_buffer_transform: ["int"],
    set_buffer_scale: ["int"],
    damage_buffer: ["int", "int", "int", "int"],
    offset: ["int", "int"],
    get_release: ["new_id"],
  },
  {
    enter: ["object"],
    leave: ["object"],
    preferred_buffer_scale: ["int"],
    preferred_buffer_transform: ["uint"],
  },
  ["destroy"],
  { preferred_buffer_scale: 6, preferred_buffer_transform: 6 },
);

export const wl_seat = define(
  "wl_seat",
  11,
  {
    get_pointer: ["new_id"],
    get_keyboard: ["new_id"],
    get_touch: ["new_id"],
    release: [],
  },
  {
    capabilities: ["uint"],
    name: ["string"],
  },
  ["release"],
  { name: 2 },
);

export const wl_pointer = define(
  "wl_pointer",
  11,
  {
    set_cursor: ["uint", "object?", "int", "int"],
    release: [],
  },
  {
    enter: ["uint", "object", "fixed", "fixed"],
    leave: ["uint", "object"],
    motion: ["uint", "fixed", "fixed"],
    button: ["uint", "uint", "uint", "uint"],
    axis: ["uint", "uint", "fixed"],
    frame: [],
    axis_source: ["uint"],
    axis_stop: ["uint", "uint"],
    axis_discrete: ["uint", "int"],
    axis_value120: ["uint", "int"],
    axis_relative_direction: ["uint", "uint"],
    warp: ["fixed", "fixed"],
  },
  ["release"],
  {
    frame: 5,
    axis_source: 5,
    axis_stop: 5,
    axis_discrete: 5,
    axis_value120: 8,
    axis_relative_direction: 9,
    warp: 11,
  },
);

export const wl_keyboard = define(
  "wl_keyboard",
  11,
  {
    release: [],
  },
  {
    keymap: ["uint", "fd", "uint"],
    enter: ["uint", "object", "array"],
    leave: ["uint", "object"],
    key: ["uint", "uint", "uint", "uint"],
    modifiers: ["uint", "uint", "uint", "uint", "uint"],
    repeat_info: ["int", "int"],
  },
  ["release"],
  { repeat_info: 4 },
);

export const wl_touch = define(
  "wl_touch",
  11,
  {
    release: [],
  },
  {
    down: ["uint", "uint", "object", "int", "fixed", "fixed"],
    up: ["uint", "uint", "int"],
    motion: ["uint", "int", "fixed", "fixed"],
    frame: [],
    cancel: [],
    shape: ["int", "fixed", "fixed"],
    orientation: ["int", "fixed"],
  },
  ["release"],
  { shape: 6, orientation: 6 },
);

export const wl_output = define(
  "wl_output",
  4,
  {
    release: [],
  },
  {
    geometry: ["int", "int", "int", "int", "int", "string", "string", "int"],
    mode: ["uint", "int", "int", "int"],
    done: [],
    scale: ["int"],
    name: ["string"],
    description: ["string"],
  },
  ["release"],
  { done: 2, scale: 2, name: 4, description: 4 },
);

export const wl_region = define(
  "wl_region",
  7,
  {
    destroy: [],
    add: ["int", "int", "int", "int"],
    subtract: ["int", "int", "int", "int"],
  },
  {},
);

export const wl_subcompositor = define(
  "wl_subcompositor",
  1,
  {
    destroy: [],
    get_subsurface: ["new_id", "object", "object"],
  },
  {},
);

export const wl_subsurface = define(
  "wl_subsurface",
  1,
  {
    destroy: [],
    set_position: ["int", "int"],
    place_above: ["object"],
    place_below: ["object"],
    set_sync: [],
    set_desync: [],
  },
  {},
);

export const wl_fixes = define(
  "wl_fixes",
  2,
  {
    destroy: [],
    destroy_registry: ["object"],
    ack_global_remove: ["object", "uint"],
  },
  {},
);

// ------------------------------------------------------------ xdg shell

export const xdg_wm_base = define(
  "xdg_wm_base",
  7,
  {
    destroy: [],
    create_positioner: ["new_id"],
    get_xdg_surface: ["new_id", "object"],
    pong: ["uint"],
  },
  {
    ping: ["uint"],
  },
);

export const xdg_positioner = define(
  "xdg_positioner",
  7,
  {
    destroy: [],
    set_size: ["int", "int"],
    set_anchor_rect: ["int", "int", "int", "int"],
    set_anchor: ["uint"],
    set_gravity: ["uint"],
    set_constraint_adjustment: ["uint"],
    set_offset: ["int", "int"],
    set_reactive: [],
    set_parent_size: ["int", "int"],
    set_parent_configure: ["uint"],
  },
  {},
);

export const xdg_surface = define(
  "xdg_surface",
  7,
  {
    destroy: [],
    get_toplevel: ["new_id"],
    get_popup: ["new_id", "object?", "object"],
    set_window_geometry: ["int", "int", "int", "int"],
    ack_configure: ["uint"],
  },
  {
    configure: ["uint"],
  },
);

export const xdg_toplevel = define(
  "xdg_toplevel",
  7,
  {
    destroy: [],
    set_parent: ["object?"],
    set_title: ["string"],
    set_app_id: ["string"],
    show_window_menu: ["object", "uint", "int", "int"],
    move: ["object", "uint"],
    resize: ["object", "uint", "uint"],
    set_max_size: ["int", "int"],
    set_min_size: ["int", "int"],
    set_maximized: [],
    unset_maximized: [],
    set_fullscreen: ["object?"],
    unset_fullscreen: [],
    set_minimized: [],
  },
  {
    configure: ["int", "int", "array"],
    close: [],
    configure_bounds: ["int", "int"],
    wm_capabilities: ["array"],
  },
  ["destroy"],
  { configure_bounds: 4, wm_capabilities: 5 },
);

export const xdg_popup = define(
  "xdg_popup",
  7,
  {
    destroy: [],
    grab: ["object", "uint"],
    reposition: ["object", "uint"],
  },
  {
    configure: ["int", "int", "int", "int"],
    popup_done: [],
    repositioned: ["uint"],
  },
  ["destroy"],
  { repositioned: 3 },
);

// ------------------------------------------------------------ viewporter

export const wp_viewporter = define(
  "wp_viewporter",
  1,
  {
    destroy: [],
    get_viewport: ["new_id", "object"],
  },
  {},
);

export const wp_viewport = define(
  "wp_viewport",
  1,
  {
    destroy: [],
    set_source: ["fixed", "fixed", "fixed", "fixed"],
    set_destination: ["int", "int"],
  },
  {},
);

// ------------------------------------------------------------ linux-dmabuf v1

export const zwp_linux_dmabuf_v1 = define(
  "zwp_linux_dmabuf_v1",
  4,
  {
    destroy: [],
    create_params: ["new_id"],
    get_default_feedback: ["new_id"],
    get_surface_feedback: ["new_id", "object"],
  },
  {
    format: ["uint"],
    modifier: ["uint", "uint", "uint"],
  },
);

export const zwp_linux_buffer_params_v1 = define(
  "zwp_linux_buffer_params_v1",
  4,
  {
    destroy: [],
    add: ["fd", "uint", "uint", "uint", "uint", "uint"],
    create: ["int", "int", "uint", "uint"],
    create_immed: ["new_id", "int", "int", "uint", "uint"],
  },
  {
    created: ["object"],
    failed: [],
  },
);

export const zwp_linux_dmabuf_feedback_v1 = define(
  "zwp_linux_dmabuf_feedback_v1",
  4,
  {
    destroy: [],
  },
  {
    done: [],
    format_table: ["fd", "uint"],
    main_device: ["array"],
    tranche_done: [],
    tranche_target_device: ["array"],
    tranche_formats: ["array"],
    tranche_flags: ["uint"],
  },
);

// ------------------------------------------------------------ presentation time

export const wp_presentation = define(
  "wp_presentation",
  3,
  {
    destroy: [],
    feedback: ["object", "new_id"],
  },
  {
    clock_id: ["uint"],
  },
);

export const wp_presentation_feedback = define(
  "wp_presentation_feedback",
  3,
  {},
  {
    sync_output: ["object"],
    presented: ["uint", "uint", "uint", "uint", "uint", "uint", "uint"],
    discarded: [],
  },
);

// ------------------------------------------------------------ cursor shape v1

export const wp_cursor_shape_manager_v1 = define(
  "wp_cursor_shape_manager_v1",
  2,
  {
    destroy: [],
    get_pointer: ["new_id", "object"],
    get_tablet_tool_v2: ["new_id", "object"],
  },
  {},
);

export const wp_cursor_shape_device_v1 = define(
  "wp_cursor_shape_device_v1",
  2,
  {
    destroy: [],
    set_shape: ["uint", "uint"],
  },
  {},
);

// ------------------------------------------------------------ single pixel buffer v1

export const wp_single_pixel_buffer_manager_v1 = define(
  "wp_single_pixel_buffer_manager_v1",
  1,
  {
    destroy: [],
    create_u32_rgba_buffer: ["new_id", "uint", "uint", "uint", "uint"],
  },
  {},
);

// ------------------------------------------------------------ xdg activation v1

export const xdg_activation_v1 = define(
  "xdg_activation_v1",
  1,
  {
    destroy: [],
    get_activation_token: ["new_id"],
    activate: ["string", "object"],
  },
  {},
);

export const xdg_activation_token_v1 = define(
  "xdg_activation_token_v1",
  1,
  {
    set_serial: ["uint", "object"],
    set_app_id: ["string"],
    set_surface: ["object"],
    commit: [],
    destroy: [],
  },
  {
    done: ["string"],
  },
);

// ------------------------------------------------------------ xdg dialog v1

export const xdg_wm_dialog_v1 = define(
  "xdg_wm_dialog_v1",
  1,
  {
    destroy: [],
    get_xdg_dialog: ["new_id", "object"],
  },
  {},
);

export const xdg_dialog_v1 = define(
  "xdg_dialog_v1",
  1,
  {
    destroy: [],
    set_modal: [],
    unset_modal: [],
  },
  {},
);

// ------------------------------------------------------------ xdg system bell v1

export const xdg_system_bell_v1 = define(
  "xdg_system_bell_v1",
  1,
  {
    destroy: [],
    ring: ["object?"],
  },
  {},
);

// ------------------------------------------------------------ xdg toplevel icon v1

export const xdg_toplevel_icon_manager_v1 = define(
  "xdg_toplevel_icon_manager_v1",
  1,
  {
    destroy: [],
    create_icon: ["new_id"],
    set_icon: ["object", "object?"],
  },
  {
    icon_size: ["int"],
    done: [],
  },
);

export const xdg_toplevel_icon_v1 = define(
  "xdg_toplevel_icon_v1",
  1,
  {
    destroy: [],
    set_name: ["string"],
    add_buffer: ["object", "int"],
  },
  {},
);

// ------------------------------------------------------------ xdg decoration unstable v1

export const zxdg_decoration_manager_v1 = define(
  "zxdg_decoration_manager_v1",
  2,
  {
    destroy: [],
    get_toplevel_decoration: ["new_id", "object"],
  },
  {},
);

export const zxdg_toplevel_decoration_v1 = define(
  "zxdg_toplevel_decoration_v1",
  2,
  {
    destroy: [],
    set_mode: ["uint"],
    unset_mode: [],
  },
  {
    configure: ["uint"],
  },
);

// ------------------------------------------------------------ xdg output unstable v1

export const zxdg_output_manager_v1 = define(
  "zxdg_output_manager_v1",
  3,
  {
    destroy: [],
    get_xdg_output: ["new_id", "object"],
  },
  {},
);

export const zxdg_output_v1 = define(
  "zxdg_output_v1",
  3,
  {
    destroy: [],
  },
  {
    logical_position: ["int", "int"],
    logical_size: ["int", "int"],
    done: [],
    name: ["string"],
    description: ["string"],
  },
  ["destroy"],
  { name: 2, description: 2 },
);

// ------------------------------------------------------------ wp primary selection unstable v1

export const zwp_primary_selection_device_manager_v1 = define(
  "zwp_primary_selection_device_manager_v1",
  1,
  {
    create_source: ["new_id"],
    get_device: ["new_id", "object"],
    destroy: [],
  },
  {},
);

export const zwp_primary_selection_device_v1 = define(
  "zwp_primary_selection_device_v1",
  1,
  {
    set_selection: ["object?", "uint"],
    destroy: [],
  },
  {
    data_offer: ["new_id"],
    selection: ["object?"],
  },
);

export const zwp_primary_selection_offer_v1 = define(
  "zwp_primary_selection_offer_v1",
  1,
  {
    receive: ["string", "fd"],
    destroy: [],
  },
  {
    offer: ["string"],
  },
);

export const zwp_primary_selection_source_v1 = define(
  "zwp_primary_selection_source_v1",
  1,
  {
    offer: ["string"],
    destroy: [],
  },
  {
    send: ["string", "fd"],
    cancelled: [],
  },
);

// ------------------------------------------------------------ server decoration (KDE's, which GTK 3 speaks)

export const org_kde_kwin_server_decoration_manager = define(
  "org_kde_kwin_server_decoration_manager",
  1,
  {
    create: ["new_id", "object"],
  },
  {
    default_mode: ["uint"],
  },
);

export const org_kde_kwin_server_decoration = define(
  "org_kde_kwin_server_decoration",
  1,
  {
    release: [],
    request_mode: ["uint"],
  },
  {
    mode: ["uint"],
  },
);
