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
  for (let attempt = 1; ; attempt++) {
    const { retry, ...result } = await once(input);
    if (!result.issue || !retry || attempt >= tries)
      return result.issue && attempt > 1
        ? { ...result, attempts: attempt }
        : result;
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
          : line(code);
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
