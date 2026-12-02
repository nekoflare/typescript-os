// The pages IE 5.5 shows itself (pages from the Web are ./html's), from shdoclc.dll's resources: about:blank,
// "The page cannot be displayed" (DNSERROR.HTM) and "Action canceled"
// (NAVCANCL.HTM), laid out as IE lays their HTML out (a 400-pixel table of
// 8pt/11pt Verdana: DejaVu Sans, Verdana's sibling, here).
import type { ReactNode } from "react";
import { font, textWidth } from "@/fb";
import { Text, View } from "@/react-fb";
import { Pixels } from "@/shell/apps/paint/widgets";
import { whole } from "./art";
import type { HtmlDoc } from "./html/load";

const BLACK = 0x000000;
const RED = 0xff0000;
const RULE = 0xc0c0c0;
/** 8pt and 13pt at 96 dpi; their lines 11pt and 15pt. */
const SMALL = 11;
const SMALL_LINE = 15;
const BIG = 17;
const SANS = font("sans-serif", false, false);

export type Page =
  | { kind: "blank" | "dnserror" | "navcancel"; url: string; title: string }
  /** A page from the Web, and the fragment of its address to scroll to. */
  | {
      kind: "html";
      url: string;
      title: string;
      doc: HtmlDoc;
      anchor: string | null;
    };

/** The page `url` comes to, as IE without a network would show it. */
export function pageFor(url: string): Page {
  if (url === "about:blank" || url === "")
    return { kind: "blank", url: "about:blank", title: "about:blank" };
  return { kind: "dnserror", url, title: "Cannot find server" };
}

export const canceled = (url: string): Page => ({
  kind: "navcancel",
  url,
  title: "No page to display",
});

/** A run of a line: text, bold text, a link (red, underlined), or a picture. */
type Run =
  | string
  | { b: string }
  | { a: string; onClick?: () => void }
  | { img: string };

function Runs({ runs }: { runs: Run[] }) {
  // One line of runs (they're short enough): a row, the pictures centered on the text.
  return (
    <View
      style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}
    >
      {runs.map((r, i) => {
        if (typeof r === "string")
          return (
            <Text
              key={i}
              style={{ fontSize: SMALL, color: BLACK, flexShrink: 1 }}
            >
              {r}
            </Text>
          );
        if ("b" in r)
          return (
            <Text
              key={i}
              style={{ fontSize: SMALL, color: BLACK, fontWeight: "bold" }}
            >
              {r.b}
            </Text>
          );
        if ("img" in r) return <Pixels key={i} img={whole(r.img)} />;
        const w = Math.round(textWidth(r.a, SMALL, SANS));
        return (
          <View
            key={i}
            style={{ width: w, height: SMALL_LINE, justifyContent: "center" }}
            onClick={r.onClick}
          >
            <Text style={{ fontSize: SMALL, color: RED }}>{r.a}</Text>
            <View
              style={{
                position: "absolute",
                left: 0,
                bottom: 1,
                width: w,
                height: 1,
                backgroundColor: RED,
              }}
            />
          </View>
        );
      })}
    </View>
  );
}

/** Text that wraps: plain, or with bold words (`*bold*`). */
function Para({ children, width }: { children: string; width: number }) {
  const parts = children.split("*");
  return (
    <View style={{ width }}>
      <Text style={{ fontSize: SMALL, color: BLACK }}>
        {parts.map((p, i) =>
          i % 2 === 1 ? (
            <Text key={i} style={{ fontWeight: "bold" }}>
              {p}
            </Text>
          ) : (
            p
          ),
        )}
      </Text>
    </View>
  );
}

/** An item of a <ul>: a disc 40 pixels in, its text after. */
function Item({ children }: { children: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", marginBottom: 0 }}>
      <View
        style={{
          width: 25,
          alignItems: "end",
          paddingRight: 10,
          height: SMALL_LINE,
          justifyContent: "center",
        }}
      >
        <View
          style={{
            width: 5,
            height: 5,
            borderRadius: 3,
            backgroundColor: BLACK,
          }}
        />
      </View>
      <View style={{ flexGrow: 1, flexShrink: 1 }}>{children}</View>
    </View>
  );
}

/** The error page's table: body margins 15 and 10, cell spacing 5, padding 3. */
function ErrorPage({
  heading,
  intro,
  items,
  footer,
}: {
  heading: string;
  intro: string;
  items: ReactNode[];
  footer: string[];
}) {
  const inner = 400 - 2 * 5 - 2 * 3;
  return (
    <View
      style={{
        paddingLeft: 15 + 5 + 3,
        paddingTop: 10 + 5 + 3,
        width: 15 + 400,
        gap: 0,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 3 + 5 + 3,
          minHeight: 33 + 6,
          marginBottom: 5 + 6,
        }}
      >
        <View style={{ alignSelf: "start" }}>
          <Pixels img={whole("ie/pagerror.png")} />
        </View>
        <Text style={{ fontSize: BIG, color: BLACK }}>{heading}</Text>
      </View>
      <Para width={inner}>{intro}</Para>
      <View style={{ height: 5 + 6 + 8 }} />
      <View style={{ width: inner, height: 2, backgroundColor: RULE }} />
      <View style={{ height: 11 }} />
      <Text style={{ fontSize: SMALL, color: BLACK }}>
        Please try the following:
      </Text>
      <View style={{ height: 11 }} />
      <View style={{ width: inner, gap: 0 }}>
        {items.map((it, i) => (
          <Item key={i}>{it}</Item>
        ))}
      </View>
      <View style={{ height: 11 + SMALL_LINE + 11 + 11 }} />
      {footer.map((l, i) => (
        <Text key={i} style={{ fontSize: SMALL, color: BLACK }}>
          {l}
        </Text>
      ))}
      <View style={{ height: 20 }} />
    </View>
  );
}

export function PageView({
  page,
  onRefresh,
  onBack,
}: {
  page: Page;
  onRefresh: () => void;
  onBack: () => void;
}) {
  if (page.kind === "blank" || page.kind === "html") return null;
  const refresh: ReactNode = (
    <Runs
      runs={[
        "Click the ",
        { img: "ie/refresh.png" },
        " ",
        { a: "Refresh", onClick: onRefresh },
        " button, or try again later.",
      ]}
    />
  );
  const width = 400 - 2 * 5 - 2 * 3 - 25;
  if (page.kind === "navcancel")
    return (
      <ErrorPage
        heading="Action canceled"
        intro="Internet Explorer was unable to link to the Web page you requested. The page might be temporarily unavailable."
        items={[
          refresh,
          <Para width={width}>
            If you have visited this page previously and you want to view what
            has been stored on your computer, click *File*, and then click *Work
            Offline*.
          </Para>,
          <Para width={width}>
            For information about offline browsing with Internet Explorer, click
            the *Help* menu, and then click *Contents and Index*.
          </Para>,
        ]}
        footer={["Internet Explorer"]}
      />
    );
  return (
    <ErrorPage
      heading="The page cannot be displayed"
      intro="The page you are looking for is currently unavailable. The Web site might be experiencing technical difficulties, or you may need to adjust your browser settings."
      items={[
        refresh,
        <Para width={width}>
          If you typed the page address in the Address bar, make sure that it is
          spelled correctly.
        </Para>,
        <Para width={width}>
          To check your connection settings, click the *Tools* menu, and then
          click *Internet Options*. On the *Connections* tab, click *Settings*.
          The settings should match those provided by your local area network
          (LAN) administrator or Internet service provider (ISP).
        </Para>,
        <View>
          <Para width={width}>
            If your Network Administrator has enabled it, Microsoft Windows can
            examine your network and automatically discover network connection
            settings.
          </Para>
          <Para width={width}>
            If you would like Windows to try and discover them,
          </Para>
          <Runs
            runs={[
              "click ",
              { img: "ie/search.png" },
              { a: " Detect Network Settings", onClick: onRefresh },
            ]}
          />
        </View>,
        <Para width={width}>
          Some sites require 128-bit connection security. Click the *Help* menu
          and then click * About Internet Explorer * to determine what strength
          security you have installed.
        </Para>,
        <Para width={width}>
          If you are trying to reach a secure site, make sure your Security
          settings can support it. Click the *Tools* menu, and then click
          *Internet Options*. On the Advanced tab, scroll to the Security
          section and check settings for SSL 2.0, SSL 3.0, TLS 1.0, PCT 1.0.
        </Para>,
        <Runs
          runs={[
            "Click the ",
            { img: "ie/back.png" },
            { a: " Back", onClick: onBack },
            " button to try another link.",
          ]}
        />,
      ]}
      footer={["Cannot find server or DNS Error", "Internet Explorer"]}
    />
  );
}
