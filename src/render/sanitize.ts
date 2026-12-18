/** Remove complete OSC spans. Keep an unfinished span's text for normal control cleanup. */
function stripOsc(value: string): string {
  // The first group opens an OSC. BEL, ESC-backslash and ST close one.
  // Matching only the markers lets us move forward even when no closer follows.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal control sequences is intentional.
  const markers = /(\u001B\]|\u009D)|\u0007|\u001B\\|\u009C/g;
  const parts: string[] = [];
  let textStart = 0;
  let oscStart: number | undefined;
  for (const marker of value.matchAll(markers)) {
    if (marker[1] !== undefined) {
      oscStart ??= marker.index;
    } else if (oscStart !== undefined) {
      parts.push(value.slice(textStart, oscStart));
      textStart = marker.index + marker[0].length;
      oscStart = undefined;
    }
  }
  if (textStart === 0) return value;
  parts.push(value.slice(textStart));
  return parts.join("");
}

/**
 * Removes terminal control sequences and remaining C0/C1 controls from
 * untrusted text before it is written by a human-readable renderer.
 *
 * ANSI styling owned by the CLI is applied after this boundary, so it is
 * preserved while control sequences supplied by API data remain inert.
 */
export function sanitizeTerminalText(
  value: string,
  layout: "single-line" | "multiline" = "single-line",
): string {
  // CSI sequences include cursor movement, screen clearing and SGR styling.
  const withoutCsi = stripOsc(value).replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal control sequences is intentional.
    /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/g,
    "",
  );
  // Only prose fields can retain line feeds. Carriage returns never reach the terminal.
  const normalizedWhitespace =
    layout === "multiline"
      ? withoutCsi.replace(/\r\n/g, "\n").replace(/[\r\t]+/g, " ")
      : withoutCsi.replace(/[\r\n\t]+/g, " ");
  // Remove any remaining C0, DEL or C1 controls (including incomplete escapes).
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the intent.
  return normalizedWhitespace.replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, "");
}
