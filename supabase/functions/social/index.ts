// Scripture "social" Edge Function
// Routes (all under /functions/v1/social):
//   POST /start           { platform }  -> { url }   (signed-in user; starts "Connect TikTok")
//   GET  /tiktok-callback ?code&state            (TikTok redirects here after login)
//   GET  /meta-callback   ?code&state            (Facebook/Instagram login redirects here)
//   POST /sync-me                                (signed-in user; refresh their own accounts)
//   POST /sync                                   (scheduled jobs only, with the x-sync-secret header; refreshes every account)
//   POST /autolink                               (signed-in user; link videos to scripts by caption)
//   POST /upload-url      { name, type, size } -> { put, url, key }  (signed-in user; big videos go straight to Cloudflare R2)
//   POST /transcribe      (body: 16 kHz WAV) -> { text }               (signed-in user; speech-to-text via Groq Whisper)
//   POST /upload-delete   { keys }                                     (signed-in user; removes their own R2 files)
import { createClient } from "npm:@supabase/supabase-js@2";
import { AwsClient } from "npm:aws4fetch@1.0.20";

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
const APP_URL = "https://scriptureugc.com";
const FN_URL = `${SUPABASE_URL}/functions/v1/social`;
// TikTok wants the redirect on the same domain as the website, so it can go through the site (vercel.json proxies /api/tiktok-callback here).
const TT_REDIRECT = `${APP_URL}/api/tiktok-callback`;
// Meta (Instagram + Facebook Pages) via Facebook Login for Business
const META_APP_ID = Deno.env.get("META_APP_ID") ?? "860918267115132";
const META_CONFIG_ID = Deno.env.get("META_CONFIG_ID") ?? "1625089682997802"; // Facebook Pages (user token)
const META_IG_CONFIG_ID = Deno.env.get("META_IG_CONFIG_ID") ?? "1445855117533642"; // Instagram, Unified Login (no Page needed)
const META_SECRET = Deno.env.get("META_APP_SECRET") ?? "";
const GV = "v23.0";
const META_REDIRECT = `${FN_URL}/meta-callback`;
// Cloudflare R2 (large material videos). Keys live in Supabase secrets.
const R2_ACCOUNT = Deno.env.get("R2_ACCOUNT_ID") ?? "909daf77bdf3bb979811728bf04aef28";
const R2_BUCKET = Deno.env.get("R2_BUCKET") ?? "scripture-media";
const R2_PUBLIC = (Deno.env.get("R2_PUBLIC_URL") ?? "https://pub-f8d55ef3e4804f36bcdc217c90683fe5.r2.dev").replace(/\/$/, "");
const R2_MAX = 4 * 1024 ** 3; // 4 GB per file
const r2 = () => {
  const id = Deno.env.get("R2_ACCESS_KEY_ID"), secret = Deno.env.get("R2_SECRET_ACCESS_KEY");
  if (!R2_ACCOUNT || !id || !secret || !R2_PUBLIC) return null;
  return new AwsClient({ accessKeyId: id, secretAccessKey: secret, service: "s3", region: "auto" });
};
const r2Obj = (key: string) => `https://${R2_ACCOUNT}.r2.cloudflarestorage.com/${R2_BUCKET}/${key.split("/").map(encodeURIComponent).join("/")}`;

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

/* ---------------- Daily limits ---------------- */
// Counted in the database (reserve_usage), so many requests at once can't slip past. Days are UTC.
const LIMITS = {
  avatar: { person: 5, app: 50 },
  avatar_try: { person: 20, app: null },        // tries, including ones that failed and were given back
  transcribe: { person: 40, app: 300 },
  upload_files: { person: 30, app: null },
  upload_bytes: { person: 20 * 1024 ** 3, app: null },
};
type Kind = keyof typeof LIMITS;
type Reserved = { ok: true; left: number; day: string } | { ok: false; hit: "person" | "app" };
// null means the limiter itself didn't answer: callers must refuse, never carry on.
async function reserve(kind: Kind, who: string, amount = 1): Promise<Reserved | null> {
  try {
    const { data, error } = await admin.rpc("reserve_usage", { p_kind: kind, p_who: who, p_amount: amount, p_person_max: LIMITS[kind].person, p_app_max: LIMITS[kind].app });
    if (error || typeof data?.ok !== "boolean") { console.error("reserve", kind, error?.message); return null; }
    return data as Reserved;
  } catch (e) { console.error("reserve", kind, String(e)); return null; }
}
async function refund(kind: Kind, who: string, day: string, amount = 1) {
  try {
    const { error } = await admin.rpc("refund_usage", { p_kind: kind, p_who: who, p_amount: amount, p_day: day });
    if (error) console.error("refund", kind, error.message);
  } catch (e) { console.error("refund", kind, String(e)); }
}
// true: go ahead. false: did it less than `seconds` ago. null: couldn't tell.
async function cooldown(kind: string, who: string, seconds: number): Promise<boolean | null> {
  try {
    const { data, error } = await admin.rpc("claim_cooldown", { p_kind: kind, p_who: who, p_seconds: seconds });
    return error || typeof data !== "boolean" ? null : data;
  } catch { return null; }
}
const limiterDown = () => json({ error: "Something went wrong on our side. Try again in a few minutes." }, 503);

// Reads the request body, or null if it's bigger than max (without reading a body that says it's too big).
async function readCapped(req: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(req.headers.get("content-length") ?? 0) > max) return null;
  if (!req.body) return new Uint8Array(0);
  const parts: Uint8Array[] = []; let n = 0;
  for await (const c of req.body) { n += c.length; if (n > max) return null; parts.push(c); }
  const out = new Uint8Array(n); let at = 0;
  for (const c of parts) { out.set(c, at); at += c.length; }
  return out;
}

// Transcribing is billed by length. Plain 16 kHz sound of an allowed size is always short, but a small compressed
// file can hold hours, so those hold more of the day's allowance until we know how long they were.
function transcribeUnits(a: Uint8Array): number {
  const v = new DataView(a.buffer, a.byteOffset, a.byteLength), tag = (at: number) => String.fromCharCode(...a.subarray(at, at + 4));
  const plain = a.length >= 44 && tag(0) === "RIFF" && tag(8) === "WAVE" && tag(12) === "fmt " &&
    v.getUint16(20, true) === 1 && v.getUint16(22, true) === 1 && v.getUint32(24, true) === 16000 && v.getUint16(34, true) === 16;
  return plain ? 1 : Math.max(1, Math.ceil(a.length / (2 * 1024 * 1024)));
}

// The scheduled jobs send a secret that only the database and this function can read.
async function syncAllowed(req: Request): Promise<Response | null> {
  const given = req.headers.get("x-sync-secret") ?? "";
  if (!/^[0-9a-f]{64}$/.test(given)) return json({ error: "Not allowed" }, 401);
  const { data, error } = await admin.rpc("sync_secret");
  if (error || typeof data !== "string" || data.length !== 64) { console.error("sync_secret", error?.message ?? "missing"); return json({ error: "Not available" }, 503); }
  const enc = new TextEncoder(), a = enc.encode(given), b = enc.encode(data);
  let diff = a.length ^ b.length;
  for (let i = 0; i < 64; i++) diff |= a[i] ^ b[i]; // always looks at every character, so timing gives nothing away
  return diff === 0 ? null : json({ error: "Not allowed" }, 401);
}

// Which category a caption belongs to: #kalshi, #fomo, #ww3 / #war (political), #lifestyle or #usqr
function categoryOf(text: string): string | null {
  const t = (text || "").toLowerCase();
  if (/(^|\s|[^a-z0-9_])#kalshi\b/.test(t)) return "kalshi";
  if (/(^|\s|[^a-z0-9_])#fomo\b/.test(t)) return "fomo";
  if (/(^|\s|[^a-z0-9_])#(ww3|war)\b/.test(t)) return "political";
  if (/(^|\s|[^a-z0-9_])#lifestyle\b/.test(t)) return "lifestyle";
  if (/(^|\s|[^a-z0-9_])#usqr\b/.test(t)) return "usqr";
  return null;
}

// Videos a creator added by link because they forgot the hashtag (post_overrides): ref = video id or Instagram shortcode.
async function overridesFor(creatorId: string) {
  const { data } = await admin.from("post_overrides").select("platform,ref,category").eq("creator_id", creatorId);
  const m = new Map<string, string>();
  for (const o of data ?? []) m.set(o.platform + ":" + o.ref, o.category);
  return m;
}
const igCode = (permalink: string) => (permalink || "").match(/instagram\.com\/(?:[^/]+\/)?(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/)?.[1] ?? "";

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
  const ov = await overridesFor(acct.creator_id);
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
        cover_url: v.cover_image_url || null, category: categoryOf(caption) ?? ov.get("tiktok:" + v.id) ?? null,
        views: v.view_count ?? null, likes: v.like_count ?? null, comments: v.comment_count ?? null, shares: v.share_count ?? null,
        posted_at: v.create_time ? new Date(v.create_time * 1000).toISOString() : null, synced_at: new Date().toISOString(),
      };
    }).filter((x: any) => x.category); // only tagged posts (or ones added by link)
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

/* ---------------- Meta ---------------- */
async function graph(path: string, token: string, params: Record<string, string> = {}) {
  const u = new URL(`https://graph.facebook.com/${GV}/${path.replace(/^\//, "")}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set("access_token", token);
  const r = await fetch(u);
  const j = await r.json();
  if (!r.ok || j.error) throw new Error("Meta: " + (j.error?.message || r.status));
  return j;
}
async function metaToken(accountId: string) {
  const { data: tok } = await admin.from("social_tokens").select("access_token").eq("account_id", accountId).single();
  if (!tok) throw new Error("No token");
  return tok.access_token as string;
}
async function igViews(mediaId: string, token: string): Promise<number | null> {
  for (const metric of ["views", "total_views"]) {
    try {
      const j = await graph(`${mediaId}/insights`, token, { metric });
      const v = j.data?.[0]?.values?.[0]?.value ?? j.data?.[0]?.total_value?.value;
      if (typeof v === "number") return v;
    } catch (e) { console.error("igViews", mediaId, metric, String((e as Error).message).slice(0, 200)); /* try next metric */ }
  }
  return null;
}
// Reads the whole page of posts every time, but only asks for view counts on the newest 100,
// plus up to 60 older ones that are new to us or were last checked over a day ago.
const IG_FRESH = 100, IG_OLD_PER_RUN = 60;
async function syncInstagram(acct: { id: string; creator_id: string; external_id?: string }, pages = 40) {
  const token = await metaToken(acct.id);
  const { data: a } = await admin.from("social_accounts").select("external_id").eq("id", acct.id).single();
  let next: string | null = `${a!.external_id}/media`, n = 0, saved = 0;
  const ov = await overridesFor(acct.creator_id);
  const { data: have } = await admin.from("posts").select("external_id,synced_at").eq("account_id", acct.id).limit(5000);
  const seen = new Map((have ?? []).map((x: any) => [String(x.external_id), +new Date(x.synced_at || 0)]));
  let pos = 0, old = 0;
  let params: Record<string, string> = { fields: "id,caption,media_type,media_product_type,thumbnail_url,media_url,permalink,timestamp,like_count,comments_count", limit: "50" };
  while (next && n < pages) {
    n++;
    const j = await graph(next, token, params);
    const rows: any[] = [];
    for (const m of j.data ?? []) {
      const caption = (m.caption || "").trim();
      const category = categoryOf(caption) ?? ov.get("instagram:" + igCode(m.permalink)) ?? ov.get("instagram:" + m.id) ?? null;
      const fresh = pos++ < IG_FRESH;
      if (!category) continue;
      if (!fresh) {
        if (Date.now() - (seen.get(String(m.id)) ?? 0) < 24 * 3600e3 || old >= IG_OLD_PER_RUN) continue;
        old++;
      }
      rows.push({
        creator_id: acct.creator_id, account_id: acct.id, platform: "instagram", external_id: String(m.id),
        url: m.permalink || `https://www.instagram.com/`, caption: caption || null,
        cover_url: m.thumbnail_url || m.media_url || null, category,
        views: await igViews(m.id, token), likes: m.like_count ?? null, comments: m.comments_count ?? null, shares: null,
        posted_at: m.timestamp ? new Date(m.timestamp).toISOString() : null, synced_at: new Date().toISOString(),
      });
    }
    if (rows.length) {
      const { error } = await admin.from("posts").upsert(rows, { onConflict: "platform,external_id" });
      if (error) throw new Error("Saving posts: " + error.message);
      saved += rows.length;
    }
    const after = j.paging?.cursors?.after;
    if (j.paging?.next && after) { params = { ...params, after }; } else next = null;
  }
  await admin.from("social_accounts").update({ synced_at: new Date().toISOString(), status: "connected", last_error: null }).eq("id", acct.id);
  return saved;
}
async function fbVideoViews(videoId: string, token: string): Promise<number | null> {
  for (const metric of ["total_video_views", "blue_reels_play_count", "fb_reels_total_plays"]) {
    try {
      const j = await graph(`${videoId}/video_insights`, token, { metric });
      const v = j.data?.[0]?.values?.[0]?.value;
      if (typeof v === "number") return v;
    } catch (_) { /* try next metric */ }
  }
  return null;
}
async function syncFacebook(acct: { id: string; creator_id: string }) {
  const token = await metaToken(acct.id);
  const { data: a } = await admin.from("social_accounts").select("external_id").eq("id", acct.id).single();
  const seen = new Set<string>(); const rows: any[] = [];
  const ov = await overridesFor(acct.creator_id);
  for (const edge of ["video_reels", "videos"]) {
    let j: any;
    try { j = await graph(`${a!.external_id}/${edge}`, token, { fields: "id,description,permalink_url,picture,created_time", limit: "50" }); } catch (_) { continue; }
    for (const v of j.data ?? []) {
      if (seen.has(v.id)) continue; seen.add(v.id);
      const caption = (v.description || "").trim();
      const category = categoryOf(caption) ?? ov.get("facebook:" + v.id) ?? null;
      if (!category) continue;
      rows.push({
        creator_id: acct.creator_id, account_id: acct.id, platform: "facebook", external_id: String(v.id),
        url: v.permalink_url ? (v.permalink_url.startsWith("http") ? v.permalink_url : `https://www.facebook.com${v.permalink_url}`) : "https://www.facebook.com/",
        caption: caption || null, cover_url: v.picture || null, category,
        views: await fbVideoViews(v.id, token), likes: null, comments: null, shares: null,
        posted_at: v.created_time ? new Date(v.created_time).toISOString() : null, synced_at: new Date().toISOString(),
      });
    }
  }
  if (rows.length) {
    const { error } = await admin.from("posts").upsert(rows, { onConflict: "platform,external_id" });
    if (error) throw new Error("Saving posts: " + error.message);
  }
  await admin.from("social_accounts").update({ synced_at: new Date().toISOString(), status: "connected", last_error: null }).eq("id", acct.id);
  return rows.length;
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
      else if (a.platform === "instagram") out[a.id] = await syncInstagram(a);
      else if (a.platform === "facebook") out[a.id] = await syncFacebook(a);
    } catch (e) {
      out[a.id] = String((e as Error).message);
      await admin.from("social_accounts").update({ last_error: String((e as Error).message).slice(0, 300) }).eq("id", a.id);
    }
  }
  return out;
}


/* ---------------- Auto-link videos to scripts ---------------- */
// Compares a video's caption with each script's title (and opening lines) in the same category.
// Distinctive words (names, topics) count more than words many scripts share.
const STOP = new Set("a an the to in on at of and or for is are was were be been this that these those it its just i im my me we our you your he she they him his her their with from by as so but not no yes do did does done have has had will would can could should about into out up over what who how why when where all any some more most very really look watch saying says say said".split(" "));
const toks = (t: string) => (t || "").toLowerCase().replace(/#[\w]+/g, " ").replace(/https?:\S+/g, " ").replace(/\$?\d[\d,.]*\s*k\b/g, " numk ")
  .replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w && w.length > 1 && !STOP.has(w)).map((w) => w.replace(/(ing|ed|es|s)$/, "") || w);
type Scr = { id: string; cat: string; title: string | null; body: string | null };
function scriptIndex(scripts: Scr[]) {
  const docs = scripts.map((s) => {
    const m = new Map<string, number>();
    for (const w of toks(s.title ?? "")) m.set(w, 1);
    for (const w of toks((s.body ?? "").split(/\s+/).slice(0, 40).join(" "))) if (!m.has(w)) m.set(w, 0.5);
    return { s, m };
  });
  const df = new Map<string, number>();
  for (const d of docs) for (const w of d.m.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  const N = Math.max(docs.length, 1);
  return { docs, idf: (w: string) => Math.log(1 + N / ((df.get(w) ?? 0) + 0.5)) };
}
function bestScript(idx: ReturnType<typeof scriptIndex>, caption: string, cat: string) {
  const ct = [...new Set(toks(caption))];
  if (!ct.length) return null;
  const tot = ct.reduce((a, w) => a + idx.idf(w), 0);
  const sc = idx.docs.filter((d) => d.s.cat === cat).map((d) => {
    let o = 0;
    for (const w of ct) { const wt = d.m.get(w); if (wt) o += idx.idf(w) * wt; }
    return { id: d.s.id, score: o / tot };
  }).sort((a, b) => b.score - a.score);
  if (!sc.length || sc[0].score <= 0) return null;
  return { id: sc[0].id, score: sc[0].score, margin: sc[0].score - (sc[1]?.score ?? 0) };
}
// Political scripts are reaction templates: the same headline ("Tucker Carlson BROKE The Internet") gets reused
// with different clips, so a caption can't tell which script was used. Only text-hook categories auto-link.
const AUTO_CATS = ["kalshi", "fomo", "lifestyle", "usqr"];
// Links only clear matches, and never touches a video someone linked (or unlinked) by hand.
async function autoLink() {
  const { data: scripts } = await admin.from("scripts").select("id,cat,title,body");
  if (!scripts?.length) return 0;
  const { data: posts } = await admin.from("posts").select("id,caption,category").is("script_id", null).is("link_source", null).in("category", AUTO_CATS).limit(2000);
  const idx = scriptIndex(scripts as Scr[]);
  let n = 0;
  for (const p of posts ?? []) {
    const b = bestScript(idx, p.caption ?? "", p.category);
    if (b && b.score >= 0.55 && b.margin >= 0.25) {
      const { error } = await admin.from("posts").update({ script_id: b.id, link_source: "auto" }).eq("id", p.id).is("script_id", null);
      if (!error) n++;
    }
  }
  return n;
}

/* ---------------- Pro profile pictures (OpenAI image edit) ---------------- */
// The selfie is sent to OpenAI only to make the picture; it isn't stored. The result goes in the avatars bucket.
const AVATAR_MODELS = [Deno.env.get("OPENAI_IMAGE_MODEL"), "gpt-image-2.5-sunburst", "gpt-image-2", "gpt-image-1.5"].filter(Boolean) as string[];
const KEEP = " It must clearly be the same person: keep their face, facial features, skin tone, hair, eye colour and age exactly as in the photo. Head-and-shoulders framing, looking toward the camera with a natural, confident expression. Photorealistic, like a real photo taken on a full-frame camera with shallow depth of field. No text, no logos, no watermarks.";
const AVATAR_STYLES: Record<string, string> = {
  podcast_suit: "Turn this photo into a professional podcast portrait: the person is seated in a modern podcast studio, wearing a well-fitted dark suit with a crisp shirt, a professional podcast microphone on a boom arm in front of them, warm moody studio lighting with soft background lights." + KEEP,
  podcast_dress: "Turn this photo into a professional podcast portrait: the person is seated in a modern podcast studio, wearing an elegant, tasteful dress, a professional podcast microphone on a boom arm in front of them, warm moody studio lighting with soft background lights." + KEEP,
  podcast_casual: "Turn this photo into a professional podcast portrait: the person is seated in a modern podcast studio, wearing smart-casual clothes (a plain premium sweater or shirt), a professional podcast microphone on a boom arm in front of them, warm studio lighting." + KEEP,
  headshot: "Turn this photo into a clean professional studio headshot: plain soft grey backdrop, business attire, even flattering studio lighting." + KEEP,
};

/* ---------------- Username availability (best effort) ---------------- */
// No platform has an official "is this name free?" API, so these look at the public profile page.
// Each returns "free", "taken" or "unknown" (blocked / couldn't tell). The app always offers a link to double-check.
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const nameCache = new Map<string, { v: string; t: number }>();
async function cached(key: string, f: () => Promise<string>) {
  const c = nameCache.get(key); if (c && Date.now() - c.t < 10 * 60_000) return c.v;
  let v = "unknown"; try { v = await f(); } catch { v = "unknown"; }
  if (v !== "unknown") nameCache.set(key, { v, t: Date.now() });
  return v;
}
function timeoutFetch(url: string, init: RequestInit = {}, ms = 7000) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms);
  return fetch(url, { ...init, signal: c.signal }).finally(() => clearTimeout(t));
}
const checkTikTok = (n: string) => cached("tt:" + n, async () => {
  const r = await timeoutFetch(`https://www.tiktok.com/@${n}`, { headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" } });
  const t = await r.text();
  if (r.status === 404) return "free";
  if (new RegExp(`"uniqueId":"${n.replace(/\./g, "\\.")}"`, "i").test(t)) return "taken";
  if (/"statusCode":10221|"statusCode":10202|Couldn.t find this account|user-not-found/i.test(t)) return "free";
  return "unknown";
});
const checkInstagram = (n: string) => cached("ig:" + n, async () => {
  const r = await timeoutFetch(`https://i.instagram.com/api/v1/users/web_profile_info/?username=${n}`, { headers: { "User-Agent": "Instagram 300.0.0.0 iPhone", "x-ig-app-id": "936619743392459", Accept: "application/json" } });
  if (r.status === 404) return "free";
  if (r.ok) { const j = await r.json().catch(() => null); return j?.data?.user ? "taken" : j ? "free" : "unknown"; }
  return "unknown";
});
const checkFacebook = (n: string) => cached("fb:" + n, async () => {
  if (n.length < 5 || n.includes("_")) return "invalid"; // Facebook names need 5+ characters and no underscores
  const r = await timeoutFetch(`https://www.facebook.com/${n}`, { headers: { "User-Agent": UA, "Accept-Language": "en-US" }, redirect: "manual" });
  if (r.status === 404) return "free";
  if (r.status === 200) { const t = await r.text(); if (/This content isn.t available|page isn.t available|Page Not Found/i.test(t)) return "free"; if (/"userID"|"pageID"|og:title/i.test(t)) return "taken"; }
  return "unknown";
});

/* ---------------- Political auto-link by picture ---------------- */
// Political scripts reuse headlines, so captions can't tell them apart. Instead an AI vision model looks at each
// unlinked political video's cover and compares the hook clip with each political script's reference picture
// (the cover of a video someone linked by hand, or a frame from the script's material video).
// Only confident matches are linked (link_source "auto"); unsure ones are saved as a suggestion for the link sheet.
// Off switch: set the secret POLITICAL_AUTOLINK=off.  Undo: posts where category='political' and link_source='auto'.
const VISION_MODELS = [Deno.env.get("GROQ_VISION_MODEL"), "qwen/qwen3.8-27b"].filter(Boolean) as string[];
let visionModel: string | null = null;
const visionLog: string[] = [];
let lastVisionNotes: string[] = [];
let visionBudget = 0; // calls left this run (the free tier allows only a few image requests per minute)
const rateLimited = new Set<string>();
// Fetch the picture ourselves (CDN links can refuse other servers) and pass it inline.
async function inlineImage(url: string): Promise<string | null> {
  try {
    const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)", Accept: "image/*" } });
    if (!r.ok) { visionLog.push(`img ${r.status}`); return null; }
    const type = (r.headers.get("content-type") ?? "image/jpeg").split(";")[0];
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.length < 500 || buf.length > 4_000_000) { visionLog.push(`img size ${buf.length}`); return null; }
    let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return `data:${/^image\//.test(type) ? type : "image/jpeg"};base64,${btoa(bin)}`;
  } catch (e) { visionLog.push("img " + String(e).slice(0, 60)); return null; }
}
async function vision(imageUrl: string, prompt: string): Promise<string | null> {
  const key = Deno.env.get("GROQ_API_KEY");
  if (!key) return null;
  if (visionBudget <= 0) return null;
  const img = await inlineImage(imageUrl);
  if (!img) return null;
  for (const m of VISION_MODELS.filter((x) => !rateLimited.has(x))) {
    if (visionBudget-- <= 0) return null;
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: m, temperature: 0, max_tokens: 400,
        messages: [{ role: "user", content: [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: img } }] }] }),
    });
    const j = await r.json().catch(() => ({}));
    await new Promise((res) => setTimeout(res, 30000)); // free tier: ~7k image tokens a minute, so about 2 pictures a minute
    if (r.ok) { visionModel = m; return String(j?.choices?.[0]?.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim(); }
    const msg = String(j?.error?.message ?? "");
    visionLog.push(`${m}: ${r.status} ${msg.slice(0, 260)}`);
    if (r.status === 429) { rateLimited.add(m); continue; }            // this model's free limit is used up: try another one
    if (/model|not found|does not exist|decommission|support/i.test(msg)) { rateLimited.add(m); continue; } // model unavailable
    return null;                                                        // e.g. the image URL expired
  }
  return null;
}
// When a signed-in person sets it off: once every 2 minutes each, and not at all if we can't check. The job catches up anyway.
async function autoLinkPoliticalFor(userId: string) {
  return (await cooldown("pictures", userId, 120)) ? await autoLinkPolitical() : 0;
}
async function autoLinkPolitical() {
  if ((Deno.env.get("POLITICAL_AUTOLINK") ?? "on") === "off" || !Deno.env.get("GROQ_API_KEY")) return 0;
  visionBudget = 3; rateLimited.clear(); visionLog.length = 0; // a few pictures per run; a 10-minute job keeps it moving
  const { data: scr } = await admin.from("scripts").select("id,title,body,media,ref_desc,ref_src,created_at").eq("cat", "political");
  if (!scr?.length) return 0;
  // 1) a reference picture + short description for each political script (cached on the script)
  const refs: { id: string; title: string; desc: string }[] = [];
  for (const s of scr) {
    let desc = s.ref_desc as string | null;
    if (!desc) {
      const { data: lp } = await admin.from("posts").select("cover_url").eq("script_id", s.id).eq("link_source", "manual").not("cover_url", "is", null).order("posted_at", { ascending: false }).limit(3);
      const thumb = (Array.isArray(s.media) ? s.media : []).find((m: any) => m?.thumb)?.thumb;
      for (const src of [...(lp ?? []).map((x) => x.cover_url), thumb].filter(Boolean)) {
        desc = await vision(src, "This is a frame from a short political reaction video. In one sentence, describe the news clip shown (usually the top half): who is on screen, what they look like, the setting, and any on-screen headline text. Ignore the person reacting at the bottom.");
        if (desc) { await admin.from("scripts").update({ ref_desc: desc.slice(0, 600), ref_src: String(src).split("?")[0] }).eq("id", s.id); break; }
      }
      if (!desc) { if (visionBudget <= 0 || rateLimited.size >= VISION_MODELS.length) break; continue; }
    }
    refs.push({ id: s.id, title: s.title ?? "", desc });
  }
  if (!refs.length) return 0;
  const newest = Math.max(...scr.map((s) => +new Date(s.created_at)));
  // 2) look at up to 15 unlinked political videos per run (re-check when a new political script is added)
  const { data: posts } = await admin.from("posts").select("id,cover_url,caption,match_checked_at").eq("category", "political").is("script_id", null).is("link_source", null).not("cover_url", "is", null).order("posted_at", { ascending: false }).limit(300);
  const todo = (posts ?? []).filter((p) => !p.match_checked_at || +new Date(p.match_checked_at) < newest).slice(0, 8);
  const list = refs.map((r, i) => `${i + 1}. "${r.title}": ${r.desc}`).join("\n");
  let n = 0;
  for (const p of todo) {
    const out = await vision(p.cover_url, `This is the cover of a short political reaction video. Its caption: "${(p.caption ?? "").slice(0, 200)}".\nHere are our scripts, each with the news clip it reacts to:\n${list}\n\nWhich script's news clip is the one shown in this cover? Match on the actual clip (the person, setting and look), not just the headline, because several scripts share similar headlines. Answer with JSON only: {"pick": <script number, or 0 if none clearly matches>, "confidence": <0 to 1>}`);
    if (out == null) { if (visionBudget <= 0 || rateLimited.size >= VISION_MODELS.length) break; continue; }
    const m = out.match(/\{[\s\S]*\}/);
    let pick = 0, conf = 0;
    try { const j = JSON.parse(m ? m[0] : "{}"); pick = +j.pick || 0; conf = +j.confidence || 0; } catch { /* unreadable answer: treat as no match */ }
    const ref = pick > 0 ? refs[pick - 1] : null;
    const row: Record<string, unknown> = { match_checked_at: new Date().toISOString(), suggested_script: ref && conf >= 0.5 ? ref.id : null };
    if (ref && conf >= 0.85) { row.script_id = ref.id; row.link_source = "auto"; n++; }
    await admin.from("posts").update(row).eq("id", p.id).is("script_id", null);
  }
  return n;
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
      if (!["tiktok", "instagram", "facebook"].includes(platform)) return json({ error: "Unknown platform" }, 400);
      const state = crypto.randomUUID();
      const { error: stErr } = await admin.from("oauth_states").insert({ state, creator_id: user.id, platform });
      if (stErr) return json({ error: "Couldn't start: " + stErr.message }, 500);
      if (platform !== "tiktok") {
        if (!META_SECRET) return json({ error: "Instagram isn't set up yet" }, 500);
        const url = `https://www.facebook.com/${GV}/dialog/oauth?` + new URLSearchParams({
          client_id: META_APP_ID, redirect_uri: META_REDIRECT, state, config_id: platform === "instagram" ? META_IG_CONFIG_ID : META_CONFIG_ID,
          response_type: "code", override_default_response_type: "true",
          ...(platform === "instagram" ? { prompt: "login" } : {}), // always offer "Log in with Instagram"
        });
        return json({ url });
      }
      if (!TT_KEY || !TT_SECRET) return json({ error: "TikTok isn't set up yet" }, 500);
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

    if (path === "/meta-callback") {
      const u = new URL(req.url);
      const code = u.searchParams.get("code"), state = u.searchParams.get("state");
      if (u.searchParams.get("error")) return back("cancelled");
      if (!code || !state) return back("failed");
      const { data: st } = await admin.from("oauth_states").select("*").eq("state", state).single();
      await admin.from("oauth_states").delete().eq("state", state);
      if (!st || Date.now() - new Date(st.created_at).getTime() > 20 * 60_000) return back("expired");
      const short = await fetch(`https://graph.facebook.com/${GV}/oauth/access_token?` + new URLSearchParams({
        client_id: META_APP_ID, redirect_uri: META_REDIRECT, client_secret: META_SECRET, code,
      })).then((r) => r.json());
      if (!short.access_token) throw new Error("Meta token: " + (short.error?.message || "no token"));
      // Each found account: { platform, ext, handle, avatar, token }
      const found: { platform: string; ext: string; handle: string; avatar: string | null; token: string }[] = [];
      if (st.platform === "instagram") {
        // Unified Login: system-user token, no expiry, no Page. Find the Instagram accounts that were shared.
        const tok = short.access_token as string;
        let ids: string[] = [];
        try {
          const j = await graph("me/assigned_instagram_accounts", tok, { fields: "id,username,profile_picture_url", limit: "100" });
          for (const x of j.data ?? []) { ids.push(String(x.id)); }
        } catch (_) { /* try the token's granted targets */ }
        if (!ids.length) {
          try {
            const dbg = await fetch(`https://graph.facebook.com/${GV}/debug_token?` + new URLSearchParams({ input_token: tok, access_token: `${META_APP_ID}|${META_SECRET}` })).then((r) => r.json());
            for (const g of dbg.data?.granular_scopes ?? []) if (g.scope === "instagram_basic") ids.push(...(g.target_ids ?? []).map(String));
          } catch (_) { /* nothing */ }
        }
        if (!ids.length) {
          // Older style: Instagram linked to a Page
          try {
            const pg = await graph("me/accounts", tok, { fields: "instagram_business_account{id}", limit: "100" });
            for (const p of pg.data ?? []) if (p.instagram_business_account?.id) ids.push(String(p.instagram_business_account.id));
          } catch (_) { /* nothing */ }
        }
        for (const id of [...new Set(ids)]) {
          let info: any = {};
          try { info = await graph(id, tok, { fields: "id,username,profile_picture_url" }); } catch (_) { /* keep id only */ }
          found.push({ platform: "instagram", ext: id, handle: info.username || "instagram", avatar: info.profile_picture_url ?? null, token: tok });
        }
      } else {
        const long = await fetch(`https://graph.facebook.com/${GV}/oauth/access_token?` + new URLSearchParams({
          grant_type: "fb_exchange_token", client_id: META_APP_ID, client_secret: META_SECRET, fb_exchange_token: short.access_token,
        })).then((r) => r.json());
        const userToken = long.access_token || short.access_token;
        const pages = await graph("me/accounts", userToken, { fields: "id,name,access_token,picture{url}", limit: "100" });
        for (const pg of pages.data ?? []) found.push({ platform: "facebook", ext: String(pg.id), handle: pg.name || "facebook", avatar: pg.picture?.data?.url ?? null, token: pg.access_token });
      }
      let added = 0, taken = 0;
      for (const f of found) {
        const { data: existing } = await admin.from("social_accounts").select("id,creator_id").eq("platform", f.platform).eq("external_id", f.ext).maybeSingle();
        if (existing && existing.creator_id !== st.creator_id) { taken++; continue; }
        const { data: acct, error } = await admin.from("social_accounts").upsert({
          creator_id: st.creator_id, platform: f.platform, external_id: f.ext, handle: f.handle.slice(0, 60), display_name: f.handle,
          avatar_url: f.avatar, status: "connected", last_error: null,
        }, { onConflict: "platform,external_id" }).select("id,creator_id").single();
        if (error || !acct) continue;
        await admin.from("social_tokens").upsert({
          account_id: acct.id, access_token: f.token, refresh_token: null, expires_at: null, scope: "meta", updated_at: new Date().toISOString(),
        });
        added++;
        try { f.platform === "instagram" ? await syncInstagram(acct) : await syncFacebook(acct); } catch (_) { /* retry hourly */ }
      }
      if (!added) return back(taken ? "taken" : st.platform === "instagram" ? "noig" : "nopage");
      return back(st.platform);
    }

    if (path === "/sync-me" && req.method === "POST") {
      const user = await userFrom(req);
      if (!user) return json({ error: "Sign in again" }, 401);
      if ((await cooldown("sync_me", user.id, 120)) === false) return json({ result: {}, linked: 0 }); // just did it
      const result = await syncAccounts({ creator_id: user.id }, 10);
      return json({ result, linked: (await autoLink().catch(() => 0)) + (await autoLinkPoliticalFor(user.id).catch(() => 0)) });
    }

    if (path === "/upload-url" && req.method === "POST") {
      const user = await userFrom(req);
      if (!user) return json({ error: "Sign in again" }, 401);
      const c = r2();
      if (!c) return json({ error: "Large uploads aren't set up yet" }, 500);
      const { name = "", type = "", size = 0 } = await req.json().catch(() => ({}));
      if (!/^(video|image)\//.test(type)) return json({ error: "Only photos and videos" }, 400);
      if (!Number.isSafeInteger(size) || size <= 0 || size > R2_MAX) return json({ error: "Files can be up to 4 GB" }, 400);
      // "up to" in these messages also tells older open copies of the app not to retry
      const bytes = await reserve("upload_bytes", user.id, size);
      if (!bytes) return limiterDown();
      if (!bytes.ok) return json({ error: "You can upload up to 20 GB a day. Try again tomorrow." }, 429);
      const files = await reserve("upload_files", user.id);
      if (!files?.ok) {
        await refund("upload_bytes", user.id, bytes.day, size);
        return files ? json({ error: `You can upload up to ${LIMITS.upload_files.person} files a day. Try again tomorrow.` }, 429) : limiterDown();
      }
      const ext = (String(name).split(".").pop() || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5) || (type.startsWith("video") ? "mp4" : "jpg");
      const key = `${user.id}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`;
      const u = new URL(r2Obj(key));
      u.searchParams.set("X-Amz-Expires", "3600");
      // Content-Length is part of the signature, so the link only takes a file of exactly the size that was counted.
      // (Browsers always send it themselves. aws4fetch leaves it out unless allHeaders is on.)
      const signed = await c.sign(u.toString(), { method: "PUT", headers: { "Content-Length": String(size) }, aws: { signQuery: true, allHeaders: true } });
      return json({ put: signed.url, key, url: `${R2_PUBLIC}/${key}` });
    }

    if (path === "/transcribe" && req.method === "POST") {
      const user = await userFrom(req);
      if (!user) return json({ error: "Sign in again" }, 401);
      const key = Deno.env.get("GROQ_API_KEY");
      if (!key) return json({ error: "Transcription isn't set up yet", setup: true }, 500);
      const audio = await readCapped(req, 25 * 1024 * 1024);
      if (!audio) return json({ error: "Keep it under about 12 minutes" }, 413);
      if (audio.byteLength < 1000) return json({ error: "No audio" }, 400);
      const units = transcribeUnits(audio);
      const got = await reserve("transcribe", user.id, units);
      if (!got) return limiterDown();
      if (!got.ok) return json({ error: got.hit === "person" ? `You can transcribe ${LIMITS.transcribe.person} videos a day. Try again tomorrow.` : "Scripture has transcribed all it can today. Try again tomorrow." }, 429);
      const fd = new FormData();
      const isM4a = /mp4|m4a/.test(req.headers.get("content-type") ?? "");
      fd.append("file", new Blob([audio], { type: isM4a ? "audio/mp4" : "audio/wav" }), isM4a ? "audio.m4a" : "audio.wav");
      fd.append("model", "whisper-large-v3");
      fd.append("language", "en");
      fd.append("response_format", "verbose_json");
      fd.append("temperature", "0");
      fd.append("prompt", "Kalshi, FOMO, prediction markets, Polymarket, odds.");
      const r = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: fd }).catch((e) => { console.error("transcribe", String(e)); return null; });
      const j = await r?.json().catch(() => ({}));
      if (!r?.ok) {
        await refund("transcribe", user.id, got.day, units);
        if (r) console.error("transcribe", r.status, String(j?.error?.message ?? "").slice(0, 200));
        return json({ error: r?.status === 429 ? "Too many transcriptions right now. Try again in a minute." : "Something went wrong with that one. Try again." }, 502);
      }
      const secs = Number(j?.duration); // each started 20 minutes counts as one; keep the whole amount if we weren't told
      const used = secs > 0 ? Math.min(units, Math.ceil(secs / 1200)) : units;
      if (used < units) await refund("transcribe", user.id, got.day, units - used);
      return json({ text: String(j.text ?? "").trim(), segments: (j.segments ?? []).map((g: any) => ({ s: +g.start, e: +g.end, t: String(g.text ?? "").trim() })) });
    }

    if (path === "/upload-delete" && req.method === "POST") {
      const user = await userFrom(req);
      if (!user) return json({ error: "Sign in again" }, 401);
      const c = r2();
      if (!c) return json({ ok: true });
      const { keys = [] } = await req.json().catch(() => ({}));
      const { data: prof } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
      const isAdm = prof?.role === "admin";
      for (const k of (Array.isArray(keys) ? keys : []).slice(0, 50)) {
        if (typeof k !== "string" || k.includes("..")) continue;
        if (!isAdm && !k.startsWith(user.id + "/")) continue;
        await c.fetch(r2Obj(k), { method: "DELETE" }).catch(() => {});
      }
      return json({ ok: true });
    }

    if (path === "/check-username" && req.method === "POST") {
      const user = await userFrom(req);
      if (!user) return json({ error: "Sign in again" }, 401);
      const { names = [] } = await req.json().catch(() => ({}));
      const list = (Array.isArray(names) ? names : []).map((n) => String(n).toLowerCase()).filter((n) => /^[a-z0-9._]{2,30}$/.test(n)).slice(0, 15);
      const out: Record<string, Record<string, string>> = {};
      await Promise.all(list.map(async (n) => {
        const [tiktok, instagram, facebook] = await Promise.all([checkTikTok(n), checkInstagram(n), checkFacebook(n)]);
        out[n] = { tiktok, instagram, facebook };
      }));
      return json({ results: out });
    }

    if (path === "/avatar-gen" && req.method === "POST") {
      const user = await userFrom(req);
      if (!user) return json({ error: "Sign in again" }, 401);
      const key = Deno.env.get("OPENAI_API_KEY");
      if (!key) return json({ error: "Profile pictures aren't set up yet" }, 500);
      const raw = await readCapped(req, 9_000_000);
      if (!raw) return json({ error: "That photo is too big. Try a smaller one." }, 413);
      let body: any = null; try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { /* handled below */ }
      const { image = "", style = "podcast_suit", me: isMe = false } = body ?? {};
      if (!isMe) return json({ error: "Only use a photo of yourself" }, 400);
      const m = String(image).match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
      if (!m || m[2].length > 8_000_000) return json({ error: "Pick a photo of your face" }, 400);
      const prompt = AVATAR_STYLES[style] ?? AVATAR_STYLES.podcast_suit;
      let bytes: Uint8Array<ArrayBuffer>;
      try { bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0)); } catch { return json({ error: "Pick a photo of your face" }, 400); }
      // Take one from today's allowance before calling OpenAI. It's given back below if no picture was made.
      const got = await reserve("avatar", user.id);
      if (!got) return limiterDown();
      if (!got.ok) return json({ error: got.hit === "person" ? `You can make ${LIMITS.avatar.person} pictures a day. Try again tomorrow.` : "Scripture has made all the pictures it can today. Try again tomorrow." }, 429);
      const tries = await reserve("avatar_try", user.id);
      if (!tries?.ok) {
        await refund("avatar", user.id, got.day);
        return tries ? json({ error: "That's a lot of tries for one day. Try again tomorrow." }, 429) : limiterDown();
      }
      let out: string | null = null, lastErr = "", paid = false;
      for (const model of AVATAR_MODELS) {
        for (const fidelity of [true, false]) {
          const fd = new FormData();
          fd.append("model", model);
          fd.append("image", new Blob([bytes], { type: m[1] }), "me." + m[1].split("/")[1]);
          fd.append("prompt", prompt);
          fd.append("size", "1024x1024");
          fd.append("quality", "medium");
          if (fidelity) fd.append("input_fidelity", "high");
          const r = await fetch("https://api.openai.com/v1/images/edits", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: fd }).catch((e) => { console.error("avatar", String(e)); return null; });
          if (!r) { lastErr = "no answer"; break; }
          const j = await r.json().catch(() => ({}));
          if (r.ok) { paid = true; out = j?.data?.[0]?.b64_json ?? null; if (!out) lastErr = "empty answer"; break; } // OpenAI did the work, so it counts
          lastErr = String(j?.error?.message ?? r.status);
          if (/input_fidelity/i.test(lastErr) && fidelity) continue;       // this model doesn't take that option: retry without it
          break;
        }
        if (out) break;
        if (!/model|not found|does not exist|access/i.test(lastErr)) break; // a real error (safety, billing): don't try other models
      }
      if (!out && !paid) await refund("avatar", user.id, got.day);
      if (!out) return json({ error: /safety|policy|moderation/i.test(lastErr) ? "That photo couldn't be used. Try a clear, normal selfie." : /billing|quota|credit/i.test(lastErr) ? "The picture service is out of credit. Tell the admin." : "Couldn't make the picture. Try again." , detail: lastErr.slice(0, 200) }, 502);
      const path = `${user.id}/pro-${Date.now()}.png`;
      const png = Uint8Array.from(atob(out), (c) => c.charCodeAt(0));
      const up = await admin.storage.from("avatars").upload(path, png, { contentType: "image/png", upsert: false });
      if (up.error) return json({ error: "Couldn't save the picture" }, 500);
      await admin.from("avatar_gens").insert({ creator_id: user.id, path });
      return json({ url: admin.storage.from("avatars").getPublicUrl(path).data.publicUrl, left: got.left });
    }

    if (path === "/add-videos" && req.method === "POST") {
      const user = await userFrom(req);
      if (!user) return json({ error: "Sign in again" }, 401);
      const { links = [], category = "" } = await req.json().catch(() => ({}));
      if (!["kalshi", "fomo", "political", "lifestyle", "usqr"].includes(category)) return json({ error: "Pick a category" }, 400);
      const added: string[] = [], bad: string[] = [];
      for (let raw of (Array.isArray(links) ? links : []).slice(0, 20)) {
        raw = String(raw).trim(); if (!raw) continue;
        let u = raw.startsWith("http") ? raw : "https://" + raw;
        // short TikTok links (vm.tiktok.com / tiktok.com/t/...) redirect to the full one
        if (/vm\.tiktok\.com|vt\.tiktok\.com|tiktok\.com\/t\//.test(u)) {
          try { const r = await fetch(u, { redirect: "manual", headers: { "User-Agent": UA } }); u = r.headers.get("location") || u; } catch { /* keep as is */ }
        }
        let platform = "", ref = "";
        let m;
        if ((m = u.match(/tiktok\.com\/.*?\/(?:video|photo)\/(\d+)/))) { platform = "tiktok"; ref = m[1]; }
        else if ((m = u.match(/instagram\.com\/(?:[^/]+\/)?(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/))) { platform = "instagram"; ref = m[1]; }
        else if ((m = u.match(/facebook\.com\/(?:.*\/videos\/|reel\/|watch\/?\?v=)(\d+)/)) || (m = u.match(/fb\.watch\/.*?(\d{6,})/))) { platform = "facebook"; ref = m[1]; }
        if (!platform) { bad.push(raw); continue; }
        await admin.from("post_overrides").upsert({ creator_id: user.id, platform, ref, category }, { onConflict: "creator_id,platform,ref" });
        added.push(platform);
      }
      // pull them in right away
      if (added.length) await syncAccounts({ creator_id: user.id }, 0).catch(() => null);
      return json({ added: added.length, bad });
    }

    if (path === "/remove-user" && req.method === "POST") {
      // Admin only: deletes the account so it can't sign in (their profile and data go with it).
      const user = await userFrom(req);
      if (!user) return json({ error: "Sign in again" }, 401);
      const { data: me } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
      if (me?.role !== "admin") return json({ error: "Only an admin can remove people" }, 403);
      const { id = "" } = await req.json().catch(() => ({}));
      if (!id || id === user.id) return json({ error: "Pick someone else" }, 400);
      const { data: target } = await admin.from("profiles").select("role").eq("id", id).maybeSingle();
      if (target?.role === "admin") return json({ error: "Remove their admin role first" }, 400);
      await admin.from("invite_codes").update({ disabled: true }).eq("created_by", id);
      const { error } = await admin.auth.admin.deleteUser(id);
      if (error) return json({ error: "Couldn't remove: " + error.message }, 500);
      await admin.from("profiles").delete().eq("id", id);
      return json({ ok: true });
    }

    if (path === "/autolink" && req.method === "POST") {
      const user = await userFrom(req);
      if (!user) return json({ error: "Sign in again" }, 401);
      const a = await autoLink(); visionLog.length = 0; const b = await autoLinkPoliticalFor(user.id).catch((e) => { visionLog.push(String(e)); return 0; });
      return json({ linked: a + b, political: b, notes: visionLog.slice(0, 20) });
    }

    if (path === "/sync") {
      const no = await syncAllowed(req);
      if (no) return no;
      const result = await syncAccounts({}, 45);
      const a = await autoLink().catch(() => 0);
      // Picture matching is slow (paced for the free AI tier), so it keeps running after we reply.
      const notes = lastVisionNotes.slice();
      const job = autoLinkPolitical().catch((e) => { visionLog.push(String(e)); return 0; }).then((n) => { lastVisionNotes = [`linked ${n}`, ...visionLog.slice(0, 10)]; });
      (globalThis as any).EdgeRuntime?.waitUntil?.(job);
      return json({ result, linked: a, lastPictureRun: notes });
    }

    return json({ error: "Not found" }, 404);
  } catch (e) {
    console.error(e);
    if (path === "/tiktok-callback" || path === "/meta-callback") return back("failed");
    return json({ error: String((e as Error).message) }, 500);
  }
});
