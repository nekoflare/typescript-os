// Internet Explorer's cookies are who's logged on's: those that outlive the
// session are kept in ~/.config/tsos/cookies.json (which is theirs alone),
// and the rest, and what pages store, go when they log off.
import { clearTimeout, setTimeout } from "@/globals";
import { onSession } from "@/session";
import { loadSettings, saveSettings } from "@/shell/settings";
import { SAVED_MAX, jar } from "./html/jar";
import { forgetStores } from "./html/scripts";

/** How long after a change they're written (ms). */
const DELAY = 2000;
let timer: number | null = null;
let whose = false;

async function save(): Promise<void> {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  await saveSettings("cookies", jar.save());
}

jar.heard.add(() => {
  if (whose) timer ??= setTimeout(() => void save(), DELAY);
});

onSession({
  begin: async (user) => {
    jar.load(await loadSettings("cookies", user, SAVED_MAX));
    whose = true;
  },
  end: async () => {
    if (timer !== null) await save();
    whose = false;
    jar.clear();
    forgetStores();
  },
});
