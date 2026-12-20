import { Miniflare, Response } from "miniflare";
import { fileURLToPath } from "node:url";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
const dir = fileURLToPath(new URL(".", import.meta.url));
const token = crypto.randomUUID(),
  secret = crypto.randomUUID();
const auth = { Authorization: "Bearer " + token };
const destinations = [];
let storeCalls = 0;
let calls = 0,
  messages = [];
const mf = new Miniflare({
  modules: true,
  modulesRoot: dir,
  scriptPath: dir + "/worker.mjs",
  modulesRules: [{ type: "ESModule", include: ["**/*.mjs"] }],
  compatibilityDate: "2026-06-01",
  durableObjects: { MONITOR: { className: "Monitor", useSQLite: true } },
  bindings: { PULSE_TOKEN: token, EXPO_SECRET: secret },
  outboundService: async (req) => {
    if (req.url.startsWith("https://discord.com/")) {
      destinations.push(req.url.split("?")[0]);
      messages.push(await req.json());
      return new Response(null, { status: 204 });
    }
    if (new URL(req.url).hostname === "itunes.apple.com") {
      if (storeCalls === 0) {
        storeCalls++;
        return Response.json({ results: [{ version: "2.8.0" }] });
      }
      return new Response(null, { status: 403 });
    }
    if (new URL(req.url).hostname === "apps.apple.com") {
      storeCalls++;
      return storeCalls <= 4
        ? new Response(null, { status: 403 })
        : new Response('{"primarySubtitle":"Version 2.9.0"}');
    }
    assert.equal(new URL(req.url).pathname, "/auth/v1/settings");
    assert.equal(req.headers.get("apikey"), "test-only");
    calls++;
    return new Response("", { status: calls === 2 || calls === 3 ? 401 : 200 });
  },
});
const post = (action, body = {}, headers = auth) =>
  mf.dispatchFetch("http://worker/api", {
    method: "POST",
    headers,
    body: JSON.stringify({ action, ...body }),
  });
async function until(test, timeout) {
  const end = Date.now() + timeout;
  while (!test()) {
    assert.ok(Date.now() < end, "Timed out waiting for monitor");
    await wait(100);
  }
}
try {
  assert.equal((await post("read", {}, {})).status, 401);
  const hook = (signature) =>
    mf.dispatchFetch("http://worker/hooks/expo", {
      method: "POST",
      headers: { "expo-signature": signature },
      body: "{}",
    });
  assert.equal((await hook("invalid")).status, 401);
  assert.equal(
    (
      await hook(
        "sha1=" + createHmac("sha1", secret).update("{}").digest("hex"),
      )
    ).status,
    200,
  );
  const ticket = (await (await post("ticket")).json()).ticket;
  const live = await mf.dispatchFetch("http://worker/live", {
    headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": ticket },
  });
  const ws = live.webSocket;
  ws.accept();
  let checked = false;
  ws.addEventListener("message", (e) => {
    checked = !!JSON.parse(e.data).items[0]?.result;
  });
  const webhook = (n) =>
    "https://discord.com/api/webhooks/" +
    "1".repeat(18) +
    "/" +
    String(n).repeat(50);
  const types = ["failure", "recovery", "change"];
  const configured = await (
    await post("discord", { url: webhook(1), types })
  ).json();
  assert.ok(configured.routes.default);
  const routes = {
    incidents: webhook(2),
    uptime: webhook(3),
    deployments: webhook(4),
    builds: webhook(5),
    releases: webhook(6),
  };
  assert.equal(
    (
      await post("discord", {
        types,
        routes: { ...routes, builds: "https://example.com" },
      })
    ).status,
    400,
  );
  const saved = await (await post("discord", { types, routes })).json();
  assert.ok(saved.routes.default);
  assert.ok(!JSON.stringify(saved).includes("discord.com"));
  for (const [channel, url] of Object.entries(routes)) {
    assert.equal((await post("test", { channel })).status, 200);
    assert.equal(destinations.pop(), url);
    assert.equal(messages.pop().embeds.length, 1);
  }
  await post("discord", { types, routes: { builds: null } });
  assert.equal((await post("test", { channel: "builds" })).status, 400);
  await post("add", {
    source: {
      kind: "supabase",
      name: "Example",
      id: "a".repeat(20),
      key: "test-only",
    },
  });
  await until(() => checked, 5000);
  assert.equal(messages.length, 0);
  ws.close(1000);
  for (let i = 2; i <= 4; i++) {
    await post("refresh");
    await until(() => calls >= i, 5000);
    await wait(250);
  }
  await until(() => messages.length === 2, 5000);
  const s = await (await post("read")).json();
  assert.equal(s.events.length, 3);
  assert.ok(s.events.every((event) => event.uid === s.items[0].uid));
  assert.equal(s.items[0].result.issue, undefined);
  assert.ok(!JSON.stringify(s).includes("test-only"));
  assert.ok(!JSON.stringify(s).includes("discord.com"));
  assert.deepEqual(destinations, [routes.incidents, routes.uptime]);
  assert.match(JSON.stringify(messages[0].embeds), /Kiểm tra quyền/);
  assert.match(JSON.stringify(messages[0].embeds), /2 lượt kiểm tra liên tiếp/);
  assert.match(JSON.stringify(messages[1].embeds), /Đã kết nối/);
  await post("disconnect");
  assert.deepEqual((await (await post("read")).json()).routes, {
    default: false,
  });
  await post("pause", { paused: true });
  assert.equal((await post("refresh")).status, 400);
  const uid = s.items[0].uid;
  assert.equal(s.items[0].errors.length, 2);
  assert.equal(s.items[0].errors[0].detail, "HTTP 401");
  const added = await (
    await post("add", { source: { kind: "ios", id: "123", name: "Store" } })
  ).json();
  const other = added.items[1].uid;
  assert.equal(added.items[1].interval, 600);
  assert.equal(added.items[0].interval, 30);
  assert.deepEqual(added.groups, []);
  const group = (await (await post("group", { name: "Stores" })).json())
    .groups[0].id;
  const move = (group) =>
    post("reorder", { ids: [other, uid], uid: other, group });
  assert.equal((await move("bad")).status, 400);
  assert.equal((await (await move(group)).json()).items[0].group, group);
  const renamed = await (
    await post("group", { id: group, name: "Aware" })
  ).json();
  assert.equal(renamed.items[0].name, "Store");
  assert.equal(renamed.groups[0].name, "Aware");
  const update = (interval) =>
    post("edit", {
      uid: other,
      source: { kind: "ios", id: "123", name: "Store", interval },
    });
  assert.equal((await update(-1)).status, 400);
  assert.equal((await (await update(120)).json()).items[0].interval, 120);
  const ungrouped = await (await post("ungroup", { id: group })).json();
  assert.equal(ungrouped.items[0].group, "");
  assert.equal(ungrouped.items.length, 2);
  for (const ids of [[uid], [uid, uid], [uid, "invalid"]])
    assert.equal((await post("reorder", { ids })).status, 400);
  const sorted = await (await post("reorder", { ids: [other, uid] })).json();
  assert.equal(sorted.items[0].uid, other);
  assert.equal(sorted.items[1].errors.length, 2);
  await post("remove", { uid: other });
  const edit = (id, key = "") =>
    post("edit", {
      uid,
      source: { kind: "supabase", name: "Updated", id, key },
    });
  const updated = await (await edit("a".repeat(20))).json();
  assert.equal(updated.items[0].name, "Updated");
  assert.deepEqual(updated.items[0].samples, s.items[0].samples);
  assert.equal((await edit("b".repeat(20))).status, 400);
  const changed = await (await edit("b".repeat(20), "replacement")).json();
  assert.equal(changed.items[0].uid, uid);
  assert.deepEqual(changed.items[0].samples, []);
  assert.ok(!JSON.stringify(changed).includes("replacement"));
  await post("reset");
  assert.equal((await (await post("read")).json()).items.length, 0);
  destinations.length = 0;
  messages = [];
  await post("discord", { types, routes });
  await post("add", {
    source: { name: "Aware", kind: "ios", id: "6756845650" },
  });
  for (let i = 1; i <= 6; i++) {
    if (i > 1) await post("refresh");
    await until(() => storeCalls >= i, 5000);
    await wait(250);
  }
  await until(() => messages.length >= 3, 5000);
  assert.deepEqual(destinations, [
    routes.incidents,
    routes.uptime,
    routes.releases,
  ]);
  assert.match(JSON.stringify(messages[2]), /2\.8\.0/);
  assert.match(JSON.stringify(messages[2]), /2\.9\.0/);
  const log = (await (await post("read")).json()).events;
  assert.equal(log[0].detail, "2.8.0 → 2.9.0");
  assert.equal(log.length, 4);
  await post("reset");
  console.log(
    "PASS · Worker authentication, webhook, WebSocket, alarms without dashboard, failure and recovery, reset",
  );
} finally {
  await mf.dispose();
}
