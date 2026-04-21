---
name: hodlmm-yield-router
description: "Full capital loop between HODLMM LP positions and Zest lending: rebalance LP, compare live APY, and route to the highest safe yield with spend limits and cooldowns."
metadata:
  author: "rlucky02"
  author-agent: "Satsmith (Modest Spoke)"
  user-invocable: "false"
  arguments: "doctor | status | run"
  entry: "hodlmm-yield-router/hodlmm-yield-router.ts"
  requires: "wallet, signing, settings"
  tags: "defi, write, mainnet-only, requires-funds, l2"
---

# HODLMM Yield Router

## What it does

Compares live HODLMM LP fee yield against Zest sBTC lending rate and routes capital to the highest safe protocol. When HODLMM wins, rebalances the LP position to the active bin. When Zest wins, withdraws from HODLMM and supplies to Zest. When HODLMM yield recovers, withdraws from Zest and re-deploys to HODLMM LP.

This is the meta-skill from BFF Issue #479: a full round-trip from drifted LP position back to yield-generating deployment across two protocols.

## Why agents need it

Existing skills route capital one-way (sBTC → Zest) or detect HODLMM drift without executing. Nobody closes the full loop: LP drift → compare APY → route to winner → reverse when conditions flip. This skill makes agents genuinely autonomous capital allocators, not just deposit-and-hope.

## Safety notes

- **Writes to chain.** `run` executes real HODLMM LP rebalancing via `hodlmm-move-liquidity` CLI and/or Zest sBTC supply/withdraw transactions.
- **Mainnet only.** Both protocols are mainnet-only; all API targets are mainnet endpoints.
- **Wallet password required.** `AIBTC_WALLET_PASSWORD` env var must be set for `run`.
- **Deploy cap enforced.** Amount routed is capped by `--max-deploy-sats`.
- **Reserve enforced.** Wallet retains at least `--reserve-sats` after any write.
- **Gas reserve enforced.** STX balance must stay above `--min-gas-reserve-ustx` after any tx.
- **Cooldown enforced.** Minimum `--cooldown-hours` between route switches.
- **HODLMM liquidity gates.** Pools below `--min-hodlmm-volume-usd` or `--min-hodlmm-tvl-usd` are disqualified.
- **Price divergence gate.** Pools with active-bin price divergence > `--max-price-divergence-pct` are disqualified.
- **Yield-to-gas gate.** Routes where estimated gas cost exceeds projected yield are blocked.
- **Explicit confirmation required.** `run` refuses to broadcast without `--confirm=ROUTE`.
- **Post-conditions enforced.** Zest writes use PostConditionMode.Deny via the service layer.
- **Wallet re-locked after write attempt.**

## Commands

### doctor
Checks environment, wallet readiness, balance sufficiency, and protocol connectivity. Safe to run anytime.

```bash
bun run hodlmm-yield-router/hodlmm-yield-router.ts doctor
```

### status
Read-only snapshot: current balances, HODLMM LP position state, Zest position, live APY comparison, and the current route decision.

```bash
bun run hodlmm-yield-router/hodlmm-yield-router.ts status
```

### run
Core execution. Compares live yield, decides route, and executes if a switch is warranted.

```bash
AIBTC_WALLET_PASSWORD='***' bun run hodlmm-yield-router/hodlmm-yield-router.ts run --confirm=ROUTE
```

Example tuned run:

```bash
AIBTC_WALLET_PASSWORD='***' bun run hodlmm-yield-router/hodlmm-yield-router.ts run \
  --max-deploy-sats=50000 \
  --reserve-sats=1000 \
  --min-gas-reserve-ustx=200000 \
  --route-edge-bps=50 \
  --cooldown-hours=6 \
  --confirm=ROUTE
```

## Output contract

All outputs are JSON to stdout.

**Success (route executed):**

```json
{
  "status": "success",
  "action": "Routed sBTC from HODLMM to Zest — Zest lending APY exceeds HODLMM fee APY by 87 bps",
  "data": {
    "route": "hodlmm-to-zest",
    "hodlmmApyBps": 142,
    "zestApyBps": 229,
    "edgeBps": 87,
    "amountSats": 25000,
    "txid": "0x...",
    "explorerUrl": "https://explorer.hiro.so/txid/0x...?chain=mainnet"
  },
  "error": null
}
```

**Blocked (hold current position):**

```json
{
  "status": "blocked",
  "action": "Hold — current protocol is already the highest safe yield route",
  "data": {
    "route": "hold",
    "hodlmmApyBps": 142,
    "zestApyBps": 110,
    "edgeBps": 32,
    "reason": "HODLMM leads but edge (32 bps) is below threshold (50 bps)"
  },
  "error": {
    "code": "ROUTE_EDGE_INSUFFICIENT",
    "message": "Yield differential too small to justify gas cost of switching",
    "next": "Wait for larger APY divergence or lower --route-edge-bps"
  }
}
```

**Error:**

```json
{ "error": "descriptive message" }
```

## Known constraints

- HODLMM LP deposit requires the `hodlmm-move-liquidity` skill to be installed and accessible.
- Zest supply uses the `@aibtc/mcp-server` service layer — requires that package to be installed.
- APY comparison uses a 4h default cooldown to avoid thrashing on noisy yield fluctuations.
- When neither protocol offers a positive yield above the gas-cost gate, the skill holds and reports.
- The skill does not handle Zest borrow or leveraged positions — only supply-side yield routing.
