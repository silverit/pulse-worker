export function validWebhook(url) {
  return /^https:\/\/discord\.com\/api\/webhooks\/[0-9]{15,22}\/[a-zA-Z0-9_-]{30,200}$/.test(
    url,
  );
}
export async function notify(url, content) {
  if (!validWebhook(url)) throw Error();
  const res = await fetch(url, {
    method: "POST",
    credentials: "omit",
    redirect: "manual",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content: content.slice(0, 1900),
      allowed_mentions: { parse: [] },
    }),
  });
  if (!res.ok) throw Error();
}
export function shouldNotify(previous, next, enabled) {
  if (!enabled) return false;
  if (!previous) return !!next.issue;
  if (previous.issue && next.issue) return false;
  return !!previous.issue !== !!next.issue || previous.value !== next.value;
}
