import test from "node:test";
import assert from "node:assert/strict";
import { check as probe } from "./check.mjs";
const check = (kind, id) => probe({ kind, id, key: "test-only" });
test("production alias determines the commit", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", async (url) =>
    Response.json(
      url.includes("/aliases/")
        ? { deploymentId: "dpl_123" }
        : { gitSource: { sha: "abc123" } },
    ),
  );
  assert.equal((await check("vercel", "app.example.com")).value, "abc123");
  assert.equal(
    mock.mock.calls[1].arguments[0],
    "https://api.vercel.com/v13/deployments/dpl_123",
  );
});
test("idle builds and API errors are distinct", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: { app: { byId: { builds: [] } } } }),
  );
  const id = "a".repeat(36);
  assert.deepEqual(await check("expo", id), { value: "", issue: false });
  globalThis.fetch.mock.mockImplementation(async () =>
    Response.json({ errors: [{}] }),
  );
  assert.equal((await check("expo", id)).issue, true);
});
test("Supabase restricts host and handles auth failure", async (t) => {
  const mock = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(null, { status: 401 }),
  );
  assert.equal((await check("supabase", "example.com")).issue, true);
  assert.equal(mock.mock.calls.length, 0);
  assert.equal((await check("supabase", "a".repeat(20))).issue, true);
  assert.equal(mock.mock.calls.length, 1);
});
import { notify, shouldNotify } from "./discord.mjs";
test("send only changes, first failure and recovery for enabled sources", () => {
  const ok = { value: "1" },
    bad = { value: "error", issue: true };
  assert.equal(shouldNotify(null, ok, true), false);
  assert.equal(shouldNotify(null, bad, true), true);
  assert.equal(shouldNotify(ok, ok, true), false);
  assert.equal(shouldNotify(ok, bad, false), false);
  assert.equal(shouldNotify(ok, bad, true), true);
  assert.equal(shouldNotify(bad, bad, true), false);
  assert.equal(shouldNotify(bad, ok, true), true);
  assert.equal(shouldNotify(ok, { value: "2" }, true), true);
});
test("webhooks go only to Discord without mentions", async (t) => {
  const mock = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(null, { status: 204 }),
  );
  await assert.rejects(notify("https://example.com", "test"));
  await notify(
    "https://discord.com/api/webhooks/" + "1".repeat(18) + "/" + "a".repeat(55),
    "@everyone",
  );
  assert.equal(mock.mock.calls.length, 1);
  assert.deepEqual(
    JSON.parse(mock.mock.calls[0].arguments[1].body).allowed_mentions,
    { parse: [] },
  );
});
import { notification } from "./discord.mjs";
test("route changes, fallback, muted sources and disabled event types", () => {
  const prev = { value: "old" },
    next = { value: "new", time: Date.now() };
  for (const [kind, channel] of Object.entries({
    vercel: "deployments",
    expo: "builds",
    ios: "releases",
    android: "releases",
  })) {
    const item = { kind, id: "example", name: "Test", key: "private-test-key" };
    const routes = { [channel]: "test", default: "fallback" };
    const result = notification(item, prev, next, ["change"], routes);
    assert.equal(result.target, channel);
    assert.ok(!JSON.stringify(result).includes(item.key));
    assert.equal(
      notification(item, prev, next, ["change"], { default: "test" }).target,
      "default",
    );
    assert.equal(notification(item, prev, next, ["change"], {}), undefined);
    assert.equal(notification(item, prev, next, [], routes), undefined);
    assert.equal(
      notification({ ...item, alerts: false }, prev, next, ["change"], routes),
      undefined,
    );
  }
});
