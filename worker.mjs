import { DurableObject } from "cloudflare:workers";
import { check } from "./check.mjs";
import {
  baseline,
  channels,
  notification,
  notify,
  settle,
  shouldNotify,
  testEmbed,
  validWebhook,
} from "./discord.mjs";

const services = {
  ios: ["App Store", 300],
  android: ["Google Play", 300],
  supabase: ["Supabase", 15],
  vercel: ["Vercel", 30],
  expo: ["Expo", 15],
};
const empty = () => ({
  items: [],
  events: [],
  paused: false,
  types: ["failure", "recovery", "change"],
  webhook: "",
  routes: {},
  outbox: [],
});
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
};
const reply = (data, status = 200) => Response.json(data, { headers, status });
const fail = (status = 400) => reply({ error: true }, status);
const label = (r) => r.value || "Không có build đang chạy";
const hooks = (s) => ({ ...s.routes, default: s.webhook });
const snapshot = (s) => ({
  items: s.items.map(({ key, ...item }) => item),
  events: s.events,
  paused: s.paused,
  types: s.types,
  webhook: !!s.webhook,
  routes: Object.fromEntries(
    Object.entries(hooks(s)).map(([channel, url]) => [channel, !!url]),
  ),
  delivery: s.delivery,
});
const encoder = new TextEncoder();
async function signed(request, secret, header) {
  const hex = request.headers.get(header)?.replace(/^sha1=/, "");
  if (!secret || !hex || !/^([0-9a-f]{2}){20}$/i.test(hex)) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    "HMAC",
    key,
    Uint8Array.from(hex.match(/../g), (n) => parseInt(n, 16)),
    await request.arrayBuffer(),
  );
}
export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (req.method === "OPTIONS")
      return new Response(null, { status: 204, headers });
    if (!env.PULSE_TOKEN || env.PULSE_TOKEN.length < 32) return fail(503);
    if (Number(req.headers.get("content-length")) > 262144) return fail(413);
    if (path === "/live" && req.headers.get("Upgrade") === "websocket") {
      // One-use ticket, never the admin token.
    } else if (req.method !== "POST") return fail(405);
    else if (path === "/hooks/vercel" || path === "/hooks/expo") {
      const expo = path.endsWith("expo");
      if (
        !(await signed(
          req,
          expo ? env.EXPO_SECRET : env.VERCEL_SECRET,
          expo ? "expo-signature" : "x-vercel-signature",
        ))
      )
        return fail(401);
      req = new Request(req.url, { method: "POST" });
    } else if (path === "/api") {
      const a = encoder.encode(req.headers.get("Authorization") || "");
      const b = encoder.encode("Bearer " + env.PULSE_TOKEN);
      if (a.length !== b.length || !crypto.subtle.timingSafeEqual(a, b))
        return fail(401);
    } else return fail(404);
    return env.MONITOR.getByName("owner").fetch(req);
  },
};
export class Monitor extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, body TEXT NOT NULL)",
    );
    this.tickets = new Map();
  }
  read() {
    const row = this.sql.exec("SELECT body FROM state WHERE id=1").toArray()[0];
    return row ? JSON.parse(row.body) : empty();
  }
  save(s) {
    this.sql.exec(
      "INSERT OR REPLACE INTO state VALUES (1,?)",
      JSON.stringify(s),
    );
    const data = JSON.stringify(snapshot(s));
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(data);
      } catch {
        ws.close();
      }
    }
  }
  async schedule(s) {
    if (s.paused || !s.items.length) return this.ctx.storage.deleteAlarm();
    const times = s.items.map((i) => i.due);
    if (s.outbox.length) times.push(...s.outbox.map((job) => job.due));
    await this.ctx.storage.setAlarm(
      Math.max(Date.now() + 100, Math.min(...times)),
    );
  }
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/live") {
      const ticket = req.headers.get("Sec-WebSocket-Protocol");
      const until = this.tickets.get(ticket);
      this.tickets.delete(ticket);
      if (!until || until < Date.now()) return fail(403);
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify(snapshot(this.read())));
      return new Response(null, {
        status: 101,
        webSocket: client,
        headers: { "Sec-WebSocket-Protocol": ticket },
      });
    }
    if (path.startsWith("/hooks/")) {
      const s = this.read();
      if (!s.paused) {
        for (const i of s.items) if (path === "/hooks/" + i.kind) i.due = 0;
        this.save(s);
        await this.schedule(s);
      }
      return reply({ ok: true });
    }
    const cmd = await req.json().catch(() => null);
    if (!cmd) return fail();
    const s = this.read();
    const item = s.items.find((i) => i.uid === cmd.uid);
    switch (cmd.action) {
      case "read":
        return reply(snapshot(s));
      case "ticket": {
        for (const [key, time] of this.tickets)
          if (time < Date.now()) this.tickets.delete(key);
        const ticket = crypto.randomUUID();
        this.tickets.set(ticket, Date.now() + 15000);
        return reply({ ticket });
      }
      case "add":
      case "edit": {
        const { kind, name, id, key = "", team = "" } = cmd.source || {};
        const prior = cmd.action === "edit" ? item : null;
        if (cmd.action === "edit" && (!prior || prior.kind !== kind))
          return fail();
        const changed =
          prior && (prior.id !== id || (prior.team || "") !== team);
        const credential =
          key || (changed && kind === "supabase" ? "" : prior?.key);
        if (
          (!prior && s.items.length >= 30) ||
          (kind === "supabase" && !/^[a-z0-9]{20}$/.test(id)) ||
          !Object.hasOwn(services, kind) ||
          typeof kind !== "string" ||
          ![name, id, key, team].every((v) => typeof v === "string") ||
          !name ||
          !id ||
          name.length > 45 ||
          id.length > 160 ||
          key.length > 3000 ||
          team.length > 90 ||
          (!["ios", "android"].includes(kind) && !credential)
        )
          return fail();
        if (prior) {
          if (changed) {
            delete prior.result;
            prior.samples = [];
            s.outbox = s.outbox.filter((e) => e.uid !== prior.uid);
          }
          Object.assign(prior, {
            name,
            id,
            key: credential || "",
            team,
            due: 0,
            revision: (prior.revision || 0) + 1,
          });
          break;
        }
        s.items.push({
          uid: crypto.randomUUID(),
          kind,
          name,
          id,
          key,
          team,
          samples: [],
          due: 0,
        });
        break;
      }
      case "remove":
        if (!item) return fail();
        s.items = s.items.filter((i) => i !== item);
        s.outbox = s.outbox.filter((e) => e.uid !== cmd.uid);
        break;
      case "alerts":
        if (!item) return fail();
        item.alerts = !!cmd.enabled;
        if (!item.alerts) s.outbox = s.outbox.filter((e) => e.uid !== cmd.uid);
        break;
      case "pause":
        s.paused = !!cmd.paused;
        break;
      case "refresh":
        if (s.paused) return fail();
        for (const i of s.items) i.due = 0;
        break;
      case "test": {
        const channel = cmd.channel ?? "default";
        if (typeof channel !== "string" || !Object.hasOwn(channels, channel))
          return fail();
        const url = cmd.url || hooks(s)[channel];
        if (!validWebhook(url)) return fail();
        try {
          await notify(url, testEmbed(channel));
          return reply({ ok: true });
        } catch {
          return fail(502);
        }
      }
      case "discord": {
        if (cmd.url && !validWebhook(cmd.url)) return fail();
        if (
          !Array.isArray(cmd.types) ||
          !cmd.types.length ||
          !cmd.types.every((t) => empty().types.includes(t))
        )
          return fail();
        const edits = cmd.routes ?? {};
        if (typeof edits !== "object" || Array.isArray(edits)) return fail();
        const before = hooks(s);
        const updated = { ...before };
        if (cmd.url) updated.default = cmd.url;
        for (const [channel, url] of Object.entries(edits)) {
          if (
            !Object.hasOwn(channels, channel) ||
            (url !== null && !validWebhook(url))
          )
            return fail();
          if (url === null) delete updated[channel];
          else updated[channel] = url;
        }
        const { default: fallback, ...routes } = updated;
        s.webhook = fallback || "";
        s.routes = routes;
        s.types = cmd.types;
        // Keep queued alerts only while the original destination remains enabled.
        s.outbox = s.outbox.filter((job) => {
          const target = job.target || "default";
          return (
            updated[target] &&
            before[target] === updated[target] &&
            (!job.category || s.types.includes(job.category))
          );
        });
        delete s.delivery;
        break;
      }
      case "disconnect":
        s.routes = {};
        s.webhook = "";
        s.outbox = [];
        delete s.delivery;
        break;
      case "reset":
        Object.assign(s, empty());
        delete s.delivery;
        break;
      default:
        return fail();
    }
    this.save(s);
    await this.schedule(s);
    return reply(snapshot(this.read()));
  }
  async alarm() {
    const before = this.read();
    if (before.paused || !before.items.length) return;
    // Keep a recovery alarm even if a provider times out or the isolate restarts.
    await this.ctx.storage.setAlarm(Date.now() + 45000);
    const batch = before.items
      .filter((i) => i.due <= Date.now())
      .sort((a, b) => a.due - b.due)
      .slice(0, 5);
    const results = await Promise.all(
      batch.map(async (i) => [i.uid, i.revision, await check(i)]),
    );
    // Re-read after outbound I/O so concurrent edits and deletions survive.
    const s = this.read();
    if (s.paused || !s.items.length) return;
    for (const [uid, revision, data] of results) {
      const item = s.items.find((i) => i.uid === uid);
      if (!item || item.revision !== revision) continue;
      // settle() carries the failure streak: one failed check shows in the
      // samples, but reaches events and Discord only if the next one fails too.
      const old = item.result,
        next = settle(old, { ...data, time: Date.now() });
      item.result = next;
      item.due = next.time + services[item.kind][1] * 1000;
      item.samples = [...item.samples, !next.issue].slice(-24);
      if (!(!old && !next.issue) && !shouldNotify(old, next, true)) continue;
      const before = next.issue ? next.good : baseline(old);
      const title = item.name + " · " + services[item.kind][0];
      const detail = (before ? label(before) + " → " : "") + label(next);
      s.events = [{ title, detail, time: next.time }, ...s.events].slice(0, 80);
      const alert = notification(item, old, next, s.types, hooks(s));
      if (alert) {
        s.outbox.push({
          uid,
          id: crypto.randomUUID(),
          ...alert,
          due: 0,
          tries: 0,
        });
        s.outbox = s.outbox.slice(-80);
      }
    }
    this.save(s);
    const job = s.outbox.find((entry) => entry.due <= Date.now());
    if (job && job.due <= Date.now()) {
      let ok = true;
      try {
        await notify(hooks(s)[job.target || "default"], job.embed ?? job.text);
      } catch {
        ok = false;
      }
      const current = this.read();
      const first = current.outbox.find((entry) => entry.id === job.id);
      if (first?.id === job.id) {
        if (ok || ++first.tries >= 4)
          current.outbox = current.outbox.filter((entry) => entry !== first);
        else first.due = Date.now() + 5000 * 2 ** first.tries;
        current.delivery = ok
          ? "Discord đã nhận thông báo."
          : first.tries >= 4
            ? "Discord không nhận được tin sau 4 lần thử."
            : "Lỗi Discord · đang thử lại";
        this.save(current);
      }
    }
    await this.schedule(this.read());
  }
  webSocketClose(ws, code) {
    ws.close(code === 1000 ? 1000 : 1001);
  }
  webSocketError(ws) {
    ws.close(1011);
  }
}
