# Arquitectura del Bot de Liquidaciones DeFi - Solana

## Qué hace este bot

Monitorea protocolos de préstamos en Solana (MarginFi, Solend, Kamino) buscando posiciones con colateral insuficiente. Cuando encuentra una, paga la deuda del usuario y recibe su colateral con un bonus (generalmente 5%), capturando la diferencia como ganancia.

## Flujo Principal

```
Cada ~2 segundos:

1. SCANNER → Consulta todas las posiciones abiertas en cada protocolo
   ↓
2. ANALYZER → Filtra las que están cerca de liquidación (health factor < 1.05)
              Calcula ganancia estimada para cada una
   ↓
3. RISK MANAGER → Verifica: ¿vale la pena? ¿no está en cooldown? ¿hay capital?
   ↓
4. EXECUTOR → Construye transacción atómica:
              [ComputeBudget] + [Repay Debt] + [Receive Collateral]
              Firma y envía
   ↓
5. NOTIFIER → Reporta resultado por Telegram + logs
```

## Protocolos Soportados

| Protocolo | Program ID | Estado |
|-----------|-----------|--------|
| MarginFi | `MFv2hWf31Z...` | MVP (scanner básico) |
| Solend | `So1endDq2Y...` | Pendiente |
| Kamino | `KLend2g3cP...` | Pendiente |

## Tokens Monitoreados

SOL, USDC, USDT, BONK, JTO, mSOL, bSOL, JitoSOL

## Cómo Ganar Dinero

- **Bonus de liquidación**: El protocolo te da un % extra del colateral (~5%)
- **Ejemplo**: Pagas $100 de deuda USDC → Recibes $105 en SOL → Vendes → $5 ganancia
- **Flash loans**: Pedir prestado $100 en la misma transacción, sin capital propio

## Tu Primera Liquidación en Mainnet

### Paso 1: Crear wallet y enviar SOL para gas

```bash
npm run setup
```

Si no hay un `BOT_WALLET_PRIVATE_KEY` en `.env`, el script genera un keypair nuevo y lo guarda automáticamente. Copia la dirección que aparece en pantalla y envía **0.1 SOL** desde tu wallet personal (necesario para gas + rent de la MarginFi account).

### Paso 2: Crear la MarginFi lending account

Una vez que la wallet tenga saldo, vuelve a correr:

```bash
npm run setup
```

El script:
- Detecta el saldo de SOL
- Busca si ya existe un MarginFi account para este wallet
- Si no existe, crea uno con `marginfi_account_initialize`
- Guarda la dirección en `.env` como `LIQUIDATOR_MARGINFI_ACCOUNT`

### Paso 3: Correr con DRY_RUN=false y safe limits

Edita `.env`:

```env
DRY_RUN=false
MAX_SINGLE_LIQUIDATION_USD=50     # No liquidar posiciones con deuda > $50
MIN_COVERAGE_RATIO=0.8            # Solo liquidar si coverage > 0.8
MAX_DAILY_LOSS_USD=5              # Pausar si el gas perdido en fails supera $5/día
```

Luego:

```bash
npm run dev
```

El bot logea los safe limits al arrancar y aplica estas guards a cada oportunidad antes de ejecutar.

### Paso 4: Monitorear

- **Logs en consola**: El bot imprime stats cada 60 segundos
- **Archivo**: `bot.log` tiene el historial completo
- **Telegram**: Si configuraste `TELEGRAM_BOT_TOKEN` y `TELEGRAM_CHAT_ID`, recibes alertas de cada liquidación (éxito/fallo) y si el bot se pausa por exceder `MAX_DAILY_LOSS_USD`

### Qué pasa si algo sale mal

| Situación | Comportamiento |
|-----------|---------------|
| Liquidación falla | Se logea el error, se notifica por Telegram, se suma el gas al contador diario |
| Gas diario > MAX_DAILY_LOSS_USD | Bot se pausa automáticamente. Se resume a medianoche UTC |
| Deuda > MAX_SINGLE_LIQUIDATION_USD | Oportunidad se skipea con log `[SAFE]` |
| Coverage < MIN_COVERAGE_RATIO | Oportunidad se skipea (pricing incierto) |

---

## Próximos Pasos

1. [ ] Implementar conversión shares→assets para MarginFi (necesita fetch de bank accounts)
2. [ ] Agregar price feed (Pyth/Switchboard) para calcular USD values reales
3. [ ] Implementar SolendScanner
4. [ ] Implementar KaminoScanner
5. [ ] Implementar instruction builders por protocolo en Executor
6. [ ] Integrar flash loans (Jupiter)
7. [ ] Testing en devnet
8. [ ] Integrar Jito bundles para MEV protection
