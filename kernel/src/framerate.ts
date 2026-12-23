// How often the screen shows a new picture, for whoever draws one each time:
// react-fb's frames, movement (./motion), the compositor's pointer, apps'
// swap chains (@/gfx) and Wayland's frames. It's the display mode's refresh
// rate, where its driver says one, else 60 a second. Each agent has its own
// copy, which agent 0 keeps right: its own by ./display, apps' and the POSIX
// kernel's by messages.

/** Frames a second where nobody says. */
export const USUAL_RATE = 60;

let rate = USUAL_RATE;

/** Frames a second. */
export const frameRate = (): number => rate;
/** From one frame to the next, in ms. */
export const frameTime = (): number => 1000 / rate;

/** The display's rate from now on (undefined: it isn't known). What makes no sense for one isn't taken. */
export function setFrameRate(hz: number | undefined): void {
  rate = hz !== undefined && hz >= 1 && hz <= 1000 ? hz : USUAL_RATE;
}
