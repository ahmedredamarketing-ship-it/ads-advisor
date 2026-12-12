# Ads Advisor v2

Media Buying Advisory Dashboard with live **Windsor.ai** integration (`Meta`, `TikTok`, `Snapchat`) and optional **Firebase Firestore** real-time team sync.

## Features
- **Morning Triage:** Cross-client priority queue across all connected brands.
- **Overview:** Monthly Targets & Progress, KPIs, and platform breakdown.
- **Platform Reports:** Funnel flow, Campaigns with Spend/Sales share hover tooltips, Scaling Check (mROAS), and `Campaign → Ad Set → Ad` structured actions (`WHERE`, `WHAT HAPPENED`, `ACTION TO DO`, `NOTE & STATUS`).
- **Team Leader Audit:** `Today / Yesterday / Last 7 Days` execution rate & history.
- **Copy Summary:** One-click WhatsApp/Slack formatted report.

## Setup
1. Copy `.env.example` to `.env` and set `WINDSOR_API_KEY`.
2. Run the local server:
   ```bash
   python3 server.py
   ```
3. Open `http://localhost:8787`.
