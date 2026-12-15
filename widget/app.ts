import { App, applyDocumentTheme, applyHostStyleVariables, applyHostFonts } from "@modelcontextprotocol/ext-apps";

type MonthView = {
  year: number; month: number; monthName: string; daysInMonth: number;
  firstWeekday: number; starred: number[]; today: string; count: number;
};

const STAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l3.1 6.3 6.9 1-5 4.9 1.2 6.9L12 17.8 5.8 21.1 7 14.2 2 9.3l6.9-1z"/></svg>';
const app = new App({ name: "Star Days Calendar", version: "1.0.0" });
const $ = (id: string) => document.getElementById(id)!;
let state: MonthView | null = null;
let busy = false;

const pad = (n: number) => String(n).padStart(2, "0");
const iso = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

function parse(result: any): MonthView | null {
  const sc = result?.structuredContent;
  return sc && Array.isArray(sc.starred) && typeof sc.year === "number" ? (sc as MonthView) : null;
}
function say(text: string, isError = false) {
  const el = $("msg"); el.textContent = text; el.className = "msg" + (isError ? " err" : "");
}
function errorText(result: any): string {
  return (result?.content ?? []).map((c: any) => c.text ?? "").join(" ").replace(/^Error executing tool \w+:\s*/, "") || "Something went wrong.";
}

function render() {
  if (!state) return;
  const s = state;
  $("title").textContent = `${s.monthName} ${s.year}`;
  $("count").textContent = `${s.count} ${s.count === 1 ? "star" : "stars"} this month`;
  const grid = $("grid"); grid.textContent = "";
  for (let i = 0; i < s.firstWeekday; i++) {
    const b = document.createElement("span"); b.className = "cell blank"; grid.appendChild(b);
  }
  const starred = new Set(s.starred);
  for (let d = 1; d <= s.daysInMonth; d++) {
    const key = iso(s.year, s.month, d);
    const on = starred.has(d);
    const b = document.createElement("button");
    b.type = "button";
    b.className = "cell" + (key === s.today ? " today" : "");
    b.dataset.day = String(d);
    b.setAttribute("aria-pressed", String(on));
    b.setAttribute("aria-label", `${s.monthName} ${d}${on ? ", starred" : ""}`);
    b.disabled = key > s.today;
    b.innerHTML = `${d}${STAR}`;
    grid.appendChild(b);
  }
}

async function loadMonth(year: number, month: number) {
  const r = await app.callServerTool({ name: "get_month", arguments: { year, month } });
  const next = parse(r);
  if (!next) throw new Error(errorText(r));
  state = next; render();
}

async function toggle(day: number) {
  if (!state || busy) return;
  busy = true;
  const before = state;
  const has = before.starred.includes(day);
  const date = iso(before.year, before.month, day);
  state = { ...before, starred: has ? before.starred.filter((d) => d !== day) : [...before.starred, day].sort((a, b) => a - b) };
  state.count = state.starred.length;
  render();
  try {
    const r = await app.callServerTool({ name: has ? "remove_star" : "add_star", arguments: { day: date } });
    if (r.isError) throw new Error(errorText(r));
    await loadMonth(before.year, before.month);
    say(has ? `Removed the star from ${before.monthName} ${day}.` : `Starred ${before.monthName} ${day}.`);
  } catch (e: any) {
    state = before; render();
    say(e?.message || "Couldn\u2019t save that. Try again.", true);
  } finally { busy = false; }
}

async function step(delta: number) {
  if (!state || busy) return;
  busy = true;
  let y = state.year, m = state.month + delta;
  if (m < 1) { m = 12; y--; } else if (m > 12) { m = 1; y++; }
  try { await loadMonth(y, m); say("Tap a day to add or remove a star."); }
  catch (e: any) { say(e?.message || "Couldn\u2019t load that month.", true); }
  finally { busy = false; }
}

function applyHost(ctx: any) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

$("grid").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest("button.cell[data-day]") as HTMLButtonElement | null;
  if (b && !b.disabled) void toggle(Number(b.dataset.day));
});
$("prev").addEventListener("click", () => void step(-1));
$("next").addEventListener("click", () => void step(1));

app.ontoolresult = (result: any) => { const m = parse(result); if (m) { state = m; render(); } };
app.onhostcontextchanged = (ctx: any) => applyHost(ctx);
app.connect().then(() => applyHost(app.getHostContext())).catch((e) => { console.error("Star Days: connect failed:", e?.message ?? e); say("Couldn\u2019t connect to the host.", true); });
