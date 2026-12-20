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
// A failure is alerted on its second consecutive check, so one dropped
// request to a store or API never reaches Discord.
export const confirmAfter = 2;
// Results stored before `fails` existed count as already confirmed.
const confirmed = (result) =>
  !!result?.issue &&
  (result.fails ?? confirmAfter) >= (result.threshold ?? confirmAfter);
// Carries the failure streak and the last good result onto a new result.
export function settle(previous, next) {
  if (!next.issue) {
    const { fails, good, ...rest } = next;
    return rest;
  }
  const streak = previous?.issue
    ? (previous.fails ?? next.threshold ?? confirmAfter)
    : 0;
  const good = previous?.issue
    ? previous.good
    : previous && {
        value: previous.value,
        time: previous.time,
        ...(previous.note ? { note: previous.note } : {}),
      };
  return { ...next, fails: streak + 1, ...(good ? { good } : {}) };
}
// Compare a recovery that was never alerted with the last good result.
export const baseline = (previous) =>
  previous?.issue && !confirmed(previous) ? previous.good : previous;
export function shouldNotify(previous, next, enabled) {
  if (!enabled) return false;
  if (next.issue)
    return next.fails === undefined
      ? !previous?.issue
      : next.fails === (next.threshold ?? confirmAfter);
  if (confirmed(previous)) return true;
  const before = baseline(previous);
  return !!before && before.value !== next.value;
}
// Recovery compares against the failure. A release, deployment or build
// change compares against the last successful check, even if recovery is muted.
export function eventBaselines(item, previous, next) {
  if (
    !next.issue &&
    confirmed(previous) &&
    previous.good &&
    ["ios", "android", "vercel", "expo"].includes(item.kind) &&
    previous.good.value !== next.value
  ) {
    return [previous, previous.good];
  }
  return [previous];
}
const labels = {
  ios: "Phiên bản cuối",
  android: "Phiên bản cuối",
  vercel: "Commit cuối",
  expo: "Build cuối ghi nhận",
  supabase: "Kết nối tốt cuối",
};
const show = (kind, result) => {
  const value =
    kind === "vercel" && /^[0-9a-f]{40}$/i.test(result.value)
      ? result.value.slice(0, 7)
      : result.value || "Không có build đang chạy";
  return result.note ? value + " — " + result.note : value;
};
const when = (time) => "<t:" + Math.floor(time / 1000) + ":R>";
export function notification(item, previous, next, types, hooks) {
  if (!shouldNotify(previous, next, item.alerts !== false)) return;
  const category = next.issue
    ? "failure"
    : confirmed(previous)
      ? "recovery"
      : "change";
  if (!types.includes(category)) return;
  const route = next.issue
    ? "incidents"
    : category === "recovery"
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
  const head = [
    { name: "Sản phẩm", value: item.name.slice(0, 100), inline: true },
    { name: "Dịch vụ", value: provider, inline: true },
    { name: "Định danh", value: String(item.id).slice(0, 200), inline: true },
  ];
  const field = (name, value) => ({ name, value: value.slice(0, 1000) });
  let title = icon + " " + description,
    fields;
  if (category === "failure") {
    title = icon + " " + provider + " lỗi · " + item.name.slice(0, 80);
    const error =
      next.detail && !next.value.includes(next.detail)
        ? next.value + "\n`" + next.detail + "`"
        : next.value;
    const checks = [
      (next.fails ?? confirmAfter) + " lượt kiểm tra liên tiếp",
      ...(next.attempts ? [next.attempts + " lần thử mỗi lượt"] : []),
    ].join(" · ");
    fields = [
      ...head,
      field("Lỗi", error),
      ...(next.good
        ? [
            field(
              labels[item.kind],
              show(item.kind, next.good) + "\n" + when(next.good.time),
            ),
          ]
        : []),
      field("Xác minh", checks),
    ];
  } else {
    const before = category === "recovery" ? previous : baseline(previous);
    fields = [
      ...head,
      ...(category === "recovery"
        ? [
            field(
              "Lỗi đã hết",
              previous.value +
                (previous.time ? " · " + when(previous.time) : ""),
            ),
          ]
        : before
          ? [field("Trước đó", show(item.kind, before))]
          : []),
      field("Hiện tại", show(item.kind, next)),
    ];
  }
  return {
    target,
    category,
    embed: {
      title,
      url,
      color,
      timestamp: new Date(next.time).toISOString(),
      fields,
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
