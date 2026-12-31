import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { waitUntil } from "@vercel/functions";

export const config = { api: { bodyParser: false }, maxDuration: 60 };
const {
  SLACK_BOT_TOKEN: botToken,
  RELAY_DASHBOARD_KEY: dashboardKey,
  SLACK_CLIENT_ID: id,
  SLACK_CLIENT_SECRET: secret,
  SLACK_SIGNING_SECRET: signing,
} = process.env;
const scopes =
  "channels:read,groups:read,channels:history,groups:history,chat:write,users:read,files:read";
const fail = (message, status = 400) => {
  throw Object.assign(new Error(message), { status });
};
function installedRules() {
  const pairs = new Set();
  let list;
  try {
    list = JSON.parse(process.env.SLACK_ROUTES || "[]");
  } catch {
    fail("Invalid SLACK_ROUTES JSON", 503);
  }
  if (!Array.isArray(list) || list.length > 40)
    fail("Invalid SLACK_ROUTES", 503);
  return list.map(({ source, destination, active = true }) => {
    const pair = source + ":" + destination;
    if (
      ![source, destination].every(
        (v) => typeof v === "string" && /^[CG][A-Z0-9]+$/.test(v),
      ) ||
      source === destination ||
      pairs.has(pair) ||
      typeof active !== "boolean"
    )
      fail("Invalid or duplicate channel IDs in SLACK_ROUTES", 503);
    pairs.add(pair);
    return { source, destination, active };
  });
}
async function installedBot() {
  const auth = await slack("auth.test", botToken, {});
  if (!auth.bot_id || !auth.team_id || !auth.user_id)
    fail("Expected a workspace bot token", 503);
  return {
    token: botToken,
    team: auth.team_id,
    bot: auth.user_id,
    name: auth.team,
    rules: installedRules()
      .filter((r) => r.active)
      .map((r) => [r.source, r.destination]),
  };
}
const key = (purpose) =>
  createHash("sha256")
    .update(purpose + secret)
    .digest();
function seal(data, purpose) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key(purpose), iv);
  const body = cipher.update(JSON.stringify(data));
  return Buffer.concat([
    iv,
    body,
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64url");
}
function open(value, purpose) {
  try {
    const b = Buffer.from(value, "base64url");
    const d = createDecipheriv("aes-256-gcm", key(purpose), b.subarray(0, 12));
    d.setAuthTag(b.subarray(-16));
    return JSON.parse(
      Buffer.concat([d.update(b.subarray(12, -16)), d.final()]),
    );
  } catch {
    fail("Invalid or missing configuration. Reconnect Slack.", 401);
  }
}
async function slack(method, token, data, attempt = 0) {
  const response = await fetch("https://slack.com/api/" + method, {
    method: "POST",
    signal: AbortSignal.timeout(8000),
    headers: token
      ? {
          Authorization: "Bearer " + token,
          ...(method === "chat.postMessage"
            ? { "Content-Type": "application/json" }
            : {}),
        }
      : {},
    body:
      method === "chat.postMessage"
        ? JSON.stringify(data)
        : new URLSearchParams(data),
  });
  if (response.status === 429) {
    const delay = Number(response.headers.get("retry-after") || 1);
    if (attempt >= 2 || delay > 12)
      fail("Rate limited. Retry after " + delay + "s", 429);
    await sleep(delay * 1000);
    return slack(method, token, data, attempt + 1);
  }
  const result = await response.json();
  if (!result.ok) fail(result.error || "Slack request failed", 502);
  return result;
}
async function channels(token) {
  const list = [];
  let cursor = "";
  do {
    const page = await slack("conversations.list", token, {
      types: "public_channel,private_channel",
      exclude_archived: true,
      limit: 200,
      cursor,
    });
    for (const { id, name, is_member } of page.channels)
      if (is_member) list.push({ id, name });
    cursor = page.response_metadata?.next_cursor;
  } while (cursor);
  return list.sort((a, b) => a.name.localeCompare(b.name));
}
function verify(headers, raw) {
  const stamp = headers["x-slack-request-timestamp"];
  if (!/^\d+$/.test(stamp) || Math.abs(Date.now() / 1000 - Number(stamp)) > 300)
    fail("Invalid timestamp", 401);
  const expected = Buffer.from(
    "v0=" +
      createHmac("sha256", signing)
        .update("v0:" + stamp + ":")
        .update(raw)
        .digest("hex"),
  );
  const sig = Buffer.from(headers["x-slack-signature"] || "");
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected))
    fail("Invalid signature", 401);
}

// Warm-instance caches only. History provides a second deduplication check.
const seen = new Map(),
  recent = [];
async function history(token, channel, bot) {
  const { messages } = await slack("conversations.history", token, {
    channel,
    limit: 50,
    include_all_metadata: true,
  });
  return messages.filter(
    (m) => m.user === bot && m.metadata?.event_type === "relay_forward",
  );
}
function format(event) {
  const parts = [
    event.text,
    ...(event.attachments || []).flatMap((a) => [
      a.title_link,
      a.title,
      a.text || a.fallback,
      a.image_url,
    ]),
    ...(event.files || []).map((f) => f.permalink),
  ];
  if (event.thread_ts)
    parts.push(
      "↳ Thread reply • <https://slack.com/archives/" +
        event.channel +
        "/p" +
        event.thread_ts.replace(".", "") +
        "|Original thread>",
    );
  const author = event.user ? "<@" + event.user + ">" : "Slack app";
  return (
    "*" +
    author +
    "*\n" +
    [...new Set(parts.filter(Boolean))]
      .join("\n")
      .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
  ).slice(0, 39000);
}
async function forward({ token, bot, rules, team }, { event: e, event_id }) {
  const targets = rules.filter(([src]) => src === e.channel);
  await Promise.all(
    targets.map(async ([source, destination]) => {
      const k = [team, event_id, destination].join(":");
      for (const [key, until] of seen) if (until < Date.now()) seen.delete(key);
      if (seen.has(k)) return;
      seen.set(k, Date.now() + 600000);
      const log = {
        source,
        destination,
        ts: e.ts,
        event_id,
        status: "Forwarded",
      };
      try {
        const past = await history(token, destination, bot);
        if (past.some((m) => m.metadata.event_payload?.event_id === event_id))
          return;
        await slack("chat.postMessage", token, {
          channel: destination,
          text: format(e),
          unfurl_links: false,
          unfurl_media: false,
          metadata: { event_type: "relay_forward", event_payload: log },
        });
      } catch (err) {
        seen.delete(k);
        log.status = "Failed";
        log.error = err.status ? err.message : "Slack unavailable";
      }
      recent.unshift({ ...log, team });
      recent.length = Math.min(100, recent.length);
      console.info(JSON.stringify({ ...log, team }));
    }),
  );
}
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  const send = (body, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const redirect = (url) => {
    res.writeHead(302, { Location: url });
    res.end();
  };
  try {
    if (!signing || (!botToken && (!id || !secret)))
      fail(
        "Set SLACK_SIGNING_SECRET and either SLACK_BOT_TOKEN or the OAuth credentials, then redeploy.",
        503,
      );
    const host = req.headers.host;
    const local = /^(localhost|127\.0\.0\.1):\d+$/.test(host);
    const base = (local ? "http://" : "https://") + host;
    const query = new URL(req.url, base).searchParams;
    const action = query.get("action");
    const callback = base + "/api/slack?action=callback";
    const cookie = (name) =>
      req.headers.cookie
        ?.split(/;\s*/)
        .find((c) => c.startsWith(name + "="))
        ?.slice(name.length + 1);
    const set = (name, v, age) =>
      res.appendHeader(
        "Set-Cookie",
        name +
          "=" +
          v +
          "; HttpOnly; SameSite=Lax; Path=/; Max-Age=" +
          age +
          (local ? "" : "; Secure"),
      );
    if (action === "events" && req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      verify(req.headers, raw);
      const body = JSON.parse(raw);
      if (botToken && query.has("r")) fail("Use the fixed Events URL", 400);
      const oauthRoute = query.get("r") ? open(query.get("r"), "routes") : null;
      if (body.type === "url_verification")
        return send({ challenge: body.challenge });
      const route = botToken ? await installedBot() : oauthRoute;
      if (!route || body.team_id !== route.team)
        fail("Workspace mismatch", 403);
      const e = body.event;
      if (
        body.event_id &&
        e?.type === "message" &&
        e.user !== route.bot &&
        !e.bot_id &&
        [undefined, "file_share", "thread_broadcast", "me_message"].includes(
          e.subtype,
        )
      ) {
        waitUntil(forward(route, body));
      }
      return send({ ok: true });
    }
    if (botToken) {
      const supplied = req.headers.authorization;
      const digest = (value) => createHash("sha256").update(value).digest();
      if (!dashboardKey || !supplied) {
        if (action === "session")
          return send({
            botMode: true,
            locked: true,
            canUnlock: Boolean(dashboardKey),
          });
        fail("Dashboard locked", 403);
      }
      if (!timingSafeEqual(digest(supplied), digest("Bearer " + dashboardKey)))
        fail("Invalid dashboard key", 401);
      if (!["session", "logs"].includes(action))
        fail("OAuth disabled in bot mode", 403);
      const { team, bot, name } = await installedBot();
      const deployed = installedRules();
      if (action === "session") {
        let list = [];
        try {
          list = await channels(botToken);
        } catch (err) {
          if (err.message !== "missing_scope") throw err;
        }
        return send({
          botMode: true,
          connected: true,
          name,
          team,
          channels: list,
          deployed,
        });
      }
      const logs = recent.filter((l) => l.team === team);
      for (const dest of new Set(deployed.map((r) => r.destination))) {
        for (const m of await history(botToken, dest, bot)) {
          const l = m.metadata.event_payload;
          if (
            l &&
            !logs.some(
              (x) => x.event_id === l.event_id && x.destination === dest,
            )
          )
            logs.push(l);
        }
      }
      return send({ logs: logs.sort((a, b) => b.ts - a.ts).slice(0, 100) });
    }
    if (action === "connect") {
      const state = randomBytes(24).toString("hex");
      set("state", state, 600);
      return redirect(
        "https://slack.com/oauth/v2/authorize?" +
          new URLSearchParams({
            client_id: id,
            scope: scopes,
            redirect_uri: callback,
            state,
          }),
      );
    }
    if (action === "callback") {
      if (
        !cookie("state") ||
        cookie("state") !== query.get("state") ||
        !query.get("code")
      )
        fail("OAuth denied or expired. Start again.");
      const auth = await slack("oauth.v2.access", null, {
        client_id: id,
        client_secret: secret,
        code: query.get("code"),
        redirect_uri: callback,
      });
      const { user } = await slack("users.info", auth.access_token, {
        user: auth.authed_user.id,
      });
      if (!user.is_admin && !user.is_owner)
        fail("Workspace admin required", 403);
      set(
        "session",
        seal(
          {
            token: auth.access_token,
            team: auth.team.id,
            name: auth.team.name,
            bot: auth.bot_user_id,
            expires: Date.now() + 86400000,
          },
          "session",
        ),
        86400,
      );
      set("state", "", 0);
      return redirect("/");
    }
    if (!cookie("session"))
      return send({ connected: false }, action === "session" ? 200 : 401);
    const { token, team, name, bot, expires } = open(
      cookie("session"),
      "session",
    );
    if (expires < Date.now()) fail("Reconnect Slack", 401);
    if (action === "session")
      return send({
        connected: true,
        team,
        name,
        channels: await channels(token),
      });
    if (
      req.method !== "POST" ||
      req.headers.origin !== base ||
      req.headers["content-type"] !== "application/json"
    )
      fail("Invalid request", 403);
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    const { rules } = JSON.parse(raw);
    if (!Array.isArray(rules) || rules.length > 40) fail("Maximum 40 routes");
    const allowed = new Set((await channels(token)).map((c) => c.id)),
      pairs = new Set();
    for (const { source, destination, active } of rules) {
      const pair = source + ":" + destination;
      if (
        !allowed.has(source) ||
        !allowed.has(destination) ||
        source === destination ||
        pairs.has(pair) ||
        typeof active !== "boolean"
      )
        fail("Invalid or duplicate route. Check bot membership.");
      pairs.add(pair);
    }
    if (action === "publish") {
      const active = rules
        .filter((r) => r.active)
        .map((r) => [r.source, r.destination]);
      return send({
        url:
          base +
          "/api/slack?action=events&r=" +
          seal({ token, team, bot, rules: active }, "routes"),
      });
    }
    if (action === "logs") {
      const logs = recent.filter(
        (l) =>
          l.team === team &&
          allowed.has(l.source) &&
          allowed.has(l.destination),
      );
      for (const dest of new Set(rules.map((r) => r.destination))) {
        for (const m of await history(token, dest, bot)) {
          const l = m.metadata.event_payload;
          if (
            l &&
            allowed.has(l.source) &&
            !logs.some(
              (x) => x.event_id === l.event_id && x.destination === dest,
            )
          )
            logs.push(l);
        }
      }
      return send({ logs: logs.sort((a, b) => b.ts - a.ts).slice(0, 100) });
    }
    fail("Unknown action", 404);
  } catch (err) {
    send(
      { error: err.status ? err.message : "Unable to complete Slack request" },
      err.status || 500,
    );
  }
}
