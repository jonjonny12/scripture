// Support tickets in Discord. Discord calls this when someone presses a button from our bot: "Open a ticket" asks
// for a full name, then makes a private channel named after them that only they and staff can see.
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (dict: string, legacy: string) => {
  try { const d = JSON.parse(Deno.env.get(dict) ?? "{}"); const v = d.default ?? Object.values(d)[0]; if (v) return String(v); } catch (_) { /* fall back */ }
  return Deno.env.get(legacy) ?? "";
};
const db = createClient(Deno.env.get("SUPABASE_URL")!, env("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const TOKEN = (Deno.env.get("DISCORD_BOT_TOKEN") ?? "").trim();
const API = "https://discord.com/api/v10";
const VIEW = 1024n, SEND = 2048n, TALK = VIEW | SEND | 16384n | 32768n | 65536n; // see, send, embed, attach, history
const reply = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const quiet = (content: string, components: unknown[] = []) => reply({ type: 4, data: { content, components, flags: 64, allowed_mentions: { parse: [] } } });
const button = (custom_id: string, label: string, style: number) => ({ type: 2, custom_id, label, style });
const row = (...components: unknown[]) => [{ type: 1, components }];

async function dc(method: string, path: string, body?: unknown) {
  const r = await fetch(API + path, {
    method,
    headers: { Authorization: "Bot " + TOKEN, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://scriptureugc.com, 1)" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { ok: r.ok, status: r.status, j: await r.json().catch(() => null) };
}
// deno-lint-ignore no-explicit-any
type J = any;
let state: J = null;
const load = async () => state ??= (await db.from("ticket_state").select("*").eq("id", 1).single()).data;

const hex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
async function signed(req: Request, body: string) {
  const sig = req.headers.get("x-signature-ed25519") ?? "", ts = req.headers.get("x-signature-timestamp") ?? "";
  const key = (await load())?.public_key;
  if (!key || !/^[0-9a-f]{128}$/i.test(sig) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const k = await crypto.subtle.importKey("raw", hex(key), "Ed25519", false, ["verify"]);
  return crypto.subtle.verify("Ed25519", k, hex(sig), new TextEncoder().encode(ts + body));
}

const slug = (n: string) => n.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/['’.]/g, "").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 80);
const esc = (t: string) => t.replace(/([_*~`|\\<>@#\[\]()])/g, "\\$1");

// Staff = whoever the owner let into the Tickets category (plus admins)
const staffRoles = (cat: J, s: J) => (cat?.permission_overwrites ?? []).filter((o: J) => o.type === 0 && o.id !== s.guild && o.id !== s.bot_role && (BigInt(o.allow) & VIEW)).map((o: J) => o.id as string);
async function isStaff(m: J) {
  if (BigInt(m?.permissions ?? 0) & 8n) return true;
  const s = await load(), cat = await dc("GET", `/channels/${s.category}`);
  return staffRoles(cat.j, s).some((r: string) => m?.roles?.includes(r));
}

// Runs once from us, not from Discord: reads the bot's public key, lets staff talk in tickets, posts the button
async function setup() {
  const s = await load();
  if (s.message_id) return reply({ ok: true, already: true });
  const app = await dc("GET", "/applications/@me"), chans = await dc("GET", `/guilds/${s.guild}/channels`), roles = await dc("GET", `/guilds/${s.guild}/roles`), g = await dc("GET", `/guilds/${s.guild}`);
  const cat = chans.j?.find?.((c: J) => c.type === 4 && /tickets\s*$/i.test(c.name)), botRole = roles.j?.find?.((r: J) => r.tags?.bot_id === app.j?.id);
  if (!app.ok || !cat || !botRole || !g.ok) return reply({ ok: false, app: app.status, category: !!cat, role: !!botRole, guild: g.status }, 500);
  const up = { public_key: app.j.verify_key, category: cat.id, bot_role: botRole.id, owner: g.j.owner_id };
  await db.from("ticket_state").update(up).eq("id", 1);
  Object.assign(s, up);
  const staff = [];
  for (const id of staffRoles(cat, s)) staff.push((await dc("PUT", `/channels/${cat.id}/permissions/${id}`, { type: 0, allow: String(TALK), deny: "0" })).status);
  const r = await dc("POST", `/channels/${s.opener_channel}/messages`, {
    embeds: [{ title: "Need help?", description: "Press the button and enter your full name. You’ll get a private channel where only you and the team can talk.", color: 0x8a4694 }],
    components: row(button("ticket_open", "Open a ticket", 1)),
  });
  if (r.ok) await db.from("ticket_state").update({ message_id: r.j.id }).eq("id", 1);
  state = null;
  return reply({ ok: r.ok, post: r.status, staff });
}

async function open(name: string, about: string, user: J): Promise<string> {
  const s = await load(), base = slug(name);
  if (!base) return "That name didn’t work. Please use letters and try again.";
  const { data: old } = await db.from("tickets").select("*").eq("user_id", user.id).eq("status", "open").maybeSingle();
  if (old) {
    const there = old.channel_id ? await dc("GET", `/channels/${old.channel_id}`) : null;
    if (there?.ok) return `You already have an open ticket: <#${old.channel_id}>`;
    if (!there && Date.now() - Date.parse(old.created_at) < 60000) return "Your ticket is being made. Give it a few seconds.";
    if (there && there.status !== 404) return "Something went wrong. Please try again in a minute.";
    await db.from("tickets").update({ status: "closed", closed_at: new Date().toISOString() }).eq("id", old.id); // staff deleted the channel by hand
  }
  const { data: t, error } = await db.from("tickets").insert({ user_id: user.id, full_name: name }).select().single(); // one open ticket each, enforced by the table
  if (error) return "Your ticket is being made. Give it a few seconds.";
  const fail = async (why: string, ch?: string) => {
    console.error("ticket", why);
    if (ch) await dc("DELETE", `/channels/${ch}`);
    await db.from("tickets").delete().eq("id", t.id);
    return "I couldn’t open your ticket. Please message a mod.";
  };
  const c = await dc("POST", `/guilds/${s.guild}/channels`, { name: base, type: 0, parent_id: s.category });
  if (!c.ok) return fail("create " + c.status + " " + JSON.stringify(c.j));
  // Never leave a ticket others can read: the category's "hide from everyone" must have carried over
  const all = c.j.permission_overwrites?.find((o: J) => o.id === s.guild);
  if (!all || !(BigInt(all.deny) & VIEW)) return fail("not private", c.j.id);
  const p = await dc("PUT", `/channels/${c.j.id}/permissions/${user.id}`, { type: 1, allow: String(TALK), deny: "0" });
  if (!p.ok) return fail("add person " + p.status + " " + JSON.stringify(p.j), c.j.id);
  await db.from("tickets").update({ channel_id: c.j.id }).eq("id", t.id);
  const staff = (c.j.permission_overwrites as J[]).filter((o) => o.type === 0 && o.id !== s.guild && o.id !== s.bot_role && (BigInt(o.allow) & VIEW)).map((o) => o.id as string);
  await dc("POST", `/channels/${c.j.id}/messages`, {
    content: `<@${user.id}> <@${s.owner}> ${staff.map((r) => `<@&${r}>`).join(" ")}`,
    embeds: [{ title: name, description: (about ? esc(about) + "\n\n" : "") + "The team will help you here. Send anything that explains the problem, like screenshots.", color: 0x8a4694 }],
    components: row(button("ticket_close", "Close ticket", 2)),
    allowed_mentions: { users: [...new Set([user.id, s.owner])], roles: staff },
  });
  return `Your ticket is open: <#${c.j.id}>`;
}

async function close(i: J): Promise<string | null> {
  const { data: t } = await db.from("tickets").select("*").eq("channel_id", i.channel_id).maybeSingle();
  if (!t) return "This isn’t a ticket.";
  if (t.status !== "open") return "This ticket is already closed.";
  const r = await dc("DELETE", `/channels/${i.channel_id}/permissions/${t.user_id}`);
  if (!r.ok && r.status !== 404) return "I couldn’t close this. Please try again.";
  await db.from("tickets").update({ status: "closed", closed_at: new Date().toISOString() }).eq("id", t.id);
  await dc("POST", `/channels/${i.channel_id}/messages`, {
    embeds: [{ description: `Closed by <@${i.member.user.id}>. <@${t.user_id}> can’t see this channel anymore.`, color: 0x4a2a6b }],
    components: row(button("ticket_reopen", "Reopen", 2), button("ticket_delete", "Delete channel", 4)), allowed_mentions: { parse: [] },
  });
  await dc("PATCH", `/channels/${i.channel_id}`, { name: ("closed-" + slug(t.full_name)).slice(0, 95) });
  return "Ticket closed.";
}
async function reopen(i: J): Promise<string> {
  const { data: t } = await db.from("tickets").select("*").eq("channel_id", i.channel_id).maybeSingle();
  if (!t || t.status === "open") return "This ticket is already open.";
  const { error } = await db.from("tickets").update({ status: "open", closed_at: null }).eq("id", t.id);
  if (error) return "They already have another ticket open.";
  const r = await dc("PUT", `/channels/${i.channel_id}/permissions/${t.user_id}`, { type: 1, allow: String(TALK), deny: "0" });
  if (!r.ok) { await db.from("tickets").update({ status: "closed", closed_at: new Date().toISOString() }).eq("id", t.id); return "I couldn’t reopen this. They may have left the server."; }
  await dc("POST", `/channels/${i.channel_id}/messages`, { content: `<@${t.user_id}> your ticket was reopened.`, components: row(button("ticket_close", "Close ticket", 2)), allowed_mentions: { users: [t.user_id] } });
  await dc("PATCH", `/channels/${i.channel_id}`, { name: slug(t.full_name) });
  return "Ticket reopened.";
}

// Discord wants an answer within 3 seconds, so slower work says "thinking" first and fills in the answer after
const later = (i: J, work: () => Promise<string | null>) => {
  const run = async () => {
    const content = await work().catch((e) => { console.error(e); return "Something went wrong. Please try again."; });
    await fetch(`${API}/webhooks/${i.application_id}/${i.token}/messages/@original`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: content ?? "Done.", allowed_mentions: { parse: [] } }) });
  };
  // @ts-ignore: provided by Supabase
  EdgeRuntime.waitUntil(run());
  return reply({ type: 5, data: { flags: 64 } });
};

Deno.serve(async (req) => {
  if (req.method !== "POST" || !TOKEN) return reply({ error: "no" }, 405);
  const body = await req.text();
  if (!req.headers.get("x-signature-ed25519") && body.includes('"setup"')) return setup();
  if (!await signed(req, body)) return new Response("bad signature", { status: 401 });
  const i = JSON.parse(body);
  if (i.type === 1) return reply({ type: 1 });
  const s = await load(), id = i.data?.custom_id;
  if (i.guild_id !== s.guild || !i.member) return quiet("This only works in the Scripture server.");
  if (i.type === 5 && id === "ticket_form") {
    const f = Object.fromEntries((i.data.components as J[]).flatMap((r) => r.components ?? [r.component]).map((c) => [c.custom_id, String(c.value ?? "").trim()]));
    return later(i, () => open(f.name.replace(/\s+/g, " ").slice(0, 60), f.about.slice(0, 900), i.member.user));
  }
  if (i.type !== 3) return quiet("I don’t know that one.");
  if (id === "ticket_open") {
    const input = (custom_id: string, label: string, o: J) => ({ type: 1, components: [{ type: 4, custom_id, label, ...o }] });
    return reply({ type: 9, data: { custom_id: "ticket_form", title: "Open a ticket", components: [
      input("name", "Your full name", { style: 1, min_length: 3, max_length: 60, required: true, placeholder: "First and last name" }),
      input("about", "What do you need help with? (optional)", { style: 2, max_length: 900, required: false }),
    ] } });
  }
  if (id === "ticket_close") return later(i, () => close(i));
  if (!await isStaff(i.member)) return quiet("Only the team can do that.");
  if (id === "ticket_reopen") return later(i, () => reopen(i));
  if (id === "ticket_delete") return quiet("Delete this channel and every message in it? This can’t be undone.", row(button("ticket_delete_yes", "Yes, delete it", 4)));
  if (id === "ticket_delete_yes") {
    const { data: t } = await db.from("tickets").select("id,status").eq("channel_id", i.channel_id).maybeSingle();
    if (!t || t.status === "open") return quiet("Close the ticket first.");
    return later(i, async () => { const r = await dc("DELETE", `/channels/${i.channel_id}`); return r.ok ? null : "I couldn’t delete it."; });
  }
  return quiet("I don’t know that one.");
});
