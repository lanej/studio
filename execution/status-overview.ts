import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { ActivityState, activityIndicator } from "@lanej/pi-components";
import { supervisorLabel, type RuntimeStatus } from "./status.ts";
import type { RuntimeStatusStyle } from "./status-preview.ts";

export const runtimeTitle = "Studio runtime";

const units = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const separator = " · ";

function header(snapshot: RuntimeStatus, theme: RuntimeStatusStyle, width: number): string[] {
  const supervisor = activityIndicator(
    {
      state: snapshot.live && snapshot.supervisor?.stop !== true ? ActivityState.Working : ActivityState.Paused,
      label: supervisorLabel(snapshot),
    },
    theme,
    { compact: true },
  );
  const fields = (compact: boolean) => [
    theme.bold(runtimeTitle),
    supervisor,
    ...(snapshot.supervisor === null ? [] : [theme.muted(`PID ${String(snapshot.supervisor.pid)}`)]),
    theme.bold(`${compact ? "Workers" : "Active workers"} ${String(snapshot.activeWorkers.length)}`),
    theme.muted(`${compact ? "Rev" : "Reviewers"} ${String(snapshot.activeReviewers.length)}`),
    ...(snapshot.tokenHistory === null
      ? [theme.muted(compact ? "No tokens (24h)" : "No token usage recorded (24h)")]
      : [
          theme.accent(`${units.format(snapshot.usage?.tokensPerMinute ?? 0)} tok/min (5m)`),
          theme.muted(`${units.format(snapshot.usage?.total ?? 0)}${compact ? "/1h" : " tokens (1h)"}`),
        ]),
  ];
  const full = fields(false);
  if (visibleWidth(full.join(separator)) <= width) return [full.join(separator)];
  const compact = fields(true);
  const lines: string[] = [];
  for (const field of width < 60 || visibleWidth(compact.join(separator)) <= width ? compact : full) {
    const previous = lines.at(-1);
    if (previous !== undefined && visibleWidth(previous + separator + field) <= width) {
      lines[lines.length - 1] = previous + separator + field;
    } else {
      lines.push(...wrapTextWithAnsi(field, width));
    }
  }
  return lines;
}

function tokenChart(
  bins: readonly number[],
  label: string,
  window: string,
  width: number,
  rows: number,
  paint: (text: string) => string,
  theme: RuntimeStatusStyle,
): string[] {
  const peak = Math.max(0, ...bins);
  const scale = `peak ${units.format(peak)}`;
  const caption = rows === 1 ? `${label} · ${window}` : label;
  const space = width - caption.length - scale.length;
  const title = theme.bold(caption) + (space > 0 ? " ".repeat(space) + theme.muted(scale) : "");

  // When multiple samples share a cell, keep the peak so a short burst stays visible.
  const columns = Math.min(bins.length, width);
  const bars = Array<string>(rows).fill("");
  for (let column = 0; column < columns; column++) {
    const start = Math.floor((column * bins.length) / columns);
    const end = Math.floor(((column + 1) * bins.length) / columns);
    const value = Math.max(...bins.slice(start, end));
    const height = peak > 0 ? Math.ceil((value / peak) * rows * 8) : 0;
    const span = Math.floor(((column + 1) * width) / columns) - Math.floor((column * width) / columns);
    for (let y = 0; y < rows; y++) {
      const level = Math.max(0, Math.min(8, height - 8 * (rows - y - 1)));
      const glyph = peak === 0 && y === rows - 1 ? "─" : " ▁▂▃▄▅▆▇█".charAt(level);
      bars[y] = (bars[y] ?? "") + glyph.repeat(span);
    }
  }
  const axis = `−${window}${" ".repeat(width - window.length - 4)}now`;
  return [title, ...bars.map(paint), ...(rows === 1 ? [] : [theme.muted(axis)])];
}

export function dashboardOverview(snapshot: RuntimeStatus, theme: RuntimeStatusStyle, width: number, height: number) {
  const lines = header(snapshot, theme, width);
  const maxHeaderRows = Math.max(1, height - 5);
  if (lines.length > maxHeaderRows) {
    const last = lines[maxHeaderRows - 1] ?? "";
    return [...lines.slice(0, maxHeaderRows - 1), truncateToWidth(last, width - 2, "") + theme.muted(" …")];
  }
  const history = snapshot.tokenHistory;
  if (history === null || height < 12) return lines;
  const sideBySide = width >= 76;
  // Leave space for headings, a selectable attempt and the command footer.
  const available = height - lines.length - 6;
  if (available < (sideBySide ? 2 : 4)) return lines;
  const left = sideBySide ? Math.floor((width - 3) / 2) : width;
  const right = sideBySide ? width - left - 3 : width;
  const rows = sideBySide && available >= 4 ? Math.min(3, available - 2) : 1;
  const minutes = tokenChart(history.minuteBins, "Tokens/min", "60m", left, rows, theme.info, theme);
  const hours = tokenChart(history.hourBins, "Tokens/hour", "24h", right, rows, theme.accent, theme);
  if (!sideBySide) return [...lines, ...minutes, ...hours];
  return [...lines, ...minutes.map((line, i) => line + "   " + (hours[i] ?? ""))];
}
