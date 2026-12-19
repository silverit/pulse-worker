export const channels = {
  default: ["🔔", "Mặc định", "Nhận sự kiện chưa có kênh riêng", 0x8193af],
  incidents: ["🚨", "Incidents", "Không kiểm tra được nguồn", 0xed4245],
  uptime: ["🟢", "Uptime", "Kết nối phục hồi", 0x32b687],
  deployments: [
    "🚀",
    "Deployments",
    "Bản production trên Vercel thay đổi",
    0x5899ff,
  ],
  builds: ["📦", "Builds", "Danh sách build Expo đang chạy thay đổi", 0xf6aa46],
  releases: [
    "📱",
    "Releases",
    "Phiên bản App Store hoặc Google Play thay đổi",
    0x9966ee,
  ],
};
export function validWebhook(url) {
  return (
    typeof url === "string" &&
    /^https:\/\/discord\.com\/api\/webhooks\/[0-9]{15,22}\/[a-zA-Z0-9_-]{30,200}$/.test(
      url,
    )
  );
}
export function shouldNotify(previous, next, enabled) {
  if (!enabled) return false;
  if (!previous) return !!next.issue;
  if (previous.issue && next.issue) return false;
  return !!previous.issue !== !!next.issue || previous.value !== next.value;
}
export function notification(item, previous, next, types, hooks) {
  if (!shouldNotify(previous, next, item.alerts !== false)) return;
  const category = next.issue
    ? "failure"
    : previous?.issue
      ? "recovery"
      : "change";
  if (!types.includes(category)) return;
  const route = next.issue
    ? "incidents"
    : previous?.issue
      ? "uptime"
      : item.kind === "expo"
        ? "builds"
        : item.kind === "vercel"
          ? "deployments"
          : "releases";
  const target = hooks[route] ? route : "default";
  if (!hooks[target]) return;
  const sources = {
    ios: [
      "App Store",
      "https://apps.apple.com/vn/app/id" + encodeURIComponent(item.id),
    ],
    android: [
      "Google Play",
      "https://play.google.com/store/apps/details?gl=VN&id=" +
        encodeURIComponent(item.id),
    ],
    expo: ["Expo", "https://expo.dev/"],
    supabase: [
      "Supabase",
      "https://supabase.com/dashboard/project/" + encodeURIComponent(item.id),
    ],
    vercel: ["Vercel", "https://vercel.com/dashboard"],
  };
  const [provider, url] = sources[item.kind];
  const [icon, name, description, color] = channels[route];
  const label = (r) => r.value || "Không có build đang chạy";
  return {
    target,
    embed: {
      title: icon + " " + description,
      url,
      color,
      timestamp: new Date(next.time).toISOString(),
      fields: [
        { name: "Sản phẩm", value: item.name.slice(0, 100), inline: true },
        { name: "Dịch vụ", value: provider, inline: true },
        ...(previous
          ? [{ name: "Trước đó", value: label(previous).slice(0, 1000) }]
          : []),
        { name: "Hiện tại", value: label(next).slice(0, 1000) },
      ],
      footer: { text: "Pulse · " + name },
    },
  };
}
export function testEmbed(channel) {
  const [icon, name, , color] = channels[channel];
  return {
    title: icon + " Pulse · " + name,
    description: "Thông báo thử. Webhook này đã nhận được tin từ Pulse.",
    color,
    timestamp: new Date().toISOString(),
  };
}
export async function notify(url, content) {
  if (!validWebhook(url)) throw Error();
  const res = await fetch(url + "?wait=true", {
    method: "POST",
    credentials: "omit",
    redirect: "manual",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...(typeof content === "string"
        ? { content: content.slice(0, 1900) }
        : { embeds: [content] }),
      allowed_mentions: { parse: [] },
    }),
  });
  if (!res.ok) throw Error();
}
