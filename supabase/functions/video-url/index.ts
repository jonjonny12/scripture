// Scripture "video-url" Edge Function
// POST { id } -> { url }   (signed-in user)
// The plain video file behind an Instagram or Facebook post, so the app can play it without their player around it.
// Only works for posts from a connected account. The link is short-lived, so the app asks for it when someone taps play.
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const pickKey = (dictEnv: string, legacyEnv: string) => {
  try { const d = JSON.parse(Deno.env.get(dictEnv) ?? "{}"); const v = d.default ?? Object.values(d)[0]; if (v) return String(v); } catch (_) { /* fall back */ }
  return Deno.env.get(legacyEnv) ?? "";
};
const admin = createClient(SUPABASE_URL, pickKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Not found" }, 404);
  const auth = req.headers.get("Authorization") ?? "";
  const { data: who } = auth.startsWith("Bearer ") ? await admin.auth.getUser(auth.slice(7)) : { data: { user: null } };
  if (!who?.user) return json({ error: "Sign in again" }, 401);

  const { id = "" } = await req.json().catch(() => ({}));
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) return json({ error: "Unknown video" }, 400);
  const { data: post } = await admin.from("posts").select("platform,external_id,account_id").eq("id", id).maybeSingle();
  if (!post?.account_id || !/^[0-9_]+$/.test(post.external_id ?? "") || !["instagram", "facebook"].includes(post.platform)) return json({ url: null });

  const field = post.platform === "instagram" ? "media_url" : "source";
  try {
    const { data: tok } = await admin.from("social_tokens").select("access_token").eq("account_id", post.account_id).single();
    if (!tok) return json({ url: null });
    const u = new URL(`https://graph.facebook.com/v23.0/${post.external_id}`);
    u.searchParams.set("fields", field);
    u.searchParams.set("access_token", tok.access_token);
    const j = await (await fetch(u)).json();
    if (j.error) { console.error("video-url", post.platform, j.error.code, j.error.type); return json({ url: null }); }
    const url = String(j[field] ?? "");
    return json({ url: /^https:\/\//.test(url) ? url : null });
  } catch (_) {
    console.error("video-url", post.platform, "request failed");
    return json({ url: null });
  }
});

