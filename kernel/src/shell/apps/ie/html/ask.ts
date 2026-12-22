// Internet Explorer's requests: http.ts's, with the cookies of who's logged
// on for whoever asks (./jar).
import { formatUrl, parseUrl, request, resolveUrl } from "@/net/http";
import type { Header, HttpResponse, RequestOptions, Url } from "@/net/http";
import { jar } from "./jar";
import type { Asker } from "./jar";
import { note } from "./perf";

jar.refused = (name, host, why) =>
  note(`cookie ${name} of ${host} isn't kept: ${why}`);

const REDIRECTS_MAX = 5;

/** One request, with what cookies there are for it, and what the answer gives kept. */
export async function askOnce(
  opts: Omit<RequestOptions, "url"> & { url: Url },
  who: Asker,
): Promise<HttpResponse> {
  const cookies = jar.header(opts.url, who, opts.method ?? "GET");
  const res = await request({
    ...opts,
    headers: [
      ...(opts.headers ?? []),
      ...(cookies === "" ? [] : [["Cookie", cookies] as Header]),
    ],
  });
  jar.take(opts.url, res.headers, who);
  // (Names only: what's in cookies is nobody's to read in a log.)
  const given = res.headers
    .filter(([k]) => k.toLowerCase() === "set-cookie")
    .map(([, v]) => v.split("=", 1)[0].trim().slice(0, 100));
  if (who.nav || given.length > 0)
    note(
      `${opts.method ?? "GET"} ${opts.url.scheme}://${opts.url.host}: ${res.status}` +
        (given.length > 0 ? `, gives cookies ${given.join(", ")}` : ""),
    );
  return res;
}

export type Opts = Omit<RequestOptions, "url" | "method" | "body">;

/** Gets `url` for `who` (or sends it a form, `post`), and goes where it's sent on to; a form's redirect is followed with a GET, as browsers do. */
export async function askFor(
  url: string,
  opts: Opts,
  who: Asker,
  post: string | null = null,
): Promise<HttpResponse> {
  let at = parseUrl(url);
  let form = post;
  for (let n = 0; ; n++) {
    const res = await askOnce(
      form === null
        ? { ...opts, url: at }
        : {
            ...opts,
            url: at,
            method: "POST",
            body: form,
            headers: [
              ...(opts.headers ?? []),
              ["Content-Type", "application/x-www-form-urlencoded"],
              // Whose form it is: a site can tell its own from another's.
              ...(who.from === null ? [] : [["Origin", who.from] as Header]),
            ],
          },
      who,
    );
    const to = res.header("location");
    if (to === null || res.status < 300 || res.status > 399) return res;
    if (n >= REDIRECTS_MAX) return res;
    res.close();
    // (307 and 308: the form is sent there.)
    if (res.status < 307) form = null;
    at = resolveUrl(at, to);
  }
}

export const originOf = (u: Url): string => formatUrl({ ...u, path: "" });
