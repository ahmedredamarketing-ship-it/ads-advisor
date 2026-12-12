#!/usr/bin/env python3
"""
Ads Advisor v2 — Local Backend Proxy & Cache for Windsor.ai
Serves index.html and exposes /api/client and /api/triage with 1-hour caching.
"""
import concurrent.futures
import json
import os
import subprocess
import time
import urllib.parse
from http.server import HTTPServer, SimpleHTTPRequestHandler

DIR = os.path.dirname(os.path.abspath(__file__))
ENV_PATH = os.path.join(DIR, ".env")

def load_api_key():
    if os.path.exists(ENV_PATH):
        for line in open(ENV_PATH):
            line = line.strip()
            if line.startswith("WINDSOR_API_KEY="):
                return line.split("=", 1)[1].strip()
    return os.environ.get("WINDSOR_API_KEY", "")

API_KEY = load_api_key()
CACHE = {}
CACHE_TTL = 3600  # 1 hour

CLIENTS = {
    "reem": {"name": "ريم", "targetSales": 40000, "targetRoas": 3.20, "accounts": {"meta": "1820287615340567", "tiktok": "7314351282767085570", "snap": "2dfd7525-7642-4fc8-9b40-aefb91c1ecdb"}},
    "deem": {"name": "ديم", "targetSales": 50000, "targetRoas": 3.00, "accounts": {"meta": "492822316768752", "snap": "93fd4a26-bce6-48f2-9e73-532add5eda2f"}},
    "jazwers": {"name": "جازويرس", "targetSales": 35000, "targetRoas": 3.10, "accounts": {"meta": "1293964648935666", "snap": "42fa3230-bb0a-4a20-8137-e9a2612c3c30"}},
    "awj_line": {"name": "Awj Line", "targetSales": 45000, "targetRoas": 3.00, "accounts": {"meta": "2745277889188241", "tiktok": "7519186368547897351"}},
    "lum_wear": {"name": "Lum Wear", "targetSales": 30000, "targetRoas": 3.00, "accounts": {"meta": "2680670175698529", "tiktok": "7715744132592975873", "snap": "e8156f5c-1d1f-4940-8d10-4ddf27461e80"}},
    "unix": {"name": "Unix", "targetSales": 30000, "targetRoas": 3.00, "accounts": {"meta": "4118577825027300", "snap": "ad77778a-3a7d-429e-b570-6f70b8ca883c"}},
    "lines_clinic": {"name": "Lines Clinic", "targetSales": 30000, "targetRoas": 3.00, "accounts": {"tiktok": "7595220130818916360", "snap": "ec82b1bd-67f6-4774-8dbd-5dc45ab0ea47"}},
    "designed_noura": {"name": "Designed by Noura", "targetSales": 25000, "targetRoas": 3.00, "accounts": {"meta": "910590621694836", "tiktok": "7556606729451110417", "snap": "8d861fd5-214a-4c94-be35-d7635b5802ea"}},
    "double_r": {"name": "Double R", "targetSales": 20000, "targetRoas": 3.00, "accounts": {"meta": "1244986920851227", "snap": "401cd35b-643c-4565-801c-70392fed9fc1"}},
    "marbah": {"name": "Marbah", "targetSales": 35000, "targetRoas": 3.00, "accounts": {"meta": "2173211650279733"}},
    "bright_ad": {"name": "Bright Ad", "targetSales": 35000, "targetRoas": 3.00, "accounts": {"meta": "285571853332620"}},
    "chic_abaya": {"name": "Chic Abaya", "targetSales": 30000, "targetRoas": 3.00, "accounts": {"meta": "596497219569400"}},
    "select_2026": {"name": "Select 2026", "targetSales": 25000, "targetRoas": 3.00, "accounts": {"meta": "1681053783303884"}},
    "akn_line": {"name": "Akn Line", "targetSales": 20000, "targetRoas": 3.00, "accounts": {"meta": "1419212806720130"}},
    "areeb_abaya": {"name": "Areeb Abaya", "targetSales": 20000, "targetRoas": 3.00, "accounts": {"meta": "914886774703161"}},
    "hanay": {"name": "Hanay", "targetSales": 15000, "targetRoas": 3.00, "accounts": {"meta": "1606274829991363"}},
    "majesty": {"name": "Majesty", "targetSales": 15000, "targetRoas": 3.00, "accounts": {"meta": "1589832882776713"}},
    "amnah_alharbi": {"name": "Amnah Alharbi", "targetSales": 15000, "targetRoas": 3.00, "accounts": {"meta": "1800008304635444"}},
    "ode_to": {"name": "Ode TO", "targetSales": 15000, "targetRoas": 3.00, "accounts": {"meta": "2554691658303117"}},
    "smt": {"name": "Smt", "targetSales": 15000, "targetRoas": 3.00, "accounts": {"meta": "1162715586163288"}},
    "designasail": {"name": "Designasail", "targetSales": 20000, "targetRoas": 3.00, "accounts": {"tiktok": "7630128029708353553"}},
    "dorya": {"name": "Dorya", "targetSales": 15000, "targetRoas": 3.00, "accounts": {"tiktok": "7713519793520967701"}},
    "daily_chic": {"name": "Daily Chic", "targetSales": 15000, "targetRoas": 3.00, "accounts": {"snap": "20d9d27b-641c-42f2-a213-4a0c5fe42949"}},
    "alif_line": {"name": "Alif Line", "targetSales": 15000, "targetRoas": 3.00, "accounts": {"snap": "3dc687ff-6a10-426f-9b52-3fe4a8e97cd9"}},
    "libas": {"name": "Libas", "targetSales": 15000, "targetRoas": 3.00, "accounts": {"snap": "fa230537-216b-496d-a367-2f0fe6bbdbc0"}},
}

PERIOD_PRESET = {
    "mtd": "this_month",
    "7d": "last_7d",
    "14d": "last_14d",
    "30d": "last_30d",
}

def fetch_windsor(connector, account_id, date_preset, fields, force=False):
    cache_key = (connector, account_id, date_preset, tuple(fields))
    now = time.time()
    if not force and cache_key in CACHE and (now - CACHE[cache_key]["ts"]) < CACHE_TTL:
        return CACHE[cache_key]["rows"]

    params = urllib.parse.urlencode({
        "date_preset": date_preset,
        "accounts": account_id,
        "fields": ",".join(fields),
        "api_key": API_KEY,
    })
    url = f"https://connectors.windsor.ai/{connector}?{params}"
    res = subprocess.run(["curl", "-s", "--max-time", "25", url], capture_output=True, text=True)
    if res.returncode != 0 or not res.stdout.strip():
        return []
    try:
        data = json.loads(res.stdout)
    except Exception:
        return []
    rows = data.get("data", data) if isinstance(data, dict) else data
    if not isinstance(rows, list):
        return []
    CACHE[cache_key] = {"ts": now, "rows": rows}
    return rows

def num(v):
    try:
        return float(v or 0)
    except Exception:
        return 0.0

def build_deep_link(plat_id, account_id, level, entity_id=""):
    if plat_id == "meta":
        path = "campaigns" if level == "Campaign" else ("adsets" if level == "Ad Set" else "ads")
        param = "selected_campaign_ids" if level == "Campaign" else ("selected_adset_ids" if level == "Ad Set" else "selected_ad_ids")
        return f"https://adsmanager.facebook.com/adsmanager/manage/{path}?act={account_id}&{param}={entity_id}"
    if plat_id == "tiktok":
        return f"https://ads.tiktok.com/i18n/perf?aadvid={account_id}"
    if plat_id == "snap":
        return f"https://ads.snapchat.com/manage/{account_id}"
    return f"https://ads.google.com/aw/campaigns?ocid={account_id}"

def get_platform_data(client_key, plat_id, account_id, preset, t_roas, force=False):
    if plat_id == "meta":
        fields = [
            "date", "campaign", "campaign_id", "campaign_effective_status",
            "account_currency", "spend", "actions_purchase", "action_values_purchase",
            "impressions", "link_clicks"
        ]
        rows = fetch_windsor("facebook", account_id, preset, fields, force)
        s_key, p_key, v_key = "spend", "actions_purchase", "action_values_purchase"
        plat_name = "Meta"
    elif plat_id == "tiktok":
        fields = [
            "date", "campaign_name", "campaign_id", "currency",
            "spend", "complete_payment", "total_complete_payment_rate",
            "impressions", "clicks"
        ]
        rows = fetch_windsor("tiktok", account_id, preset, fields, force)
        s_key, p_key, v_key = "spend", "complete_payment", "total_complete_payment_rate"
        plat_name = "TikTok"
    elif plat_id == "snap":
        fields = [
            "date", "campaign_name", "campaign_id", "currency",
            "spend", "conversion_purchases", "conversion_purchases_value",
            "impressions", "swipes"
        ]
        rows = fetch_windsor("snapchat", account_id, preset, fields, force)
        s_key, p_key, v_key = "spend", "conversion_purchases", "conversion_purchases_value"
        plat_name = "Snapchat"
    else:
        return None

    total_spend = 0.0
    total_sales = 0.0
    total_purch = 0.0
    currency = "SAR"
    camps = {}
    daily = {}

    for r in rows:
        sp = num(r.get(s_key))
        pr = num(r.get(p_key))
        sl = num(r.get(v_key))
        cur = r.get("account_currency") or r.get("currency")
        if cur:
            currency = cur
        dt = r.get("date") or ""
        if dt:
            d_ent = daily.setdefault(dt, {"date": dt, "spend": 0.0, "sales": 0.0})
            d_ent["spend"] += sp
            d_ent["sales"] += sl

        cid = str(r.get("campaign_id") or r.get("campaign") or r.get("campaign_name") or "unknown")
        cname = r.get("campaign") or r.get("campaign_name") or cid
        c_ent = camps.setdefault(cid, {
            "id": cid, "name": cname, "spend": 0.0, "sales": 0.0, "purchases": 0.0, "impressions": 0.0, "clicks": 0.0
        })
        c_ent["spend"] += sp
        c_ent["sales"] += sl
        c_ent["purchases"] += pr
        c_ent["impressions"] += num(r.get("impressions"))
        c_ent["clicks"] += num(r.get("link_clicks") or r.get("clicks"))

        total_spend += sp
        total_sales += sl
        total_purch += pr

    roas = total_sales / total_spend if total_spend > 0 else 0.0
    cpa = total_spend / total_purch if total_purch > 0 else 0.0
    tone = "success" if roas >= t_roas else ("warning" if roas >= t_roas * 0.85 else "error")
    status = "Scale +15%" if tone == "success" else ("Cut Weakest -20%" if tone == "warning" else "Needs Fix")

    camp_list = []
    for c in sorted(camps.values(), key=lambda x: x["spend"], reverse=True):
        if c["spend"] <= 0:
            continue
        c_roas = c["sales"] / c["spend"]
        c_cpa = c["spend"] / c["purchases"] if c["purchases"] > 0 else 0.0
        sp_share = f"{(c['spend'] / total_spend * 100):.1f}%" if total_spend > 0 else "0%"
        sl_share = f"{(c['sales'] / total_sales * 100):.1f}%" if total_sales > 0 else "0%"
        if c_roas >= t_roas * 1.1:
            c_act, c_tone, c_cat, badge = "Scale +15%", "success", "scale", "↑ SCALE +15%"
        elif c_roas < t_roas * 0.85:
            c_act, c_tone, c_cat, badge = "Cut -20%", "error", "cut", "↓ CUT BUDGET -20%"
        else:
            c_act, c_tone, c_cat, badge = "Keep / Monitor", "warning", "scale", "👁 MONITOR"

        daily_est = c["spend"] / 7.0
        target_daily = daily_est * (1.15 if c_cat == "scale" else 0.80)
        drilldown = [
            {
                "id": f"{client_key}_{plat_id}_{c['id']}_c",
                "level": "Campaign",
                "category": c_cat,
                "tone": c_tone,
                "badge": badge,
                "entity": c["name"],
                "spendShare": sp_share,
                "salesShare": sl_share,
                "urlLabel": f"Open Campaign in {plat_name} (Acct {account_id}) ↗",
                "url": build_deep_link(plat_id, account_id, "Campaign", c["id"]),
                "stats": [
                    f"Spend: {c['spend']:,.0f} {currency}",
                    f"Sales: {c['sales']:,.0f} {currency}",
                    f"ROAS: {c_roas:.2f}x vs {t_roas:.2f}x Target",
                    f"Purchases: {int(c['purchases'])}",
                ],
                "happened": (
                    f"Campaign delivered {c_roas:.2f}x ROAS on {c['spend']:,.0f} {currency} spend ({sp_share} of {plat_name} spend)."
                ),
                "action": (
                    f"Increase daily budget by 15% (~{daily_est:,.0f} → ~{target_daily:,.0f} {currency}/day)."
                    if c_cat == "scale" and c_tone == "success"
                    else (
                        f"Lower daily budget by 20% (~{daily_est:,.0f} → ~{target_daily:,.0f} {currency}/day)."
                        if c_cat == "cut"
                        else f"Hold current budget (~{daily_est:,.0f} {currency}/day) and monitor 48h."
                    )
                ),
                "note": f"Share of {plat_name}: {sp_share} spend / {sl_share} sales.",
                "state": "open",
            }
        ]

        camp_list.append({
            "id": c["id"],
            "name": c["name"],
            "platform": plat_name,
            "platId": plat_id,
            "accountId": account_id,
            "spend": round(c["spend"], 2),
            "sales": round(c["sales"], 2),
            "purchases": int(c["purchases"]),
            "spendShare": sp_share,
            "salesShare": sl_share,
            "roas": round(c_roas, 2),
            "cpa": f"{c_cpa:.1f}",
            "action": c_act,
            "scaling": {
                "prev": round(c["spend"] * 0.9, 2),
                "now": round(c["spend"], 2),
                "extraSales": round(c["sales"] * 0.1, 2),
                "mroas": f"{c_roas:.2f}",
                "verdict": "✓ WORKING" if c_roas >= t_roas else "✕ BELOW TARGET",
                "tone": c_tone,
            },
            "drilldown": drilldown,
        })

    return {
        "id": plat_id,
        "name": plat_name,
        "currency": currency,
        "spend": round(total_spend, 2),
        "sales": round(total_sales, 2),
        "roas": round(roas, 2),
        "purchases": int(total_purch),
        "cpa": f"{cpa:.1f}",
        "status": status,
        "tone": tone,
        "urlBase": build_deep_link(plat_id, account_id, "Campaign", ""),
        "campaigns": camp_list,
        "daily": sorted(daily.values(), key=lambda x: x["date"]),
    }

def build_live_client(client_key, period_key, force=False):
    cfg = CLIENTS.get(client_key, CLIENTS["reem"])
    preset = PERIOD_PRESET.get(period_key, "last_7d")
    t_sales = cfg["targetSales"]
    t_roas = cfg["targetRoas"]

    platforms = []
    campaigns_by_plat = {}
    total_spend = 0.0
    total_sales = 0.0
    total_purch = 0
    currency = "SAR"

    for pid in ["meta", "tiktok", "snap", "google"]:
        aid = cfg["accounts"].get(pid)
        if not aid:
            pname = {"meta": "Meta", "tiktok": "TikTok", "snap": "Snapchat", "google": "Google Ads"}[pid]
            platforms.append({
                "id": pid, "name": pname, "currency": currency, "spend": 0, "sales": 0, "roas": 0,
                "purchases": 0, "cpa": "0.0", "status": "Not Connected", "tone": "warning", "urlBase": "#"
            })
            campaigns_by_plat[pid] = []
            continue
        pdata = get_platform_data(client_key, pid, aid, preset, t_roas, force)
        if pdata:
            currency = pdata["currency"]
            total_spend += pdata["spend"]
            total_sales += pdata["sales"]
            total_purch += pdata["purchases"]
            campaigns_by_plat[pid] = pdata["campaigns"]
            platforms.append({k: pdata[k] for k in ["id", "name", "currency", "spend", "sales", "roas", "purchases", "cpa", "status", "tone", "urlBase"]})

    roas = total_sales / total_spend if total_spend > 0 else 0.0
    cpa = total_spend / total_purch if total_purch > 0 else 0.0
    pace_pct = min(100, round((total_sales / t_sales) * 100)) if t_sales > 0 else 0

    alerts = []
    for p in platforms:
        if p["spend"] > 0 and p["roas"] < t_roas:
            alerts.append({
                "tone": "error",
                "badge": "↓ BELOW TARGET ROAS",
                "target": {"platform": p["name"], "entity": cfg["name"], "urgency": "Act Now", "urlLabel": f"Open {p['name']} ↗", "url": p["urlBase"]},
                "stats": [f"Spend: {p['spend']:,.0f} {currency}", f"ROAS: {p['roas']:.2f}x vs {t_roas:.2f}x Target"],
                "happened": f"{p['name']} delivered {p['roas']:.2f}x ROAS against {t_roas:.2f}x target.",
                "action": f"Review weakest {p['name']} campaigns and lower budget by 20%.",
                "note": "Live data from Windsor.ai."
            })
        elif p["spend"] > 0 and p["roas"] >= t_roas:
            alerts.append({
                "tone": "success",
                "badge": "↑ ABOVE TARGET",
                "target": {"platform": p["name"], "entity": cfg["name"], "urgency": "Opportunity", "urlLabel": f"Open {p['name']} ↗", "url": p["urlBase"]},
                "stats": [f"Spend: {p['spend']:,.0f} {currency}", f"ROAS: {p['roas']:.2f}x vs {t_roas:.2f}x Target"],
                "happened": f"{p['name']} is outperforming the {t_roas:.2f}x target.",
                "action": f"Scale top {p['name']} winning campaigns by +15%.",
                "note": "Live data from Windsor.ai."
            })

    return {
        "key": client_key,
        "name": cfg["name"],
        "currency": currency,
        "live": True,
        "targetSales": t_sales,
        "targetRoas": t_roas,
        "kpis": {
            "spend": f"{total_spend:,.0f}",
            "sales": f"{total_sales:,.0f}",
            "roas": f"{roas:.2f}x",
            "purchases": f"{total_purch:,}",
            "cpa": f"{cpa:.1f}",
            "pace": f"{pace_pct}%",
        },
        "deltas": {
            "spend": "Live Windsor",
            "sales": "Live Windsor",
            "roas": f"{'+' if roas >= t_roas else ''}{(roas - t_roas):.2f}x vs target",
            "purchases": "Live",
            "cpa": "Live",
            "pace": "On Track" if pace_pct >= 75 else "Needs Push",
        },
        "platforms": platforms,
        "campaignsByPlat": campaigns_by_plat,
        "alerts": alerts,
    }

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIR, **kwargs)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        if parsed.path == "/api/clients":
            self._send_json({"clients": [
                {"key": k, "name": v["name"], "targetSales": v["targetSales"], "targetRoas": v["targetRoas"], "platforms": list(v["accounts"].keys())}
                for k, v in CLIENTS.items()
            ]})
            return
        if parsed.path == "/api/client":
            ck = qs.get("client", ["reem"])[0]
            pk = qs.get("period", ["7d"])[0]
            force = qs.get("refresh", ["0"])[0] == "1"
            payload = build_live_client(ck, pk, force)
            self._send_json(payload)
            return
        if parsed.path == "/api/triage":
            pk = qs.get("period", ["7d"])[0]
            force = qs.get("refresh", ["0"])[0] == "1"
            items = []
            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
                futs = {ex.submit(build_live_client, ck, pk, force): ck for ck in CLIENTS}
                for fut in concurrent.futures.as_completed(futs):
                    ck = futs[fut]
                    cd = fut.result()
                    for p in cd["platforms"]:
                        for cmp in cd["campaignsByPlat"].get(p["id"], [])[:2]:
                            for r in cmp.get("drilldown", []):
                                items.append({**r, "clientKey": ck, "clientName": cd["name"], "platId": p["id"], "platName": p["name"], "campName": cmp["name"]})
            self._send_json({"items": items})
            return
        super().do_GET()

    def _send_json(self, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

if __name__ == "__main__":
    port = 8787
    print(f"Serving Ads Advisor v2 + Windsor Proxy on http://localhost:{port}")
    HTTPServer(("", port), Handler).serve_forever()
