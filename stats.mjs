// Star Days usage summary. Run: npm run stats   (add -- --local to read the local test database)
// Counts only. The reviewer demo account is excluded everywhere.
import { execFileSync } from "node:child_process";

const where = process.argv.includes("--local") ? "--local" : "--remote";
const R = "'reviewer-demo-account'";
const DAY = 86400000;

function q(sql) {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", "stardays", where, "--json", "--command", sql], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(out.slice(out.indexOf("[")));
  return parsed[0]?.results ?? [];
}
function show(title, rows, note) {
  console.log(`\n${title}${note ? `  (${note})` : ""}`);
  if (!rows.length) console.log("  (nothing yet)");
  else console.table(rows);
}

const now = Date.now();
const d7 = now - 7 * DAY, d30 = now - 30 * DAY;
// Launch: published in the ChatGPT directory Dec 9, 2026, 6 PM Eastern. Accounts created before this are tests and reviewers.
const LAUNCH = Date.UTC(2026, 11, 9, 23, 0);
// "Wrote" = showed intent: has a star now, or successfully added/removed one. Reads alone can be automated checks.
const WROTE = `(EXISTS (SELECT 1 FROM marks m WHERE m.user_id = u.id)
  OR EXISTS (SELECT 1 FROM events w WHERE w.user_id = u.id AND w.kind = 'tool' AND w.ok = 1
             AND w.tool IN ('star_calendar_add','star_calendar_remove')))`;

show("Real users since launch", q(`SELECT
  COUNT(*) AS accounts_since_launch,
  COALESCE(SUM(${WROTE}), 0) AS real_users_starred_something,
  COALESCE(SUM(NOT ${WROTE} AND EXISTS (SELECT 1 FROM events r WHERE r.user_id = u.id AND r.kind = 'tool')), 0) AS only_viewed,
  COALESCE(SUM(NOT ${WROTE} AND NOT EXISTS (SELECT 1 FROM events r WHERE r.user_id = u.id AND r.kind = 'tool')), 0) AS connected_then_nothing
  FROM users u WHERE u.id != ${R} AND u.created_at >= ${LAUNCH}`), "excludes tests and review accounts made before Dec 9");

show("Likely automated checks", q(`SELECT substr(e.user_id, 1, 8) AS account, MIN(e.client) AS assistant,
  COUNT(DISTINCT date(e.ts/1000,'unixepoch')) AS days_active, COUNT(*) AS reads
  FROM events e WHERE e.kind = 'tool' AND e.user_id IS NOT NULL AND e.user_id != ${R}
  GROUP BY e.user_id
  HAVING SUM(e.tool IN ('star_calendar_add','star_calendar_remove','star_calendar_delete_all')) = 0
     AND NOT EXISTS (SELECT 1 FROM marks m WHERE m.user_id = e.user_id)
     AND COUNT(DISTINCT date(e.ts/1000,'unixepoch')) >= 3`), "only ever views, on 3+ days: probably scans, not people");

show("Overview", q(`SELECT
  (SELECT COUNT(*) FROM users WHERE id != ${R}) AS accounts,
  (SELECT COUNT(*) FROM users WHERE id != ${R} AND created_at >= ${d7}) AS new_last_7_days,
  (SELECT COUNT(DISTINCT user_id) FROM marks WHERE user_id != ${R}) AS accounts_with_stars,
  (SELECT COUNT(*) FROM marks WHERE user_id != ${R}) AS total_stars,
  (SELECT COUNT(DISTINCT user_id) FROM events WHERE kind = 'tool' AND user_id != ${R} AND ts >= ${d7}) AS active_last_7_days`));

show("Active accounts per day", q(`SELECT date(e.ts/1000,'unixepoch','-5 hours') AS day,
  COUNT(DISTINCT CASE WHEN u.created_at >= ${LAUNCH} AND ${WROTE} THEN e.user_id END) AS real_users,
  COUNT(DISTINCT e.user_id) AS all_accounts, COUNT(*) AS actions
  FROM events e JOIN users u ON u.id = e.user_id
  WHERE e.kind = 'tool' AND e.user_id != ${R} AND e.ts >= ${now - 14 * DAY}
  GROUP BY day ORDER BY day`), "last 14 days, Eastern time");

show("Sign-up funnel", q(`SELECT
  SUM(kind = 'connect_page') AS saw_connect_page,
  SUM(kind = 'account_created') AS new_accounts,
  SUM(kind = 'reconnect') AS reconnects,
  SUM(kind = 'connect_cancel') AS cancelled,
  (SELECT COUNT(DISTINCT e.user_id) FROM events e JOIN events c ON c.user_id = e.user_id AND c.kind = 'account_created' AND c.ts >= ${d30}
     WHERE e.kind = 'tool' AND e.ok = 1) AS new_accounts_that_used_a_tool
  FROM events WHERE ts >= ${d30}`), "last 30 days");

show("Came back", q(`SELECT
  COUNT(*) AS new_accounts_7_plus_days_old,
  COALESCE(SUM(EXISTS (SELECT 1 FROM events e WHERE e.user_id = c.user_id AND e.kind = 'tool' AND e.ts >= c.ts + ${DAY})), 0) AS used_again_after_day_1,
  COALESCE(SUM(EXISTS (SELECT 1 FROM events e WHERE e.user_id = c.user_id AND e.kind = 'tool' AND e.ts >= c.ts + 7 * ${DAY})), 0) AS used_again_after_day_7
  FROM events c WHERE c.kind = 'account_created' AND c.ts <= ${d7}`), "accounts created since logging started");

show("Which assistant", q(`SELECT client, COUNT(DISTINCT user_id) AS accounts, COUNT(*) AS actions
  FROM events WHERE kind = 'tool' AND (user_id IS NULL OR user_id != ${R}) AND ts >= ${d30}
  GROUP BY client ORDER BY actions DESC`), "last 30 days");

show("Which tools", q(`SELECT tool, SUM(ok = 1) AS succeeded, SUM(ok = 0) AS refused_or_failed
  FROM events WHERE kind = 'tool' AND (user_id IS NULL OR user_id != ${R}) AND ts >= ${d30}
  GROUP BY tool ORDER BY succeeded DESC`), "last 30 days");

show("Stars per account", q(`SELECT CASE WHEN n = 1 THEN '1 star' WHEN n <= 6 THEN '2 to 6' WHEN n <= 29 THEN '7 to 29' ELSE '30+' END AS stars, COUNT(*) AS accounts
  FROM (SELECT user_id, COUNT(*) AS n FROM marks WHERE user_id != ${R} GROUP BY user_id)
  GROUP BY stars ORDER BY MIN(n)`), "all time");

// ---- Added Dec 18: reviewer activity, speed, backfilling, directory checks, retention ----
show("Reviewer activity", q(`SELECT datetime(ts/1000,'unixepoch','-5 hours') AS when_eastern, kind, COALESCE(tool,'') AS tool, client,
  CASE ok WHEN 1 THEN 'ok' WHEN 0 THEN 'failed' ELSE '' END AS result
  FROM events WHERE (user_id = ${R} OR kind = 'reviewer_signin') AND ts >= ${d30}
  ORDER BY ts DESC LIMIT 40`), "last 30 days, newest first, Eastern time");

show("Tool speed", q(`SELECT tool, COUNT(ms) AS timed_calls, CAST(AVG(ms) AS INTEGER) AS avg_ms, MAX(ms) AS slowest_ms
  FROM events WHERE kind = 'tool' AND ms IS NOT NULL AND ts >= ${d30}
  GROUP BY tool ORDER BY avg_ms DESC`), "last 30 days, includes reviewers");

show("When stars are added", q(`SELECT CASE WHEN day_offset = 0 THEN 'today' WHEN day_offset = 1 THEN 'yesterday'
  WHEN day_offset <= 7 THEN '2 to 7 days back' ELSE 'older' END AS starred_day, COUNT(*) AS adds
  FROM events WHERE kind = 'tool' AND tool = 'star_calendar_add' AND ok = 1 AND day_offset IS NOT NULL
  AND (user_id IS NULL OR user_id != ${R}) AND ts >= ${d30}
  GROUP BY starred_day ORDER BY MIN(day_offset)`), "last 30 days: live use vs catching up");

show("Directory and bot checks", q(`SELECT agent, tool AS area, COUNT(*) AS hits, SUM(ok = 0) AS failed,
  datetime(MAX(ts)/1000,'unixepoch','-5 hours') AS last_seen_eastern
  FROM events WHERE kind = 'probe' AND ts >= ${d30}
  GROUP BY agent, area ORDER BY hits DESC`), "last 30 days; uptime pings are not logged");

show("Weekly active accounts", q(`SELECT date(ts/1000,'unixepoch','-5 hours','weekday 1','-7 days') AS week_starting,
  COUNT(DISTINCT user_id) AS active_accounts, COUNT(*) AS actions
  FROM events WHERE kind = 'tool' AND user_id IS NOT NULL AND user_id != ${R} AND ts >= ${now - 56 * DAY}
  GROUP BY week_starting ORDER BY week_starting`), "last 8 weeks");

{
  const rows = q(`SELECT user_id, day FROM marks WHERE user_id != ${R} ORDER BY user_id, day`);
  const best = new Map();
  let prevUser = null, prevDay = null, run = 0;
  for (const r of rows) {
    const d = Date.parse(r.day + "T00:00:00Z");
    run = r.user_id === prevUser && d - prevDay === DAY ? run + 1 : 1;
    best.set(r.user_id, Math.max(best.get(r.user_id) ?? 0, run));
    prevUser = r.user_id; prevDay = d;
  }
  const buckets = { "1 day": 0, "2 to 6 days": 0, "7 to 29 days": 0, "30+ days": 0 };
  for (const b of best.values()) buckets[b === 1 ? "1 day" : b <= 6 ? "2 to 6 days" : b <= 29 ? "7 to 29 days" : "30+ days"]++;
  show("Longest streak per account", Object.entries(buckets).filter(([, n]) => n).map(([longest_streak, accounts]) => ({ longest_streak, accounts })), "all time");
}
