// The pages Internet Explorer 8 shows itself, for the aero look: "Internet
// Explorer cannot display the webpage" and "Navigation Canceled", and its
// About box. Words, colors and sizes are those of its DNSERROR.HTM,
// NAVCANCL.HTM and ERRORPAGETEMPLATE.CSS (ieframe.dll.mui); what they offer
// that isn't here (Diagnose Connection Problems, Internet Options) is left
// out. Pages from the Web are ./html's, in every look.
import { useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import { Dialog, PushButton } from "@/shell/apps/paint/widgets";
import { whole } from "./art";
import type { Page } from "./pages";

const INK = 0x575757;
const LINK = 0x1370ab;
const BODY = 14.4;

/** What the tab and the title bar say of `page`. */
export const title8 = (page: Page): string =>
  page.kind === "blank"
    ? "Blank Page"
    : page.kind === "dnserror"
      ? "Internet Explorer cannot display the webpage"
      : page.kind === "navcancel"
        ? "Navigation Canceled"
        : page.title;

const Picture = ({ name }: { name: string }): ReactNode => {
  const img = whole(`ie8/${name}`);
  return (
    <View
      image={img}
      style={{ width: img.width, height: img.height, flexShrink: 0 }}
    />
  );
};
function Link({
  children,
  onClick,
  testID,
}: {
  children: string;
  onClick: () => void;
  testID?: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
    >
      <Text style={{ fontSize: BODY, color: hover ? 0x074ae5 : LINK }}>
        {children}
      </Text>
      {hover ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 2,
            height: 1,
            backgroundColor: 0x074ae5,
          }}
        />
      ) : null}
    </View>
  );
}

const CAUSES = [
  "Internet connectivity has been lost.",
  "The website is temporarily unavailable.",
  "The Domain Name Server (DNS) is not reachable.",
  "The Domain Name Server (DNS) does not have a listing for the website's domain.",
  "There might be a typing error in the address.",
];

export function PageView8({
  page,
  width,
  height,
  onRefresh,
}: {
  page: Page;
  /** The room there is: the page's own color fills it. */
  width: number;
  height: number;
  onRefresh: () => void;
}): ReactNode {
  const [more, setMore] = useState(false);
  if (page.kind === "blank" || page.kind === "html") return null;
  const lost = page.kind === "dnserror";
  const wide = Math.min(730, Math.max(300, width - 40));
  return (
    <View
      testID="ie-errorpage"
      style={{
        width,
        minHeight: height,
        backgroundColor: 0xe8eaef,
        fontFamily: "segoe",
        fontSize: BODY,
        color: INK,
      }}
    >
      <View
        image={whole("ie8/gradient.jpg")}
        imageTile
        style={{ width, height: 800, marginBottom: -800 }}
      />
      <View style={{ paddingLeft: 20, paddingTop: 20, width: 20 + wide }}>
        <View style={{ flexDirection: "row" }}>
          <View style={{ width: 60 }}>
            <Picture name={lost ? "noconnect.png" : "info.png"} />
          </View>
          <View style={{ flexGrow: 1, flexShrink: 1 }}>
            <View style={{ height: 38, justifyContent: "center" }}>
              <Text style={{ fontSize: 17.6, color: 0x4465a2 }}>
                {lost
                  ? "Internet Explorer cannot display the webpage"
                  : "Navigation to the webpage was canceled"}
              </Text>
            </View>
            <View style={{ height: 1, backgroundColor: 0xb6bcc6 }} />
            <View style={{ paddingTop: 20 }}>
              <Text>What you can try:</Text>
            </View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingTop: 12,
              }}
            >
              <Picture name="bullet.png" />
              <Link onClick={onRefresh} testID="ie-errorpage-refresh">
                Refresh the page.
              </Link>
            </View>
            {lost ? (
              <View style={{ paddingTop: 14 }}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  <View onClick={() => setMore(!more)}>
                    <Picture name={more ? "less.png" : "more.png"} />
                  </View>
                  <Link
                    onClick={() => setMore(!more)}
                    testID="ie-errorpage-more"
                  >
                    More information
                  </Link>
                </View>
                {more ? (
                  <View style={{ paddingLeft: 25, paddingTop: 12 }}>
                    <Text>
                      This problem can be caused by a variety of issues,
                      including:
                    </Text>
                    {CAUSES.map((c) => (
                      <View
                        key={c}
                        style={{ flexDirection: "row", paddingLeft: 22 }}
                      >
                        <Text>{"\u2022  "}</Text>
                        <View style={{ flexShrink: 1 }}>
                          <Text>{c}</Text>
                        </View>
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        </View>
      </View>
    </View>
  );
}

export function About8({
  area,
  onClose,
}: {
  area: { w: number; h: number };
  onClose: () => void;
}): ReactNode {
  return (
    <Dialog
      title="About Internet Explorer"
      area={area}
      width={416}
      height={262}
      onClose={onClose}
      onEnter={onClose}
      bodyStyle={{ backgroundColor: 0xffffff }}
      testID="ie-about"
    >
      <View style={{ flexGrow: 1, alignItems: "center", paddingTop: 4 }}>
        <Picture name="logo.png" />
        <View
          style={{ alignSelf: "stretch", paddingX: 22, paddingTop: 22, gap: 5 }}
        >
          <Text style={{ color: 0x616161 }}>
            {"TypeScriptOS 0.1, after Windows Internet Explorer 8."}
          </Text>
          <Text style={{ color: 0x616161 }}>
            Pages are laid out and drawn in TypeScript.
          </Text>
        </View>
      </View>
      <View style={{ alignItems: "end" }}>
        <PushButton
          label="OK"
          isDefault
          onClick={onClose}
          testID="ie-about-ok"
        />
      </View>
    </Dialog>
  );
}
