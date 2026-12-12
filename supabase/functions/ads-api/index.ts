// Ads Advisor API — replaces server.py.
// Reads clients/accounts from Postgres, pulls Windsor.ai data (refreshed hourly by pg_cron into windsor_cache),
// and returns the same shapes the dashboard renders.
//
// POST { action: "clients" | "client" | "triage", client?: string, period?: "7d"|"14d"|"30d"|"mtd", refresh?: boolean }
// POST { action: "sync", platform, account_id } + header x-sync-token  (pg_cron only)
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2.49.4";

const TZ = "Asia/Riyadh";
const PERIODS = new Set(["mtd", "7d", "14d", "30d"]);

type Plat = "meta" | "tiktok" | "snap" | "google";
const PLAT_NAME: Record<Plat, string> = { meta: "Meta", tiktok: "TikTok", snap: "Snapchat", google: "Google Ads" };

// Windsor connector + field names, verified against live responses.
const SPEC: Record<Exclude<Plat, "google">, { connector: string; fields: string[]; camp: string; purch: string; value: string; clicks: string; cur: string }> = {
  meta: {
    connector: "facebook",
    fields: ["date", "account_id", "account_currency", "campaign", "campaign_id", "spend", "actions_purchase", "action_values_purchase", "impressions", "link_clicks"],
    camp: "campaign", purch: "actions_purchase", value: "action_values_purchase", clicks: "link_clicks", cur: "account_currency",
  },
  tiktok: {
    connector: "tiktok",
    // total_complete_payment_rate is TikTok's (oddly named) total purchase VALUE: value / spend == complete_payment_roas.
    fields: ["date", "account_id", "currency", "campaign_name", "campaign_id", "spend", "complete_payment", "total_complete_payment_rate", "impressions", "clicks"],
    camp: "campaign_name", purch: "complete_payment", value: "total_complete_payment_rate", clicks: "clicks", cur: "currency",
  },
  snap: {
    connector: "snapchat",
    fields: ["date", "account_id", "currency", "campaign", "campaign_id", "spend", "conversion_purchases", "conversion_purchases_value", "impressions", "swipes"],
    camp: "campaign", purch: "conversion_purchases", value: "conversion_purchases_value", clicks: "swipes", cur: "currency",
  },
};

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-sync-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });

const num = (v: unknown) => { const n = Number(v ?? 0); return Number.isFinite(n) ? n : 0; };
// Everything is reported in SAR. Some ad accounts bill in USD/AED; both are pegged to SAR, so fixed rates are exact.
const BASE_CURRENCY = "SAR";
const TO_SAR: Record<string, number> = { SAR: 1, USD: 3.75, AED: 3.75 / 3.6725 };
const fx = (cur: unknown) => TO_SAR[String(cur || BASE_CURRENCY).toUpperCase()] ?? 1;
const fmt0 = (n: number) => Math.round(n).toLocaleString("en-US");
const pct = (a: number, b: number) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : "0%");

function todayRiyadh(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function addDays(iso: string, d: number): string {
  const t = new Date(iso + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + d); return t.toISOString().slice(0, 10);
}
function periodDays(period: string): number {
  if (period === "mtd") return Math.max(1, Number(todayRiyadh().slice(8, 10)));
  return { "7d": 7, "14d": 14, "30d": 30 }[period] ?? 7;
}

// ---------- Windsor fetch with Postgres cache ----------
// One pull per account: daily campaign rows for the last 45 days. Every period (7d/14d/30d/MTD)
// and the 7d-vs-prev-7d scaling check are computed from it, so each account costs one Windsor call.
class WindsorError extends Error {}
const DAYS_BACK = 45;
const cacheKeyFor = (plat: Exclude<Plat, "google">, accountId: string) => `${SPEC[plat].connector}|${accountId}|d${DAYS_BACK}|v3`;

async function pullWindsor(admin: SupabaseClient, plat: Exclude<Plat, "google">, accountId: string) {
  const spec = SPEC[plat];
  const key = Deno.env.get("WINDSOR_API_KEY");
  if (!key) throw new WindsorError("WINDSOR_API_KEY is not set in Supabase Edge Function secrets");
  const today = todayRiyadh();
  const params = new URLSearchParams({
    api_key: key, select_accounts: accountId, fields: spec.fields.join(","),
    date_from: addDays(today, -DAYS_BACK), date_to: today,
  });
  const res = await fetch(`https://connectors.windsor.ai/${spec.connector}?${params}`, { signal: AbortSignal.timeout(120000) });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* handled below */ }
  const rows = Array.isArray(body) ? body : body?.data;
  if (!res.ok || !Array.isArray(rows)) {
    const msg = (body && (body.error || body.message)) || text.slice(0, 200) || `HTTP ${res.status}`;
    throw new WindsorError(`${PLAT_NAME[plat]} ${accountId}: ${String(msg).slice(0, 200)}`);
  }
  const fetched_at = new Date().toISOString();
  const { error } = await admin.from("windsor_cache").upsert({ cache_key: cacheKeyFor(plat, accountId), rows, fetched_at });
  if (error) throw error;
  return { rows: rows as Record<string, unknown>[], fetchedAt: fetched_at };
}

async function getRows(admin: SupabaseClient, plat: Exclude<Plat, "google">, accountId: string, force: boolean) {
  if (!force) {
    const { data } = await admin.from("windsor_cache").select("rows, fetched_at").eq("cache_key", cacheKeyFor(plat, accountId)).maybeSingle();
    if (data) return { rows: data.rows as Record<string, unknown>[], fetchedAt: data.fetched_at as string };
  }
  return await pullWindsor(admin, plat, accountId);
}

function periodRange(period: string): [string, string] {
  const today = todayRiyadh();
  if (period === "mtd") return [today.slice(0, 8) + "01", today];
  const n = { "7d": 7, "14d": 14, "30d": 30 }[period] ?? 7;
  return [addDays(today, -n), addDays(today, -1)]; // full days, excluding today
}
const inRange = (r: Record<string, unknown>, [a, b]: [string, string]) => { const d = String(r.date ?? ""); return d >= a && d <= b; };

// ---------- aggregation ----------
type Camp = { id: string; name: string; accountId: string; spend: number; sales: number; purchases: number; impressions: number; clicks: number };

function aggregate(plat: Exclude<Plat, "google">, rows: Record<string, unknown>[], accountId: string) {
  const s = SPEC[plat];
  const camps = new Map<string, Camp>();
  const daily = new Map<string, { date: string; spend: number; sales: number }>();
  let currency = "";
  for (const r of rows) {
    const k = fx(r[s.cur]);
    const sp = num(r.spend) * k, sl = num(r[s.value]) * k, pr = num(r[s.purch]);
    if (r[s.cur]) currency = String(r[s.cur]).toUpperCase();
    const dt = String(r.date ?? "");
    if (dt) { const d = daily.get(dt) ?? { date: dt, spend: 0, sales: 0 }; d.spend += sp; d.sales += sl; daily.set(dt, d); }
    const cid = String(r.campaign_id ?? r[s.camp] ?? "unknown");
    const c = camps.get(cid) ?? { id: cid, name: String(r[s.camp] ?? cid), accountId, spend: 0, sales: 0, purchases: 0, impressions: 0, clicks: 0 };
    c.spend += sp; c.sales += sl; c.purchases += pr; c.impressions += num(r.impressions); c.clicks += num(r[s.clicks]);
    camps.set(cid, c);
  }
  return { camps, daily, currency };
}

// Last 7 full days vs the 7 days before, per campaign.
function scalingByCampaign(plat: Exclude<Plat, "google">, rows: Record<string, unknown>[]) {
  const s = SPEC[plat];
  const today = todayRiyadh();
  const now: [string, string] = [addDays(today, -7), addDays(today, -1)];
  const prev: [string, string] = [addDays(today, -14), addDays(today, -8)];
  const out = new Map<string, { prevSpend: number; nowSpend: number; prevSales: number; nowSales: number }>();
  for (const r of rows) {
    const isNow = inRange(r, now), isPrev = inRange(r, prev);
    if (!isNow && !isPrev) continue;
    const cid = String(r.campaign_id ?? r[s.camp] ?? "unknown");
    const e = out.get(cid) ?? { prevSpend: 0, nowSpend: 0, prevSales: 0, nowSales: 0 };
    const k = fx(r[s.cur]);
    if (isNow) { e.nowSpend += num(r.spend) * k; e.nowSales += num(r[s.value]) * k; }
    else { e.prevSpend += num(r.spend) * k; e.prevSales += num(r[s.value]) * k; }
    out.set(cid, e);
  }
  return out;
}

function scalingVerdict(dSpend: number, dSales: number, tRoas: number) {
  const mroas = dSpend !== 0 ? dSales / dSpend : null;
  if (Math.abs(dSpend) < 1) return { mroas, verdict: "— FLAT SPEND", tone: "warning" };
  if (dSpend > 0) return mroas !== null && mroas >= tRoas ? { mroas, verdict: "✓ SCALE WORKING", tone: "success" } : { mroas, verdict: "✕ NOT PAYING", tone: "error" };
  // spend was cut: a good cut loses less than target-ROAS worth of sales per unit of spend removed
  return mroas !== null && mroas < tRoas ? { mroas, verdict: "✓ GOOD CUT", tone: "success" } : { mroas, verdict: "⚠ CUT HURT SALES", tone: "warning" };
}

function deepLink(plat: Plat, accountId: string, entityId = "") {
  if (plat === "meta") return `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${accountId}${entityId ? `&selected_campaign_ids=${entityId}` : ""}`;
  if (plat === "tiktok") return `https://ads.tiktok.com/i18n/perf/campaign?aadvid=${accountId}`;
  if (plat === "snap") return `https://ads.snapchat.com/${accountId}/manage`;
  return `https://ads.google.com/aw/campaigns?ocid=${accountId}`;
}

type ClientRow = { key: string; name: string; target_sales: number; target_roas: number; ad_accounts: { platform: Plat; account_id: string }[] };

async function buildPlatform(admin: SupabaseClient, client: ClientRow, plat: Exclude<Plat, "google">, accountIds: string[], period: string, force: boolean) {
  const tRoas = Number(client.target_roas);
  const range = periodRange(period);
  const days = periodDays(period);
  const today = todayRiyadh();
  const name = PLAT_NAME[plat];

  const camps = new Map<string, Camp>();
  const daily = new Map<string, { date: string; spend: number; sales: number }>();
  const scaling = new Map<string, { prevSpend: number; nowSpend: number; prevSales: number; nowSales: number }>();
  let sourceCurrency = "";
  let oldest = "";
  const pulled = await Promise.all(accountIds.map((acct) => getRows(admin, plat, acct, force)));
  for (let i = 0; i < accountIds.length; i++) {
    const acct = accountIds[i];
    const { rows: all, fetchedAt } = pulled[i];
    if (!oldest || fetchedAt < oldest) oldest = fetchedAt;
    const a = aggregate(plat, all.filter((r) => inRange(r, range)), acct);
    a.camps.forEach((v, k) => camps.set(`${acct}:${k}`, v));
    a.daily.forEach((v, k) => { const d = daily.get(k) ?? { date: k, spend: 0, sales: 0 }; d.spend += v.spend; d.sales += v.sales; daily.set(k, d); });
    scalingByCampaign(plat, all).forEach((v, k) => scaling.set(`${acct}:${k}`, v));
    if (a.currency) sourceCurrency = a.currency;
  }
  const currency = BASE_CURRENCY;

  let spend = 0, sales = 0, purchases = 0, impressions = 0, clicks = 0;
  camps.forEach((c) => { spend += c.spend; sales += c.sales; purchases += c.purchases; impressions += c.impressions; clicks += c.clicks; });
  const roas = spend > 0 ? sales / spend : 0;
  const tone = spend <= 0 ? "warning" : roas >= tRoas ? "success" : roas >= tRoas * 0.85 ? "warning" : "error";
  const status = spend <= 0 ? "No Spend" : tone === "success" ? "Scale +15%" : tone === "warning" ? "Cut Weakest -20%" : "Needs Fix";

  const campaigns = [...camps.entries()]
    .filter(([, c]) => c.spend > 0)
    .sort((a, b) => b[1].spend - a[1].spend)
    .map(([key, c]) => {
      const cRoas = c.sales / c.spend;
      const spShare = pct(c.spend, spend), slShare = pct(c.sales, sales);
      let action: string, cTone: string, cat: string, badge: string;
      if (cRoas >= tRoas * 1.1) [action, cTone, cat, badge] = ["Scale +15%", "success", "scale", "↑ SCALE +15%"];
      else if (cRoas < tRoas * 0.85) [action, cTone, cat, badge] = ["Cut -20%", "error", "cut", "↓ CUT BUDGET -20%"];
      else [action, cTone, cat, badge] = ["Keep / Monitor", "warning", "monitor", "👁 MONITOR"];
      const perDay = c.spend / days;
      const sc = scaling.get(key) ?? { prevSpend: 0, nowSpend: 0, prevSales: 0, nowSales: 0 };
      const dSpend = sc.nowSpend - sc.prevSpend, dSales = sc.nowSales - sc.prevSales;
      const v = scalingVerdict(dSpend, dSales, tRoas);
      const actionText = cat === "scale"
        ? `Increase daily budget by 15% (~${fmt0(perDay)} → ~${fmt0(perDay * 1.15)} ${currency}/day).`
        : cat === "cut"
          ? `Lower daily budget by 20% (~${fmt0(perDay)} → ~${fmt0(perDay * 0.8)} ${currency}/day).`
          : `Hold current budget (~${fmt0(perDay)} ${currency}/day) and re-check in 48h.`;
      const newPerDay = cat === "scale" ? perDay * 1.15 : cat === "cut" ? perDay * 0.8 : perDay;
      const srcNote = sourceCurrency && sourceCurrency !== BASE_CURRENCY
        ? ` (ad account bills in ${sourceCurrency}: ~${fmt0(newPerDay / fx(sourceCurrency))} ${sourceCurrency}/day)` : "";
      return {
        id: c.id, name: c.name, platform: name, platId: plat, accountId: c.accountId,
        spend: Math.round(c.spend * 100) / 100, sales: Math.round(c.sales * 100) / 100, purchases: Math.round(c.purchases),
        spendShare: spShare, salesShare: slShare, roas: Math.round(cRoas * 100) / 100,
        cpa: c.purchases > 0 ? (c.spend / c.purchases).toFixed(1) : "—", action,
        scaling: {
          prev: Math.round(sc.prevSpend), now: Math.round(sc.nowSpend), extraSales: Math.round(dSales),
          mroas: v.mroas === null ? "—" : v.mroas.toFixed(2), verdict: v.verdict, tone: v.tone,
        },
        drilldown: [{
          // one recommendation per campaign per day, so yesterday's "Done" doesn't hide today's advice
          id: `${client.key}|${plat}|${c.id}|${today}`,
          level: "Campaign", category: cat, tone: cTone, badge, entity: c.name,
          spendShare: spShare, salesShare: slShare,
          urlLabel: `Open Campaign in ${name} (Acct ${c.accountId}) ↗`, url: deepLink(plat, c.accountId, c.id),
          stats: [
            `Spend: ${fmt0(c.spend)} ${currency}`, `Sales: ${fmt0(c.sales)} ${currency}`,
            `ROAS: ${cRoas.toFixed(2)}x vs ${tRoas.toFixed(2)}x`, `Purchases: ${Math.round(c.purchases)}`,
          ],
          happened: `Delivered ${cRoas.toFixed(2)}x ROAS on ${fmt0(c.spend)} ${currency} spend over ${days} day${days > 1 ? "s" : ""} (${spShare} of ${name} spend, ${slShare} of sales).`,
          action: actionText + srcNote,
          note: `Last 7d vs prev 7d: spend ${fmt0(sc.prevSpend)} → ${fmt0(sc.nowSpend)} ${currency}, sales ${dSales >= 0 ? "+" : ""}${fmt0(dSales)} ${currency}.`,
          state: "open",
        }],
      };
    });

  return {
    platform: {
      id: plat, name, currency, spend: Math.round(spend * 100) / 100, sales: Math.round(sales * 100) / 100,
      roas: Math.round(roas * 100) / 100, purchases: Math.round(purchases), cpa: purchases > 0 ? (spend / purchases).toFixed(1) : "—",
      impressions: Math.round(impressions), clicks: Math.round(clicks),
      ctr: impressions > 0 ? ((clicks / impressions) * 100).toFixed(2) + "%" : "—",
      cvr: clicks > 0 ? ((purchases / clicks) * 100).toFixed(2) + "%" : "—",
      cpm: impressions > 0 ? ((spend / impressions) * 1000).toFixed(1) : "—",
      status, tone, urlBase: deepLink(plat, accountIds[0]), accounts: accountIds, fetchedAt: oldest,
      sourceCurrency: sourceCurrency || BASE_CURRENCY,
    },
    campaigns,
    daily,
  };
}

async function buildClient(admin: SupabaseClient, client: ClientRow, period: string, force: boolean) {
  const tSales = Number(client.target_sales), tRoas = Number(client.target_roas);
  const platforms: any[] = [];
  const campaignsByPlat: Record<string, unknown[]> = {};
  const daily = new Map<string, { date: string; spend: number; sales: number }>();
  const errors: string[] = [];
  let spend = 0, sales = 0, purchases = 0;
  const currency = BASE_CURRENCY;

  const plats = ["meta", "tiktok", "snap", "google"] as Plat[];
  const idsFor = (plat: Plat) => client.ad_accounts.filter((a) => a.platform === plat).map((a) => a.account_id);
  // Platforms load in parallel; each account is one cached 45-day pull.
  const results = await Promise.allSettled(plats.map((plat) => {
    const ids = idsFor(plat);
    if (!ids.length || plat === "google") return Promise.resolve(null);
    return buildPlatform(admin, client, plat as Exclude<Plat, "google">, ids, period, force);
  }));
  let fetchedAt = "";
  plats.forEach((plat, i) => {
    const ids = idsFor(plat);
    const base = { id: plat, name: PLAT_NAME[plat], currency, spend: 0, sales: 0, roas: 0, purchases: 0, cpa: "—", urlBase: "#", accounts: ids };
    const r = results[i];
    if (!ids.length) { platforms.push({ ...base, status: "Not Connected", tone: "warning", connected: false }); campaignsByPlat[plat] = []; return; }
    if (plat === "google") { platforms.push({ ...base, status: "Not Supported Yet", tone: "warning", connected: false }); campaignsByPlat[plat] = []; return; }
    if (r.status === "rejected" || !r.value) {
      const e = r.status === "rejected" ? r.reason : "unknown error";
      errors.push(e instanceof Error ? e.message : String(e));
      platforms.push({ ...base, status: "Windsor Error", tone: "error", connected: true, error: true });
      campaignsByPlat[plat] = [];
      return;
    }
    const p = r.value;
    platforms.push({ ...p.platform, connected: true });
    campaignsByPlat[plat] = p.campaigns;
    spend += p.platform.spend; sales += p.platform.sales; purchases += p.platform.purchases;
    if (!fetchedAt || p.platform.fetchedAt < fetchedAt) fetchedAt = p.platform.fetchedAt;
    p.daily.forEach((v, k) => { const d = daily.get(k) ?? { date: k, spend: 0, sales: 0 }; d.spend += v.spend; d.sales += v.sales; daily.set(k, d); });
  });

  const roas = spend > 0 ? sales / spend : 0;
  const pacePct = tSales > 0 ? Math.min(100, Math.round((sales / tSales) * 100)) : 0;
  const alerts = platforms.filter((p) => p.connected && p.spend > 0).map((p) => {
    const below = p.roas < tRoas;
    return {
      tone: below ? "error" : "success",
      badge: below ? "↓ BELOW TARGET ROAS" : "↑ ABOVE TARGET",
      target: { platform: p.name, entity: client.name, urgency: below ? "Act Now" : "Opportunity", urlLabel: `Open ${p.name} ↗`, url: p.urlBase },
      stats: [`Spend: ${fmt0(p.spend)} ${p.currency}`, `ROAS: ${p.roas.toFixed(2)}x vs ${tRoas.toFixed(2)}x`],
      happened: below ? `${p.name} delivered ${p.roas.toFixed(2)}x ROAS against the ${tRoas.toFixed(2)}x target.` : `${p.name} is beating the ${tRoas.toFixed(2)}x target at ${p.roas.toFixed(2)}x.`,
      action: below ? `Review the weakest ${p.name} campaigns and lower their budget by 20%.` : `Scale the top ${p.name} campaigns by +15%.`,
      note: "Live from Windsor.ai.",
    };
  });

  return {
    key: client.key, name: client.name, currency, live: true, period,
    targetSales: tSales, targetRoas: tRoas,
    kpis: {
      spend: fmt0(spend), sales: fmt0(sales), roas: `${roas.toFixed(2)}x`, purchases: fmt0(purchases),
      cpa: purchases > 0 ? (spend / purchases).toFixed(1) : "—", pace: `${pacePct}%`,
      raw: { spend, sales, roas, purchases },
    },
    deltas: {
      spend: `${periodDays(period)} days`, sales: `${pacePct}% of monthly target`,
      roas: `${roas >= tRoas ? "+" : ""}${(roas - tRoas).toFixed(2)}x vs target`,
      purchases: "Live", cpa: "Live", pace: pacePct >= 75 ? "On Track" : "Needs Push",
    },
    platforms, campaignsByPlat, alerts,
    daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
    errors,
    fetchedAt: fetchedAt || new Date().toISOString(),
  };
}

async function pool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx]); }
  }));
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};

    // Hourly refresh from pg_cron: one call per account, authenticated by a token kept in sync_config.
    if (body.action === "sync") {
      const { data: cfg } = await admin.from("sync_config").select("token").eq("id", 1).single();
      if (!cfg || req.headers.get("x-sync-token") !== cfg.token) return json({ error: "Forbidden" }, 403);
      const plat = String(body.platform) as Exclude<Plat, "google">;
      if (!SPEC[plat]) return json({ error: "bad platform" }, 400);
      const t0 = Date.now();
      try {
        const r = await pullWindsor(admin, plat, String(body.account_id));
        return json({ ok: true, rows: r.rows.length, ms: Date.now() - t0 });
      } catch (e) {
        console.error("sync failed", plat, body.account_id, e);
        return json({ ok: false, error: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 }, 502);
      }
    }

    // Who is calling, and are they on the team?
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: u } = await admin.auth.getUser(token);
    const email = u?.user?.email?.toLowerCase();
    if (!email) return json({ error: "Not signed in" }, 401);
    const { data: member } = await admin.from("team_members").select("role").eq("email", email).maybeSingle();
    if (!member) return json({ error: "This email is not on the Ads Advisor team list" }, 403);

    const action = String(body.action ?? "clients");
    const period = PERIODS.has(body.period) ? String(body.period) : "7d";
    const force = Boolean(body.refresh);

    const { data: clients, error } = await admin.from("clients")
      .select("key, name, target_sales, target_roas, sort_order, ad_accounts(platform, account_id)")
      .eq("active", true).order("sort_order").order("name");
    if (error) throw error;
    const list = (clients ?? []) as unknown as ClientRow[];

    if (action === "clients") {
      return json({
        role: member.role,
        clients: list.map((c) => ({ key: c.key, name: c.name, targetSales: Number(c.target_sales), targetRoas: Number(c.target_roas), platforms: [...new Set(c.ad_accounts.map((a) => a.platform))] })),
      });
    }

    if (action === "client") {
      const c = list.find((x) => x.key === body.client) ?? list[0];
      if (!c) return json({ error: "No clients configured" }, 404);
      return json(await buildClient(admin, c, period, force));
    }

    if (action === "triage") {
      const withAccounts = list.filter((c) => c.ad_accounts.length);
      // Triage reads the hourly cache; it never forces Windsor for every client at once.
      const built = await pool(withAccounts, 8, (c) => buildClient(admin, c, period, false));
      const items: unknown[] = [];
      const errors: string[] = [];
      const rank: Record<string, number> = { cut: 0, scale: 1, monitor: 2 };
      for (const cd of built) {
        errors.push(...cd.errors.map((e) => `${cd.name}: ${e}`));
        for (const p of cd.platforms) {
          for (const cmp of (cd.campaignsByPlat[p.id] as any[]).slice(0, 3)) {
            for (const r of cmp.drilldown) items.push({ ...r, clientKey: cd.key, clientName: cd.name, platId: p.id, platName: p.name, campName: cmp.name, spend: cmp.spend });
          }
        }
      }
      items.sort((a: any, b: any) => (rank[a.category] ?? 9) - (rank[b.category] ?? 9) || b.spend - a.spend);
      return json({ items, errors, period });
    }

    return json({ error: `Unknown action: ${action}` }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
