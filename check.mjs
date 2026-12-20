const reply = (value, issue = false) => ({ value, issue });
const line = (text) =>
  typeof text === "string"
    ? text
        .split("\n")
        .map((part) => part.trim())
        .find(Boolean)
        ?.slice(0, 120)
    : undefined;
// Retry only what may pass on the next call: timeouts, network loss, 5xx, 429
// and empty store lookups. Auth, input and 4xx errors return at once.
export async function check(input, { tries = 3, wait = 2000 } = {}) {
  const apple =
    input.kind === "ios" &&
    typeof input.id === "string" &&
    /^\d{1,160}$/.test(input.id) &&
    typeof input.key === "string" &&
    input.key.length <= 3000;
  const previous = input.result?.issue ? input.result.good : input.result;
  // Both lookup variants share the same endpoint. A manual refresh must
  // respect its cooldown too, while the public listing stays on schedule.
  if (apple && input.lookup?.until > Date.now()) {
    const fallback = await appleFallback(
      input.id,
      previous,
      { issue: true, detail: "Tạm hoãn", attempts: 0 },
      true,
    );
    return { ...fallback, lookup: input.lookup };
  }
  for (let attempt = 1; ; attempt++) {
    const { retry, ...result } = await once(input);
    const blocked = apple && /^HTTP (401|403|429)$/.test(result.detail);
    if (!result.issue || !retry || blocked || attempt >= tries) {
      const final =
        result.issue && attempt > 1 ? { ...result, attempts: attempt } : result;
      if (
        !apple ||
        (!final.issue &&
          validVersion(final.value) &&
          !older(final.value, previous))
      )
        return final;
      const fallback = await appleFallback(input.id, previous, final, blocked);
      if (
        blocked ||
        /Lookup cache: HTTP (401|403|429)\b/.test(fallback.detail)
      ) {
        const blocks = (input.lookup?.blocks ?? 0) + 1;
        fallback.lookup = {
          blocks,
          until: Date.now() + (blocks + 1) * (input.interval ?? 600) * 1000,
        };
      } else if (input.lookup && final.issue) {
        // A transport failure doesn't prove that access has recovered.
        fallback.lookup = {
          ...input.lookup,
          until: Date.now() + (input.interval ?? 600) * 1000,
        };
      }
      return fallback;
    }
    await new Promise((done) => setTimeout(done, wait * attempt));
  }
}
async function once({ kind, id, key, team }) {
  try {
    if (
      typeof id !== "string" ||
      id.length > 160 ||
      typeof key !== "string" ||
      key.length > 3000
    )
      return reply("Thông tin không hợp lệ", true);
    const read = async (url, options = {}) => {
      const res = await fetch(url, {
        ...options,
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "manual",
        signal: AbortSignal.timeout(8500),
        cache: "no-store",
      });
      if (!res.ok) throw new Error(String(res.status));
      return res;
    };
    if (kind === "ios" && /^\d+$/.test(id)) {
      const data =
        await // Apple's CDN serves a cached lookup for hours after a release;
        // a unique query string always reaches a fresh copy.
        (
          await read(
            "https://itunes.apple.com/lookup?country=vn&id=" +
              id +
              "&t=" +
              Date.now(),
          )
        ).json();
      const app = data.results?.[0];
      if (app?.version) {
        const note = line(app.releaseNotes);
        return { ...reply(app.version), ...(note ? { note } : {}) };
      }
    }
    if (kind === "android" && /^[a-zA-Z0-9_.]+$/.test(id)) {
      // Public listing, undocumented field. Fail closed if its shape changes.
      const html = await (
        await read(
          "https://play.google.com/store/apps/details?hl=en&gl=VN&id=" + id,
        )
      ).text();
      const version = html.match(/"141":\[\[\["([\w. +-]{1,60})"\]\]/)?.[1];
      if (version) return reply(version);
    }
    if (kind === "supabase" && /^[a-z0-9]{20}$/.test(id) && key) {
      const start = Date.now();
      const res = await read(
        "https://" + id + ".supabase.co/auth/v1/settings",
        {
          headers: { apikey: key },
        },
      );
      await res.body?.cancel();
      return { value: "Đã kết nối", ms: Date.now() - start };
    }
    const headers = { Authorization: "Bearer " + key };
    if (kind === "vercel") {
      const target = id.trim();
      const scope = (team || "").trim();
      if (!key.trim()) return reply("Thiếu Vercel Account Token", true);
      if (scope && !/^[a-zA-Z0-9_-]+$/.test(scope))
        return reply("Nhập Team ID hoặc team slug", true);
      const suffix = scope
        ? "?" + (scope.startsWith("team_") ? "teamId" : "slug") + "=" + scope
        : "";
      const project = /^[a-zA-Z0-9_-]+$/.test(target);
      const host = target
        .match(
          /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z0-9-]+)(?:[/?#].*)?$/i,
        )?.[1]
        ?.toLowerCase();
      if (
        !project &&
        (!host || host === "vercel.com" || host === "www.vercel.com")
      )
        return reply(
          "Nhập URL production hoặc Project ID, không dùng link dashboard",
          true,
        );
      headers.Authorization = "Bearer " + key.trim().replace(/^Bearer\s+/i, "");
      const path = project
        ? "/v9/projects/" + target
        : "/v13/deployments/" + host;
      const response = await (
        await read("https://api.vercel.com" + path + suffix, { headers })
      ).json();
      const data = project ? response.targets?.production : response;
      const deployment = data?.id;
      if (!deployment)
        return reply("Chưa tìm thấy deployment production", true);
      const sha =
        data.gitSource?.sha ||
        data.meta?.githubCommitSha ||
        data.meta?.gitlabCommitSha ||
        data.meta?.bitbucketCommitSha;
      const meta = data.meta || {};
      const note = [
        line(
          meta.githubCommitMessage ||
            meta.gitlabCommitMessage ||
            meta.bitbucketCommitMessage,
        ),
        meta.githubCommitRef || meta.gitlabCommitRef || meta.bitbucketCommitRef,
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        ...reply(sha || "Deploy " + deployment),
        ...(note ? { note } : {}),
      };
    }
    if (kind === "expo" && /^[a-f0-9-]{36}$/i.test(id) && key) {
      const query =
        "query Pulse($id: String!){ app { byId(appId:$id){ builds(offset:0,limit:20,filter:{status:IN_PROGRESS}){id platform status} } } }";
      const data = await (
        await read("https://api.expo.dev/graphql", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ query, variables: { id } }),
        })
      ).json();
      const builds = data.data?.app?.byId?.builds;
      if (Array.isArray(builds))
        return reply(
          builds
            .map((b) => b.platform + " " + b.id.slice(0, 7))
            .sort()
            .join(", "),
        );
    }
    return { ...reply("Không đọc được dữ liệu", true), retry: true };
  } catch (e) {
    const code = e instanceof Error ? e.message : "";
    const timeout = e?.name === "TimeoutError";
    const network = e instanceof TypeError;
    const status = /^\d{3}$/.test(code) ? Number(code) : 0;
    const detail = timeout
      ? "Hết thời gian chờ 8,5 giây"
      : network
        ? "Lỗi mạng"
        : status
          ? "HTTP " + status
          : "Phản hồi không hợp lệ";
    const retry =
      timeout || network || status >= 500 || status === 429 || !status;
    const reply = (value) => ({
      value,
      issue: true,
      ...(detail ? { detail } : {}),
      retry,
    });
    if (typeof window !== "undefined" && network)
      return {
        ...reply("Lỗi mạng hoặc CORS · thử bản cục bộ"),
        // Android and Expo always fail CORS in the browser: retrying cannot help.
        retry: kind !== "android" && kind !== "expo",
      };
    if (kind === "vercel") {
      if (code === "401")
        return reply("401 · Kiểm tra token Vercel và hạn dùng", true);
      if (code === "403")
        return reply("403 · Kiểm tra quyền token trên team", true);
      if (code === "404")
        return reply("404 · Kiểm tra tên miền, dự án và team", true);
      if (e.name === "TimeoutError")
        return reply("Vercel quá thời gian phản hồi", true);
    }
    if (kind === "supabase") {
      if (code === "401")
        return reply("401 · Kiểm tra quyền và khóa dự án", true);
      if (code === "403") return reply("403 · Truy cập bị chặn", true);
      if (e.name === "TimeoutError")
        return reply("Supabase quá thời gian phản hồi", true);
      if (e instanceof TypeError)
        return reply("Không kết nối được · kiểm tra Project ref", true);
      if (/^5\d\d$/.test(code)) return reply("Supabase lỗi " + code, true);
    }
    return reply(
      ["401", "403"].includes(code)
        ? "Kiểm tra quyền truy cập"
        : code === "404"
          ? "Không tìm thấy"
          : code === "429"
            ? "Quá nhiều yêu cầu"
            : "Không thể xác minh",
      true,
    );
  }
}

const validVersion = (v) =>
  typeof v === "string" && /^\d{1,10}(?:\.\d{1,10}){0,3}$/.test(v);
function older(version, previous) {
  if (!validVersion(previous?.value)) return false;
  const a = version.split(".").map(Number),
    b = previous.value.split(".").map(Number);
  for (let i = 0; i < 4; i++) {
    const delta = (a[i] || 0) - (b[i] || 0);
    if (delta) return delta < 0;
  }
  return false;
}

// Only retain fixed labels, HTTP codes and validated versions in diagnostics.
async function appleFallback(id, previous, primary, skipLookup) {
  const notes = [
    "Lookup: " +
      (primary.issue
        ? primary.detail || "Không có dữ liệu"
        : validVersion(primary.value)
          ? "Bản cũ " + primary.value
          : "Sai định dạng"),
  ];
  let best;
  const signal = AbortSignal.timeout(9000);
  for (const source of skipLookup
    ? ["App Store VN"]
    : ["Lookup cache", "App Store VN"]) {
    try {
      const web = source === "App Store VN";
      const response = await fetch(
        web
          ? "https://apps.apple.com/vn/app/id" + id
          : "https://itunes.apple.com/lookup?country=vn&id=" + id,
        { signal, credentials: "omit", redirect: web ? "follow" : "manual" },
      );
      if (!response.ok) {
        notes.push(source + ": HTTP " + response.status);
        await response.body?.cancel();
        continue;
      }
      const version = web
        ? (await response.text()).match(
            /"primarySubtitle"\s*:\s*"(?:Version |Phiên bản )(\d+(?:\.\d+){0,3})"/i,
          )?.[1]
        : (await response.json()).results?.[0]?.version;
      if (!validVersion(version)) {
        notes.push(source + ": Không có phiên bản");
        continue;
      }
      const stale = older(version, previous) || older(version, best);
      notes.push(source + ": " + version + (stale ? " (cũ)" : ""));
      if (!stale) best = { ...reply(version), fallback: source };
    } catch {
      notes.push(
        source +
          (signal.aborted ? ": Hết thời gian" : ": Không đọc được phản hồi"),
      );
    }
  }
  const status = primary.detail?.match(/^HTTP \d{3}$/)?.[0];
  return {
    ...(best ??
      reply("App Store · " + (status || "Chưa xác minh được phiên bản"), true)),
    attempts: (primary.attempts ?? 1) + (skipLookup ? 1 : 2),
    detail: notes.join(" · "),
  };
}
