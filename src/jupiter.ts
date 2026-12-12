// Jupiter Ultra (public, no key) — swap quotes + real swap instructions.
//
// The Ultra /order endpoint returns a full unsigned VersionedTransaction
// for the taker (here: the vault PDA). We extract its instructions by
// decompiling with the address lookup tables the transaction references,
// then embed those instructions in the Squads vault transaction message.
//
// We NEVER call /execute and NEVER sign anything. The order is only a
// quote: it expires with its blockhash, so the draft records the quote
// time / min output / request id and is labelled quote-dependent.
//
// Pool data comes from GeckoTerminal (CoinGecko's onchain product, free,
// no key): the deepest pool's TVL caps each TWAP tranche (SquadSentinel
// pattern — copy the idea, not the code).
import {
  AddressLookupTableAccount,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import type { ReadOnlyConnection } from "./solana.js";
import { scrubSecrets } from "./coingecko.js";

const ULTRA_ORDER_URL = "https://api.jup.ag/ultra/v1/order";
const GECKOTERMINAL_POOLS_URL = "https://api.geckoterminal.com/api/v2/networks/solana/tokens";
const FETCH_TIMEOUT_MS = 15_000;

export type JupiterQuote = {
  inMint: string;
  outMint: string;
  inAmountBaseUnits: string;
  outAmountBaseUnits: string;
  /** otherAmountThreshold — minimum output at the quoted slippage. */
  minOutputBaseUnits: string;
  priceImpactPct: number | null;
  routeLabels: string[];
  platformFeeBps: number;
  requestId: string;
  quoteAt: string;
  taker: string;
};

export type SwapInstructions = {
  instructions: TransactionInstruction[];
  addressLookupTableAccounts: AddressLookupTableAccount[];
  quote: JupiterQuote;
};

async function fetchJson(url: string, tries = 2): Promise<any> {
  let last: any;
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { headers: { accept: "application/json" }, signal: ctrl.signal });
      if (!res.ok) throw new Error(`Jupiter ${res.status} on ${scrubSecrets(url)}`);
      return await res.json();
    } catch (e: any) {
      last = e?.name === "AbortError" ? new Error(`Jupiter fetch timed out on ${scrubSecrets(url)}`) : e;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw last ?? new Error("Jupiter fetch failed");
}

/** Fetch an Ultra swap order (quote) for the vault as taker.
 *  Returns null when there is no route / the API fails — the caller then
 *  falls back to a JSON-only draft and says so. */
export async function fetchUltraOrder(args: {
  inputMint: string;
  outputMint: string;
  amountBaseUnits: string;
  slippageBps: number;
  taker: string;
}): Promise<any | null> {
  const qs = new URLSearchParams({
    inputMint: args.inputMint,
    outputMint: args.outputMint,
    amount: args.amountBaseUnits,
    taker: args.taker,
    slippageBps: String(args.slippageBps),
  });
  try {
    return await fetchJson(`${ULTRA_ORDER_URL}?${qs.toString()}`);
  } catch {
    return null;
  }
}

/** Extract the real swap instructions from an Ultra order transaction.
 *  The order's VersionedTransaction references address lookup tables;
 *  they must be resolved from RPC before decompiling. */
export async function extractSwapInstructions(
  order: any,
  conn: ReadOnlyConnection
): Promise<SwapInstructions | null> {
  try {
    if (!order?.transaction) return null;
    const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, "base64"));
    const alts: AddressLookupTableAccount[] = [];
    for (const lookup of tx.message.addressTableLookups) {
      const res = await conn.getAddressLookupTable(new PublicKey(lookup.accountKey));
      if (!res.value) return null;
      alts.push(res.value);
    }
    const decompiled = TransactionMessage.decompile(tx.message, {
      addressLookupTableAccounts: alts,
    });
    const routeLabels: string[] = [];
    for (const leg of order.routePlan ?? []) {
      const label = leg?.swapInfo?.label;
      if (label && !routeLabels.includes(label)) routeLabels.push(label);
    }
    const quote: JupiterQuote = {
      inMint: order.inputMint,
      outMint: order.outputMint,
      inAmountBaseUnits: String(order.inAmount),
      outAmountBaseUnits: String(order.outAmount),
      minOutputBaseUnits: String(order.otherAmountThreshold),
      priceImpactPct:
        typeof order.priceImpactPct === "number"
          ? order.priceImpactPct
          : order.priceImpactPct != null
            ? Number(order.priceImpactPct)
            : null,
      routeLabels,
      platformFeeBps: Number(order.platformFee?.feeBps ?? order.feeBps ?? 0),
      requestId: String(order.requestId ?? ""),
      quoteAt: new Date().toISOString(),
      taker: String(order.taker ?? ""),
    };
    return { instructions: decompiled.instructions, addressLookupTableAccounts: alts, quote };
  } catch {
    return null;
  }
}

/** Deepest pool for a token (by reserve USD) via GeckoTerminal. */
export async function getDeepestPool(
  mint: string
): Promise<{ poolAddress: string; name: string; reserveUsd: number } | null> {
  try {
    const data = await fetchJson(`${GECKOTERMINAL_POOLS_URL}/${mint}/pools?page=1`);
    const pools = data?.data ?? [];
    if (!pools.length) return null;
    const top = pools[0]?.attributes;
    const reserve = Number(top?.reserve_in_usd ?? 0);
    if (!reserve || reserve <= 0) return null;
    return { poolAddress: String(top.address), name: String(top.name ?? ""), reserveUsd: reserve };
  } catch {
    return null;
  }
}

/** Split a swap into TWAP tranches capped at maxTranchePct% of the deepest
 *  pool's TVL. Even split so no tranche is a dust remainder. When pool
 *  data is unavailable, a single tranche is returned and flagged
 *  liquidity-unverified (the draft says so honestly). */
export function computeTranches(
  totalUsd: number,
  poolReserveUsd: number | null,
  maxTranchePct: number
): {
  tranchesUsd: number[];
  maxTrancheUsd: number | null;
  poolReserveUsd: number | null;
  liquidityVerified: boolean;
} {
  return computeTranchesSlippageAware(totalUsd, poolReserveUsd, maxTranchePct, null);
}

/**
 * Slippage-aware tranche sizing (Phase 3, mandate rule M3). A tranche is
 * capped by BOTH the pool-TVL cap (maxTranchePct% of the deepest pool)
 * AND the price-impact budget (impactCapUsd — the largest size whose
 * multi-size Jupiter quote stays within the impact budget). The binding
 * cap is the smaller of the two. When neither cap is known, a single
 * tranche is returned and flagged liquidity-unverified.
 *
 * impactCapUsd is null when no impact curve could be measured (quote
 * failures) — then the TVL cap alone governs, and the draft says the
 * impact budget could not be verified.
 */
export function computeTranchesSlippageAware(
  totalUsd: number,
  poolReserveUsd: number | null,
  maxTranchePct: number,
  impactCapUsd: number | null
): {
  tranchesUsd: number[];
  maxTrancheUsd: number | null;
  poolReserveUsd: number | null;
  liquidityVerified: boolean;
  /** Which cap bound the tranche size. */
  bindingCap: "tvl" | "impact" | "none";
  impactCapUsd: number | null;
} {
  const tvlCap =
    poolReserveUsd != null && poolReserveUsd > 0
      ? poolReserveUsd * (maxTranchePct / 100)
      : null;
  const caps: { kind: "tvl" | "impact"; value: number }[] = [];
  if (tvlCap != null) caps.push({ kind: "tvl", value: tvlCap });
  if (impactCapUsd != null && impactCapUsd > 0) caps.push({ kind: "impact", value: impactCapUsd });
  if (caps.length === 0) {
    return {
      tranchesUsd: [Math.round(totalUsd * 100) / 100],
      maxTrancheUsd: null,
      poolReserveUsd,
      liquidityVerified: false,
      bindingCap: "none",
      impactCapUsd: null,
    };
  }
  caps.sort((a, b) => a.value - b.value);
  const binding = caps[0];
  const maxTrancheUsd = binding.value;
  const n = Math.max(1, Math.ceil(totalUsd / maxTrancheUsd));
  const each = Math.round((totalUsd / n) * 100) / 100;
  const tranches: number[] = [];
  for (let i = 0; i < n; i++) {
    tranches.push(i === n - 1 ? Math.round((totalUsd - each * (n - 1)) * 100) / 100 : each);
  }
  return {
    tranchesUsd: tranches,
    maxTrancheUsd: Math.round(maxTrancheUsd * 100) / 100,
    poolReserveUsd,
    liquidityVerified: true,
    bindingCap: binding.kind,
    impactCapUsd: impactCapUsd != null ? Math.round(impactCapUsd * 100) / 100 : null,
  };
}

/** One point on the price-impact curve: a Jupiter quote at a given size. */
export type ImpactPoint = {
  sizeUsd: number;
  impactPct: number | null;
  /** null when the quote failed / no route at this size. */
  ok: boolean;
};

/**
 * Price-impact curve (Phase 3): quote the same swap at several sizes and
 * record the price impact at each. The agent sizes tranches from this
 * curve (mandate M3) instead of guessing from pool TVL alone. Sizes are
 * in USD; pricePerUnit + decimals convert a USD size to base units.
 * A failed quote at one size is recorded as ok:false and skipped — it
 * never fails the whole curve.
 */
export async function getPriceImpactCurve(args: {
  inputMint: string;
  outputMint: string;
  taker: string;
  slippageBps: number;
  sizesUsd: number[];
  pricePerUnitUsd: number;
  decimals: number;
}): Promise<ImpactPoint[]> {
  const points: ImpactPoint[] = [];
  for (const sizeUsd of args.sizesUsd) {
    if (args.pricePerUnitUsd <= 0) {
      points.push({ sizeUsd, impactPct: null, ok: false });
      continue;
    }
    const units = (sizeUsd / args.pricePerUnitUsd) * 10 ** args.decimals;
    if (!Number.isFinite(units) || units <= 0) {
      points.push({ sizeUsd, impactPct: null, ok: false });
      continue;
    }
    const order = await fetchUltraOrder({
      inputMint: args.inputMint,
      outputMint: args.outputMint,
      amountBaseUnits: Math.floor(units).toString(),
      slippageBps: args.slippageBps,
      taker: args.taker,
    });
    if (!order) {
      points.push({ sizeUsd, impactPct: null, ok: false });
      continue;
    }
    const impact =
      typeof order.priceImpactPct === "number"
        ? order.priceImpactPct
        : order.priceImpactPct != null
          ? Number(order.priceImpactPct)
          : null;
    points.push({
      sizeUsd,
      impactPct: impact != null && Number.isFinite(impact) ? Math.abs(impact) : null,
      ok: impact != null && Number.isFinite(impact),
    });
  }
  return points;
}

/**
 * Largest size on the impact curve whose price impact stays within the
 * budget (mandate M3). Returns null when no quoted size is within budget
 * (even the smallest tranche would move the market too much — the draft
 * must warn, not silently oversize).
 */
export function impactCapUsd(curve: ImpactPoint[], maxImpactPct: number): number | null {
  const within = curve.filter((p) => p.ok && p.impactPct != null && p.impactPct <= maxImpactPct);
  if (!within.length) return null;
  return Math.max(...within.map((p) => p.sizeUsd));
}
