import type { TuiInputEvent } from "./types";

const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const CSI_SEQ_RE = /^\x1b\[[0-9;?]*[ -/]*[@-~]/;
const SS3_ARROW_RE = /^\x1bO([ABCD])/;

function arrowDelta(code: string): { dx: number; dy: number } | null {
  switch (code) {
    case "A":
      return { dx: 0, dy: -1 };
    case "B":
      return { dx: 0, dy: 1 };
    case "C":
      return { dx: 1, dy: 0 };
    case "D":
      return { dx: -1, dy: 0 };
    default:
      return null;
  }
}

export function parseTerminalInput(chunk: Buffer | string): TuiInputEvent[] {
  const input = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const events: TuiInputEvent[] = [];

  let i = 0;
  while (i < input.length) {
    const rest = input.slice(i);

    if (rest.startsWith("\x1b")) {
      const mouse = SGR_MOUSE_RE.exec(rest);
      if (mouse) {
        const button = Number(mouse[1]);
        const x = Number(mouse[2]);
        const y = Number(mouse[3]);
        const action = mouse[4];
        // SGR button 0 with 'M' is primary press; ignore releases ('m'), scroll (bit 64), motion (bit 32), and other buttons (bits 1|2).
        if (action === "M" && (button & 99) === 0 && x > 0 && y > 0) {
          events.push({ kind: "mouse-click", x, y });
        }
        i += mouse[0].length;
        continue;
      }

      if (rest.startsWith("\x1b[Z")) {
        events.push({ kind: "key", key: "backtab" });
        i += 3;
        continue;
      }

      if (rest.length >= 3 && rest[1] === "[") {
        const delta = arrowDelta(rest[2]!);
        if (delta) {
          events.push({ kind: "nav", ...delta });
          i += 3;
          continue;
        }
      }

      const ss3 = SS3_ARROW_RE.exec(rest);
      if (ss3) {
        const delta = arrowDelta(ss3[1]!);
        if (delta) events.push({ kind: "nav", ...delta });
        i += ss3[0].length;
        continue;
      }

      const csi = CSI_SEQ_RE.exec(rest);
      if (csi) {
        i += csi[0].length;
        continue;
      }

      events.push({ kind: "esc" });
      i += 1;
      continue;
    }

    const cp = input.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const step = ch.length;

    if (ch === "\x03") {
      events.push({ kind: "quit" });
    } else if (ch === "\r") {
      events.push({ kind: "activate" });
      if (input[i + 1] === "\n") {
        i += 2;
        continue;
      }
    } else if (ch === "\n") {
      events.push({ kind: "activate" });
    } else if (ch === "\x7f" || ch === "\b") {
      events.push({ kind: "backspace" });
    } else if (ch === "\t") {
      events.push({ kind: "key", key: "tab" });
    } else if (ch === " ") {
      events.push({ kind: "key", key: "space" });
    } else if (cp >= 0x20 && cp !== 0x7f) {
      events.push({ kind: "key", key: ch });
    }

    i += step;
  }

  return events;
}
