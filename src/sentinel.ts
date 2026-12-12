// Treasury Sentinel — core agent loop (Phase 2).
// One check cycle:
//   vault holdings (RPC) -> prices (CoinGecko) -> group by mint ->
//   total value, stablecoin value, concentration, runway -> policy
//   evaluation -> alerts + a rebalance-proposal DRAFT with a REAL Squads
//   instruction payload (unsigned, never signed/sent) -> scheduler stores it.
// Runway: measured trailing outflow from the vault's own transactions
// when available (window >= 14d); otherwise the treasurer's policy
// monthly-burn estimate, clearly labelled.
import { PublicKey, TransactionMessage } from "@solana/web3.js";
import { CoinGeckoClient, scrubSecrets, worstDrawdown } from "./coingecko.js";
import {
  getConnection,
  readMultisig,
  nextProposalPda,
  getVaultHoldings,
  measureStableOutflowUsd,
  NotAMultisigError,
  type Holding,
  type MultisigInfo,
} from "./solana.js";
import { cfg, KNOWN_MINTS, STABLE_MINTS, USDC_MINT, validateConfig } from "./config.js";
import {
  fetchUltraOrder,
  extractSwapInstructions,
  getDeepestPool,
  computeTranchesSlippageAware,
  getPriceImpactCurve,
  impactCapUsd,
  type ImpactPoint,
  type JupiterQuote,
} from "./jupiter.js";
import { buildSquadsPayload, type SquadsPayload } from "./proposal.js";
import { mandateRules, ruleForAlert, type MandateRule } from "./mandate.js";

export type Alert = {
  level: "critical" | "warning" | "info";
  code: string;
  message: string;
  at: string;
  /** Mandate rule this alert enforces (null for informational alerts). */
  mandateRule: string | null;
};

/** One holding per MINT (accounts merged). Native SOL and wrapped SOL share
 *  a mint and are merged into a single entry. */
export type GroupedHolding = {
  mint: string;
  symbol: string;
  decimals: number;
  rawAmount: string;
  amount: number;
  tokenAccounts: string[];
  isNativeSol: boolean;
  usd: number | null;
  priceSource: string;
};

export type SignerMemo = {
  title: string;
  problem: string;
  action: string;
  risk: string;
  ifNotSigned: string;
  mandateRules: string[];
  plainText: string;
};

export type ProposalDraft = {
  action: "swap-to-stablecoin";
  reason: string;
  fromMint: string;
  fromSymbol: string;
  toMint: string;
  toSymbol: string;
  /** Tranche 1 size (the executable part). */
  amountUsd: number;
  note: string;
  squadsProposalPda: string | null;
  createdAt: string;
  /** Mandate rules this draft enforces (e.g. M1-RUNWAY, M3-SLIPPAGE). */
  mandateRules: string[];
  /** TWAP tranches: tranche 1 is "ready" (real payload), the rest are
   *  "planned" — quotes expire in minutes, so each is re-quoted and built
   *  when the previous tranche executes. */
  tranches: { index: number; amountUsd: number; amountBaseUnits: string; status: "ready" | "planned" }[];
  liquidity: {
    poolAddress: string | null;
    poolName: string | null;
    reserveUsd: number | null;
    maxTrancheUsd: number | null;
    verified: boolean;
    /** Which cap bound the tranche size: pool TVL or price-impact budget. */
    bindingCap: "tvl" | "impact" | "none";
    impactCapUsd: number | null;
  };
  /** Price-impact curve (multi-size Jupiter quotes) behind the tranche sizing. */
  impactCurve: ImpactPoint[] | null;
  quote: (JupiterQuote & { minOutputUsd: number }) | null;
  squadsPayload: SquadsPayload | null;
  payloadUnavailableReason: string | null;
  /** One-page "why sign this" memo for the signers. */
  signerMemo: SignerMemo | null;
};

export type StressTest = {
  symbol: string;
  coinId: string;
  days: number;
  worstDrawdownPct: number;
  peakPrice: number;
  troughPrice: number;
  peakAt: string;
  troughAt: string;
  currentTreasuryUsd: number;
  stressedTreasuryUsd: number;
  stressedHoldingUsd: number;
  note: string;
};

export type CheckResult = {
  at: string;
  mode: "public" | "pro";
  policy: { minRunwayMonths: number; maxConcentrationPct: number; monthlyBurnUsd: number; maxTranchePct: number; maxTrancheImpactPct: number };
  /** The mandate (rules + live thresholds) this check enforced. */
  mandate: MandateRule[];
  multisig: { address: string; threshold: number; memberCount: number; transactionIndex: number } | null;
  vault: string;
  holdings: GroupedHolding[];
  totalUsd: number;
  unpricedCount: number;
  stablecoinUsd: number;
  stablecoinPct: number;
  largestHolding: { symbol: string; mint: string; pct: number } | null;
  runway: { months: number | null; basis: "measured-outflow" | "policy-burn" | "unknown"; monthlyOutflowUsd: number | null; windowDays: number | null };
  alerts: Alert[];
  proposalDraft: ProposalDraft | null;
  /** Historical stress test: worst drawdown replayed on the largest holding. */
  stressTest: StressTest | null;
  evidence: { endpoint: string; note: string }[];
};

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Group per-account holdings by mint (Quick B5). A token split across two
 * accounts is one holding; native SOL and wrapped SOL merge (same mint).
 * Amounts are summed as BigInt base units — no float loss.
 */
export function groupHoldingsByMint(holdings: Holding[]): Omit<GroupedHolding, "usd" | "priceSource">[] {
  const map = new Map<
    string,
    { mint: string; symbol: string; decimals: number; raw: bigint; tokenAccounts: string[]; isNativeSol: boolean }
  >();
  for (const h of holdings) {
    const ex = map.get(h.mint);
    if (ex) {
      ex.raw += BigInt(h.rawAmount);
      ex.tokenAccounts.push(...h.tokenAccounts);
      ex.isNativeSol = ex.isNativeSol || h.isNativeSol;
    } else {
      map.set(h.mint, {
        mint: h.mint,
        symbol: KNOWN_MINTS[h.mint]?.symbol ?? h.symbol ?? h.mint.slice(0, 8),
        decimals: h.decimals,
        raw: BigInt(h.rawAmount),
        tokenAccounts: [...h.tokenAccounts],
        isNativeSol: h.isNativeSol,
      });
    }
  }
  return [...map.values()].map((g) => ({
    mint: g.mint,
    symbol: g.symbol,
    decimals: g.decimals,
    rawAmount: g.raw.toString(),
    amount: Number(g.raw) / 10 ** g.decimals,
    tokenAccounts: g.tokenAccounts,
    isNativeSol: g.isNativeSol,
  }));
}

/**
 * Pure policy evaluation (unit-tested). Concentration is measured on
 * NON-stable holdings as % of PRICED value (unpriced holdings are excluded
 * from the denominator — the UI labels it as such). Stablecoins are
 * excluded from the concentration cap: an all-stable vault is not
 * "over-concentrated". The draft is sized from the largest NON-stable
 * holding, so a low runway still produces a draft when the largest
 * holding happens to be a stablecoin.
 */
export function evaluatePolicy(args: {
  at: string;
  grouped: GroupedHolding[];
  totalUsd: number;
  stablecoinUsd: number;
  runway: CheckResult["runway"];
  unpricedCount: number;
  vaultEmpty: boolean;
}): {
  alerts: Alert[];
  largestOverall: { symbol: string; mint: string; pct: number } | null;
  largestNonStable: { symbol: string; mint: string; pct: number; usd: number } | null;
  draftSizing: {
    needUsd: number;
    fromUsd: number;
    swapUsd: number;
    reachesTarget: boolean;
    postSwapRunway: number;
    monthly: number;
  } | null;
} {
  const alerts: Alert[] = [];
  const at = args.at;
  let largestOverall: { symbol: string; mint: string; pct: number } | null = null;
  let largestNonStable: { symbol: string; mint: string; pct: number; usd: number } | null = null;
  for (const h of args.grouped) {
    if (h.usd == null || args.totalUsd <= 0) continue;
    const pct = (h.usd / args.totalUsd) * 100;
    if (!largestOverall || pct > largestOverall.pct) {
      largestOverall = { symbol: h.symbol, mint: h.mint, pct };
    }
    if (!STABLE_MINTS.has(h.mint)) {
      if (!largestNonStable || pct > largestNonStable.pct) {
        largestNonStable = { symbol: h.symbol, mint: h.mint, pct, usd: h.usd };
      }
    }
  }

  const runway = args.runway;
  // If a stablecoin holding could not be priced at all, runway is not
  // measurable — suppress RUNWAY_LOW rather than false-alarming. (Listed
  // stables get the $1 peg-price fallback, so this is a safety net.)
  const stableUnpriced = args.grouped.some((h) => STABLE_MINTS.has(h.mint) && h.usd == null);
  const runwayLow =
    runway.months != null && runway.months < cfg.minRunwayMonths && !args.vaultEmpty && !stableUnpriced;

  if (runwayLow) {
    alerts.push({
      level: "critical",
      code: "RUNWAY_LOW",
      message: `Stablecoin runway ${runway.months!.toFixed(1)} months is below the ${cfg.minRunwayMonths}-month policy (basis: ${runway.basis}).`,
      at,
      mandateRule: ruleForAlert("RUNWAY_LOW"),
    });
  }
  if (largestNonStable && largestNonStable.pct > cfg.maxConcentrationPct) {
    alerts.push({
      level: "warning",
      code: "CONCENTRATION_HIGH",
      message: `${largestNonStable.symbol} is ${largestNonStable.pct.toFixed(1)}% of priced treasury value, above the ${cfg.maxConcentrationPct}% policy cap.`,
      at,
      mandateRule: ruleForAlert("CONCENTRATION_HIGH"),
    });
  }
  if (args.unpricedCount > 0) {
    alerts.push({
      level: "info",
      code: "UNPRICED_HOLDINGS",
      message: `${args.unpricedCount} holding(s) could not be priced without a CoinGecko API key — their USD value is excluded from totals.`,
      at,
      mandateRule: ruleForAlert("UNPRICED_HOLDINGS"),
    });
  }
  // VAULT_EMPTY suppresses RUNWAY_LOW (an empty vault has no runway).
  if (args.vaultEmpty) {
    alerts.push({
      level: "warning",
      code: "VAULT_EMPTY",
      message: "Vault holds no SOL and no token accounts with a balance.",
      at,
      mandateRule: ruleForAlert("VAULT_EMPTY"),
    });
  }

  let draftSizing: ReturnType<typeof evaluatePolicy>["draftSizing"] = null;
  if (runwayLow && largestNonStable) {
    const monthly = runway.monthlyOutflowUsd ?? cfg.monthlyBurnUsd;
    const targetStable = cfg.minRunwayMonths * monthly;
    const needUsd = Math.max(0, targetStable - args.stablecoinUsd);
    const fromUsd = largestNonStable.usd;
    const swapUsd = Math.min(needUsd, fromUsd);
    if (swapUsd > 0) {
      const postSwapRunway = (args.stablecoinUsd + swapUsd) / monthly;
      draftSizing = {
        needUsd: round2(needUsd),
        fromUsd: round2(fromUsd),
        swapUsd: round2(swapUsd),
        reachesTarget: postSwapRunway >= cfg.minRunwayMonths,
        postSwapRunway: round1(postSwapRunway),
        monthly,
      };
    }
  }

  return {
    alerts,
    largestOverall: largestOverall ? { ...largestOverall, pct: round1(largestOverall.pct) } : null,
    largestNonStable: largestNonStable
      ? { ...largestNonStable, pct: round1(largestNonStable.pct), usd: round2(largestNonStable.usd) }
      : null,
    draftSizing,
  };
}

/**
 * Signer memo (Phase 3): one page answering "why sign this proposal?"
 * Pure function — the dashboard renders it, and a signer can read it
 * without opening the code. Every claim cites a number from the check.
 */
export function buildSignerMemo(args: {
  fromSymbol: string;
  swapUsd: number;
  trancheCount: number;
  tranche1Usd: number;
  runwayMonths: number | null;
  runwayBasis: string;
  postSwapRunway: number;
  reachesTarget: boolean;
  minRunwayMonths: number;
  monthlyBurnUsd: number;
  concentrationPct: number | null;
  maxConcentrationPct: number;
  totalUsd: number;
  stablecoinUsd: number;
  quoteImpactPct: number | null;
  bindingCap: "tvl" | "impact" | "none";
  simulationOk: boolean;
  mandateRules: string[];
}): SignerMemo {
  const m = args;
  const problemParts: string[] = [];
  if (m.runwayMonths != null) {
    problemParts.push(
      `stablecoin runway is ${m.runwayMonths.toFixed(1)} months (policy: ≥ ${m.minRunwayMonths} months, basis: ${m.runwayBasis}) — the treasury holds $${m.stablecoinUsd.toLocaleString()} in stablecoins against a $${m.monthlyBurnUsd.toLocaleString()}/month burn`
    );
  }
  if (m.concentrationPct != null && m.concentrationPct > m.maxConcentrationPct) {
    problemParts.push(
      `${m.fromSymbol} is ${m.concentrationPct.toFixed(1)}% of priced treasury value (policy cap: ${m.maxConcentrationPct}%)`
    );
  }
  const problem =
    problemParts.length > 0
      ? `The treasury is out of policy: ${problemParts.join("; ")}. Total value $${m.totalUsd.toLocaleString()}.`
      : `The treasury is out of policy (see alerts). Total value $${m.totalUsd.toLocaleString()}.`;

  const action = `Swap $${m.swapUsd.toLocaleString()} of ${m.fromSymbol} into USDC, split into ${m.trancheCount} tranche(s) (tranche 1: $${m.tranche1Usd.toLocaleString()}, ready to sign now; later tranches are re-quoted at execution). This lifts stablecoin runway to ${m.postSwapRunway.toFixed(1)} months${m.reachesTarget ? `, restoring the ${m.minRunwayMonths}-month policy` : ` — still short of the ${m.minRunwayMonths}-month target, so the burn rate or funding also needs attention`}. Tranche sizing is capped by ${m.bindingCap === "impact" ? "the price-impact budget (≤1% per tranche)" : m.bindingCap === "tvl" ? "pool TVL (5% of the deepest pool)" : "available liquidity"}. The payload is a real, simulated Squads proposal (simulation ${m.simulationOk ? "passed" : "FAILED — review before signing"}); nothing moves until the multisig threshold of signers approve it in Squads.`;

  const riskParts: string[] = [];
  if (m.quoteImpactPct != null) riskParts.push(`tranche 1 price impact ${m.quoteImpactPct.toFixed(2)}%`);
  riskParts.push("the Jupiter quote expires within minutes — re-run the agent for a fresh quote if you delay signing");
  if (!m.reachesTarget) riskParts.push("the swap alone does not restore the runway target; it buys time, it does not fix the burn/funding gap");
  riskParts.push("USDC is a stablecoin, not a guarantee — the rebalance trades concentration risk for stablecoin risk");
  const risk = `Risks: ${riskParts.join("; ")}.`;

  const ifNotSigned = m.runwayMonths != null
    ? `If this is not signed, runway stays at ${m.runwayMonths.toFixed(1)} months and the treasury keeps ${m.concentrationPct != null ? `${m.concentrationPct.toFixed(1)}% in ${m.fromSymbol}` : `its current mix`} — the next month of burn (${m.monthlyBurnUsd.toLocaleString()}/mo) comes out of a treasury with $${m.stablecoinUsd.toLocaleString()} in stablecoins, so a forced sale later is likely to be larger, later, and at a worse price.`
    : `If this is not signed, the treasury stays out of policy and the concentration/runway problem compounds with every month of burn.`;

  const plainText = [
    "SIGNER MEMO — why sign this proposal?",
    "",
    `PROBLEM: ${problem}`,
    "",
    `ACTION: ${action}`,
    "",
    `RISK: ${risk}`,
    "",
    `IF NOT SIGNED: ${ifNotSigned}`,
    "",
    `MANDATE: this proposal enforces ${m.mandateRules.join(", ")} (see POLICY.md). The agent never moves funds — you approve it in Squads, or it does not happen.`,
  ].join("\n");

  return {
    title: "Why sign this proposal?",
    problem,
    action,
    risk,
    ifNotSigned,
    mandateRules: m.mandateRules,
    plainText,
  };
}

function resolveCreator(ms: MultisigInfo): { creator: PublicKey; note: string | null } {
  if (cfg.squadsCreator && ms.members.includes(cfg.squadsCreator)) {
    return { creator: new PublicKey(cfg.squadsCreator), note: null };
  }
  if (cfg.squadsCreator) {
    return {
      creator: new PublicKey(ms.members[0]),
      note: `SQUADS_CREATOR ${cfg.squadsCreator.slice(0, 8)}… is not a member of this multisig; using members[0] as creator.`,
    };
  }
  return { creator: new PublicKey(ms.members[0]), note: null };
}

export async function checkVault(): Promise<CheckResult> {
  validateConfig();
  const at = new Date().toISOString();
  const conn = getConnection();
  const cg = new CoinGeckoClient();
  const evidence: CheckResult["evidence"] = [];

  // 1. Squads multisig config. A plain (non-Squads) address falls back to
  //    a direct vault check; an RPC error STOPS the cycle (B6) — checking
  //    the multisig config account as the vault would false-alarm
  //    VAULT_EMPTY + 0-month RUNWAY_LOW.
  let ms: MultisigInfo | null = null;
  let vault: string;
  try {
    ms = await readMultisig(conn, cfg.multisig);
    vault = ms.vaultPda;
    evidence.push({
      endpoint: "solana.getAccountInfo(Squads multisig)",
      note: `threshold ${ms.threshold}/${ms.memberCount}, txIndex ${ms.transactionIndex}`,
    });
  } catch (e: any) {
    if (e instanceof NotAMultisigError) {
      vault = cfg.multisig;
      evidence.push({
        endpoint: "solana.getAccountInfo",
        note: `not a Squads multisig (${scrubSecrets(e.message)}); checking as a plain vault address`,
      });
    } else {
      throw new Error(`Squads read failed, cycle stopped: ${scrubSecrets(e?.message ?? String(e))}`);
    }
  }

  // 2. Holdings from RPC, grouped by mint (B5).
  const rawHoldings = await getVaultHoldings(conn, vault);
  evidence.push({
    endpoint: "solana.getBalance + getTokenAccountsByOwner(vault)",
    note: `${rawHoldings.length} token account(s) incl. native SOL`,
  });

  // 3. Prices.
  const mints = [...new Set(rawHoldings.map((h) => h.mint))];
  const prices = await cg.pricesByMint(mints);
  evidence.push({
    endpoint:
      cg.mode === "pro"
        ? "coingecko pro: simple/price + onchain token_price (batched)"
        : "coingecko public: simple/price (known mints only)",
    note: `mode=${cg.mode}`,
  });

  const grouped = groupHoldingsByMint(rawHoldings);
  const priced: GroupedHolding[] = grouped.map((g) => {
    const q = prices[g.mint];
    const usd = q?.usd != null ? q.usd * g.amount : null;
    return { ...g, usd, priceSource: q?.source ?? "unavailable-no-key" };
  });
  const totalUsd = priced.reduce((s, h) => s + (h.usd ?? 0), 0);
  const unpricedCount = priced.filter((h) => h.usd == null).length;
  const stablecoinUsd = priced
    .filter((h) => STABLE_MINTS.has(h.mint))
    .reduce((s, h) => s + (h.usd ?? 0), 0);
  const stablecoinPct = totalUsd > 0 ? (stablecoinUsd / totalUsd) * 100 : 0;
  const vaultEmpty = priced.length === 0;

  // 4. Runway: measured outflow first (needs a >= 14d window), policy burn
  //    as fallback. A swap out of stables counts as "outflow" here — the
  //    conservative treatment for runway (it reduces stable reserves).
  const measured = await measureStableOutflowUsd(conn, vault, STABLE_MINTS, (m) => prices[m]?.usd ?? null);
  let runway: CheckResult["runway"];
  if (measured && measured.windowDays >= 14 && measured.outflowUsd > 0) {
    const monthly = (measured.outflowUsd / measured.windowDays) * 30;
    runway = {
      months: monthly > 0 ? stablecoinUsd / monthly : null,
      basis: "measured-outflow",
      monthlyOutflowUsd: monthly,
      windowDays: measured.windowDays,
    };
    evidence.push({
      endpoint: "solana.getSignaturesForAddress + getTransaction (vault)",
      note: `measured ${measured.txsScanned} txs over ${measured.windowDays}d, outflow $${measured.outflowUsd.toFixed(2)}${measured.txsFailed ? `, ${measured.txsFailed} failed loads (within tolerance)` : ""}`,
    });
  } else {
    runway = {
      months: cfg.monthlyBurnUsd > 0 ? stablecoinUsd / cfg.monthlyBurnUsd : null,
      basis: cfg.monthlyBurnUsd > 0 ? "policy-burn" : "unknown",
      monthlyOutflowUsd: cfg.monthlyBurnUsd > 0 ? cfg.monthlyBurnUsd : null,
      windowDays: null,
    };
    if (measured) {
      evidence.push({
        endpoint: "solana.getSignaturesForAddress + getTransaction (vault)",
        note: `measured outflow not usable (window ${measured.windowDays}d < 14d or no outflow); falling back to policy burn`,
      });
    } else {
      evidence.push({
        endpoint: "solana.getSignaturesForAddress + getTransaction (vault)",
        note: "measured outflow unavailable (no recent stable outflows, too few txs, or RPC failures); falling back to policy burn",
      });
    }
  }

  // 5. Policy evaluation (pure).
  const policy = evaluatePolicy({
    at,
    grouped: priced,
    totalUsd,
    stablecoinUsd,
    runway,
    unpricedCount,
    vaultEmpty,
  });
  const alerts = policy.alerts;

  // 6. Rebalance proposal DRAFT (structured, reviewable; never executes).
  //    Honest about the outcome: if the treasury is too small to reach the
  //    target runway even after converting everything, say so — the real
  //    problem is then the burn rate / funding, not the asset mix.
  let proposalDraft: ProposalDraft | null = null;
  if (policy.draftSizing && policy.largestNonStable) {
    const sizing = policy.draftSizing;
    const from = policy.largestNonStable;
    const fromHolding = priced.find((h) => h.mint === from.mint)!;

    // Pool-liquidity-aware TWAP sizing (SquadSentinel pattern), now
    // slippage-aware (Phase 3, mandate M3): quote the same swap at
    // several sizes and cap each tranche by the smaller of the pool-TVL
    // cap and the price-impact budget.
    const pool = await getDeepestPool(from.mint);
    // Price-impact curve: quote at $1k / $2.5k / $5k / $10k / $25k (and
    // the full swap size when it is larger), then take the largest size
    // whose impact stays within the mandate budget.
    let impactCurve: ImpactPoint[] | null = null;
    let impactCap: number | null = null;
    const fromPrice = fromHolding.usd != null && fromHolding.amount > 0 ? fromHolding.usd / fromHolding.amount : 0;
    if (fromPrice > 0) {
      const sizes = [...new Set([1000, 2500, 5000, 10000, 25000, Math.ceil(sizing.swapUsd)].filter((s) => s > 0 && s <= Math.max(sizing.swapUsd, 25000)))].sort((a, b) => a - b);
      impactCurve = await getPriceImpactCurve({
        inputMint: from.mint,
        outputMint: USDC_MINT,
        taker: vault,
        slippageBps: cfg.jupiterSlippageBps,
        sizesUsd: sizes,
        pricePerUnitUsd: fromPrice,
        decimals: fromHolding.decimals,
      });
      impactCap = impactCapUsd(impactCurve, cfg.maxTrancheImpactPct);
      evidence.push({
        endpoint: "jupiter Ultra /order (multi-size, impact curve)",
        note:
          impactCurve.filter((p) => p.ok).length > 0
            ? `impact curve: ${impactCurve.map((p) => `$${p.sizeUsd.toLocaleString()}→${p.ok && p.impactPct != null ? p.impactPct.toFixed(3) + "%" : "n/a"}`).join(", ")}; budget ≤${cfg.maxTrancheImpactPct}% -> impact cap ${impactCap != null ? "$" + impactCap.toLocaleString() : "none (even the smallest size exceeds the budget — warn, do not oversize)"}`
            : "impact curve unavailable (all quotes failed) — TVL cap alone governs",
      });
    }
    const tranchePlan = computeTranchesSlippageAware(sizing.swapUsd, pool?.reserveUsd ?? null, cfg.maxTranchePct, impactCap);
    evidence.push({
      endpoint: pool ? "geckoterminal: token pools (deepest first)" : "geckoterminal: token pools",
      note: pool
        ? `deepest pool ${pool.name} (${pool.poolAddress.slice(0, 12)}…), reserve $${pool.reserveUsd.toLocaleString()}; TVL cap $${(pool.reserveUsd * cfg.maxTranchePct / 100).toLocaleString()} (${cfg.maxTranchePct}% of TVL)${impactCap != null ? `, impact cap $${impactCap.toLocaleString()} (≤${cfg.maxTrancheImpactPct}%)` : ""} -> binding cap: ${tranchePlan.bindingCap}, ${tranchePlan.tranchesUsd.length} tranche(s)`
        : "no pool data — liquidity unverified, single tranche",
    });

    // Tranche amounts in base units (integer ppm math on the raw amount).
    const trancheBaseUnits: string[] = tranchePlan.tranchesUsd.map((tUsd) => {
      const ppm = Math.round((tUsd / sizing.fromUsd) * 1_000_000);
      return ((BigInt(fromHolding.rawAmount) * BigInt(ppm)) / 1_000_000n).toString();
    });

    let quote: ProposalDraft["quote"] = null;
    let squadsPayload: SquadsPayload | null = null;
    let payloadUnavailableReason: string | null = null;

    if (ms) {
      const tranche1Base = trancheBaseUnits[0];
      const order = await fetchUltraOrder({
        inputMint: from.mint,
        outputMint: USDC_MINT,
        amountBaseUnits: tranche1Base,
        slippageBps: cfg.jupiterSlippageBps,
        taker: vault,
      });
      if (!order) {
        payloadUnavailableReason =
          "No Jupiter route/quote for this swap — instruction payload unavailable (draft is JSON-only).";
      } else {
        const swap = await extractSwapInstructions(order, conn);
        if (!swap) {
          payloadUnavailableReason =
            "Jupiter returned a quote but the swap instructions could not be extracted — instruction payload unavailable (draft is JSON-only).";
        } else {
          quote = {
            ...swap.quote,
            minOutputUsd: Number(swap.quote.minOutputBaseUnits) / 1e6,
          };
          // Re-read the multisig for a FRESH transactionIndex — a cached
          // PDA expires the moment anyone creates a new proposal.
          try {
            const fresh = await readMultisig(conn, cfg.multisig);
            const { creator, note } = resolveCreator(fresh);
            if (note) evidence.push({ endpoint: "squads creator", note });
            const { blockhash } = await conn.getLatestBlockhash();
            const inner = new TransactionMessage({
              payerKey: new PublicKey(vault),
              recentBlockhash: blockhash,
              instructions: swap.instructions,
            });
            squadsPayload = await buildSquadsPayload({
              conn,
              multisigPda: new PublicKey(cfg.multisig),
              vaultPda: new PublicKey(vault),
              vaultIndex: cfg.vaultIndex,
              creator,
              transactionIndex: fresh.transactionIndex,
              innerMessage: inner,
              addressLookupTableAccounts: swap.addressLookupTableAccounts,
            });
            evidence.push({
              endpoint: "jupiter Ultra /order + Squads instructions",
              note: `tranche 1 quote: $${(Number(swap.quote.outAmountBaseUnits) / 1e6).toFixed(2)} USDC out, min $${quote.minOutputUsd.toFixed(2)} at ${cfg.jupiterSlippageBps}bps slippage, impact ${swap.quote.priceImpactPct ?? "?"}%, route ${swap.quote.routeLabels.join(" -> ") || "n/a"}, platform fee ${swap.quote.platformFeeBps}bps; payload simulation ${squadsPayload.simulation.ok ? "OK" : "FAILED: " + (squadsPayload.simulation.error ?? "?")}`,
            });
          } catch (e: any) {
            payloadUnavailableReason = `Could not re-read the multisig for a fresh transaction index (${scrubSecrets(e?.message ?? String(e))}); instruction payload not built (draft is JSON-only).`;
          }
        }
      }
    } else {
      payloadUnavailableReason =
        "Not a Squads multisig — no on-chain proposal slot to anchor the payload to (draft is JSON-only).";
    }

    const reason = sizing.reachesTarget
      ? `Convert $${sizing.swapUsd.toFixed(2)} of ${from.symbol} to USDC to restore ${cfg.minRunwayMonths}-month stablecoin runway (currently ${runway.months!.toFixed(1)}mo).`
      : `Convert $${sizing.swapUsd.toFixed(2)} of ${from.symbol} to USDC. This only lifts runway to ${sizing.postSwapRunway.toFixed(1)} months (currently ${runway.months!.toFixed(1)}mo) — the treasury is too small to reach the ${cfg.minRunwayMonths}-month target at a $${sizing.monthly.toLocaleString()}/mo burn; the burn rate or funding needs attention, not just the asset mix.`;

    // Mandate rules this draft enforces: runway (the draft exists because
    // runway is low), concentration (when it also fired), slippage (the
    // tranche sizing), and human-in-the-loop (always — the draft is not
    // an execution).
    const draftMandateRules = ["M1-RUNWAY", "M3-SLIPPAGE", "M4-HUMAN"];
    if (alerts.some((a) => a.code === "CONCENTRATION_HIGH")) draftMandateRules.splice(1, 0, "M2-CONCENTRATION");

    proposalDraft = {
      action: "swap-to-stablecoin",
      reason,
      fromMint: from.mint,
      fromSymbol: from.symbol,
      toMint: USDC_MINT,
      toSymbol: "USDC",
      amountUsd: tranchePlan.tranchesUsd[0],
      note:
        "Draft only. A signer must review and approve this in Squads; the agent never moves funds. " +
        (tranchePlan.liquidityVerified
          ? `Swap is split into ${tranchePlan.tranchesUsd.length} tranche(s), capped by ${tranchePlan.bindingCap === "impact" ? `the price-impact budget (≤${cfg.maxTrancheImpactPct}% per tranche)` : `pool TVL (${cfg.maxTranchePct}% of the deepest pool)`}. Quotes expire within minutes — tranche 1 is built now; later tranches are re-quoted and built when the previous one executes.`
          : "Pool liquidity could not be verified — check the pool depth before signing."),
      squadsProposalPda: squadsPayload
        ? squadsPayload.proposalPda
        : ms
          ? nextProposalPda(ms.address, ms.transactionIndex)
          : null,
      createdAt: at,
      mandateRules: draftMandateRules,
      tranches: tranchePlan.tranchesUsd.map((tUsd, i) => ({
        index: i + 1,
        amountUsd: tUsd,
        amountBaseUnits: trancheBaseUnits[i],
        status: i === 0 && squadsPayload ? ("ready" as const) : ("planned" as const),
      })),
      liquidity: {
        poolAddress: pool?.poolAddress ?? null,
        poolName: pool?.name ?? null,
        reserveUsd: pool?.reserveUsd ?? null,
        maxTrancheUsd: tranchePlan.maxTrancheUsd,
        verified: tranchePlan.liquidityVerified,
        bindingCap: tranchePlan.bindingCap,
        impactCapUsd: tranchePlan.impactCapUsd,
      },
      impactCurve,
      quote,
      squadsPayload,
      payloadUnavailableReason,
      signerMemo: null, // filled below (needs the quote + simulation result)
    };

    // Signer memo (Phase 3): one page answering "why sign this?"
    proposalDraft.signerMemo = buildSignerMemo({
      fromSymbol: from.symbol,
      swapUsd: sizing.swapUsd,
      trancheCount: tranchePlan.tranchesUsd.length,
      tranche1Usd: tranchePlan.tranchesUsd[0],
      runwayMonths: runway.months,
      runwayBasis: runway.basis,
      postSwapRunway: sizing.postSwapRunway,
      reachesTarget: sizing.reachesTarget,
      minRunwayMonths: cfg.minRunwayMonths,
      monthlyBurnUsd: sizing.monthly,
      concentrationPct: policy.largestNonStable?.pct ?? null,
      maxConcentrationPct: cfg.maxConcentrationPct,
      totalUsd,
      stablecoinUsd,
      quoteImpactPct: quote?.priceImpactPct != null ? Math.abs(quote.priceImpactPct) : null,
      bindingCap: tranchePlan.bindingCap,
      simulationOk: squadsPayload?.simulation.ok ?? false,
      mandateRules: draftMandateRules,
    });
  }

  // 7. Stress test (Phase 3): if the largest holding repeated its worst
  //    30-day drawdown, what would the treasury be worth? Uses the
  //    CoinGecko market_chart for the holding's coin id (public, free).
  //    Only for holdings with a known CoinGecko id.
  let stressTest: StressTest | null = null;
  if (policy.largestNonStable) {
    const largest = priced.find((h) => h.mint === policy.largestNonStable!.mint);
    const coinId = largest ? KNOWN_MINTS[largest.mint]?.id : undefined;
    if (largest && coinId && largest.usd != null) {
      const chart = await cg.marketChart(coinId, 30);
      const dd = chart ? worstDrawdown(chart) : null;
      if (dd) {
        const stressedHoldingUsd = largest.usd * (1 - dd.pct / 100);
        stressTest = {
          symbol: largest.symbol,
          coinId,
          days: 30,
          worstDrawdownPct: Math.round(dd.pct * 100) / 100,
          peakPrice: dd.peakPrice,
          troughPrice: dd.troughPrice,
          peakAt: new Date(dd.peakAt).toISOString(),
          troughAt: new Date(dd.troughAt).toISOString(),
          currentTreasuryUsd: round2(totalUsd),
          stressedTreasuryUsd: round2(totalUsd - largest.usd + stressedHoldingUsd),
          stressedHoldingUsd: round2(stressedHoldingUsd),
          note: `If ${largest.symbol} repeated its worst ${30}-day drawdown (${dd.pct.toFixed(1)}%, ${new Date(dd.peakAt).toISOString().slice(0, 10)} → ${new Date(dd.troughAt).toISOString().slice(0, 10)}), the treasury would be worth $${round2(totalUsd - largest.usd + stressedHoldingUsd).toLocaleString()} instead of $${round2(totalUsd).toLocaleString()}.`,
        };
        evidence.push({
          endpoint: "coingecko: coins/{id}/market_chart (30d)",
          note: `stress test: ${largest.symbol} worst 30d drawdown ${dd.pct.toFixed(1)}% -> treasury $${stressTest.stressedTreasuryUsd.toLocaleString()} (from $${totalUsd.toLocaleString()})`,
        });
      }
    }
  }

  return {
    at,
    mode: cg.mode,
    policy: {
      minRunwayMonths: cfg.minRunwayMonths,
      maxConcentrationPct: cfg.maxConcentrationPct,
      monthlyBurnUsd: cfg.monthlyBurnUsd,
      maxTranchePct: cfg.maxTranchePct,
      maxTrancheImpactPct: cfg.maxTrancheImpactPct,
    },
    mandate: mandateRules(),
    multisig: ms
      ? { address: ms.address, threshold: ms.threshold, memberCount: ms.memberCount, transactionIndex: ms.transactionIndex }
      : null,
    vault,
    holdings: priced,
    totalUsd: round2(totalUsd),
    unpricedCount,
    stablecoinUsd: round2(stablecoinUsd),
    stablecoinPct: round1(stablecoinPct),
    largestHolding: policy.largestOverall,
    runway: { ...runway, months: runway.months != null ? round1(runway.months) : null },
    alerts,
    proposalDraft,
    stressTest,
    evidence,
  };
}
