// Shares a News update from the app in the Discord announcements channel, with its pictures and button.
// Only admins can call this. Editing or deleting the update in the app does the same to the Discord message.
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (dict: string, legacy: string) => {
  try { const d = JSON.parse(Deno.env.get(dict) ?? "{}"); const v = d.default ?? Object.values(d)[0]; if (v) return String(v); } catch (_) { /* fall back */ }
  return Deno.env.get(legacy) ?? "";
};
const URL_ = Deno.env.get("SUPABASE_URL")!;
const db = createClient(URL_, env("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const BOT = (Deno.env.get("DISCORD_BOT_TOKEN") ?? "").trim();
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const reply = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

async function dc(method: string, path: string, body?: FormData) {
  const r = await fetch("https://discord.com/api/v10" + path, { method, headers: { Authorization: "Bot " + BOT, "User-Agent": "DiscordBot (https://scriptureugc.com, 1)" }, body });
  return { ok: r.ok, status: r.status, j: await r.json().catch(() => null) };
}
const why = (s: number) => s === 403 ? "The bot isn’t allowed to post in announcements." : s === 429 ? "Discord is busy. Try again in a minute." : "Discord said no (" + s + ").";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const { data: { user } } = await db.auth.getUser((req.headers.get("Authorization") ?? "").replace(/^Bearer /, ""));
  if (!user) return reply({ error: "Sign in again first." }, 401);
  const { data: p } = await db.from("profiles").select("role").eq("id", user.id).maybeSingle();
  if (p?.role !== "admin") return reply({ error: "Only admins can do that." }, 403);
  const { action, id } = await req.json().catch(() => ({}));
  if (!["post", "update", "delete"].includes(action) || !/^[0-9a-f-]{36}$/i.test(id ?? "")) return reply({ error: "Nothing to send." }, 400);
  const { data: n } = await db.from("announcements").select("*").eq("id", id).maybeSingle();
  if (!n) return reply({ error: "That update is gone." }, 404);
  if (action === "post" && n.discord_message_id) return reply({ ok: true, already: true });
  if (action !== "post" && !n.discord_message_id) return reply({ ok: true });

  const { data: s } = await db.from("ticket_state").select("guild").eq("id", 1).single();
  const chans = await dc("GET", `/guilds/${s!.guild}/channels`);
  // deno-lint-ignore no-explicit-any
  const ch = chans.j?.find?.((c: any) => (c.type === 0 || c.type === 5) && /announcements$/i.test(c.name));
  if (!ch) return reply({ error: "Couldn’t find the announcements channel." }, 502);
  const msg = `/channels/${ch.id}/messages`;

  if (action === "delete") {
    const r = await dc("DELETE", `${msg}/${n.discord_message_id}`);
    if (!r.ok && r.status !== 404) return reply({ error: why(r.status) }, 502);
    await db.from("announcements").update({ discord_message_id: null }).eq("id", id);
    return reply({ ok: true });
  }

  const form = new FormData(), attachments: { id: number; filename: string }[] = [];
  let size = 0;
  for (const m of (n.media as { url?: string }[]).slice(0, 10)) {
    if (!m.url?.startsWith(URL_ + "/storage/v1/object/public/media/")) continue; // only our own uploads
    const r = await fetch(m.url).catch(() => null);
    if (!r?.ok) continue;
    const b = await r.blob();
    if ((size += b.size) > 9_500_000) break; // Discord's limit for one message
    const k = attachments.length, filename = `update-${k + 1}.jpg`;
    form.append(`files[${k}]`, b, filename);
    attachments.push({ id: k, filename });
  }
  const title = String(n.title).replace(/([*_`~|\\])/g, "\\$1");
  form.append("payload_json", JSON.stringify({
    content: `## ${title}\n${n.body ?? ""}`.slice(0, 1990), attachments, allowed_mentions: { parse: [] },
    components: n.link_url ? [{ type: 1, components: [{ type: 2, style: 5, label: (n.link_label || "Open").slice(0, 80), url: n.link_url }] }] : [],
  }));
  const r = action === "post" ? await dc("POST", msg, form) : await dc("PATCH", `${msg}/${n.discord_message_id}`, form);
  if (r.status === 404 && action === "update") { await db.from("announcements").update({ discord_message_id: null }).eq("id", id); return reply({ error: "That Discord message was deleted. Edit again to post a new one." }, 410); }
  if (!r.ok) return reply({ error: why(r.status) }, 502);
  if (action === "post") await db.from("announcements").update({ discord_message_id: r.j.id }).eq("id", id);
  return reply({ ok: true });
});
