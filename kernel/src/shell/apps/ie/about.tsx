// Help > About Internet Explorer: IE 5.5's about box (shdoclc.dll's
// ABOUT.DLG, an HTML dialog): the logo, the version lines, the
// acknowledgements in a read-only text area, the Windows flag, the
// copyright link and OK. White, as the dialog's page is.
import { useMemo, useState } from "react";
import { font, textWidth } from "@/fb";
import { Text, View } from "@/react-fb";
import type { KeyEvent } from "@/react-fb";
import { OwnedWindow } from "@/shell/owned-window";
import {
  BLACK,
  FONT,
  Pixels,
  PushButton,
  ScrollBar,
  WHITE,
} from "@/shell/apps/paint/widgets";
import { whole } from "./art";

/** The dialog's page, 25.8em x 22.6em of 8pt text with its frame taken off. */
const W = 390;
const H = 322;
const LINE = 13;
const PIXEL = font("pixel", false, false);

const TEXT_X = 90;
const AREA = { x: 90, y: 185, w: 288, h: 56 };
const AREA_ROWS = 4;

/** ABOUT.DLG's text area, a paragraph a line. */
const ACKNOWLEDGEMENTS = [
  "Based on NCSA Mosaic. NCSA Mosaic(TM); was developed at the National Center for Supercomputing Applications at the University of Illinois at Urbana-Champaign.",
  "Distributed under a licensing agreement with Spyglass, Inc.",
  "Contains security software licensed from RSA Data Security Inc.",
  "Portions of this software are based in part on the work of the Independent JPEG Group.",
  "Contains SOCKS client software licensed from Hummingbird Communications Ltd.",
  "Contains ASN.1 software licensed from Open Systems Solutions, Inc.",
  "Multimedia software components, including Indeo(R); video, Indeo(R) audio, and Web Design Effects are provided by Intel Corp.",
  "Unix version contains software licensed from Mainsoft Corporation. Copyright (c) 1998-1999 Mainsoft Corporation. All rights reserved. Mainsoft is a trademark of Mainsoft Corporation.",
  "Warning: This computer program is protected by copyright law and international treaties. Unauthorized reproduction or distribution of this program, or any portion of it, may result in severe civil and criminal penalties, and will be prosecuted to the maximum extent possible under the law.",
];

/** Words to lines of at most `width` pixels, as an edit control wraps them (a hyphenated word breaks after its hyphen). */
function wrap(paragraphs: string[], width: number): string[] {
  const out: string[] = [];
  const w = (s: string) => textWidth(s, FONT, PIXEL);
  for (const p of paragraphs) {
    const words = p.split(" ").flatMap((word) => {
      const parts: string[] = [];
      let rest = word;
      for (
        let i = rest.indexOf("-");
        i >= 0 && i < rest.length - 1;
        i = rest.indexOf("-")
      ) {
        parts.push(rest.slice(0, i + 1));
        rest = rest.slice(i + 1);
      }
      parts.push(rest);
      return parts;
    });
    let line = "";
    for (const word of words) {
      const sep = line === "" || line.endsWith("-") ? "" : " ";
      if (line !== "" && w(line + sep + word) > width) {
        out.push(line);
        line = word;
      } else line += sep + word;
    }
    out.push(line);
  }
  return out;
}

/** A link: black, underlined. */
function Link({
  children,
  onClick,
}: {
  children: string;
  onClick?: () => void;
}) {
  const width = Math.round(textWidth(children, FONT, PIXEL));
  return (
    <View style={{ width, height: LINE }} onClick={onClick}>
      <Text style={{ fontSize: FONT, color: BLACK }}>{children}</Text>
      <View
        style={{
          position: "absolute",
          left: 0,
          bottom: 0,
          width,
          height: 1,
          backgroundColor: BLACK,
        }}
      />
    </View>
  );
}

export function AboutIE({
  onClose,
  onNavigate,
}: {
  onClose: () => void;
  onNavigate: (url: string) => void;
}) {
  const lines = useMemo(() => wrap(ACKNOWLEDGEMENTS, AREA.w - 4 - 16 - 2), []);
  const [top, setTop] = useState(0);
  const max = Math.max(0, lines.length - AREA_ROWS);
  const scroll = (to: number) =>
    setTop(Math.max(0, Math.min(max, Math.round(to))));
  const keys = (e: KeyEvent) => {
    e.stopPropagation();
    if (e.key === "Escape" || e.key === "Enter") onClose();
  };
  const at = (x: number, y: number) => ({
    position: "absolute" as const,
    left: x,
    top: y,
  });
  const go = (url: string) => () => {
    onClose();
    onNavigate(url);
  };
  return (
    <OwnedWindow
      title="About Internet Explorer"
      modal
      width={W}
      height={H}
      onClose={onClose}
      testID="ie-about"
    >
      <View
        focusScope
        autoFocus
        style={{
          width: W,
          height: H,
          backgroundColor: WHITE,
          fontFamily: "pixel",
          fontSize: FONT,
          color: BLACK,
        }}
        onKeyDown={keys}
      >
        <View style={at(5, 13)}>
          <Pixels img={whole("ie/about-logo.png")} />
        </View>
        <View style={{ ...at(TEXT_X, 128), gap: 0 }}>
          <Text style={{ fontSize: FONT, height: LINE }}>
            Version: 5.50.4030.2400
          </Text>
          <View style={{ flexDirection: "row", height: LINE }}>
            <Text style={{ fontSize: FONT }}>Cipher Strength: 56-bit (</Text>
            <Link
              onClick={go(
                "http://www.microsoft.com/isapi/redir.dll?prd=ie&ar=128bit",
              )}
            >
              Update Information
            </Link>
            <Text style={{ fontSize: FONT }}> )</Text>
          </View>
          <Text style={{ fontSize: FONT, height: LINE }}>
            Product ID:50293-817-0569877-04820
          </Text>
          <Text style={{ fontSize: FONT, height: LINE }}>
            Update Versions:0
          </Text>
        </View>
        <View
          testID="ie-about-text"
          style={{
            ...at(AREA.x, AREA.y),
            width: AREA.w,
            height: AREA.h,
            bevel: "sunken",
            backgroundColor: WHITE,
            flexDirection: "row",
          }}
          onWheel={(e) => scroll(top + (e.deltaY > 0 ? 3 : -3))}
        >
          <View
            style={{
              flexGrow: 1,
              flexShrink: 1,
              paddingLeft: 2,
              paddingTop: 1,
            }}
          >
            {lines.slice(top, top + AREA_ROWS).map((l, i) => (
              <Text key={top + i} style={{ fontSize: FONT, height: LINE }}>
                {l}
              </Text>
            ))}
          </View>
          <ScrollBar
            vertical
            length={AREA.h - 4}
            view={AREA_ROWS}
            content={lines.length}
            pos={top}
            line={1}
            onScroll={scroll}
          />
        </View>
        <View style={at(9, 247)}>
          <Pixels img={whole("ie/flag.png")} />
        </View>
        <View style={at(TEXT_X, 255)}>
          <Link
            onClick={go(
              "http://www.microsoft.com/isapi/redir.dll?prd=ie&pver=5.0&ar=aboutie&sba=copyr",
            )}
          >
            Copyright ©1995-2000 Microsoft Corp.
          </Link>
        </View>
        <View style={at(303, 248)}>
          <PushButton
            label="OK"
            isDefault
            onClick={onClose}
            testID="ie-about-ok"
          />
        </View>
      </View>
    </OwnedWindow>
  );
}
