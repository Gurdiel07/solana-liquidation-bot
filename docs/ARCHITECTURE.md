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

## Próximos Pasos

1. [ ] Implementar conversión shares→assets para MarginFi (necesita fetch de bank accounts)
2. [ ] Agregar price feed (Pyth/Switchboard) para calcular USD values reales
3. [ ] Implementar SolendScanner
4. [ ] Implementar KaminoScanner
5. [ ] Implementar instruction builders por protocolo en Executor
6. [ ] Integrar flash loans (Jupiter)
7. [ ] Testing en devnet
8. [ ] Integrar Jito bundles para MEV protection
