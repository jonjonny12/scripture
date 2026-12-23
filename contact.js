/* The team email, in one place. Change it here and every Contact button follows. */
const TEAM_EMAIL='team@scriptureugc.com';
/* The Discord invite. Paste the discord.gg link here and every Join the Discord button shows up. */
const DISCORD='https://discord.gg/scripture';
if(DISCORD)document.querySelectorAll('[data-discord]').forEach(a=>{a.href=DISCORD;a.target='_blank';a.rel='noopener';a.hidden=false});
{
const st=document.createElement('style');st.textContent=`.cbtn{background:none;border:0;padding:0;font:inherit;color:inherit;cursor:pointer;min-height:44px}.cbtn.u{text-decoration:underline;text-underline-offset:3px;font-weight:600;min-height:0}
dialog.ct{margin:auto;width:min(420px,calc(100vw - 32px));border:0;border-radius:26px;padding:28px;background:#2e274e;color:#ebe6f5;font:17px/1.5 Inter,system-ui,sans-serif;box-shadow:0 40px 90px #0009}dialog.ct::backdrop{background:#120f20c0}dialog.ct[open]{animation:ct .45s cubic-bezier(.16,1,.3,1)}@keyframes ct{from{opacity:0;transform:translateY(26px)}}
.ct h2{font:600 25px/1.15 Unbounded,sans-serif;letter-spacing:-.05em;margin:0 40px 8px 0}.ct p{color:#b3aacd;margin:0}.ct .em{display:block;margin:20px 0;padding:15px 16px;border-radius:14px;background:#1f1a35;color:#ebe6f5;font-weight:600;overflow-wrap:anywhere;user-select:all}
.ct .r{display:flex;gap:10px}.ct .r>*{flex:1;min-height:52px;border:0;border-radius:14px;font:600 16px Inter,sans-serif;display:grid;place-items:center;text-decoration:none;cursor:pointer;background:#453d68;color:#ebe6f5}.ct .r a{background:#c9b6ee;color:#241f3d}
.ct .x{position:absolute;right:16px;top:16px;width:44px;height:44px;border:0;border-radius:50%;background:#1f1a35;color:#ebe6f5;font-size:17px;cursor:pointer}@media(prefers-reduced-motion:reduce){dialog.ct[open]{animation:none}}`;document.head.append(st);
const d=document.createElement('dialog');d.className='ct';d.setAttribute('aria-labelledby','cth');d.innerHTML=`<button class=x aria-label="Close">✕</button><h2 id=cth>Contact the team</h2><p>Questions, campaigns or an invite code: send us an email.</p><span class=em>${TEAM_EMAIL}</span><div class=r><a href="mailto:${TEAM_EMAIL}">Write an email</a><button class=c>Copy address</button></div>`;document.body.append(d);
d.querySelector('.x').onclick=()=>d.close();d.onclick=e=>{if(e.target===d)d.close()};
d.querySelector('.c').onclick=async e=>{const b=e.currentTarget;try{await navigator.clipboard.writeText(TEAM_EMAIL);b.textContent='Copied'}catch{getSelection().selectAllChildren(d.querySelector('.em'));b.textContent='Selected'}setTimeout(()=>b.textContent='Copy address',1800)};
document.querySelectorAll('[data-contact]').forEach(b=>b.onclick=()=>d.showModal());
}
