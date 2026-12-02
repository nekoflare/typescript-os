// Dates and durations, without a Date object: from milliseconds since 1970.

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export type Civil = {
  year: number;
  month: number;
  day: number;
  weekday: number;
  h: number;
  m: number;
  s: number;
};

/** Howard Hinnant's civil_from_days, plus the time of day. */
export function civil(ms: number): Civil {
  const secs = Math.floor(ms / 1000);
  const days = Math.floor(secs / 86400);
  const t = secs - days * 86400;
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe -
      Math.floor(doe / 1460) +
      Math.floor(doe / 36524) -
      Math.floor(doe / 146096)) /
      365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return {
    year: yoe + era * 400 + (month <= 2 ? 1 : 0),
    month,
    day,
    weekday: ((days % 7) + 11) % 7, // 1970-01-01 was a Thursday
    h: Math.floor(t / 3600),
    m: Math.floor(t / 60) % 60,
    s: t % 60,
  };
}

const two = (n: number) => String(n).padStart(2, "0");

/** "15:04[:05]", or with `h24` off "3:04[:05] PM". */
export function formatTime(ms: number, seconds: boolean, h24 = true): string {
  const c = civil(ms);
  const rest = seconds ? `${two(c.m)}:${two(c.s)}` : two(c.m);
  if (h24) return `${two(c.h)}:${rest}`;
  return `${c.h % 12 || 12}:${rest} ${c.h < 12 ? "AM" : "PM"}`;
}

/** "Sat 28 Nov 2026" (and the time, if asked). */
export function formatDate(ms: number, withTime = false, h24 = true): string {
  const c = civil(ms);
  const date = `${DAYS[c.weekday]} ${c.day} ${MONTHS[c.month - 1]} ${c.year}`;
  return withTime ? `${date} ${formatTime(ms, true, h24)}` : date;
}

/** "2026-11-28 15:04", as files' times are listed. */
export function fileTime(ms: number): string {
  const c = civil(ms);
  return `${c.year}-${two(c.month)}-${two(c.day)} ${two(c.h)}:${two(c.m)}`;
}

/** 3725000 -> "1h 2m 5s" */
export function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const parts: string[] = [];
  if (s >= 86400) parts.push(`${Math.floor(s / 86400)}d`);
  if (s >= 3600) parts.push(`${Math.floor(s / 3600) % 24}h`);
  if (s >= 60) parts.push(`${Math.floor(s / 60) % 60}m`);
  parts.push(`${s % 60}s`);
  return parts.join(" ");
}
