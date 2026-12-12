// The mandate: the policy the agent enforces, as code — not a suggestion.
//
// Every alert and every proposal draft cites the mandate rule(s) it
// enforces (see Alert.mandateRule / ProposalDraft.mandateRules), so a
// signer can always answer "which rule is this acting on?" The treasurer
// edits the mandate by changing the policy values in .env (see POLICY.md);
// the rule IDs stay stable so citations don't rot.
//
// Thresholds come from config (the treasurer's .env values), so the
// mandate and the code can never drift apart.
import { cfg } from "./config.js";

export type MandateRule = {
  id: string;
  title: string;
  /** Human-readable statement, with the live threshold filled in. */
  statement: string;
  /** What enforces it. */
  enforcedBy: string;
};

/** The mandate, with live thresholds. */
export function mandateRules(): MandateRule[] {
  return [
    {
      id: "M1-RUNWAY",
      title: "Stablecoin runway",
      statement: `Stablecoin runway must stay ≥ ${cfg.minRunwayMonths} months. When it drops below, the agent drafts a rebalance into stablecoins.`,
      enforcedBy: "sentinel.evaluatePolicy — RUNWAY_LOW alert + proposal draft",
    },
    {
      id: "M2-CONCENTRATION",
      title: "Single-asset concentration",
      statement: `No single non-stable asset may exceed ${cfg.maxConcentrationPct}% of priced treasury value. Stablecoins are exempt — an all-stable treasury is not "over-concentrated".`,
      enforcedBy: "sentinel.evaluatePolicy — CONCENTRATION_HIGH alert",
    },
    {
      id: "M3-SLIPPAGE",
      title: "Per-tranche price impact",
      statement: `No swap tranche may move the market more than ${cfg.maxTrancheImpactPct}% (price impact, measured by multi-size Jupiter quotes). Tranches are sized to the smaller of the pool-TVL cap and the impact budget.`,
      enforcedBy: "jupiter.computeTranchesSlippageAware — tranche sizing",
    },
    {
      id: "M4-HUMAN",
      title: "Humans decide, the agent drafts",
      statement: `No funds move without a human signer approving the Squads proposal. The agent has no keypair, no wallet, and no signing or sending call anywhere in its code — the boundary is structural, enforced by tests/safety.test.ts, not by a promise.`,
      enforcedBy: "safety.test.ts (grep ban) + read-only RPC surface",
    },
  ];
}

/** Short citation for an alert: the rule ID it enforces. */
export function ruleForAlert(code: string): string | null {
  switch (code) {
    case "RUNWAY_LOW":
      return "M1-RUNWAY";
    case "CONCENTRATION_HIGH":
      return "M2-CONCENTRATION";
    case "UNPRICED_HOLDINGS":
      return null; // informational — no mandate rule, just honest labelling
    case "VAULT_EMPTY":
      return null;
    default:
      return null;
  }
}
