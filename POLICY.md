# Policy — the mandate Treasury Sentinel enforces

This is not a suggestion list. It is the mandate: the rules the agent
acts on, written as code (`src/mandate.ts`) and cited by every alert and
every proposal draft. A signer can always ask "which rule is this acting
on?" and get a rule ID, not a vibe.

## The rules

| ID | Rule | Current threshold | Edit it |
|---|---|---|---|
| M1-RUNWAY | Stablecoin runway must stay above the policy minimum. When it drops below, the agent drafts a rebalance into stablecoins. | ≥ 6 months (`MIN_RUNWAY_MONTHS`) | `.env`: `MIN_RUNWAY_MONTHS` |
| M2-CONCENTRATION | No single non-stable asset may exceed the policy cap as % of priced treasury value. Stablecoins are exempt — an all-stable treasury is not "over-concentrated". | ≤ 50% (`MAX_CONCENTRATION_PCT`) | `.env`: `MAX_CONCENTRATION_PCT` |
| M3-SLIPPAGE | No swap tranche may move the market more than the impact budget (measured by multi-size Jupiter quotes). Tranches are sized to the smaller of the pool-TVL cap and the impact budget. | ≤ 1% price impact (`MAX_TRANCHE_IMPACT_PCT`) | `.env`: `MAX_TRANCHE_IMPACT_PCT` |
| M4-HUMAN | No funds move without a human signer approving the Squads proposal. The agent drafts; humans decide. | structural (no keypair, no signing/sending call in `src/`) | not a number — enforced by `tests/safety.test.ts` |

## How to edit the mandate

Change the value in `.env` (copy `.env.example` first if you don't have
one) and restart the agent. The rule statements in `src/mandate.ts` read
their thresholds from config, so the mandate text and the code can never
drift apart. The rule IDs (M1–M4) stay stable so citations in old alerts
and drafts still resolve.

Example — a treasurer who wants a stricter mandate:

```bash
MIN_RUNWAY_MONTHS=12
MAX_CONCENTRATION_PCT=30
MAX_TRANCHE_IMPACT_PCT=1
```

## What the mandate does NOT do

- It does not authorise the agent to move funds. M4 is structural: the
  agent has no keypair, no wallet, and no signing or sending call anywhere
  in `src/`. A proposal is a draft until a human signer approves it in
  Squads.
- It does not invent prices. A holding the agent cannot price is reported
  as unpriced (or peg-priced at $1 if it is a stablecoin, labelled
  `peg-price`) — never silently valued.
- It does not guarantee the fix works. A draft says honestly when the
  treasury is too small to reach the runway target even after converting
  everything (then the burn rate or funding needs attention, not just the
  asset mix), and when pool liquidity could not be verified.

## Where the mandate shows up

- **Alerts** carry `mandateRule` (e.g. `RUNWAY_LOW` → `M1-RUNWAY`).
- **Proposal drafts** carry `mandateRules` (the rules the draft enforces)
  and a **signer memo** ("why sign this") that cites them.
- **The dashboard** shows the mandate and the rule behind each alert and
  proposal, so a signer never has to trust a black box.
