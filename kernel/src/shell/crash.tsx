// Windows 9x's blue error screen, for exceptions: one that kills the React
// tree (the error boundary catches it, and Enter starts a fresh desktop)
// and one a timer, input handler or promise throws (the event loop reports
// it; the desktop is still there under the screen, and Enter goes back to
// it). CTRL+ALT+DEL restarts the machine. Text mode's 80x25 page is 640x400
// with 8x16 cells: Fixedsys draws an 8x15 strike, on a 16 px line.
import {
  Component,
  Fragment,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";
import type { ReactNode } from "react";
import { print } from "jsos:intrinsics";
import { Text, View, forceCursor } from "@/react-fb";
import type { KeyEvent } from "@/react-fb";
import { clearInterval, setInterval, setUncaughtHandler } from "@/globals";
import { shutDown } from "@/shutdown";
import { newSurface } from "@/fb";
import type { Cursor } from "@/fb";

const BLUE = 0x0000aa;
const GRAY = 0xaaaaaa;
const WHITE = 0xffffff;
const CELL = 8;
const LINE = 16;
const COLUMNS = 80;
const MARGIN = 5; // columns before the text
// Text mode has no mouse pointer: a transparent one.
const NO_POINTER: Cursor = { ...newSurface(1, 1), hotX: 0, hotY: 0 };
const MODIFIERS = new Set([
  "Control",
  "Alt",
  "Shift",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
]);

function describe(e: unknown): string {
  if (e instanceof Error)
    return e.name && !e.message.startsWith(e.name)
      ? `${e.name}: ${e.message}`
      : e.message;
  return String(e);
}

function Line({
  children,
  center,
}: {
  children?: ReactNode;
  center?: boolean;
}) {
  return (
    <Text
      style={{
        height: LINE,
        color: WHITE,
        alignSelf: center ? "center" : "flex-start",
        marginLeft: center ? 0 : MARGIN * CELL,
      }}
    >
      {children}
    </Text>
  );
}

const Blank = () => <View style={{ height: LINE }} />;

export function ErrorScreen({
  error,
  width,
  height,
  onContinue,
}: {
  error: unknown;
  width: number;
  height: number;
  onContinue: () => void;
}) {
  const [cursor, setCursor] = useState(true);
  useEffect(() => {
    const t = setInterval(() => setCursor((c) => !c), 266);
    return () => clearInterval(t);
  }, []);
  useLayoutEffect(() => {
    forceCursor(NO_POINTER);
    return () => forceCursor(null);
  }, []);
  const onKeyDown = (e: KeyEvent) => {
    if (
      e.ctrlKey &&
      e.altKey &&
      (e.key === "Delete" || e.code === "Delete" || e.code === "NumpadDecimal")
    )
      shutDown(true);
    // Ctrl and Alt on their way to Del don't count as "any key".
    else if (!MODIFIERS.has(e.key)) onContinue();
  };
  const textWidth = (COLUMNS - 2 * MARGIN) * CELL;
  return (
    <View
      testID="error-screen"
      autoFocus
      onKeyDown={onKeyDown}
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width,
        height,
        backgroundColor: BLUE,
        alignItems: "center",
        justifyContent: "center",
        fontFamily: "pixel-mono",
        fontSize: 16,
      }}
    >
      <View style={{ width: COLUMNS * CELL, maxWidth: width }}>
        <Text
          style={{
            height: LINE,
            alignSelf: "center",
            color: BLUE,
            backgroundColor: GRAY,
          }}
        >
          {" "}
          TypeScriptOS{" "}
        </Text>
        <Blank />
        <Line>An error has occurred. To continue:</Line>
        <Blank />
        <Line>Press Enter to return to TypeScriptOS, or</Line>
        <Blank />
        <Line>
          Press CTRL+ALT+DEL to restart your computer. If you do this,
        </Line>
        <Line>
          you will lose any unsaved information in all open applications.
        </Line>
        <Blank />
        <Text
          style={{ color: WHITE, marginLeft: MARGIN * CELL, width: textWidth }}
        >{`Error: ${describe(error)}`}</Text>
        <Blank />
        <Line center>{`Press any key to continue ${cursor ? "_" : " "}`}</Line>
      </View>
    </View>
  );
}

type GuardProps = { width: number; height: number; children: ReactNode };
// fatal: the tree under the guard is gone (a render threw); generation
// remounts it fresh.
type GuardState = {
  error: unknown;
  shown: boolean;
  fatal: boolean;
  generation: number;
};

/** Puts the error screen over (or, when they died, in place of) its children. */
export class CrashGuard extends Component<GuardProps, GuardState> {
  state: GuardState = {
    error: null,
    shown: false,
    fatal: false,
    generation: 0,
  };

  static getDerivedStateFromError(error: unknown): Partial<GuardState> {
    return { error, shown: true, fatal: true };
  }

  componentDidCatch(error: unknown): void {
    print(`React gave up on the tree: ${error}`);
  }

  componentDidMount(): void {
    // The first one stays up: what follows is often a consequence.
    setUncaughtHandler((error) =>
      this.setState((s) =>
        s.shown ? null : { error, shown: true, fatal: false },
      ),
    );
  }

  componentWillUnmount(): void {
    setUncaughtHandler(null);
  }

  private onContinue = (): void => {
    this.setState((s) => ({
      error: null,
      shown: false,
      fatal: false,
      generation: s.fatal ? s.generation + 1 : s.generation,
    }));
  };

  render(): ReactNode {
    const { width, height, children } = this.props;
    const { error, shown, fatal, generation } = this.state;
    return (
      <View style={{ width, height }}>
        {fatal ? null : <Fragment key={generation}>{children}</Fragment>}
        {shown ? (
          <ErrorScreen
            error={error}
            width={width}
            height={height}
            onContinue={this.onContinue}
          />
        ) : null}
      </View>
    );
  }
}
