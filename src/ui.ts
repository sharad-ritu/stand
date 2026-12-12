import { homedir } from "node:os";
import { stripVTControlCharacters, styleText } from "node:util";

type Style = Parameters<typeof styleText>[0];
const paint = (style: Style) => (text: string) => styleText(style, text, { stream: process.stdout });

export const bold = paint("bold");
export const dim = paint("dim");
export const red = paint("red");
export const green = paint("green");
export const yellow = paint("yellow");
export const cyan = paint("cyan");
export const magenta = paint("magenta");

export const ok = (msg: string) => console.log(`${green("✓")} ${msg}`);
export const warn = (msg: string) => console.log(`${yellow("!")} ${msg}`);
export const fail = (msg: string) => console.log(`${red("✗")} ${msg}`);

/** Shows a path with the home folder as ~. */
export function tilde(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
}

/** Lays out rows in columns, measuring text without color codes. */
export function table(rows: string[][], indent = "  ", gap = "  "): string {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, stripVTControlCharacters(cell).length);
    });
  }
  return rows
    .map((row) =>
      (
        indent +
        row
          .map((cell, i) =>
            i === row.length - 1 ? cell : cell + " ".repeat(widths[i]! - stripVTControlCharacters(cell).length),
          )
          .join(gap)
      ).trimEnd(),
    )
    .join("\n");
}

/** Thrown for problems the user can fix; the CLI prints the message without a stack trace. */
export class UserError extends Error {}
