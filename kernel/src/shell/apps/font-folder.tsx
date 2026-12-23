// Fonts in the aero look: Windows 7's Fonts folder, whose items are the
// fonts there are, each with a sample of itself, and for one that's opened
// what Windows' font viewer shows: the alphabet, and a sentence at several
// sizes. (No address bar: the app has an agent of its own, and glass is the
// desktop's to draw.)
import { useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import type { Style } from "@/react-fb";
import { face } from "@/font/fonts";
import { SEVEN_TEXT, rowStyle } from "@/shell/aero/controls";
import {
  COMMAND_H,
  CommandBar,
  DetailsPane,
} from "@/shell/aero/controls-explorer";
import { PagePane, PageTitle } from "@/shell/aero/controls-pages";
import { ScrollView } from "@/shell/ui";
import { useWM } from "@/shell/wm";

type Family = NonNullable<Style["fontFamily"]>;
type Font = {
  name: string;
  family: Family;
  /** What its tile says in it. */
  sample: string;
  /** The styles it has, and the sizes it's shown at: a pixel font's are the ones it was drawn for. */
  italic: boolean;
  bold: boolean;
  sizes: number[];
  /** A script's font: what it's shown with, in place of the alphabet and the sentence. */
  text?: string;
};

const SIZES = [12, 18, 24, 36, 48, 60, 72];
const FOX = "The quick brown fox jumps over the lazy dog. 1234567890";
/** Segoe UI's italic, which Selawik, there where the build didn't find Segoe UI, hasn't got. */
const SEGOE_ITALIC = 38;

const latin = (
  name: string,
  family: Family,
  more: Partial<Font> = {},
): Font => ({
  name,
  family,
  sample: "Abg",
  italic: true,
  bold: true,
  sizes: SIZES,
  ...more,
});
/** Characters no other font has come from these, whatever the family. */
const script = (name: string, sample: string, text: string): Font => ({
  name,
  family: "sans-serif",
  sample,
  italic: false,
  bold: true,
  sizes: SIZES,
  text,
});

function fonts(): Font[] {
  const segoe = face(SEGOE_ITALIC) !== null;
  return [
    latin("DejaVu Sans", "sans-serif"),
    latin("DejaVu Sans Mono", "monospace"),
    latin("DejaVu Serif", "serif"),
    latin("Fixedsys", "pixel-mono", {
      italic: false,
      bold: false,
      sizes: [12],
    }),
    latin("MS Sans Serif", "pixel", { italic: false, sizes: [12, 18, 24] }),
    script("Noto Sans Arabic", "أبج", "مرحبا بالعالم"),
    script("Noto Sans Devanagari", "अबक", "नमस्ते दुनिया, हिन्दी"),
    script("Noto Sans Hebrew", "אבג", "שלום עולם, גרסה 19!"),
    script("Noto Sans Thai", "กขค", "สวัสดีชาวโลก"),
    latin(segoe ? "Segoe UI" : "Selawik", "segoe", { italic: segoe }),
  ];
}

function FontTile({
  font,
  on,
  onPick,
  onOpen,
}: {
  font: Font;
  on: boolean;
  onPick: () => void;
  onOpen: () => void;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={`fonts-item-${font.name}`}
      style={{
        width: 82,
        height: 94,
        alignItems: "center",
        paddingTop: 5,
        gap: 5,
        ...rowStyle({ on, hover }),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        onPick();
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
    >
      <View
        style={{
          width: 48,
          height: 40,
          flexShrink: 0,
          borderWidth: 1,
          borderColor: 0xa9a9a9,
          gradient: [
            { at: 0, color: 0xffffff, alpha: 255 },
            { at: 1, color: 0xececec, alpha: 255 },
          ],
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text
          numberOfLines={1}
          style={{
            fontFamily: font.family,
            fontSize: font.sizes.includes(18) ? 16 : 12,
            color: 0x000000,
          }}
        >
          {font.sample}
        </Text>
      </View>
      <Text numberOfLines={2} style={{ ...SEVEN_TEXT, maxWidth: 76 }}>
        {font.name}
      </Text>
    </View>
  );
}

function Rule(): ReactNode {
  return <View style={{ height: 1, backgroundColor: 0x000000 }} />;
}

/** The font viewer's page. */
function Preview({ font, style }: { font: Font; style: Style }): ReactNode {
  const own: Style = { fontFamily: font.family, color: 0x000000, ...style };
  const big = Math.min(24, font.sizes[font.sizes.length - 1]);
  return (
    <ScrollView>
      <View style={{ padding: 6, gap: 6 }}>
        <Text style={SEVEN_TEXT}>{`Font name: ${font.name}`}</Text>
        <Rule />
        {font.text === undefined ? (
          <>
            <Text numberOfLines={1} style={{ ...own, fontSize: big }}>
              abcdefghijklmnopqrstuvwxyz
            </Text>
            <Text numberOfLines={1} style={{ ...own, fontSize: big }}>
              ABCDEFGHIJKLMNOPQRSTUVWXYZ
            </Text>
            <Text numberOfLines={1} style={{ ...own, fontSize: big }}>
              {"1234567890.:,; ' \" (!?) +-*/="}
            </Text>
            <Rule />
          </>
        ) : null}
        {font.sizes.map((size) => (
          <View
            key={size}
            style={{ flexDirection: "row", alignItems: "end", gap: 8 }}
          >
            <Text style={{ ...SEVEN_TEXT, width: 20, flexShrink: 0 }}>
              {String(size)}
            </Text>
            <Text
              numberOfLines={1}
              style={{ ...own, fontSize: size, flexShrink: 1 }}
            >
              {font.text ?? FOX}
            </Text>
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

export function FontFolder(): ReactNode {
  const wm = useWM();
  const [all] = useState(fonts);
  const [sel, setSel] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [bold, setBold] = useState(false);
  const [italic, setItalic] = useState(false);
  const font = all.find((f) => f.name === sel);
  const shown = open ? font : undefined;
  const styles = (f: Font): string =>
    [
      "Regular",
      ...(f.bold ? ["Bold"] : []),
      ...(f.italic ? ["Italic"] : []),
      ...(f.bold && f.italic ? ["Bold Italic"] : []),
    ].join("; ");
  const preview = (): void => {
    setBold(false);
    setItalic(false);
    setOpen(true);
  };
  return (
    <View style={{ flexGrow: 1, flexDirection: "row", ...SEVEN_TEXT }}>
      <PagePane
        home={{
          label: "Control Panel Home",
          go: () => wm.open("settings"),
          testID: "fonts-home",
        }}
        links={
          shown === undefined
            ? []
            : [
                {
                  label: "All the fonts",
                  go: () => setOpen(false),
                  testID: "fonts-all",
                },
              ]
        }
        also={[
          {
            label: "Personalization",
            go: () => wm.open("display"),
            testID: "fonts-personalization",
          },
        ]}
      />
      <View style={{ flexGrow: 1, flexShrink: 1, backgroundColor: 0xfcfcfc }}>
        <View
          style={{
            height: 55,
            flexShrink: 0,
            paddingLeft: 33,
            paddingTop: 20,
            backgroundColor: 0xffffff,
          }}
        >
          <PageTitle>
            {shown === undefined
              ? "Preview the fonts on your computer"
              : shown.name}
          </PageTitle>
        </View>
        <View style={{ height: COMMAND_H, flexShrink: 0 }}>
          <CommandBar
            commands={
              shown !== undefined
                ? [
                    {
                      label: "Back",
                      onClick: () => setOpen(false),
                      testID: "fonts-back",
                    },
                    ...(shown.bold
                      ? [
                          {
                            label: "Bold",
                            onClick: () => setBold(!bold),
                            on: bold,
                            testID: "fonts-bold",
                          },
                        ]
                      : []),
                    ...(shown.italic
                      ? [
                          {
                            label: "Italic",
                            onClick: () => setItalic(!italic),
                            on: italic,
                            testID: "fonts-italic",
                          },
                        ]
                      : []),
                  ]
                : font !== undefined
                  ? [
                      {
                        label: "Preview",
                        onClick: preview,
                        testID: "fonts-preview",
                      },
                    ]
                  : []
            }
            right={[]}
          />
        </View>
        <View
          style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }}
          onMouseDown={() => {
            if (!open) setSel(null);
          }}
        >
          {shown !== undefined ? (
            <Preview
              key={shown.name}
              font={shown}
              style={{
                ...(bold ? { fontWeight: "bold" } : {}),
                ...(italic ? { fontStyle: "italic" } : {}),
              }}
            />
          ) : (
            <ScrollView>
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  paddingLeft: 10,
                  paddingTop: 6,
                  rowGap: 4,
                }}
              >
                {all.map((f) => (
                  <FontTile
                    key={f.name}
                    font={f}
                    on={f.name === sel}
                    onPick={() => setSel(f.name)}
                    onOpen={() => {
                      setSel(f.name);
                      preview();
                    }}
                  />
                ))}
              </View>
            </ScrollView>
          )}
        </View>
        <DetailsPane
          icon="fonts"
          title={font === undefined ? `${all.length} items` : font.name}
          kind={font === undefined ? "" : "Font family"}
          facts={font === undefined ? [] : [["Font style:", styles(font)]]}
          testID="fonts-status"
        />
      </View>
    </View>
  );
}
