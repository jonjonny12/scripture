// Keeps one message in the staff #referral-counter channel up to date: app sign-ups by invite code, and
// Discord joins by each creator's own invite link. Runs from pg_cron. The bot token is only in Supabase secrets.
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (dict: string, legacy: string) => {
  try { const d = JSON.parse(Deno.env.get(dict) ?? "{}"); const v = d.default ?? Object.values(d)[0]; if (v) return String(v); } catch (_) { /* fall back */ }
  return Deno.env.get(legacy) ?? "";
};
const db = createClient(Deno.env.get("SUPABASE_URL")!, env("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const TOKEN = (Deno.env.get("DISCORD_BOT_TOKEN") ?? "").trim();
const reply = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

async function dc(method: string, path: string, body?: unknown) {
  const r = await fetch("https://discord.com/api/v10" + path, {
    method,
    headers: { Authorization: "Bot " + TOKEN, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://scriptureugc.com, 1)" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => null);
  return { ok: r.ok, status: r.status, j };
}

Deno.serve(async () => {
  if (!TOKEN) return reply({ error: "no_token" }, 503);
  // One run a minute at most, whoever calls
  const { data: s } = await db.from("referral_state").update({ last_run: new Date().toISOString() })
    .eq("id", 1).or(`last_run.is.null,last_run.lt.${new Date(Date.now() - 55000).toISOString()}`).select().maybeSingle();
  if (!s) return reply({ ok: true, skipped: true });

  const problems: string[] = [];
  const [{ data: people }, { data: codes }, { data: links0 }] = await Promise.all([
    db.from("profiles").select("id,username,hidden,invited_with"),
    db.from("invite_codes").select("code,created_by"),
    db.from("referral_links").select("*"),
  ]);
  if (!people || !codes || !links0) return reply({ error: "db" }, 500);
  const links = links0 as { profile_id: string; code: string; uses: number }[];
  const shown = people.filter((p) => !p.hidden);

  // Everyone gets their own permanent Discord link (a few per run, to stay gentle with Discord)
  for (const p of shown.filter((p) => !links.some((l) => l.profile_id === p.id)).slice(0, 5)) {
    const r = await dc("POST", `/channels/${s.invite_channel}/invites`, { max_age: 0, max_uses: 0, unique: true });
    if (!r.ok) { problems.push("create_" + r.status); break; }
    const row = { profile_id: p.id, code: r.j.code as string, uses: 0 };
    const { error } = await db.from("referral_links").insert(row);
    if (error) { problems.push("save"); break; }
    links.push(row);
  }

  // Read the join counts. A deleted link keeps the last count we saw.
  const inv = await dc("GET", `/channels/${s.invite_channel}/invites`);
  if (inv.ok) {
    for (const l of links) {
      const uses = (inv.j as { code: string; uses: number }[]).find((i) => i.code === l.code)?.uses ?? 0;
      if (uses > l.uses) { l.uses = uses; await db.from("referral_links").update({ uses }).eq("profile_id", l.profile_id); }
    }
  } else problems.push("read_" + inv.status);

  const owner = new Map(codes.map((c) => [c.code, c.created_by]));
  const rows = shown.map((p) => {
    const l = links.find((l) => l.profile_id === p.id);
    return { name: p.username as string, app: shown.filter((x) => x.id !== p.id && x.invited_with && owner.get(x.invited_with) === p.id).length, dis: l?.uses ?? 0, code: l?.code };
  }).sort((a, b) => (b.app + b.dis) - (a.app + a.dis) || a.name.localeCompare(b.name));
  const esc = (t: string) => t.replace(/([_*~`|\\])/g, "\\$1");
  const line = (r: typeof rows[0], i: number) => `**#${i + 1} ${esc(r.name)}** · ${r.app} app · ${r.dis} Discord${r.code ? ` · [link](https://discord.gg/${r.code})` : ""}`;
  const active = rows.filter((r) => r.app + r.dis > 0), rest = rows.filter((r) => r.app + r.dis === 0);
  const fit = (list: string[], max: number) => { let o = ""; for (const x of list) { if (o.length + x.length + 1 > max) { o += "…"; break; } o += x + "\n"; } return o; };
  const sum = (k: "app" | "dis") => rows.reduce((n, r) => n + r[k], 0);
  const desc = (fit(active.map(line), 2400) || "No referrals yet.\n")
    + `\n**Total: ${sum("app")} app · ${sum("dis")} Discord**\n`
    + (rest.length ? `\n**No referrals yet**\n` + fit(rest.map((r) => `${esc(r.name)}${r.code ? ` · [link](https://discord.gg/${r.code})` : ""}`), 1300) : "")
    + (inv.ok ? "" : "\n*Discord joins can't be read right now, so those numbers may be old.*");

  const hash = desc;
  if (hash !== s.last_text || !s.message_id) {
    const body = { embeds: [{ title: "Referrals", description: desc, color: 0x8a4694, footer: { text: "Updates by itself. Last change" }, timestamp: new Date().toISOString() }], allowed_mentions: { parse: [] } };
    let r = s.message_id ? await dc("PATCH", `/channels/${s.counter_channel}/messages/${s.message_id}`, body) : null;
    if (!r || r.status === 404) r = await dc("POST", `/channels/${s.counter_channel}/messages`, body);
    if (r.ok) await db.from("referral_state").update({ message_id: r.j.id, last_text: hash }).eq("id", 1);
    else problems.push("post_" + r.status);
  }
  return reply({ ok: !problems.length, problems });
});
