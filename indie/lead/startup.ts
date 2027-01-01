import { foregroundAnsi, getTerminalColorMode, parseColor } from "@earendil-works/pi-tui";

// Quadrant-block samples of docs/brand/studio-mark.svg. Transparent cells leave
// the terminal background visible through the blade seams and central opening.
export function leadStartupArt() {
  const mode = getTerminalColorMode();
  const paint = (hex: string) => {
    const foreground = foregroundAnsi(parseColor(hex), mode);
    return (text: string) => `${foreground + text}\x1b[39m`;
  };
  const sage = paint("#ACC8B7");
  const aqua = paint("#8CC5CC");
  const lavender = paint("#C4B2D9");
  const rose = paint("#D89DAE");
  const copper = paint("#DDA783");
  const amber = paint("#E8C88B");
  const wordmark = paint("#EEF1EE")("Studio");

  return {
    regular: [
      `   ${aqua("▗▄███▘")}${lavender("▟█▄▖")}`,
      `  ${aqua("▜████▘")}${lavender("██████▖")}`,
      `${sage("▗█▙")}${aqua("▜█▛▘")}${lavender("▀▀▀▀▀▀▀▀")}${rose("▖")}`,
      `${sage("███▙")}${aqua("▀")}      ${rose("▜████")}  ${wordmark}`,
      `${sage("████▙")}      ${copper("▄")}${rose("▜███")}`,
      `${sage("▝▀▀▀▀▀")}${amber("▄▄▄")}${copper("▗██▙")}${rose("▜█▘")}`,
      ` ${amber("▝██████▘")}${copper("████▙")}`,
      `   ${amber("▝▀█▛▘")}${copper("███▀▘")}`,
    ].join("\n"),
    compact: [
      ` ${aqua("▄█▛")}${lavender("▟█▄")}`,
      `${sage("▟▙")}${aqua("▛")}  ${rose("▗▄▄")}  ${wordmark}`,
      `${sage("▀▀▘")}  ${copper("▟")}${rose("▜▛")}`,
      ` ${amber("▀█▛")}${copper("▟█▀")}`,
    ].join("\n"),
  };
}
