import OAuthProvider, { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { WorkerEntrypoint } from "cloudflare:workers";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import widgetHtml from "./widget-html";
import { FAVICON_ICO, ICON_192_PNG } from "./icons";

const CALENDAR_URI = "ui://stardays/calendar.html";

interface Env {
  OAUTH_KV: KVNamespace;
  DB: D1Database;
  BASE_URL: string;
  TIMEZONE: string;
  OAUTH_PROVIDER: any;
  OPENAI_CHALLENGE_TOKEN?: string;
  REVIEWER_USERNAME?: string;
  REVIEWER_PASSWORD?: string;
}
type Props = { userId: string; client?: string };

// ---- Anonymous usage log (see migrations/0002_events.sql). Never throws: logging must not break the app. ----
type LogEntry = { kind: string; tool?: string; userId?: string; client?: string; ok?: boolean; ms?: number; dayOffset?: number | null; agent?: string };
async function logEvent(env: Env, e: LogEntry) {
  try {
    await env.DB.prepare("INSERT INTO events (ts, kind, tool, user_id, client, ok, ms, day_offset, agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(Date.now(), e.kind, e.tool ?? null, e.userId ?? null, e.client ?? null, e.ok === undefined ? null : e.ok ? 1 : 0,
        e.ms ?? null, e.dayOffset ?? null, e.agent ?? null)
      .run();
  } catch {}
}
// Days between the starred day and today (0 = today, 1 = yesterday). Null when the day is missing or invalid.
function dayOffset(day: unknown, tz: string): number | null {
  const today = Date.parse(todayIn(tz) + "T00:00:00Z");
  const d = typeof day === "string" ? Date.parse(day + "T00:00:00Z") : today;
  if (Number.isNaN(d)) return null;
  return Math.round((today - d) / 86400000);
}
// Coarse labels for known bots and directory checkers, from the User-Agent. People are never labelled or logged here.
const AGENTS: [RegExp, string][] = [
  [/glama/i, "glama"], [/mcptry/i, "mcptry"], [/smithery/i, "smithery"], [/pulsemcp/i, "pulsemcp"],
  [/uptimerobot|betterstack|better uptime|pingdom|statuscake|hetrix|freshping/i, "uptime"],
  [/googlebot|google-inspectiontool|googleother/i, "google"], [/bingbot|bingpreview/i, "bing"],
  [/gptbot|oai-searchbot|chatgpt-user|openai/i, "openai"], [/claudebot|claude-user|claude-searchbot|anthropic/i, "anthropic"],
  [/mcp-inspector/i, "mcp-inspector"], [/bot|crawler|spider|crawl|scan/i, "other-bot"],
];
function agentLabel(ua: string | null): string | null {
  if (!ua) return null;
  for (const [re, label] of AGENTS) if (re.test(ua)) return label;
  return null;
}
function clientLabel(redirectUri: string): string {
  try {
    const h = new URL(redirectUri).hostname;
    if (h === "chatgpt.com") return "chatgpt";
    if (h === "platform.openai.com") return "openai-portal";
    if (h === "claude.ai" || h === "claude.com") return "claude";
    if (h === "localhost" || h === "127.0.0.1") return "local";
    return "other";
  } catch { return "other"; }
}
const LOG_RETENTION_DAYS = 90;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function todayIn(tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function checkDay(day: string | undefined, tz: string): string {
  const today = todayIn(tz);
  const d = day ?? today;
  if (!DAY.test(d) || Number.isNaN(Date.parse(d + "T00:00:00Z"))) throw new Error("day must look like 2026-11-08");
  if (d > today) throw new Error(`${d} is in the future. Stars can only go on today or earlier.`);
  return d;
}

function monthGrid(year: number, month: number, starred: Set<number>): string {
  const names = ["January","February","March","April","May","June","July","August","September","October","November","December"];
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const lines = [`${names[month - 1]} ${year}`, "Su  Mo  Tu  We  Th  Fr  Sa"];
  const cells: string[] = Array(first).fill("   ");
  for (let d = 1; d <= days; d++) cells.push(String(d).padStart(2, " ") + (starred.has(d) ? "*" : " "));
  for (let i = 0; i < cells.length; i += 7) lines.push(cells.slice(i, i + 7).join(" ").trimEnd());
  lines.push("", `${starred.size} star${starred.size === 1 ? "" : "s"} this month.`);
  return lines.join("\n");
}

const MONTH_NAMES = ["January","February","March","April","May","June","July","August","September","October","November","December"];
async function monthSummary(env: Env, userId: string, d: string): Promise<string> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM marks WHERE user_id = ? AND day LIKE ?").bind(userId, d.slice(0, 8) + "%").first<{ n: number }>();
  const n = row?.n ?? 0;
  return `${n} star${n === 1 ? "" : "s"} in ${MONTH_NAMES[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)} now.`;
}

function buildServer(env: Env): McpServer {
  const server = new McpServer(
    {
      name: "Star Days",
      title: "Star Days",
      version: "1.0.1",
      websiteUrl: "https://stardays.app",
      icons: [{ src: "https://mcp.stardays.app/icon.png", mimeType: "image/png", sizes: ["192x192"] }],
    },
    {
      instructions:
        "Star Days is a single private star calendar per user: one star per day. It stores only which days are starred. It does not store habit names, goals, times or targets, and it does not send reminders, notifications or messages, so never offer or imply any of those. Do not ask the user to set up or configure anything, and do not ask what habit they are tracking; if they name one, acknowledge it and say the calendar does not store it. The calendar does not record what the stars are for, so never claim the user's stars belong to a particular habit. Keep replies short, one or two sentences. It is not for scheduling meetings, events or reminders. " +
        "Use star_calendar_add to star a day, star_calendar_remove to undo it, star_calendar_get_month to show the calendar, and star_calendar_delete_all only when the user explicitly asks to delete all their data. Dates are YYYY-MM-DD. If you know the user's local date, pass it explicitly as day; if day is omitted the server uses US Eastern time.",
    }
  );
  const uid = () => {
    const ctx = getMcpAuthContext();
    const id = (ctx?.props as Props | undefined)?.userId;
    if (!id) throw new Error("Not signed in.");
    return id;
  };
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
  // Wraps a tool handler so every call is counted. The tool's name, description and inputs are unchanged.
  const logged = <A,>(tool: string, fn: (a: A) => Promise<any>) => async (a: A) => {
    let ok = true;
    const start = Date.now();
    try { return await fn(a); } catch (err) { ok = false; throw err; }
    finally {
      const p = getMcpAuthContext()?.props as Props | undefined;
      // After "delete all", don't leave the account id behind in the log.
      const userId = tool === "star_calendar_delete_all" && ok ? undefined : p?.userId;
      const starsADay = tool === "star_calendar_add" || tool === "star_calendar_remove";
      await logEvent(env, {
        kind: "tool", tool, userId, client: p?.client ?? "unknown", ok, ms: Date.now() - start,
        dayOffset: starsADay ? dayOffset((a as { day?: unknown })?.day, env.TIMEZONE) : null,
      });
    }
  };

  server.registerTool(
    "star_calendar_add",
    {
      title: "Add a star",
      description: "Use this when the user wants to put a star on a day in their Star Days calendar to mark it done, for example 'star today', 'mark yesterday', or 'I did it today'. There is one calendar per person and it does not store habit names, so do not ask which habit. Not for scheduling meetings, events, or reminders. Not allowed for future days. Safe to repeat: starring an already starred day changes nothing. Star Days sends no reminders and stores no goals or times.",
      inputSchema: z.object({ day: z.string().optional().describe("The day as YYYY-MM-DD. Omit for today. Pass the user's local date if you know it.") }),
      annotations: { title: "Add a star", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    logged("star_calendar_add", async ({ day }: { day?: string }) => {
      const d = checkDay(day, env.TIMEZONE);
      await env.DB.prepare("INSERT OR IGNORE INTO marks (user_id, day) VALUES (?, ?)").bind(uid(), d).run();
      return text(`Starred ${d}. ${await monthSummary(env, uid(), d)}`);
    })
  );

  server.registerTool(
    "star_calendar_remove",
    {
      title: "Remove a star",
      description: "Use this when the user wants to undo or remove a star from a day in their Star Days calendar, for example 'undo today\'s star' or 'I starred the wrong day'. Does nothing if that day has no star. Not for deleting calendar events.",
      inputSchema: z.object({ day: z.string().optional().describe("The day as YYYY-MM-DD. Omit for today. Pass the user's local date if you know it.") }),
      annotations: { title: "Remove a star", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    logged("star_calendar_remove", async ({ day }: { day?: string }) => {
      const d = checkDay(day, env.TIMEZONE);
      await env.DB.prepare("DELETE FROM marks WHERE user_id = ? AND day = ?").bind(uid(), d).run();
      return text(`Removed the star from ${d}. ${await monthSummary(env, uid(), d)}`);
    })
  );

  server.registerTool(
    "star_calendar_delete_all",
    {
      title: "Delete all my data",
      description:
        "Use this when the user explicitly asks to delete all of their Star Days data or to wipe their calendar completely, for example 'delete all my Star Days data'. Permanently deletes every star and the user's Star Days account record. Not for deleting a single star, use star_calendar_remove for that. Ask the user to confirm before calling, and pass confirm as true only after they have.",
      inputSchema: z.object({ confirm: z.boolean().describe("Must be true. Pass true only after the user has explicitly confirmed they want everything deleted.") }),
      annotations: { title: "Delete all my data", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    logged("star_calendar_delete_all", async ({ confirm }: { confirm: boolean }) => {
      if (confirm !== true) throw new Error("Deletion was not confirmed. Ask the user to confirm first.");
      const id = uid();
      await env.DB.batch([
        env.DB.prepare("DELETE FROM marks WHERE user_id = ?").bind(id),
        env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id),
      ]);
      try { await env.DB.prepare("DELETE FROM events WHERE user_id = ?").bind(id).run(); } catch {}
      return text("Deleted all of your stars and your Star Days account record.");
    })
  );

  registerAppTool(
    server,
    "star_calendar_get_month",
    {
      title: "Get a month",
      description:
        "Use this when the user asks which days they starred, whether they starred a particular day, how many stars they have this month, or wants to see their star calendar or streak. Shows the user's one Star Days calendar for a month with starred days marked, plus the star count. Not for viewing meetings or events. The result is displayed to the user as an interactive calendar, so reply with at most one short sentence and do not draw or list the calendar again.",
      inputSchema: z.object({
        year: z.number().int().optional().describe("Four-digit year. Omit for the current year."),
        month: z.number().int().min(1).max(12).optional().describe("Month number 1 to 12. Omit for the current month."),
      }),
      annotations: { title: "Get a month", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: CALENDAR_URI } },
    },
    logged("star_calendar_get_month", async ({ year, month }: { year?: number; month?: number }) => {
      const [ty, tm] = todayIn(env.TIMEZONE).split("-").map(Number);
      const y = year ?? ty, m = month ?? tm;
      const prefix = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-`;
      const rows = await env.DB.prepare("SELECT day FROM marks WHERE user_id = ? AND day LIKE ?").bind(uid(), prefix + "%").all<{ day: string }>();
      const days = rows.results.map((r) => Number(r.day.slice(-2))).sort((a, b) => a - b);
      const names = ["January","February","March","April","May","June","July","August","September","October","November","December"];
      return {
        content: [{ type: "text" as const, text: `${names[m - 1]} ${y}: ${days.length} star${days.length === 1 ? "" : "s"}${days.length ? " (days " + days.join(", ") + ")" : ""}. An interactive calendar is shown to the user, so do not draw it again; reply in one short sentence.` }],
        structuredContent: {
          year: y, month: m, monthName: names[m - 1],
          daysInMonth: new Date(Date.UTC(y, m, 0)).getUTCDate(),
          firstWeekday: new Date(Date.UTC(y, m - 1, 1)).getUTCDay(),
          starred: days, today: todayIn(env.TIMEZONE), count: days.length,
        },
      };
    })
  );

  registerAppResource(
    server,
    "Star Days calendar",
    CALENDAR_URI,
    { description: "A month calendar with a star on each starred day. Tap a day to add or remove its star." },
    async () => ({
      contents: [{
        uri: CALENDAR_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: widgetHtml,
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
      }],
    })
  );
  return server;
}

class McpApi extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    return createMcpHandler(() => buildServer(this.env), { route: "/mcp" })(request, this.env, this.ctx);
  }
}

// ---- Anonymous sign-in: one button, creates a private account, nothing to type ----
const COOKIE = "__Host-stardays-user";
// Only the assistants' own redirect addresses may receive access, plus loopback addresses for
// apps running on the user's own computer (Claude Code, Claude Desktop, MCP Inspector). A loopback
// redirect never leaves that computer, and PKCE is required, so this is the standard safe pattern (RFC 8252).
const ALLOWED_HOSTS = ["chatgpt.com", "platform.openai.com", "claude.ai", "claude.com"];
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
function redirectAllowed(uri: string, _env: Env): boolean {
  try {
    const u = new URL(uri);
    if (u.protocol === "https:" && ALLOWED_HOSTS.includes(u.hostname)) return true;
    return u.protocol === "http:" && LOOPBACK_HOSTS.includes(u.hostname);
  } catch { return false; }
}
// ---- Reviewer demo account: one fixed account with sample stars, for app-directory reviewers ----
const REVIEWER_USER_ID = "reviewer-demo-account";
const REVIEWER_FAIL_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Star Days</title>
<body style="font-family:system-ui,sans-serif;max-width:380px;margin:60px auto;padding:0 16px;color:#1B2430"><h1 style="font-size:1.3rem">Reviewer sign-in failed</h1>
<p>The username or password was not recognized. Go back and try again.</p></body></html>`;
async function sha256(s: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
}
async function reviewerOk(env: Env, user: string, pass: string): Promise<boolean> {
  if (!env.REVIEWER_PASSWORD) return false;
  const [a, b, c, d] = await Promise.all([sha256(user), sha256(env.REVIEWER_USERNAME ?? "stardays-reviewer"), sha256(pass), sha256(env.REVIEWER_PASSWORD)]);
  const eq = (x: ArrayBuffer, y: ArrayBuffer) => (crypto.subtle as any).timingSafeEqual(x, y) as boolean;
  const userMatches = eq(a, b);
  const passMatches = eq(c, d);
  return userMatches && passMatches;
}
async function seedReviewer(env: Env): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO users (id, created_at) VALUES (?, ?)").bind(REVIEWER_USER_ID, Date.now()).run();
  // Reset on every reviewer sign-in: same known starting point whenever review happens.
  // Today and yesterday stay empty so "star today" and "star yesterday" both visibly add a star.
  await env.DB.prepare("DELETE FROM marks WHERE user_id = ?").bind(REVIEWER_USER_ID).run();
  const base = new Date(todayIn(env.TIMEZONE) + "T12:00:00Z");
  const days = [2, 3, 5, 8, 10, 15, 20].map((back) => {
    const d = new Date(base);
    d.setUTCDate(d.getUTCDate() - back);
    return d.toISOString().slice(0, 10);
  });
  await env.DB.batch(days.map((day) => env.DB.prepare("INSERT OR IGNORE INTO marks (user_id, day) VALUES (?, ?)").bind(REVIEWER_USER_ID, day)));
}
const refuse = () => new Response("This connection request could not be verified. Please start again from the app.", { status: 400 });
const readCookie = (req: Request, name: string) =>
  (req.headers.get("Cookie") ?? "").split(/;\s*/).map((c) => c.split("=")).find(([k]) => k === name)?.[1];

function consentPage(clientName: string, host: string, handle: string, warnLoopback: boolean, showReviewer = false): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect Star Days</title>
<style>body{font-family:system-ui,sans-serif;background:#EEF1F6;color:#1B2430;margin:0;display:grid;place-items:center;min-height:100vh}
main{background:#fff;border:1px solid #DCE2EC;border-radius:16px;padding:28px;max-width:380px;margin:16px}
h1{font-size:1.4rem;margin:0 0 8px}p{line-height:1.45;color:#4A5568}button{font:inherit;font-weight:600;border:0;border-radius:12px;padding:14px;width:100%;cursor:pointer;margin-top:10px}
.go{background:#3D4FD8;color:#fff}.no{background:#fff;color:#1B2430;border:1px solid #DCE2EC}
details{margin-top:18px;color:#6B7686;font-size:.9rem}summary{cursor:pointer}label{display:block;margin-top:10px;color:#1B2430}
input{display:block;width:100%;box-sizing:border-box;margin-top:4px;padding:10px;border:1px solid #DCE2EC;border-radius:10px;font:inherit}</style>
<main><h1>Connect Star Days</h1>
<p><strong>${esc(clientName)}</strong> will be able to add, remove and read your stars. No account or password is needed. Your stars are tied to this connection and nothing else.</p>
<p>Access is sent to <strong>${esc(host)}</strong>.</p>
${warnLoopback ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>" : ""}
<form method="post"><input type="hidden" name="handle" value="${esc(handle)}">
<button class="go" name="decision" value="approve">Connect</button>
<button class="no" name="decision" value="deny">Cancel</button></form>
${showReviewer ? `<details><summary>Reviewer sign-in</summary><form method="post"><input type="hidden" name="handle" value="${esc(handle)}">
<label>Username<input name="rv_user" autocomplete="username" required></label>
<label>Password<input name="rv_pass" type="password" autocomplete="current-password" required></label>
<button class="no" name="decision" value="reviewer">Sign in as reviewer</button></form></details>` : ""}
</main></html>`;
}

// Icons, so the Claude directory and browsers show the Star Days star instead of a generic globe.
const ROOT_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Star Days</title><link rel="icon" href="/favicon.ico" sizes="any"><link rel="icon" type="image/png" href="/icon.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><p>Star Days MCP server. Connect it from ChatGPT or Claude. <a href="https://stardays.app/docs">How to use it</a>.</p></html>`;
function iconResponse(b64: string, type: string): Response {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Response(bytes, { headers: { "Content-Type": type, "Cache-Control": "public, max-age=86400" } });
}

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response(ROOT_PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    if (url.pathname === "/favicon.ico") return iconResponse(FAVICON_ICO, "image/x-icon");
    if (url.pathname === "/icon.png" || url.pathname === "/apple-touch-icon.png") return iconResponse(ICON_192_PNG, "image/png");
    if (url.pathname === "/.well-known/openai-apps-challenge") {
      return env.OPENAI_CHALLENGE_TOKEN
        ? new Response(env.OPENAI_CHALLENGE_TOKEN, { headers: { "Content-Type": "text/plain" } })
        : new Response("Not found", { status: 404 });
    }
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });
    const oauth = env.OAUTH_PROVIDER;
    try {
      if (request.method === "GET") {
        const authReq = await oauth.parseAuthRequest(request);
        if (!redirectAllowed(authReq.redirectUri, env)) return refuse();
        await logEvent(env, { kind: "connect_page", client: clientLabel(authReq.redirectUri) });
        const details = await oauth.describeConsent(authReq);
        const consent = await oauth.beginConsent(authReq);
        consent.headers.set("Content-Type", "text/html; charset=utf-8");
        return new Response(consentPage(details.clientName, details.redirectHost, consent.handle, details.redirectIsLoopback, !!env.REVIEWER_PASSWORD), { headers: consent.headers });
      }
      const form = await request.formData();
      const handle = String(form.get("handle"));
      const decision = form.get("decision");
      const asReviewer = decision === "reviewer";
      if (asReviewer) {
        if (!(await reviewerOk(env, String(form.get("rv_user") ?? ""), String(form.get("rv_pass") ?? "")))) {
          return new Response(REVIEWER_FAIL_PAGE, { status: 401, headers: { "Content-Type": "text/html; charset=utf-8" } });
        }
      } else if (decision !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        await logEvent(env, { kind: "connect_cancel" });
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(request, handle, { scope: approvedScopes(form) });
      if (!redirectAllowed(approved.request.redirectUri, env)) return refuse();
      // Reuse this browser's account if it has one, so reconnecting keeps the stars.
      let userId = asReviewer ? REVIEWER_USER_ID : readCookie(request, COOKIE);
      if (asReviewer) await seedReviewer(env);
      const fresh = !asReviewer && (!userId || !/^[0-9a-f-]{36}$/.test(userId));
      if (fresh) {
        userId = crypto.randomUUID();
        await env.DB.prepare("INSERT OR IGNORE INTO users (id, created_at) VALUES (?, ?)").bind(userId, Date.now()).run();
      }
      const client = clientLabel(approved.request.redirectUri);
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request, userId, metadata: {}, scope: approved.request.scope, props: { userId, client } satisfies Props,
      });
      await logEvent(env, { kind: asReviewer ? "reviewer_signin" : fresh ? "account_created" : "reconnect", userId, client });
      approved.headers.set("Location", redirectTo);
      if (fresh) approved.headers.append("Set-Cookie", `${COOKIE}=${userId}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=31536000`);
      return new Response(null, { status: 302, headers: approved.headers });
    } catch (error) {
      if (error instanceof AuthorizationError && (error as any).redirectTo) return Response.redirect((error as any).redirectTo, 302);
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        return new Response("This connection request could not be verified. Please start again from the app.", { status: 400 });
      }
      throw error;
    }
  },
};

function approvedScopes(form: FormData): string[] {
  const s = form.getAll("scope").map(String);
  return s.length ? s : ["mcp:use"];
}

const providers = new Map<string, OAuthProvider<Env>>();
function providerFor(env: Env): OAuthProvider<Env> {
  let p = providers.get(env.BASE_URL);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: McpApi as any,
      defaultHandler: defaultHandler as any,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      scopesSupported: ["mcp:use"],
      requiredScopes: ["mcp:use"],
      resourceMetadata: { resource: `${env.BASE_URL}/mcp`, authorization_servers: [env.BASE_URL] },
      clientIdMetadataDocumentEnabled: true,
    } as any);
    providers.set(env.BASE_URL, p);
  }
  return p;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const res = await providerFor(env).fetch(request, env, ctx);
    // Count visits from known bots and directory checkers (e.g. Glama checking the server). Signed-in assistant
    // traffic is already logged per tool call, and uptime pings are skipped so they don't flood the log.
    const agent = agentLabel(request.headers.get("User-Agent"));
    if (agent && agent !== "uptime") {
      const path = new URL(request.url).pathname;
      const area = path === "/mcp" ? "mcp" : path === "/" ? "home" : path.startsWith("/.well-known") ? "well-known"
        : /favicon|icon|apple-touch/.test(path) ? "icon" : path.startsWith("/oauth") || path === "/authorize" ? "oauth" : "other";
      if (!(area === "mcp" && res.status < 400)) {
        ctx.waitUntil(logEvent(env, { kind: "probe", tool: area, agent, ok: res.status < 400 }));
      }
    }
    return res;
  },
  // Daily: delete usage-log entries older than LOG_RETENTION_DAYS (promised in the privacy policy).
  async scheduled(_event: ScheduledEvent, env: Env) {
    const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    await env.DB.prepare("DELETE FROM events WHERE ts < ?").bind(cutoff).run();
  },
};
