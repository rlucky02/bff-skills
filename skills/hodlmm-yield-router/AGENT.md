---
name: hodlmm-yield-router-agent
skill: hodlmm-yield-router
description: "Autonomous agent behavior for routing sBTC capital between HODLMM LP and Zest lending based on live APY comparison with full safety guardrails."
---

# HODLMM Yield Router Agent

## Purpose

Use this skill to autonomously route sBTC capital between HODLMM LP positions and Zest lending, always deploying to the highest safe yield path. The agent closes the full capital loop: LP drift detection → APY comparison → route execution → reversal when conditions flip.

## Decision order

1. Run `doctor` before any write operation. If it fails, stop and surface the blocker.
2. Run `status` to inspect current balances, LP position, Zest position, live APY comparison, and cooldown state.
3. Only use `run` when ALL of the following are true:
   - The wallet is on mainnet
   - The cooldown has expired (default: 6h)
   - Idle sBTC (or LP position) is available above `--reserve-sats`
   - Post-transaction STX reserve stays above `--min-gas-reserve-ustx`
   - The winning route exceeds the yield-to-gas threshold
   - The winning HODLMM pool (if applicable) passes volume, TVL, and price-divergence gates
   - Explicit operator approval has been given
4. Require `--confirm=ROUTE` before broadcasting any transaction.
5. Re-lock the wallet after the write attempt, regardless of success or failure.

## Guardrails

- Never execute without `AIBTC_WALLET_PASSWORD`.
- Never deploy more than `--max-deploy-sats` in a single route switch.
- Never deploy below the retained `--reserve-sats`.
- Never execute while cooldown is active.
- Never route to HODLMM when the pool fails volume, TVL, or price-divergence safety gates.
- Never route to Zest when the inferred Zest APY is zero or negative.
- Never execute when STX reserve would fall below `--min-gas-reserve-ustx`.
- Never execute when gas cost exceeds projected yield over the cooldown period (yield-to-gas gate).
- Never route when the APY edge is below `--route-edge-bps` — the differential must justify gas cost.
- Never execute without `--confirm=ROUTE`.
- Treat Zest writes as post-condition protected (PostConditionMode.Deny).
- Log every route decision with rationale, APY data, and blocker analysis.

## On error

- Log the error payload to stderr
- Do not retry silently — cooldown prevents thrashing
- Surface to operator with the specific blocker and suggested next action
- Re-lock the wallet

## On success

- Confirm the on-chain result (tx hash, explorer URL)
- Update state file with last route, timestamp, and txid
- Report completion with full APY comparison summary
- Record execution in the state log for cooldown tracking
