// Run under node with TZ=UTC for its .expected: JSOS's local time is UTC.
import { print } from "jsos:intrinsics";

const p = (...xs) => print(xs.join(" "));

const d = new Date(Date.UTC(2026, 10, 29, 14, 5, 9, 42));
p(d.getTime(), d.valueOf(), +d);
p(d.toISOString());
p(d.toString());
p(d.toUTCString(), d.toGMTString === d.toUTCString);
p(d.toDateString(), "|", d.toTimeString());
p(d.toLocaleString(), "|", d.toLocaleDateString(), "|", d.toLocaleTimeString());
p(d.getFullYear(), d.getMonth(), d.getDate(), d.getDay(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
p(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCDay(), d.getUTCHours(), d.getTimezoneOffset(), d.getYear());
p(JSON.stringify({ d }), d.toJSON());
p(String(d) === d.toString(), `${d}` === d.toString(), d + 1 === d.toString() + "1", d - 1, d * 1);
p(typeof Date(), typeof new Date(), Object.prototype.toString.call(d), d instanceof Date);

// Construction.
p(new Date(0).toISOString(), new Date(-1).toISOString(), new Date(8.64e15).toISOString(), new Date(-8.64e15).toISOString());
p(new Date(8.64e15 + 1).getTime(), new Date(NaN).getTime(), String(new Date(NaN)), new Date("nonsense").getTime());
p(new Date(2020, 0).toISOString(), new Date(99, 11, 31).toISOString(), new Date(2020, 13, 1).toISOString(), new Date(2020, 0, 0).toISOString());
p(new Date(2024, 1, 29, 25, 61, 61, 1001).toISOString());
p(new Date(d).getTime() === d.getTime(), new Date(true).getTime(), new Date("2026").getTime());
p(Date.UTC(2026), Date.UTC(2026, 0, 1), Date.UTC(1969, 11, 31, 23, 59, 59, 999), Date.UTC(), Date.UTC(0, 0));
p(new Date(Date.UTC(-1, 0, 1)).toISOString(), new Date(Date.UTC(10000, 0, 1)).toISOString(), new Date(Date.UTC(-1, 0, 1)).toString());

// Parsing.
const strings = [
  "2026-11-29T14:05:09.042Z", "2026-11-29", "2026-11", "2026", "2026-11-29T14:05", "2026-11-29T14:05:09",
  "2026-11-29T14:05:09+01:00", "2026-11-29T14:05:09.5-0230", "+012026-01-01T00:00:00Z", "-000001-01-01T00:00:00Z",
  "2026-02-30", "2026-13-01", "2026-11-29T24:00:00Z", "2026-11-29T25:00:00Z", "-000000-01-01T00:00:00Z",
  "Sun Nov 29 2026 14:05:09 GMT+0000 (Coordinated Universal Time)", "Sun, 29 Nov 2026 14:05:09 GMT",
  "Tue, 15 Nov 1994 08:12:31 GMT", "Nov 29, 2026", "29 November 2026 10:00 PM", "11/29/2026", "11/29/2026 12:30:00",
  "December 17, 1995 03:24:00", "Thu, 01 Jan 1970 00:00:00 GMT-0500", "1 Jan 70", "", "2026-11-29T14:05:09.123456Z",
];
for (const s of strings) p(JSON.stringify(s), Date.parse(s), new Date(s).getTime());

// Setters.
const e = new Date(Date.UTC(2026, 0, 31));
p(e.setMonth(1), e.toISOString());
p(e.setDate(0), e.toISOString());
p(e.setHours(48, 30), e.toISOString());
p(e.setMinutes(-1), e.toISOString());
p(e.setSeconds(90, 500), e.toISOString());
p(e.setMilliseconds(1999), e.toISOString());
p(e.setFullYear(2000, 1, 29), e.toISOString());
p(e.setUTCFullYear(2001), e.toISOString());
p(e.setTime(0), e.toISOString());
p(e.setTime("x"), e.getTime(), e.setHours(1), e.getTime());
p(e.setFullYear(2030), e.toISOString());
p(e.setMonth(), e.getTime());

// Errors and the clock.
for (const f of [() => new Date(NaN).toISOString(), () => Date.prototype.getTime.call({}), () => d[Symbol.toPrimitive]("bogus")]) {
  try {
    p(f());
  } catch (err) {
    p(err.constructor.name + ": " + err.message);
  }
}
const now = Date.now(), n2 = new Date().getTime();
p(now > Date.UTC(2024, 0, 1), now < Date.UTC(2100, 0, 1), n2 >= now, n2 - now < 1000, Number.isInteger(now));
p(d[Symbol.toPrimitive]("number"), d[Symbol.toPrimitive]("default") === d.toString());
