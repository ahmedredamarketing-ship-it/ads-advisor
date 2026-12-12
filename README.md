# Ads Advisor v2

A media-buying advisory dashboard with live **Windsor.ai** data (Meta, TikTok, Snapchat). It runs on **Supabase**:
the database, login, an API (Edge Function) and an hourly data sync.

## How it works
- `index.html`: the whole app (static). Users sign in with email and password; only emails in `team_members` see data.
- `supabase/functions/ads-api`: the API.
  - `clients`: the client list.
  - `client`: a client's report (7d / 14d / 30d / MTD).
  - `triage`: the priority list across all clients.
  - `sync`: called by cron only.
- `pg_cron` runs at minute 7 of every hour and pulls 45 days of daily campaign data for each account into `windsor_cache`.
  All money is converted to SAR (USD and AED accounts are converted automatically).
- The Windsor key lives only in the Supabase secret `WINDSOR_API_KEY`. It is never in the code.

## Roles
| role | can do |
|---|---|
| buyer | view everything and mark recommendations done or rejected |
| leader | everything above, plus edit client targets |
| admin | everything above, plus add or remove team members, clients and ad accounts |

## Adding a team member
From the **Targets & Team** tab (admin), or with SQL:
```sql
insert into team_members (email, role) values ('name@example.com', 'buyer');
```
Then that person opens the site and uses **Create account** with the same email.

## Adding a client or ad account
```sql
insert into clients (key, name, target_sales, target_roas) values ('new_client', 'New Client', 20000, 3);
insert into ad_accounts (client_key, platform, account_id) values ('new_client', 'meta', '1234567890');
```
`platform` is one of meta / tiktok / snap. The account must be connected in Windsor first. It appears after the next hourly sync.

## Deploying
- Database: `supabase/migrations` (already applied on project `cqpuclvxxdopwusqsbti`).
- API: `supabase functions deploy ads-api --no-verify-jwt`
- Front end: host `index.html` on any static host (Netlify / Vercel / GitHub Pages). Then add the site URL in
  Supabase → Authentication → URL Configuration (Site URL and Redirect URLs).
