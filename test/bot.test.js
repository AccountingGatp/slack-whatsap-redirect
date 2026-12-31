import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID, createHmac } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

test("bot token mode uses fixed server routes and protects workspace data", async (t) => {
  const token = randomUUID(),
    signing = randomUUID(),
    key = randomUUID();
  const routes = [
    { source: "C1", destination: "C2" },
    { source: "C1", destination: "C3", active: false },
  ];
  Object.assign(process.env, {
    SLACK_BOT_TOKEN: token,
    SLACK_SIGNING_SECRET: signing,
    SLACK_ROUTES: JSON.stringify(routes),
    RELAY_DASHBOARD_KEY: key,
  });
  const { default: handler } = await import("../api/slack.js");
  const server = createServer(handler);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const base =
    "http://127.0.0.1:" + server.address().port + "/api/slack?action=";
  const request = global.fetch,
    posts = [];
  t.mock.method(global, "fetch", async (url, opts) => {
    assert.equal(opts.headers.Authorization, "Bearer " + token);
    if (url.endsWith("auth.test"))
      return Response.json({
        ok: true,
        team_id: "T",
        user_id: "U",
        bot_id: "B",
        team: "Test",
      });
    if (url.endsWith("conversations.list"))
      return Response.json({ ok: false, error: "missing_scope" });
    if (url.endsWith("conversations.history"))
      return Response.json({ ok: true, messages: [] });
    assert.ok(url.endsWith("chat.postMessage"));
    posts.push(JSON.parse(opts.body));
    return Response.json({ ok: true });
  });
  assert.deepEqual(await (await request(base + "session")).json(), {
    botMode: true,
    locked: true,
    canUnlock: true,
  });
  assert.equal((await request(base + "logs")).status, 403);
  assert.equal((await request(base + "connect")).status, 403);
  const headers = { Authorization: "Bearer " + key };
  const info = await (await request(base + "session", { headers })).json();
  assert.equal(info.deployed.length, 2);
  assert.ok(!JSON.stringify(info).includes(token));
  const send = (team_id) => {
    const body = JSON.stringify({
      team_id,
      event_id: "E",
      event: {
        type: "message",
        user: "U2",
        channel: "C1",
        ts: "1.2",
        text: "test",
      },
    });
    const stamp = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", signing)
      .update("v0:" + stamp + ":" + body)
      .digest("hex");
    return request(base + "events", {
      method: "POST",
      body,
      headers: {
        "x-slack-request-timestamp": stamp,
        "x-slack-signature": "v0=" + sig,
      },
    });
  };
  assert.equal((await send("T2")).status, 403);
  assert.equal((await send("T")).status, 200);
  await wait(30);
  assert.deepEqual(
    posts.map((p) => p.channel),
    ["C2"],
  );
  assert.equal(
    (await (await request(base + "logs", { headers })).json()).logs.length,
    1,
  );
});
