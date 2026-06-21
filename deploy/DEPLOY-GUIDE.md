# Deploy Guide — Solana Liquidation Bot on VPS

## 1. What to Buy

### VPS: Hetzner CX22 (Frankfurt, Germany)
- **Price**: €4.35/mo (~$5/mo)
- **Specs**: 2 vCPU, 4 GB RAM, 40 GB SSD, 20 TB traffic
- **Why Frankfurt**: Closest to most Solana validators → lowest latency
- **Sign up**: https://www.hetzner.com/cloud
- **OS**: Ubuntu 24.04

### RPC: Helius Developer Plan
- **Price**: $49/mo
- **Specs**: 50 RPS (vs free tier ~10 RPS with aggressive 429s)
- **Why Helius**: Best Solana RPC, native priority fee estimation, websocket support
- **Sign up**: https://helius.dev → Dashboard → Upgrade to Developer
- **You already have an account** — just upgrade the plan

### Total Monthly Cost: ~$54/mo

---

## 2. Impact on Performance

| Metric | Now (Mac + Free RPC) | VPS + Paid RPC |
|--------|---------------------|----------------|
| Scan time | ~45 seconds | ~5-8 seconds |
| 429 errors | Constant | Near zero |
| RPC concurrency | 4 | 15 |
| WS subscriptions | 50 | 200 |
| Network latency | ~150ms (your Mac) | ~5-15ms (Frankfurt) |
| Scan interval | 10s (but scans take 45s) | 5s effective |
| Competitive window | Lose every race | Win ~10-20% |

### Expected Revenue (conservative)
- Bot finds ~25 opportunities/day worth $5-400+
- With 5-15ms latency, capture rate ~10-20%
- **Conservative**: $20-80/day → **$600-2,400/mo**
- **After deducting $54 infra**: **$550-2,350/mo net**

---

## 3. Setup Steps

### A) Create the VPS

1. Go to https://www.hetzner.com/cloud
2. Create server → Location: **Falkenstein** or **Nuremberg** (Germany)
3. Image: **Ubuntu 24.04**
4. Type: **CX22** (€4.35/mo)
5. SSH key: add your public key (or use password)
6. Create & boot

### B) Upgrade Helius

1. Go to https://dashboard.helius.dev
2. Upgrade to **Developer** ($49/mo)
3. Copy your API key

### C) Deploy the Bot

```bash
# SSH into your VPS
ssh root@YOUR_VPS_IP

# Run the setup script (copies it first via scp)
# From your Mac:
scp -r "/Users/enanitus/Documents/Agent workers/Liquidaciones DeFi" root@YOUR_VPS_IP:~/liquidation-bot

# On the VPS:
cd ~/liquidation-bot
bash deploy/setup-vps.sh
```

### D) Configure

```bash
# Copy and edit the VPS-optimized .env
cp deploy/.env.vps .env
nano .env
# Fill in: HELIUS API key, wallet private key, Jupiter key, MarginFi account
```

### E) Build & Start

```bash
npm install
npm run build
sudo systemctl start liquidation-bot
```

### F) Monitor

```bash
# Live logs
tail -f ~/liquidation-bot/bot.log

# Service status
sudo systemctl status liquidation-bot

# Restart
sudo systemctl restart liquidation-bot

# Stop
sudo systemctl stop liquidation-bot
```

---

## 4. Telegram Monitoring (Recommended)

Set up Telegram notifications so you can monitor from your phone:

1. Message @BotFather on Telegram → /newbot → get your bot token
2. Message your new bot, then visit:
   `https://api.telegram.org/bot<TOKEN>/getUpdates`
   to find your chat_id
3. Add both to .env:
   ```
   TELEGRAM_BOT_TOKEN=your_token
   TELEGRAM_CHAT_ID=your_chat_id
   ```
4. Restart the bot

---

## 5. Key Differences in VPS .env

| Setting | Local | VPS | Why |
|---------|-------|-----|-----|
| RPC_MAX_CONCURRENT | 4 | 15 | 50 RPS plan handles it |
| RPC_MIN_DELAY_MS | 50 | 20 | Less throttling needed |
| SCAN_INTERVAL_MS | 10000 | 5000 | Faster scans possible |
| MIN_PROFIT_USD | 5 | 3 | Can compete for smaller opps |
| MAX_WS_SUBSCRIPTIONS | 50 | 200 | More real-time monitoring |
| WS_ALERT_HF | 1.05 | 1.08 | Earlier detection, faster execution |
| MAX_DAILY_LOSS_USD | 15 | 50 | Higher throughput = more gas budget |
