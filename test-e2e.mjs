import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const BASE = "http://localhost:8787";
const REDIRECT = "http://localhost:9999/callback";
const b64 = (b) => b.toString("base64url");
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };

async function json(path, init) { const r = await fetch(BASE + path, init); return { r, body: await r.json().catch(() => null) }; }

// discovery
const prm = await json("/.well-known/oauth-protected-resource/mcp");
ok(prm.body?.authorization_servers?.[0] === BASE, "protected resource metadata names the auth server");
const asm = await json("/.well-known/oauth-authorization-server");
ok(asm.body?.registration_endpoint && asm.body?.code_challenge_methods_supported?.includes("S256"), "auth server metadata has registration + PKCE S256");

// dynamic client registration
const reg = await json("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ client_name: "Test Client", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }) });
ok(!!reg.body?.client_id, "dynamic client registration works");
const clientId = reg.body.client_id;

// a client that registers a redirect to some other site must be refused
{
  const evil = await json("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Evil", redirect_uris: ["https://evil.example/cb"], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" }) });
  const q = new URLSearchParams({ response_type: "code", client_id: evil.body.client_id, redirect_uri: "https://evil.example/cb",
    code_challenge: "x".repeat(43), code_challenge_method: "S256", state: "s", scope: "mcp:use", resource: BASE + "/mcp" });
  const r = await fetch(`${BASE}/authorize?${q}`, { redirect: "manual" });
  ok(r.status === 400, "redirects to other sites are refused");
}

async function connect(cookieIn) {
  const verifier = b64(randomBytes(32));
  const challenge = b64(createHash("sha256").update(verifier).digest());
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge,
    code_challenge_method: "S256", state: "xyz", scope: "mcp:use", resource: BASE + "/mcp" });
  const page = await fetch(`${BASE}/authorize?${q}`, { headers: cookieIn ? { Cookie: cookieIn } : {} });
  const html = await page.text();
  const jar = (page.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]);
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
  ok(page.status === 200 && html.includes("Connect Star Days") && !!handle, "consent page renders with one Connect button");
  const post = await fetch(`${BASE}/authorize?${q}`, { method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: [cookieIn, ...jar].filter(Boolean).join("; ") },
    body: new URLSearchParams({ handle, decision: "approve" }) });
  const loc = post.headers.get("Location") ?? "";
  const code = new URL(loc || "http://x").searchParams.get("code");
  ok(post.status === 302 && loc.startsWith(REDIRECT) && !!code, "approve redirects back with a code");
  const userCookie = [cookieIn, ...jar, ...(post.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0])].filter(Boolean).find((c) => c.startsWith("__Host-stardays-user=")) ?? null;
  const tok = await json("/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: BASE + "/mcp" }) });
  ok(!!tok.body?.access_token, "token exchange with PKCE works");
  return { token: tok.body.access_token, userCookie };
}

async function withClient(token, fn) {
  const c = new Client({ name: "e2e", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(BASE + "/mcp"), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  try { return await fn(c); } finally { await c.close(); }
}
const call = async (c, name, args = {}) => { const r = await c.callTool({ name, arguments: args }); return { err: !!r.isError, text: r.content.map((x) => x.text ?? "").join("") }; };

// user A, first connection
const A1 = await connect(null);
ok(!!A1.userCookie, "a new browser gets an anonymous account cookie");
await withClient(A1.token, async (c) => {
  const tools = (await c.listTools()).tools;
  ok(tools.length === 3 && tools.every((t) => t.title && t.annotations && (t.annotations.readOnlyHint !== undefined || t.annotations.destructiveHint !== undefined)), "3 tools, each with title and safety hints");
  ok(!(await call(c, "add_star", { day: "2026-11-03" })).err, "add_star works");
  ok(!(await call(c, "add_star")).err, "add_star defaults to today");
  const fut = await call(c, "add_star", { day: "2099-01-01" });
  ok(fut.err && fut.text.includes("future"), "future day is rejected with a readable message");
  const m = await call(c, "get_month", { year: 2026, month: 11 });
  ok(m.text.includes(" 3*") && m.text.includes("November 2026"), "get_month shows the starred day");
  console.log(m.text);
});

// user A reconnects from the same browser: same account, stars still there
const A2 = await connect(A1.userCookie);
await withClient(A2.token, async (c) => {
  const m = await call(c, "get_month", { year: 2026, month: 11 });
  ok(m.text.includes(" 3*"), "reconnecting from the same browser keeps the same stars");
});

// user B from a different browser: isolated
const B = await connect(null);
await withClient(B.token, async (c) => {
  const m = await call(c, "get_month", { year: 2026, month: 11 });
  ok(!m.text.includes("*") && m.text.includes("0 stars"), "a different browser gets an empty, separate calendar");
});

// no token
const noTok = await fetch(BASE + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: "{}" });
ok(noTok.status === 401, "calls without a token are refused");
