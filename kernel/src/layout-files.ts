// The stock keyboard layouts (./keyboard/*.json: ./keyboard.ts says what
// they are), which the filesystem puts in /usr/share/tsos/keyboard at boot.
import de from "./keyboard/de.json";
import dk from "./keyboard/dk.json";
import dvorak from "./keyboard/dvorak.json";
import es from "./keyboard/es.json";
import fi from "./keyboard/fi.json";
import fr from "./keyboard/fr.json";
import gb from "./keyboard/gb.json";
import it from "./keyboard/it.json";
import no from "./keyboard/no.json";
import ru from "./keyboard/ru.json";
import se from "./keyboard/se.json";
import usIntl from "./keyboard/us-intl.json";
import { layoutText } from "./keyboard";
import type { Level } from "./keyboard";

/** Where layouts are, for everybody. */
export const LAYOUTS = "/usr/share/tsos/keyboard";

type File = {
  name: string;
  short: string;
  keys: Record<string, Level[]>;
  compose?: Record<string, string>;
};
const STOCK: Record<string, File> = {
  de,
  dk,
  dvorak,
  es,
  fi,
  fr,
  gb,
  it,
  no,
  ru,
  se,
  "us-intl": usIntl,
} as Record<string, File>;

/** The stock layouts' files: path, contents. */
export const layoutFiles = (): [string, Uint8Array][] =>
  Object.entries(STOCK).map(([id, f]) => [
    `${LAYOUTS}/${id}.json`,
    new TextEncoder().encode(layoutText(f)),
  ]);
