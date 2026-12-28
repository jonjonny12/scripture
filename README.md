# Scripture

Installable web app: scripts (Kalshi / FOMO / Political) with photo and video attachments, a PnL calendar for fees and CPA, and a Creators tab with a leaderboard.

## Setup
1. Supabase → SQL Editor → New query → paste all of `setup.sql` → Run. Then do the same with `supabase/migrations/20261228_usage_limits.sql`.
2. Supabase → Authentication → Sign In / Providers → Email → turn OFF "Confirm email" → Save.
3. Put this folder in a GitHub repo, then on Vercel: Add New → Project → import the repo → Deploy.
4. Open your Vercel link and create your account first. The first account becomes the admin.

Settings are in `config.js`.
