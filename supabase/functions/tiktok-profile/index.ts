// Tidies a creator's Scripture profile right after they connect TikTok for the first time (a database trigger calls this
// when a new TikTok account is saved). Their first TikTok sets the display name, and its picture is used if they have none.
// The username is never touched: it's their sign-in and invite code. They can change name and picture in the app any time.
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (dict: string, legacy: string) => {
  try { const d = JSON.parse(Deno.env.get(dict) ?? "{}"); const v = d.default ?? Object.values(d)[0]; if (v) return String(v); } catch (_) { /* fall back */ }
  return Deno.env.get(legacy) ?? "";
};
const admin = createClient(Deno.env.get("SUPABASE_URL")!, env("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const reply = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const SKIP = ["jonnypunan1"]; // the owner's testing account
const TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const MAX = 5 * 1024 ** 2;
const cleanName = (s: unknown) => Array.from(String(s ?? "").replace(/[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, "").replace(/[\s\p{Cc}]+/gu, " ").trim()).slice(0, 40).join("").trim();

// TikTok picture links expire, so keep our own copy in the avatars bucket.
async function copyAvatar(userId: string, src: string) {
  if (!/^https:\/\//.test(src)) return null;
  const r = await fetch(src, { headers: { Accept: "image/jpeg,image/png,image/webp" }, signal: AbortSignal.timeout(8000) });
  const type = (r.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase(), ext = TYPES[type];
  if (!r.ok || !r.body || !ext || Number(r.headers.get("content-length") ?? 0) > MAX) { await r.body?.cancel(); return null; }
  const parts: BlobPart[] = [];
  let size = 0;
  for await (const c of r.body) { size += c.length; if (size > MAX) return null; parts.push(c as BlobPart); }
  if (!size) return null;
  const path = `${userId}/tiktok-${Date.now()}.${ext}`;
  const up = await admin.storage.from("avatars").upload(path, new Blob(parts, { type }), { contentType: type, cacheControl: "31536000", upsert: false });
  return up.error ? null : { path, url: admin.storage.from("avatars").getPublicUrl(path).data.publicUrl };
}
// The saved picture is small. The bigger one needs the login saved a moment after the account, so wait for it briefly.
async function bigPicture(accountId: string) {
  for (let n = 0; n < 4; n++) {
    const { data: t } = await admin.from("social_tokens").select("access_token").eq("account_id", accountId).maybeSingle();
    if (t?.access_token) {
      const j = await fetch("https://open.tiktokapis.com/v2/user/info/?fields=open_id,avatar_large_url", { headers: { Authorization: `Bearer ${t.access_token}` }, signal: AbortSignal.timeout(6000) }).then((r) => r.json()).catch(() => null);
      return j?.data?.user?.avatar_large_url as string | undefined;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

Deno.serve(async (req) => {
  const { account_id } = await req.json().catch(() => ({}));
  if (!/^[0-9a-f-]{36}$/i.test(account_id ?? "")) return reply({ error: "no account" }, 400);
  const { data: a } = await admin.from("social_accounts").select("id,creator_id,platform,external_id,display_name,avatar_url,created_at").eq("id", account_id).maybeSingle();
  // Only for an account connected just now, so calling this later can't rename anyone
  if (!a || a.platform !== "tiktok" || !a.external_id || Date.now() - Date.parse(a.created_at) > 5 * 60_000) return reply({ ok: true, did: "nothing" });
  const { data: p } = await admin.from("profiles").select("id,username,avatar_url,role,hidden").eq("id", a.creator_id).maybeSingle();
  if (!p || p.hidden || p.role === "admin" || SKIP.includes(p.username)) return reply({ ok: true, did: "skipped" });
  const did: string[] = [], name = cleanName(a.display_name);
  if (name) {
    const { count } = await admin.from("social_accounts").select("id", { count: "exact", head: true }).eq("creator_id", p.id).eq("platform", "tiktok").not("external_id", "is", null).neq("id", a.id);
    if (count === 0) { const { error } = await admin.from("profiles").update({ display_name: name }).eq("id", p.id); if (!error) did.push("name"); }
  }
  if (!p.avatar_url) {
    const big = await bigPicture(a.id);
    const pic = (big && await copyAvatar(p.id, big).catch(() => null)) || (a.avatar_url && await copyAvatar(p.id, a.avatar_url).catch(() => null));
    if (pic) {
      // Only if there's still no picture, in case they added one while this was copying
      const { data: set } = await admin.from("profiles").update({ avatar_url: pic.url }).eq("id", p.id).is("avatar_url", null).select("id");
      if (set?.length) did.push("picture"); else await admin.storage.from("avatars").remove([pic.path]);
    }
  }
  return reply({ ok: true, did });
});
