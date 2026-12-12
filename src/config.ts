// Config: env vars + policy. No secrets are ever committed;
// the CoinGecko key (when claimed) lives in .env only.
import { config as dotenv } from "dotenv";
dotenv();

function numEnv(name: string, def: string): number {
  return Number(process.env[name] ?? def);
}

export const cfg = {
  rpcUrl: process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com",
  coingeckoApiKey: process.env.COINGECKO_API_KEY || "",
  multisig: process.env.SQUADS_MULTISIG || "8PXcoactRBSTRkpJRoVunqD7yJ5WBU5ha12XxtfnmiDz",
  vaultIndex: numEnv("VAULT_INDEX", "0"),
  minRunwayMonths: numEnv("MIN_RUNWAY_MONTHS", "6"),
  maxConcentrationPct: numEnv("MAX_CONCENTRATION_PCT", "50"),
  monthlyBurnUsd: numEnv("MONTHLY_BURN_USD", "5000"),
  // Member pubkey that creates Squads proposals (pays rent, signs the outer
  // tx in their own wallet). Empty = first member of the multisig.
  squadsCreator: process.env.SQUADS_CREATOR || "",
  // Max size of one swap tranche, as % of the deepest pool's TVL.
  maxTranchePct: numEnv("MAX_TRANCHE_PCT_OF_POOL_TVL", "5"),
  jupiterSlippageBps: numEnv("JUPITER_SLIPPAGE_BPS", "50"),
  // Max price impact of one swap tranche, in % (mandate rule M3).
  // Tranches are sized to the smaller of the pool-TVL cap and the size
  // whose multi-size Jupiter quote stays within this impact budget.
  maxTrancheImpactPct: numEnv("MAX_TRANCHE_IMPACT_PCT", "1"),
  schedulerIntervalMinutes: numEnv("SCHEDULER_INTERVAL_MINUTES", "60"),
  // Extra stablecoin mints (comma-separated) beyond the defaults below.
  // The treasurer asserts these are stablecoins; they are priced at $1
  // (labelled "peg-price") when CoinGecko cannot price them.
  stableMintsEnv: process.env.STABLE_MINTS || "",
};

/**
 * Validate config at startup. Throws (the CLI exits) on invalid values.
 * Without this, a typo like MIN_RUNWAY_MONTHS=six becomes NaN and every
 * < / > comparison is false — alerts silently never fire (Quick B7).
 */
export function validateConfig(c: typeof cfg = cfg): void {
  const bad: string[] = [];
  const check = (name: string, v: number, ok: (x: number) => boolean) => {
    if (!ok(v)) bad.push(`${name} is not a valid value (${process.env[name] ?? "default"})`);
  };
  check("VAULT_INDEX", c.vaultIndex, (x) => Number.isInteger(x) && x >= 0);
  check("MIN_RUNWAY_MONTHS", c.minRunwayMonths, (x) => Number.isFinite(x) && x > 0);
  check("MAX_CONCENTRATION_PCT", c.maxConcentrationPct, (x) => Number.isFinite(x) && x > 0 && x <= 100);
  check("MONTHLY_BURN_USD", c.monthlyBurnUsd, (x) => Number.isFinite(x) && x >= 0);
  check("MAX_TRANCHE_PCT_OF_POOL_TVL", c.maxTranchePct, (x) => Number.isFinite(x) && x > 0 && x <= 100);
  check("JUPITER_SLIPPAGE_BPS", c.jupiterSlippageBps, (x) => Number.isInteger(x) && x >= 0 && x <= 10000);
  check("MAX_TRANCHE_IMPACT_PCT", c.maxTrancheImpactPct, (x) => Number.isFinite(x) && x > 0 && x <= 100);
  check("SCHEDULER_INTERVAL_MINUTES", c.schedulerIntervalMinutes, (x) => Number.isFinite(x) && x >= 1);
  if (bad.length) throw new Error(`Invalid config: ${bad.join("; ")}`);
}

// Well-known Solana mints -> CoinGecko coin ids (priced via the FREE
// public simple/price endpoint, no key needed).
// stSOL mint verified on-chain 2026-12-09 (the old value in Phase 1 did
// not exist; the correct Lido stSOL mint is used now — Quick B9).
// PYUSD + USDS mints verified on-chain 2026-12-09 against CoinGecko's
// published Solana contract addresses. DAI is NOT listed: CoinGecko has
// no Solana platform entry for it, so no mint/id pair could be verified —
// add it via STABLE_MINTS env if the treasurer needs it.
export const KNOWN_MINTS: Record<string, { id: string; symbol: string; stable: boolean }> = {
  "So11111111111111111111111111111111111111112": { id: "solana", symbol: "SOL", stable: false },
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": { id: "usd-coin", symbol: "USDC", stable: true },
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB": { id: "tether", symbol: "USDT", stable: true },
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo": { id: "paypal-usd", symbol: "PYUSD", stable: true },
  "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA": { id: "usds", symbol: "USDS", stable: true },
  "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So": { id: "msol", symbol: "mSOL", stable: false },
  "7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj": { id: "lido-staked-sol", symbol: "stSOL", stable: false },
  "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN": { id: "jupiter", symbol: "JUP", stable: false },
  // Demo vault's own token (verified via CoinGecko search: id crypto-of-thrones,
  // mint published on the project's official links page cot.gg/official-links).
  "5kqi4kDq56H9UfHq14jXtmy189zpyxaYdXCQ4qHvDtHW": { id: "crypto-of-thrones", symbol: "COT", stable: false },
};

/** Stablecoin mints: every stable in KNOWN_MINTS plus STABLE_MINTS env. */
export const STABLE_MINTS: Set<string> = new Set([
  ...Object.entries(KNOWN_MINTS)
    .filter(([, v]) => v.stable)
    .map(([mint]) => mint),
  ...cfg.stableMintsEnv
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
]);

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOL_MINT = "So11111111111111111111111111111111111111112";
