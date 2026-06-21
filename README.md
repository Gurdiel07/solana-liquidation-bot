# solana-liquidation-bot

> A **Solana DeFi liquidation bot**: it monitors on-chain lending protocols for
> under-collateralised positions and executes atomic liquidations to capture the
> protocol's liquidation bonus.
> **Early-stage / MVP** — built as a hands-on study of DeFi mechanics and on-chain execution.

## Status (honest)

This is a learning-grade MVP, not a production money-maker:

- ✅ **Architecture in place**: scanner → analyzer → risk manager → executor → notifier.
- ✅ **MarginFi** basic scanner working; **Pyth** price feed; risk guards enforced.
- 🚧 **In progress**: Solend / Kamino / Drift scanners, USD valuation, atomic instruction
  builders per protocol, flash loans (Jupiter), Jito bundles for MEV protection.

## How it works

```
Every few seconds:
1. SCANNER   → query open positions on each lending protocol
2. ANALYZER  → keep positions near liquidation (health factor < 1.05); estimate profit
3. RISK MGR  → is it worth it? not in cooldown? enough capital? within limits?
4. EXECUTOR  → build atomic tx: [ComputeBudget] + [repay debt] + [receive collateral], sign & send
5. NOTIFIER  → report result via Telegram + logs
```

The liquidation edge is structural and public: repaying a defaulting loan returns the
collateral plus a protocol bonus (typically ~5%). The engineering challenge is **speed,
correctness and risk control**, not a secret signal.

## Supported protocols

| Protocol | Program | Status |
|----------|---------|--------|
| MarginFi | `MFv2hWf31Z…` | MVP scanner |
| Solend   | `So1endDq2Y…` | planned |
| Kamino   | `KLend2g3cP…` | planned |
| Drift    | `dRiftyHA39…` | planned |

## Risk controls (enforced before every execution)

- `DRY_RUN` mode by default — nothing is signed until you explicitly enable live mode.
- `MAX_SINGLE_LIQUIDATION_USD` — cap per opportunity (conservative default $100).
- `MAX_DAILY_LOSS_USD` — auto-pause if wasted gas on failed txs exceeds the cap (resets 00:00 UTC).
- `MIN_COVERAGE_RATIO` — skip opportunities with uncertain pricing.
- Per-target cooldowns and capped retries with backoff.

## Tech stack

`TypeScript` · `Node.js` · `@solana/web3.js` · `Pyth (Hermes)` price feeds · `BigNumber.js`
(18-dp fixed precision) · `Telegram Bot API` · `vitest`

## Project structure

```
src/
├── scanner/    # per-protocol position scanners
├── analyzer/   # health-factor filtering + profit estimation
├── risk/       # risk manager / safety guards
├── executor/   # per-protocol liquidators (atomic tx builders)
├── config/     # protocol configs, token mints, defaults
└── utils/      # shared helpers
docs/ARCHITECTURE.md   # detailed design notes
```

## Setup (overview)

```bash
npm install
cp .env.example .env     # configure RPC, limits, optional Telegram
npm run setup            # generates a bot keypair (stored locally) + MarginFi account
npm run dev              # runs in DRY_RUN by default
```

## Security

The bot wallet private key is generated locally and stored **only** in `.env`
(git-ignored). This repository must never contain a private key or seed phrase.

## License

MIT.
