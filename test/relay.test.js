import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

test("OAuth, pagination, route publishing and signed Slack deliveries", async (t) => {
  delete process.env.SLACK_BOT_TOKEN;
  for (const name of [
    "SLACK_CLIENT_ID",
    "SLACK_CLIENT_SECRET",
    "SLACK_SIGNING_SECRET",
  ])
    process.env[name] = randomUUID();
  const token = randomUUID();
  const { default: handler } = await import("../api/slack.js");
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const endpoint = base + "/api/slack?action=";
  const request = global.fetch;
  const posts = [];
  let limited = false;
  t.mock.method(global, "fetch", async (url, { headers, body }) => {
    const reply = (data) => Response.json({ ok: true, ...data });
    if (url.endsWith("/oauth.v2.access")) {
      assert.equal(body.get("code"), "grant");
      assert.equal(body.get("client_secret"), process.env.SLACK_CLIENT_SECRET);
      return reply({
        access_token: token,
        team: { id: "T", name: "Test" },
        authed_user: { id: "A" },
        bot_user_id: "B",
      });
    }
    assert.equal(headers.Authorization, "Bearer " + token);
    if (url.endsWith("/users.info")) return reply({ user: { is_admin: true } });
    if (url.endsWith("/conversations.list")) {
      const next = body.get("cursor");
      return reply({
        channels: (next ? ["C2", "C3"] : ["C1"]).map((id) => ({
          id,
          name: id,
          is_member: true,
        })),
        response_metadata: { next_cursor: next ? "" : "next" },
      });
    }
    if (url.endsWith("/conversations.history"))
      return reply({
        messages: posts
          .filter((p) => p.channel === body.get("channel"))
          .map((p) => ({ ...p, user: "B" })),
      });
    assert.ok(url.endsWith("/chat.postMessage"));
    if (!limited) {
      limited = true;
      return new Response(null, {
        status: 429,
        headers: { "retry-after": "0" },
      });
    }
    const message = JSON.parse(body);
    if (message.text.includes("reject"))
      return reply({ ok: false, error: "not_in_channel" });
    posts.push(message);
    return reply({});
  });
  const login = await request(endpoint + "connect", { redirect: "manual" });
  const state = new URL(login.headers.get("location")).searchParams.get(
    "state",
  );
  const callback = (s) =>
    request(endpoint + "callback&code=grant&state=" + s, {
      redirect: "manual",
      headers: { cookie: login.headers.get("set-cookie").split(";")[0] },
    });
  assert.equal((await callback("wrong")).status, 400);
  const auth = await callback(state);
  assert.equal(auth.status, 302);
  assert.match(auth.headers.get("set-cookie"), /HttpOnly/);
  const cookie = auth.headers.get("set-cookie").split(";")[0];
  assert.ok(!cookie.includes(token));
  const workspace = await (
    await request(endpoint + "session", { headers: { cookie } })
  ).json();
  assert.equal(workspace.channels.length, 3);
  assert.ok(!JSON.stringify(workspace).includes(token));
  const rules = ["C2", "C3"].map((destination) => ({
    source: "C1",
    destination,
    active: true,
  }));
  rules.push({ source: "C2", destination: "C1", active: false });
  const call = (action, list = rules) =>
    request(endpoint + action, {
      method: "POST",
      headers: { cookie, origin: base, "content-type": "application/json" },
      body: JSON.stringify({ rules: list }),
    });
  assert.equal((await call("publish", [...rules, rules[0]])).status, 400);
  const { url } = await (await call("publish")).json();
  assert.ok(!url.includes(token));
  const send = (
    data,
    age = 0,
    key = process.env.SLACK_SIGNING_SECRET,
    target = url,
  ) => {
    const body = JSON.stringify(data, null, 2);
    const stamp = Math.floor(Date.now() / 1000) - age;
    const sig = createHmac("sha256", key)
      .update("v0:" + stamp + ":" + body)
      .digest("hex");
    return request(target, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-slack-signature": "v0=" + sig,
        "x-slack-request-timestamp": stamp,
      },
    });
  };
  const challenge = { type: "url_verification", challenge: randomUUID() };
  assert.equal((await send(challenge, 301)).status, 401);
  assert.equal((await send(challenge, 0, "wrong")).status, 401);
  assert.equal((await send(challenge, 0, undefined, url + "aa")).status, 401);
  assert.equal(
    (await (await send(challenge)).json()).challenge,
    challenge.challenge,
  );
  const event = {
    type: "message",
    channel: "C1",
    text: "*test*",
    user: "U",
    ts: "124.45",
    files: [{ permalink: "https://example.com/file" }],
  };
  const deliver = (event_id, changes = {}) =>
    send({ team_id: "T", event_id, event: { ...event, ...changes } });
  await deliver("one");
  await deliver("one");
  await deliver("two", { user: "B" });
  await deliver("three", { channel: "C2" });
  await deliver("four", { text: "reject" });
  await wait(50);
  assert.deepEqual(posts.map((p) => p.channel).sort(), ["C2", "C3"]);
  assert.match(posts[0].text, /<@U>.*\*test\*.*example.com/s);
  const { logs } = await (await call("logs")).json();
  assert.equal(logs.length, 4);
  assert.equal(logs.filter((l) => l.error === "not_in_channel").length, 2);
});
