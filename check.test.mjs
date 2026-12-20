import test from "node:test";
import assert from "node:assert/strict";
import { check as probe } from "./check.mjs";
const check = (kind, id) => probe({ kind, id, key: "test-only" }, { wait: 0 });
test("Vercel resolves domains, project production targets and team scope", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", async (url) =>
    Response.json(
      url.includes("/projects/")
        ? {
            targets: {
              production: { id: "dpl_prod", meta: { githubCommitSha: "prod" } },
            },
          }
        : { id: "dpl_123", gitSource: { sha: "abc123" } },
    ),
  );
  const run = (id, team = "") =>
    probe({ kind: "vercel", id, team, key: "test-only" }, { wait: 0 });
  assert.equal(
    (await run("https://cms.ehphuong.dev/path", "example")).value,
    "abc123",
  );
  assert.equal(
    mock.mock.calls[0].arguments[0],
    "https://api.vercel.com/v13/deployments/cms.ehphuong.dev?slug=example",
  );
  assert.equal((await run("prj_abc", "team_xyz")).value, "prod");
  assert.equal(
    mock.mock.calls[1].arguments[0],
    "https://api.vercel.com/v9/projects/prj_abc?teamId=team_xyz",
  );
  assert.ok((await run("https://vercel.com/example/project")).issue);
  assert.equal(mock.mock.calls.length, 2);
  for (const status of [401, 403, 404]) {
    mock.mock.mockImplementation(async () => new Response(null, { status }));
    assert.ok((await run("example.com")).value.startsWith(String(status)));
  }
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

const lookup = (version) =>
  Response.json({ resultCount: 1, results: [{ version }] });
test("transient failures are retried before reporting an issue", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () =>
    ++calls === 1 ? new Response(null, { status: 503 }) : lookup("1.2.3"),
  );
  assert.deepEqual(await check("ios", "123"), { value: "1.2.3", issue: false });
  assert.equal(calls, 2);
  calls = 0;
  globalThis.fetch.mock.mockImplementation(async () => {
    calls++;
    return Response.json({ resultCount: 0, results: [] });
  });
  const empty = await check("ios", "123");
  assert.equal(empty.issue, true);
  assert.equal(empty.attempts, 5);
  assert.equal(calls, 5);
  calls = 0;
  globalThis.fetch.mock.mockImplementation(async () => {
    calls++;
    return new Response(null, { status: 503 });
  });
  const down = await check("ios", "123");
  assert.match(down.detail, /Lookup: HTTP 503.*App Store VN: HTTP 503/);
  assert.equal(calls, 5);
});
test("auth and input errors are not retried", async (t) => {
  const mock = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(null, { status: 401 }),
  );
  const result = await check("supabase", "a".repeat(20));
  assert.equal(result.issue, true);
  assert.equal(mock.mock.calls.length, 1);
  assert.equal(result.attempts, undefined);
});
test("Vercel keeps the commit message and branch as a note", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      id: "dpl_1",
      meta: {
        githubCommitSha: "a".repeat(40),
        githubCommitMessage: "Sửa lỗi đăng nhập\n\nchi tiết",
        githubCommitRef: "master",
      },
    }),
  );
  const result = await probe(
    { kind: "vercel", id: "ehphuong.dev", key: "test-only" },
    { wait: 0 },
  );
  assert.equal(result.value, "a".repeat(40));
  assert.equal(result.note, "Sửa lỗi đăng nhập · master");
});
import { settle } from "./discord.mjs";
test("a failure alerts only after two consecutive failed checks", () => {
  const types = ["failure", "recovery", "change"];
  const item = { name: "Aware", kind: "ios", id: "123", alerts: true };
  const routes = { default: "hook" };
  const run = (sequence) => {
    let previous = null;
    return sequence.map(([value, issue], i) => {
      const next = settle(previous, { value, issue, time: i * 1000 });
      const alert = notification(item, previous, next, types, routes);
      previous = next;
      return alert?.category ?? null;
    });
  };
  assert.deepEqual(
    run([
      ["1.0", false],
      ["Mất kết nối", true],
      ["Mất kết nối", true],
      ["Mất kết nối", true],
      ["1.0", false],
    ]),
    [null, null, "failure", null, "recovery"],
  );
  assert.deepEqual(
    run([
      ["1.0", false],
      ["Mất kết nối", true],
      ["1.0", false],
    ]),
    [null, null, null],
  );
  assert.deepEqual(
    run([
      ["1.0", false],
      ["Mất kết nối", true],
      ["1.1", false],
    ]),
    [null, null, "change"],
  );
});
test("failure embeds name the error, last good version and attempts", () => {
  const good = { value: "2.4.0", note: "Sửa đồng bộ", time: 1_700_000_000_000 };
  const first = settle(good, {
    value: "Không thể xác minh",
    issue: true,
    detail: "HTTP 503",
    attempts: 3,
    time: good.time + 300_000,
  });
  const second = settle(first, { ...first, time: first.time + 300_000 });
  const alert = notification(
    { name: "Aware", kind: "ios", id: "123", alerts: true },
    first,
    second,
    ["failure"],
    { incidents: "hook" },
  );
  const fields = Object.fromEntries(
    alert.embed.fields.map((f) => [f.name, f.value]),
  );
  assert.equal(alert.target, "incidents");
  assert.match(alert.embed.title, /App Store/);
  assert.match(fields["Lỗi"], /Không thể xác minh/);
  assert.match(fields["Lỗi"], /HTTP 503/);
  assert.match(fields["Phiên bản cuối"], /2\.4\.0/);
  assert.match(fields["Phiên bản cuối"], /Sửa đồng bộ/);
  assert.match(fields["Phiên bản cuối"], /<t:1700000000:R>/);
  assert.equal(fields["Định danh"], "123");
  assert.match(fields["Xác minh"], /2 lượt kiểm tra liên tiếp/);
  assert.match(fields["Xác minh"], /3 lần thử/);
});
test("App Store lookups skip Apple's CDN cache", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", async () => lookup("2.9.0"));
  await check("ios", "6756845650");
  await new Promise((done) => setTimeout(done, 2));
  await check("ios", "6756845650");
  const [first, second] = mock.mock.calls.map((c) => new URL(c.arguments[0]));
  assert.equal(first.searchParams.get("id"), "6756845650");
  assert.ok(first.searchParams.get("t"));
  assert.notEqual(first.searchParams.get("t"), second.searchParams.get("t"));
});

test("Apple fallback verifies cached data and rejects stale versions", async (t) => {
  let version = "2.10.0";
  t.mock.method(globalThis, "fetch", async (url) =>
    url.includes("&t=")
      ? new Response(null, { status: 403 })
      : url.includes("itunes")
        ? lookup("2.8.0")
        : new Response(
            JSON.stringify({ primarySubtitle: "Version " + version }),
          ),
  );
  const input = { kind: "ios", id: "123", key: "", result: { value: "2.9.0" } };
  const fresh = await probe(input);
  assert.equal(fresh.value, "2.10.0");
  assert.match(fresh.detail, /HTTP 403/);
  version = "2.7.0";
  const stale = await probe(input);
  assert.equal(stale.issue, true);
  assert.match(stale.value, /HTTP 403/);
  let old = input.result;
  for (let i = 1; i <= 4; i++) {
    const next = settle(old, { ...stale, threshold: 3 });
    assert.equal(shouldNotify(old, next, true), i === 3);
    assert.equal(next.good.value, "2.9.0");
    old = next;
  }
});

test("Apple blocks delay only Lookup by 2,3,4,5 intervals, then reset", async (t) => {
  let now = 1000,
    calls = 0,
    pages = 0,
    blocked = true;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("itunes")) {
      calls++;
      return blocked
        ? new Response(null, { status: calls === 2 ? 429 : 403 })
        : lookup("3.0.0");
    }
    pages++;
    return new Response('{"primarySubtitle":"Version 2.9.0"}');
  });
  const item = { kind: "ios", id: "123", key: "", interval: 600 };
  for (let n = 1; n <= 4; n++) {
    const r = await probe(item);
    assert.equal(r.value, "2.9.0");
    assert.equal(r.lookup.until, now + (n + 1) * 600000);
    item.lookup = r.lookup;
    for (let j = 0; j < n; j++) {
      now += 600000;
      const skip = await probe(item);
      assert.deepEqual(skip.lookup, r.lookup);
      assert.equal(skip.value, "2.9.0");
    }
    assert.equal(calls, n);
    now += 600000;
  }
  assert.equal(pages, 14);
  blocked = false;
  const recovered = await probe(item);
  assert.equal(recovered.lookup, undefined);
  assert.equal(recovered.value, "3.0.0");
  item.lookup = recovered.lookup;
  item.interval = 120;
  blocked = true;
  assert.equal((await probe(item)).lookup.until, now + 240000);
});

import { eventBaselines } from "./discord.mjs";
test("a confirmed outage can recover and report a change independently", () => {
  const hooks = {
    uptime: "test",
    releases: "test",
    deployments: "test",
    builds: "test",
  };
  for (const [kind, target] of Object.entries({
    ios: "releases",
    android: "releases",
    vercel: "deployments",
    expo: "builds",
  })) {
    const source = { kind, name: "Aware", id: "123" };
    const good = { value: "2.8.0", time: 1000 };
    const next = { value: "2.9.0", time: 5000 };
    const failed = {
      issue: true,
      value: "HTTP 403",
      threshold: 3,
      fails: 3,
      good,
      time: 4000,
    };
    const alerts = (previous, types = ["recovery", "change"]) =>
      eventBaselines(source, previous, next)
        .map((before) => notification(source, before, next, types, hooks))
        .filter(Boolean);
    const both = alerts(failed);
    assert.deepEqual(
      both.map((a) => a.target),
      ["uptime", target],
    );
    assert.match(JSON.stringify(both[1].embed), /2\.8\.0/);
    assert.match(JSON.stringify(both[1].embed), /2\.9\.0/);
    assert.deepEqual(
      alerts(failed, ["change"]).map((a) => a.target),
      [target],
    );
    assert.deepEqual(
      alerts(failed, ["recovery"]).map((a) => a.target),
      ["uptime"],
    );
    assert.deepEqual(
      alerts({ ...failed, good: next }).map((a) => a.target),
      ["uptime"],
    );
    assert.deepEqual(
      alerts({ ...failed, good: undefined }).map((a) => a.target),
      ["uptime"],
    );
    assert.deepEqual(
      alerts({ ...failed, fails: 1 }).map((a) => a.target),
      [target],
    );
    assert.deepEqual(alerts(next), []);
    source.alerts = false;
    assert.deepEqual(alerts(failed), []);
  }
});
