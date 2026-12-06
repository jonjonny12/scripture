// Scripture "social" Edge Function
// Routes (all under /functions/v1/social):
//   POST /start           { platform }  -> { url }   (signed-in user; starts "Connect TikTok")
//   GET  /tiktok-callback ?code&state            (TikTok redirects here after login)
//   POST /sync-me                                (signed-in user; refresh their own accounts)
//   POST /sync                                   (hourly job; refreshes every account)
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const pickKey = (dictEnv: string, legacyEnv: string) => {
  try { const d = JSON.parse(Deno.env.get(dictEnv) ?? "{}"); const v = d.default ?? Object.values(d)[0]; if (v) return String(v); } catch (_) { /* fall back */ }
  return Deno.env.get(legacyEnv) ?? "";
};
const SERVICE_KEY = pickKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
const ANON_KEY = pickKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
// TikTok sandbox client key (public). The client secret lives in the TIKTOK_CLIENT_SECRET secret.
const TT_KEY = Deno.env.get("TIKTOK_CLIENT_KEY") ?? "sbawae3es9ynlrywvw";
const TT_SECRET = Deno.env.get("TIKTOK_CLIENT_SECRET") ?? "";
const APP_URL = Deno.env.get("APP_URL") ?? "https://scripture-sand.vercel.app";
const FN_URL = `${SUPABASE_URL}/functions/v1/social`;
const TT_REDIRECT = `${FN_URL}/tiktok-callback`;

const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const back = (msg: string) => Response.redirect(`${APP_URL}/?connect=${encodeURIComponent(msg)}#settings`, 302);

async function userFrom(req: Request) {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  const c = createClient(SUPABASE_URL, ANON_KEY || SERVICE_KEY, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
  const { data } = await c.auth.getUser(auth.slice(7));
  return data.user ?? null;
}

// Which category a caption belongs to: #kalshi, #fomo, or #ww3 / #war (political)
function categoryOf(text: string): string | null {
  const t = (text || "").toLowerCase();
  if (/(^|\s|[^a-z0-9_])#kalshi\b/.test(t)) return "kalshi";
  if (/(^|\s|[^a-z0-9_])#fomo\b/.test(t)) return "fomo";
  if (/(^|\s|[^a-z0-9_])#(ww3|war)\b/.test(t)) return "political";
  return null;
}

/* ---------------- TikTok ---------------- */
async function ttToken(params: Record<string, string>) {
  const r = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cache-Control": "no-cache" },
    body: new URLSearchParams({ client_key: TT_KEY, client_secret: TT_SECRET, ...params }),
  });
  const j = await r.json();
  if (!r.ok || j.error && j.error !== "ok" && !j.access_token) throw new Error("TikTok token error: " + (j.error_description || j.error || r.status));
  return j;
}

async function ttAccessToken(accountId: string): Promise<string> {
  const { data: tok } = await admin.from("social_tokens").select("*").eq("account_id", accountId).single();
  if (!tok) throw new Error("No token");
  if (tok.expires_at && new Date(tok.expires_at).getTime() > Date.now() + 5 * 60_000) return tok.access_token;
  const j = await ttToken({ grant_type: "refresh_token", refresh_token: tok.refresh_token });
  await admin.from("social_tokens").update({
    access_token: j.access_token,
    refresh_token: j.refresh_token ?? tok.refresh_token,
    expires_at: new Date(Date.now() + (j.expires_in ?? 86400) * 1000).toISOString(),
    refresh_expires_at: j.refresh_expires_in ? new Date(Date.now() + j.refresh_expires_in * 1000).toISOString() : tok.refresh_expires_at,
    updated_at: new Date().toISOString(),
  }).eq("account_id", accountId);
  return j.access_token;
}

async function syncTikTok(acct: { id: string; creator_id: string }, pages = 3) {
  const token = await ttAccessToken(acct.id);
  const fields = "id,title,video_description,cover_image_url,share_url,view_count,like_count,comment_count,share_count,create_time";
  let cursor: number | undefined, more = true, n = 0, saved = 0;
  while (more && n < pages) {
    n++;
    const r = await fetch(`https://open.tiktokapis.com/v2/video/list/?fields=${fields}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(cursor ? { max_count: 20, cursor } : { max_count: 20 }),
    });
    const j = await r.json();
    if (!r.ok || (j.error && j.error.code !== "ok")) throw new Error("TikTok video list: " + (j.error?.message || r.status));
    const vids = j.data?.videos ?? [];
    const rows = vids.map((v: any) => {
      const t = (v.title || "").trim(), d = (v.video_description || "").trim();
      const caption = !t ? d : !d ? t : (d.includes(t) ? d : t.includes(d) ? t : `${t} ${d}`);
      return {
        creator_id: acct.creator_id, account_id: acct.id, platform: "tiktok", external_id: String(v.id),
        url: v.share_url || `https://www.tiktok.com/video/${v.id}`, caption: caption || null,
        cover_url: v.cover_image_url || null, category: categoryOf(caption),
        views: v.view_count ?? null, likes: v.like_count ?? null, comments: v.comment_count ?? null, shares: v.share_count ?? null,
        posted_at: v.create_time ? new Date(v.create_time * 1000).toISOString() : null, synced_at: new Date().toISOString(),
      };
    }).filter((x: any) => x.category); // only #kalshi / #fomo / #ww3 / #war posts
    if (rows.length) {
      const { error } = await admin.from("posts").upsert(rows, { onConflict: "platform,external_id" });
      if (error) throw new Error("Saving posts: " + error.message);
      saved += rows.length;
    }
    more = !!j.data?.has_more; cursor = j.data?.cursor;
  }
  await admin.from("social_accounts").update({ synced_at: new Date().toISOString(), status: "connected", last_error: null }).eq("id", acct.id);
  return saved;
}

async function syncAccounts(filter: { creator_id?: string }, minAgeMin: number) {
  let q = admin.from("social_accounts").select("id,creator_id,platform,synced_at").eq("status", "connected");
  if (filter.creator_id) q = q.eq("creator_id", filter.creator_id);
  const { data: accts } = await q;
  const out: Record<string, unknown> = {};
  for (const a of accts ?? []) {
    if (a.synced_at && Date.now() - new Date(a.synced_at).getTime() < minAgeMin * 60_000) { out[a.id] = "skipped (recent)"; continue; }
    try {
      if (a.platform === "tiktok") out[a.id] = await syncTikTok(a);
    } catch (e) {
      out[a.id] = String((e as Error).message);
      await admin.from("social_accounts").update({ last_error: String((e as Error).message).slice(0, 300) }).eq("id", a.id);
    }
  }
  return out;
}

/* ---------------- Router ---------------- */
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const path = new URL(req.url).pathname.replace(/^.*\/social/, "") || "/";
  try {
    if (path === "/start" && req.method === "POST") {
      const user = await userFrom(req);
      if (!user) return json({ error: "Sign in again" }, 401);
      const { platform } = await req.json().catch(() => ({}));
      if (platform !== "tiktok") return json({ error: "Only TikTok can be connected right now" }, 400);
      if (!TT_KEY || !TT_SECRET) return json({ error: "TikTok isn't set up yet" }, 500);
      const state = crypto.randomUUID();
      await admin.from("oauth_states").insert({ state, creator_id: user.id, platform });
      const url = "https://www.tiktok.com/v2/auth/authorize/?" + new URLSearchParams({
        client_key: TT_KEY, scope: "user.info.basic,video.list", response_type: "code", redirect_uri: TT_REDIRECT, state, disable_auto_auth: "1",
      });
      return json({ url });
    }

    if (path === "/tiktok-callback") {
      const u = new URL(req.url);
      const code = u.searchParams.get("code"), state = u.searchParams.get("state");
      if (u.searchParams.get("error")) return back("cancelled");
      if (!code || !state) return back("failed");
      const { data: st } = await admin.from("oauth_states").select("*").eq("state", state).single();
      await admin.from("oauth_states").delete().eq("state", state);
      if (!st || Date.now() - new Date(st.created_at).getTime() > 20 * 60_000) return back("expired");
      const tok = await ttToken({ grant_type: "authorization_code", code, redirect_uri: TT_REDIRECT });
      const ui = await fetch("https://open.tiktokapis.com/v2/user/info/?fields=open_id,avatar_url,display_name", {
        headers: { Authorization: `Bearer ${tok.access_token}` },
      }).then((r) => r.json());
      const info = ui.data?.user ?? {};
      const openId = String(info.open_id || tok.open_id);
      const { data: existing } = await admin.from("social_accounts").select("id,creator_id").eq("platform", "tiktok").eq("external_id", openId).maybeSingle();
      if (existing && existing.creator_id !== st.creator_id) return back("taken");
      const { data: acct, error } = await admin.from("social_accounts").upsert({
        creator_id: st.creator_id, platform: "tiktok", external_id: openId,
        handle: (info.display_name || "tiktok").slice(0, 60), display_name: info.display_name ?? null,
        avatar_url: info.avatar_url ?? null, status: "connected", last_error: null,
      }, { onConflict: "platform,external_id" }).select("id,creator_id").single();
      if (error || !acct) throw new Error(error?.message || "Couldn't save account");
      await admin.from("social_tokens").upsert({
        account_id: acct.id, access_token: tok.access_token, refresh_token: tok.refresh_token,
        expires_at: new Date(Date.now() + (tok.expires_in ?? 86400) * 1000).toISOString(),
        refresh_expires_at: tok.refresh_expires_in ? new Date(Date.now() + tok.refresh_expires_in * 1000).toISOString() : null,
        scope: tok.scope ?? null, updated_at: new Date().toISOString(),
      });
      try { await syncTikTok(acct, 5); } catch (_) { /* first sync can retry later */ }
      return back("tiktok");
    }

    if (path === "/sync-me" && req.method === "POST") {
      const user = await userFrom(req);
      if (!user) return json({ error: "Sign in again" }, 401);
      return json({ result: await syncAccounts({ creator_id: user.id }, 10) });
    }

    if (path === "/sync") {
      return json({ result: await syncAccounts({}, 45) });
    }

    return json({ error: "Not found" }, 404);
  } catch (e) {
    console.error(e);
    if (path === "/tiktok-callback") return back("failed");
    return json({ error: String((e as Error).message) }, 500);
  }
});
