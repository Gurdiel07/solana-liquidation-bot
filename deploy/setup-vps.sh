#!/bin/bash
set -euo pipefail

# ─── Solana Liquidation Bot — VPS Setup Script ───
# Run on a fresh Ubuntu 22.04/24.04 VPS (Hetzner, Vultr, etc.)
# Usage: bash setup-vps.sh

echo "=== Solana Liquidation Bot — VPS Setup ==="

# 1) System packages
echo "[1/5] Installing system dependencies..."
sudo apt-get update -qq
sudo apt-get install -y -qq git curl build-essential

# 2) Node.js 20 LTS via nvm
echo "[2/5] Installing Node.js 20 LTS..."
if ! command -v node &>/dev/null || [[ "$(node -v)" != v20* ]]; then
  curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.7/install.sh | bash
  export NVM_DIR="$HOME/.nvm"
  # shellcheck source=/dev/null
  [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
  nvm install 20
  nvm use 20
  nvm alias default 20
fi
echo "Node: $(node -v)  npm: $(npm -v)"

# 3) Clone / pull repo
BOT_DIR="$HOME/liquidation-bot"
echo "[3/5] Setting up bot directory at $BOT_DIR ..."
if [ -d "$BOT_DIR" ]; then
  echo "  Directory exists — pulling latest..."
  cd "$BOT_DIR"
else
  echo "  Creating fresh directory..."
  mkdir -p "$BOT_DIR"
  cd "$BOT_DIR"
  echo "  Copy your project files here (scp or git clone)."
fi

# 4) Install dependencies
echo "[4/5] Installing npm dependencies..."
if [ -f package.json ]; then
  npm install --production=false
  npm run build
  echo "  Build complete."
else
  echo "  WARNING: No package.json found. Copy your project files first, then re-run."
fi

# 5) Create systemd service
echo "[5/5] Creating systemd service..."
SERVICE_FILE=/etc/systemd/system/liquidation-bot.service

sudo tee "$SERVICE_FILE" > /dev/null <<UNIT
[Unit]
Description=Solana Liquidation Bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$USER
WorkingDirectory=$BOT_DIR
ExecStart=$(which node) --max-old-space-size=2048 dist/index.js
Restart=always
RestartSec=10
StandardOutput=append:$BOT_DIR/bot.log
StandardError=append:$BOT_DIR/bot.log
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable liquidation-bot

echo ""
echo "=== Setup Complete ==="
echo ""
echo "Next steps:"
echo "  1) Copy your project files to $BOT_DIR (if not done)"
echo "  2) Copy your .env.vps to $BOT_DIR/.env"
echo "  3) Run: cd $BOT_DIR && npm install && npm run build"
echo "  4) Start: sudo systemctl start liquidation-bot"
echo "  5) Logs:  tail -f $BOT_DIR/bot.log"
echo "  6) Stop:  sudo systemctl stop liquidation-bot"
echo ""
