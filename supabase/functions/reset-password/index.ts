// "Reset password" for people who forgot theirs. An admin makes a link that works once and for one hour, and sends it to
// the person, who picks the new password themselves. Only a fingerprint (hash) of the link is stored, never the link.
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (dict: string, legacy: string) => {
  try { const d = JSON.parse(Deno.env.get(dict) ?? "{}"); const v = d.default ?? Object.values(d)[0]; if (v) return String(v); } catch (_) { /* fall back */ }
  return Deno.env.get(legacy) ?? "";
};
const admin = createClient(Deno.env.get("SUPABASE_URL")!, env("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const reply = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
const hash = async (t: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))), (b) => b.toString(16).padStart(2, "0")).join("");
const DEAD = "This link has expired or was already used. Ask for a new one.";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Not found" }, 404);
  const b = await req.json().catch(() => ({}));

  if (b.action === "make") {
    const { data: { user } } = await admin.auth.getUser((req.headers.get("Authorization") ?? "").replace(/^Bearer /, ""));
    if (!user) return reply({ error: "Sign in again first." }, 401);
    const { data: by } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
    if (by?.role !== "admin") return reply({ error: "Only admins can do that." }, 403);
    if (!/^[0-9a-f-]{36}$/i.test(b.user_id ?? "")) return reply({ error: "Pick someone first." }, 400);
    const { data: p } = await admin.from("profiles").select("id,role").eq("id", b.user_id).maybeSingle();
    if (!p) return reply({ error: "That account is gone." }, 404);
    if (p.role === "admin") return reply({ error: "Admin passwords can’t be reset this way." }, 403);
    const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
    await admin.from("password_resets").delete().eq("user_id", p.id).is("used_at", null); // a new link cancels the last one
    const { error } = await admin.from("password_resets").insert({ token_hash: await hash(token), user_id: p.id, created_by: user.id, expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (error) return reply({ error: "Couldn’t make a link. Try again." }, 500);
    return reply({ token });
  }

  const token = String(b.token ?? "");
  if (!/^[\w-]{43}$/.test(token)) return reply({ error: DEAD }, 410);
  const th = await hash(token), now = new Date().toISOString();
  if (b.action === "check") {
    const { data: r } = await admin.from("password_resets").select("user_id").eq("token_hash", th).is("used_at", null).gt("expires_at", now).maybeSingle();
    const { data: p } = r ? await admin.from("profiles").select("username").eq("id", r.user_id).maybeSingle() : { data: null };
    return p ? reply({ username: p.username }) : reply({ error: DEAD }, 410);
  }
  if (b.action === "use") {
    const pw = String(b.password ?? "");
    if (pw.length < 6 || pw.length > 72) return reply({ error: "Use 6 to 72 characters." }, 400);
    // Claim the link first, so two taps can't both use it
    const { data: r } = await admin.from("password_resets").update({ used_at: now }).eq("token_hash", th).is("used_at", null).gt("expires_at", now).select("user_id").maybeSingle();
    if (!r) return reply({ error: DEAD }, 410);
    const { data: p } = await admin.from("profiles").select("username,role").eq("id", r.user_id).maybeSingle();
    if (!p || p.role === "admin") return reply({ error: DEAD }, 410);
    const { error } = await admin.auth.admin.updateUserById(r.user_id, { password: pw });
    if (error) {
      await admin.from("password_resets").update({ used_at: null }).eq("token_hash", th); // let them try another password
      return reply({ error: /weak|password/i.test(error.message) ? "Try a stronger password." : "Couldn’t save it. Try again." }, 400);
    }
    await admin.rpc("end_sessions", { uid: r.user_id }); // sign out every device that was still signed in
    return reply({ ok: true, username: p.username });
  }
  return reply({ error: "Not found" }, 404);
});
