import { Renderer } from "@takumi-rs/core";
import sage from "../../indie/resources/sage-terminal-ui.json" with { type: "json" };

const colors = sage.roles;
const ink = colors["text.strong"];
const muted = colors["text.muted"];
const blue = colors["syntax.keyword"];
const green = colors["status.success"];
const renderer = new Renderer();
export type Metric = "total" | "per_prospect";
const cohorts = [
  { label: "Lower volume", count: 900, monthly: "400", total: -8864, color: blue },
  { label: "Higher volume", count: 100, monthly: "4,000", total: 2472, color: green },
];

export async function dashboard(metric: Metric) {
  const unit = metric === "per_prospect";
  const title = unit ? "Per prospect" : "Total contribution";
  const limit = unit ? 25 : 10000;
  const rows = cohorts.map((cohort) => {
    const value = unit ? cohort.total / cohort.count : cohort.total;
    const amount =
      (value < 0 ? "−$" : "+$") +
      Math.abs(value).toLocaleString("en-US", {
        minimumFractionDigits: unit ? 2 : 0,
        maximumFractionDigits: unit ? 2 : 0,
      });
    const size = Math.round((270 * Math.abs(value)) / limit);
    const start = value < 0 ? 270 - size : 270;
    return { ...cohort, amount, size, start };
  });
  const summary = rows.map((row) => row.label + " " + row.amount).join("  /  ");
  const bars = (compact: boolean) =>
    rows
      .map(
        (row) => `
    <section style="margin-top:${compact ? 10 : 24}px">
      <div style="display:flex;align-items:center;justify-content:space-between">
        <div style="font-size:23px;font-weight:600">${row.label}</div>
        <div style="font-weight:700;color:${row.color};font-size:29px">${row.amount}</div>
      </div>
      <div style="color:${muted};font-size:18px;margin:2px 0 12px">${row.count} prospects · ${row.monthly} labels/month each</div>
      <div style="width:540px;height:34px;background:${colors["surface.selected"]};position:relative;border-radius:5px">
        <div style="position:absolute;left:${row.start}px;top:4px;width:${row.size}px;height:26px;background:${row.color};border-radius:3px"></div>
        <div style="position:absolute;left:269px;top:0;width:2px;height:34px;background:${ink}"></div>
      </div>
    </section>`,
      )
      .join("");
  const html = `<div style="width:604px;height:594px;background:${colors["surface.raised"]};color:${ink};padding:32px;font-family:sans-serif">
    <div style="font-size:16px;letter-spacing:2px;color:${green};font-weight:700">PARCEL COORDINATION</div>
    <div style="margin-top:10px;font-size:36px;font-weight:700">${title}</div>
    <div style="font-size:18px;color:${muted};margin-top:5px">Routing · 36 months · USD before launch costs</div>
    ${bars(false)}
    <div style="display:flex;justify-content:space-between;font-size:16px;color:${muted};margin-top:9px">
      <span>−$${unit ? "25" : "10k"}</span><span>$0</span><span>+$${unit ? "25" : "10k"}</span>
    </div>
    <div style="border-top:1px solid ${colors.border};margin-top:24px;padding-top:18px;color:${colors.text};font-size:20px">
      ${unit ? "Higher volume adds $24.72 per prospect. Lower volume loses $9.85 per prospect." : "The smaller group contributes more, despite having one ninth as many prospects."}
    </div>
    <div style="position:absolute;bottom:24px;left:32px;color:${muted};font-size:16px">Illustrative cohorts · Modeled outcomes</div>
  </div>`;
  const png = await renderer.render(html, { width: 604, height: 594, format: "png" });
  const short = await renderer.render(
    `<div style="width:604px;height:308px;background:${colors["surface.raised"]};color:${ink};padding:14px 32px;font-family:sans-serif"><div style="color:${green};font-size:17px;font-weight:600">Modeled routing · 36 months · USD before launch costs</div>${bars(true)}<div style="display:flex;justify-content:space-between;color:${muted};font-size:16px;margin-top:6px"><span>−$${unit ? "25" : "10k"}</span><span>$0</span><span>+$${unit ? "25" : "10k"}</span></div></div>`,
    { width: 604, height: 308, format: "png" },
  );
  return { title, summary, png, short };
}
