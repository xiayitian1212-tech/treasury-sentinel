// Phase 3 scan v3: "State of Solana DAO Treasuries" (mini-report).
// v1 lesson: uniform-random Squads multisigs are overwhelmingly dust
// (67 candidates -> 32 non-empty -> 3 with priced total >= $25), and the
// public RPC 429s under per-vault calls. v2 batched the screen but still
// decoded every multisig (2 heavy calls per 100) and 429-spiralled.
// v3 derives vault PDAs locally (getProgramAccounts already filtered by
// the multisig discriminator) and reads SOL with ONE lamports-only
// getMultipleAccountsInfo per 100 vaults; token reads only for SOL >= 0.1
// vaults + a 1-in-5 low-SOL sample; threshold/memberCount read at the
// end, kept vaults only. Pacing is deliberately gentle (concurrency 2,
// 700ms sleeps) because the public RPC 429s under bursts.
// Pricing: CoinGecko PUBLIC API only (no key), stables peg-priced at $1.
// Read-only: no signing, no sending, no spending.
// Outputs: anonymized data.json (report dir) + raw audit file with
// addresses (treasury-sentinel/data/, internal only, never publish).
import { Connection, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import bs58 from "bs58";
import fs from "node:fs";
import path from "node:path";
import { getConnection, readMultisig, getVaultHoldings, type Holding } from "../src/solana.js";
import { CoinGeckoClient } from "../src/coingecko.js";
import { groupHoldingsByMint } from "../src/sentinel.js";
import { STABLE_MINTS } from "../src/config.js";

const RPC = "https://api.mainnet-beta.solana.com";
const MONTHLY_BURN_USD = 5000;
const DUST_TOTAL_USD = 25; // priced total below this = dust, excluded from sample
const SOL_SCREEN = 0.1; // full token scan if vault SOL >= this
const LOW_SOL_SAMPLE_RATE = 0.2; // 1-in-5 of low/zero-SOL vaults also fully scanned
const TARGET_KEPT = 25;
const NONEMPTY_TARGET = 80; // stop screening once this many non-empty vaults
// are in hand: kept (priced >= $25) runs ~1/3 of non-empty, so ~80
// non-empty yields ~25 kept. The kept count itself is only known after
// pricing, so the loop breaks on non-empty, not kept.
const MAX_CANDIDATES = 1500;
const SEED = 20261209;
const BATCH = 100;
const TOKEN_CONCURRENCY = 2; // gentle: public RPC 429s under bursts
const TOKEN_SLEEP_MS = 700;
const BATCH_SLEEP_MS = 3000;

const OUT_RAW = new URL("../data/scan-raw.json", import.meta.url).pathname;
const REPORT_DIR = path.resolve(process.env.HOME!, "workspace/long-tail-hackathon/treasury-report");
const OUT_DATA = path.join(REPORT_DIR, "data.json");

const COT_MULTISIG = "8PXcoactRBSTRkpJRoVunqD7yJ5WBU5ha12XxtfnmiDz";
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function withRetry<T>(label: string, fn: () => Promise<T>, tries = 4): Promise<T> {
  let last: any;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e: any) {
      last = e;
      console.log(`  [retry ${i + 1}/${tries}] ${label}: ${String(e?.message ?? e).slice(0, 110)}`);
      await sleep(1500 * (i + 1) + Math.random() * 500);
    }
  }
  throw last;
}

type RawVault = {
  multisig: string;
  vault: string;
  threshold: number;
  memberCount: number;
  solLamports: number;
  holdings: Holding[];
};

/** Token accounts only (SOL balance already known from the batch screen). */
async function getTokenHoldings(
  conn: ReturnType<typeof getConnection>,
  vaultAddress: string
): Promise<Holding[]> {
  const vault = new PublicKey(vaultAddress);
  const holdings: Holding[] = [];
  for (const programId of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
    const accts = await withRetry("getParsedTokenAccountsByOwner", () =>
      conn.getParsedTokenAccountsByOwner(vault, { programId })
    );
    for (const { pubkey, account } of accts.value) {
      const info: any = (account.data as any).parsed?.info;
      const raw = info?.tokenAmount?.amount as string | undefined;
      if (!info || !raw || BigInt(raw) <= 0n) continue;
      holdings.push({
        mint: info.mint,
        symbol: null,
        rawAmount: raw,
        amount: Number(info.tokenAmount.uiAmountString ?? info.tokenAmount.uiAmount ?? 0),
        decimals: Number(info.tokenAmount.decimals),
        tokenAccounts: [pubkey.toBase58()],
        isNativeSol: false,
      });
    }
  }
  return holdings;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const round1 = (n: number) => Math.round(n * 10) / 10;

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function main() {
  const at = new Date().toISOString();
  console.log(`Scan v3 started ${at} (public CoinGecko mode; key disabled via env)`);
  const conn = getConnection();
  const rpc = new Connection(RPC, "confirmed");

  // 1. All Squads v4 multisig accounts (pubkeys only).
  const disc = bs58.encode(Buffer.from(multisig.accounts.multisigDiscriminator));
  console.log("[1] getProgramAccounts (multisig discriminator) ...");
  const t0 = Date.now();
  const accounts = await withRetry("getProgramAccounts", () =>
    rpc.getProgramAccounts(multisig.PROGRAM_ID, {
      filters: [{ memcmp: { offset: 0, bytes: disc } }],
      dataSlice: { offset: 0, length: 0 },
    })
  );
  console.log(`  found ${accounts.length} multisig accounts in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // 2. Seeded shuffle -> candidate sample.
  const rand = mulberry32(SEED);
  const pubkeys = accounts.map((a) => a.pubkey.toBase58());
  for (let i = pubkeys.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pubkeys[i], pubkeys[j]] = [pubkeys[j], pubkeys[i]];
  }
  const candidates = pubkeys.slice(0, MAX_CANDIDATES);
  console.log(`[2] screening up to ${candidates.length} candidates (seed ${SEED}), target ~${TARGET_KEPT} kept vaults (stop at ${NONEMPTY_TARGET} non-empty)`);

  // 3. Batched screen: vault PDAs are derived LOCALLY (no RPC call to
  //    decode the multisig — getProgramAccounts already filtered by the
  //    multisig discriminator, so every candidate IS a multisig). One
  //    lamports-only getMultipleAccountsInfo per 100 vaults (dataSlice
  //    length 0 keeps the response tiny and cheap for the public RPC),
  //    then full token reads ONLY for vaults with SOL >= 0.1 or a 1-in-5
  //    sample of low/zero-SOL vaults (to catch token-only vaults).
  //    Threshold/memberCount are read at the end, only for kept vaults.
  const nonEmpty: RawVault[] = [];
  const dustLog: { multisig: string; vault: string; sol: number; totalUsdLater?: number }[] = [];
  let screened = 0;
  let lowSolSkipped = 0;
  let lowSolSampled = 0;
  let tokenOnlyFound = 0;

  for (const batch of chunk(candidates, BATCH)) {
    if (nonEmpty.length >= NONEMPTY_TARGET) break;
    // a. Derive vault PDAs locally; fetch SOL balances in one tiny call.
    const vaults = batch.map((ms) => {
      const [vaultPda] = multisig.getVaultPda({ multisigPda: new PublicKey(ms), index: 0 });
      return { multisig: ms, vault: vaultPda.toBase58() };
    });
    const vaultInfos = await withRetry(`getMultipleAccountsInfo vault x${vaults.length}`, () =>
      rpc.getMultipleAccountsInfo(
        vaults.map((v) => new PublicKey(v.vault)),
        { dataSlice: { offset: 0, length: 0 } }
      )
    );
    const toScan: { multisig: string; vault: string; solLamports: number }[] = [];
    for (let i = 0; i < vaults.length; i++) {
      screened++;
      const lamports = vaultInfos[i]?.lamports ?? 0;
      const sol = lamports / LAMPORTS_PER_SOL;
      if (sol >= SOL_SCREEN) {
        toScan.push({ multisig: vaults[i].multisig, vault: vaults[i].vault, solLamports: lamports });
      } else if (rand() < LOW_SOL_SAMPLE_RATE) {
        lowSolSampled++;
        toScan.push({ multisig: vaults[i].multisig, vault: vaults[i].vault, solLamports: lamports });
      } else {
        lowSolSkipped++;
      }
    }
    // c. Token scans for the shortlist (bounded concurrency).
    let scanIdx = 0;
    const workers = Array.from({ length: TOKEN_CONCURRENCY }, async () => {
      while (scanIdx < toScan.length) {
        const { multisig: msAddr, vault: vaultAddr, solLamports } = toScan[scanIdx++];
        try {
          const tokens = await getTokenHoldings(conn, vaultAddr);
          const holdings: Holding[] = [];
          if (solLamports > 0) {
            holdings.push({
              mint: "So11111111111111111111111111111111111111112",
              symbol: "SOL",
              rawAmount: String(solLamports),
              amount: solLamports / LAMPORTS_PER_SOL,
              decimals: 9,
              tokenAccounts: [vaultAddr],
              isNativeSol: true,
            });
          }
          holdings.push(...tokens);
          if (holdings.length === 0) continue;
          if (solLamports === 0 && tokens.length > 0) tokenOnlyFound++;
          nonEmpty.push({ multisig: msAddr, vault: vaultAddr, threshold: 0, memberCount: 0, solLamports, holdings });
        } catch (e: any) {
          console.log(`  token scan failed ${vaultAddr.slice(0, 8)}…: ${String(e?.message ?? e).slice(0, 90)}`);
        }
        await sleep(TOKEN_SLEEP_MS);
      }
    });
    await Promise.all(workers);
    console.log(
      `  screened=${screened} nonEmpty=${nonEmpty.length} lowSolSkipped=${lowSolSkipped} lowSolSampled=${lowSolSampled}`
    );
    await sleep(BATCH_SLEEP_MS);
  }
  console.log(
    `[3] screened ${screened} candidates -> ${nonEmpty.length} non-empty vaults ` +
      `(${lowSolSkipped} low-SOL skipped unscreened, ${lowSolSampled} low-SOL sampled, ${tokenOnlyFound} token-only found)`
  );

  // 4. Reference vault: Crypto of Thrones demo vault (public, excluded from aggregates).
  console.log("[4] reference vault (COT demo, excluded from aggregates) ...");
  let cotRaw: RawVault | null = null;
  try {
    const holdings = await getVaultHoldings(conn, "A2SKbYVVSNgNvH8JtSiPvKpEsnrBmaRZG1171dMRSGuq");
    const sol = holdings.find((h) => h.isNativeSol);
    cotRaw = {
      multisig: COT_MULTISIG,
      vault: "A2SKbYVVSNgNvH8JtSiPvKpEsnrBmaRZG1171dMRSGuq",
      threshold: 2,
      memberCount: 3,
      solLamports: sol ? Number(sol.rawAmount) : 0,
      holdings,
    };
    console.log(`  COT vault holdings: ${holdings.length} groups`);
  } catch (e: any) {
    console.log(`  WARNING: COT reference vault scan failed: ${String(e?.message ?? e).slice(0, 100)}`);
  }

  // 5. Price all mints (CoinGecko public mode).
  const allVaults = cotRaw ? [...nonEmpty, cotRaw] : nonEmpty;
  const mints = [...new Set(allVaults.flatMap((v) => v.holdings.map((h) => h.mint)))];
  console.log(`[5] pricing ${mints.length} distinct mints via CoinGecko public API ...`);
  const cg = new CoinGeckoClient();
  console.log(`  mode=${cg.mode} (expected: public)`);
  const prices = await cg.pricesByMint(mints);
  const pricedMints = mints.filter((m) => prices[m]?.usd != null);
  console.log(`  priced ${pricedMints.length}/${mints.length} mints: ${pricedMints.join(", ")}`);
  console.log(`  unpriced: ${mints.filter((m) => prices[m]?.usd == null).join(", ") || "(none)"}`);

  // 6. Per-vault metrics.
  function metrics(v: RawVault) {
    const grouped = groupHoldingsByMint(v.holdings).map((g) => {
      const q = prices[g.mint];
      return { ...g, usd: q?.usd != null ? q.usd * g.amount : null, priceSource: q?.source ?? "unavailable-no-key" };
    });
    const totalUsd = grouped.reduce((s, h) => s + (h.usd ?? 0), 0);
    const stableUsd = grouped
      .filter((h) => STABLE_MINTS.has(h.mint))
      .reduce((s, h) => s + (h.usd ?? 0), 0);
    const unpricedCount = grouped.filter((h) => h.usd == null).length;
    let largestOverall: { symbol: string; pct: number } | null = null;
    let largestNonStable: { symbol: string; pct: number } | null = null;
    for (const h of grouped) {
      if (h.usd == null || totalUsd <= 0) continue;
      const pct = (h.usd / totalUsd) * 100;
      if (!largestOverall || pct > largestOverall.pct) largestOverall = { symbol: h.symbol, pct };
      if (!STABLE_MINTS.has(h.mint) && (!largestNonStable || pct > largestNonStable.pct)) {
        largestNonStable = { symbol: h.symbol, pct };
      }
    }
    return {
      totalUsd: round2(totalUsd),
      stableUsd: round2(stableUsd),
      stablecoinPct: totalUsd > 0 ? round1((stableUsd / totalUsd) * 100) : 0,
      largestHoldingPct: largestOverall ? round1(largestOverall.pct) : 0,
      largestNonStablePct: largestNonStable ? round1(largestNonStable.pct) : 0,
      largestSymbol: largestOverall?.symbol ?? null,
      largestNonStableSymbol: largestNonStable?.symbol ?? null,
      runwayMonths: round1(stableUsd / MONTHLY_BURN_USD),
      runwayBasis: "policy-burn" as const,
      unpricedMintCount: unpricedCount,
      holdingCount: grouped.length,
      solBalance: round2(v.solLamports / LAMPORTS_PER_SOL),
    };
  }

  const withMetrics = nonEmpty.map((v) => ({ v, m: metrics(v) }));
  const kept = withMetrics.filter(({ m }) => m.totalUsd >= DUST_TOTAL_USD);
  const dust = withMetrics.filter(({ m }) => m.totalUsd < DUST_TOTAL_USD);
  console.log(`[6] kept ${kept.length} vaults with priced total >= $${DUST_TOTAL_USD} (${dust.length} dust-only excluded)`);
  // Fill in threshold/memberCount for kept vaults only (one read each).
  for (const { v } of kept) {
    try {
      const ms = await readMultisig(conn, v.multisig);
      v.threshold = ms.threshold;
      v.memberCount = ms.memberCount;
    } catch {
      console.log(`  (multisig read failed for kept vault ${v.multisig.slice(0, 8)}…, leaving threshold unknown)`);
    }
    await sleep(700);
  }
  for (const { m } of dust) dustLog.push({ multisig: "", vault: "", sol: m.solBalance });

  const cotMetrics = cotRaw ? metrics(cotRaw) : null;

  // 7. Aggregates (kept sample only).
  const totals = kept.map(({ m }) => m.totalUsd);
  const runways = kept.map(({ m }) => m.runwayMonths);
  const stablePcts = kept.map(({ m }) => m.stablecoinPct);
  const concHigh = kept.filter(({ m }) => m.largestNonStablePct > 50);
  const runwayLow = kept.filter(({ m }) => m.runwayMonths < 6);
  const atRisk = kept.filter(({ m }) => m.runwayMonths < 6 || m.largestNonStablePct > 50);
  const valueAtRisk = round2(atRisk.reduce((s, { m }) => s + m.totalUsd, 0));
  const totalValue = round2(totals.reduce((s, x) => s + x, 0));
  const stableBuckets = {
    "0%": kept.filter(({ m }) => m.stablecoinPct === 0).length,
    "0-25%": kept.filter(({ m }) => m.stablecoinPct > 0 && m.stablecoinPct <= 25).length,
    "25-50%": kept.filter(({ m }) => m.stablecoinPct > 25 && m.stablecoinPct <= 50).length,
    "50-75%": kept.filter(({ m }) => m.stablecoinPct > 50 && m.stablecoinPct <= 75).length,
    "75-100%": kept.filter(({ m }) => m.stablecoinPct > 75).length,
  };

  const aggregates = {
    sampleSize: kept.length,
    candidatesScreened: screened,
    multisigAccountsFound: accounts.length,
    nonEmptyVaultsFound: nonEmpty.length,
    dustExcluded: dust.length,
    lowSolSkippedUnscreened: lowSolSkipped,
    lowSolSampled: lowSolSampled,
    tokenOnlyVaultsFound: tokenOnlyFound,
    totalValueUsd: totalValue,
    medianTotalUsd: round2(median(totals)),
    meanTotalUsd: kept.length ? round2(totalValue / kept.length) : 0,
    maxTotalUsd: kept.length ? round2(Math.max(...totals)) : 0,
    medianRunwayMonths: round1(median(runways)),
    medianStablecoinPct: round1(median(stablePcts)),
    pctConcentrationOver50: kept.length ? round1((concHigh.length / kept.length) * 100) : 0,
    countConcentrationOver50: concHigh.length,
    pctRunwayUnder6mo: kept.length ? round1((runwayLow.length / kept.length) * 100) : 0,
    countRunwayUnder6mo: runwayLow.length,
    pctZeroStablecoins: kept.length
      ? round1((kept.filter(({ m }) => m.stablecoinPct === 0).length / kept.length) * 100)
      : 0,
    countZeroStablecoins: kept.filter(({ m }) => m.stablecoinPct === 0).length,
    valueAtRiskUsd: valueAtRisk,
    valueAtRiskPctOfSample: totalValue > 0 ? round1((valueAtRisk / totalValue) * 100) : 0,
    stablecoinShareDistribution: stableBuckets,
    medianUnpricedMintCount: median(kept.map(({ m }) => m.unpricedMintCount)),
    vaultsWithAnyUnpriced: kept.filter(({ m }) => m.unpricedMintCount > 0).length,
    mintsSeen: mints.length,
    mintsPriced: pricedMints.length,
  };

  const data = {
    title: "State of Solana DAO Treasuries — anonymized sample",
    generatedAt: at,
    methodology: {
      source: "Public on-chain data (Solana mainnet, Squads v4 program) + CoinGecko public API (no key). Stablecoins peg-priced at $1 when unpriced by the API.",
      sampling: `Seeded random sample (seed ${SEED}) of Squads v4 multisig accounts found via getProgramAccounts discriminator filter; vault PDAs screened in batches by SOL balance (full token read if SOL >= ${SOL_SCREEN}, else a 1-in-5 sample to catch token-only vaults); vaults with priced total < $${DUST_TOTAL_USD} excluded as dust.`,
      runway: `Stablecoin value / $${MONTHLY_BURN_USD.toLocaleString()} per month (uniform policy-burn basis for all vaults; measured outflow NOT used).`,
      concentration: "Largest NON-stablecoin holding as % of priced vault value; >50% flagged.",
      valueAtRisk: "Sum of priced value of vaults with runway < 6 months OR non-stable concentration > 50%.",
      totals: "Priced value only. Unknown SPL mints the public API cannot price are excluded from totals (counted as unpriced).",
      privacy: "No project names, no multisig/vault addresses in this file. The Crypto of Thrones demo vault is a public reference case, reported separately and excluded from aggregates.",
    },
    aggregates,
    vaults: kept.map(({ m }, i) => ({
      id: `V${String(i + 1).padStart(2, "0")}`,
      totalUsd: m.totalUsd,
      stablecoinPct: m.stablecoinPct,
      largestHoldingPct: m.largestHoldingPct,
      largestNonStablePct: m.largestNonStablePct,
      runwayMonths: m.runwayMonths,
      unpricedMintCount: m.unpricedMintCount,
      holdingCount: m.holdingCount,
    })),
    referenceDemoVault: cotMetrics
      ? {
          note: "Crypto of Thrones operating treasury — public demo vault of Treasury Sentinel, already published on cot.gg/official-links. NOT part of the sample aggregates.",
          totalUsd: cotMetrics.totalUsd,
          stablecoinPct: cotMetrics.stablecoinPct,
          largestHoldingPct: cotMetrics.largestHoldingPct,
          largestNonStablePct: cotMetrics.largestNonStablePct,
          runwayMonths: cotMetrics.runwayMonths,
          unpricedMintCount: cotMetrics.unpricedMintCount,
          holdingCount: cotMetrics.holdingCount,
        }
      : null,
  };

  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(OUT_DATA, JSON.stringify(data, null, 2));
  console.log(`[7] wrote ${OUT_DATA}`);

  fs.writeFileSync(
    OUT_RAW,
    JSON.stringify(
      {
        generatedAt: at,
        seed: SEED,
        version: "v2-batched-screen",
        candidatesScreened: screened,
        aggregates,
        vaults: kept.map(({ v, m }) => ({ multisig: v.multisig, vault: v.vault, holdings: v.holdings, ...m })),
        dustVaults: dust.map(({ v, m }) => ({
          multisig: v.multisig,
          vault: v.vault,
          sol: m.solBalance,
          totalUsd: m.totalUsd,
          unpricedMintCount: m.unpricedMintCount,
          mints: v.holdings.map((h) => h.mint),
        })),
        referenceDemoVault: cotRaw ? { multisig: cotRaw.multisig, vault: cotRaw.vault, ...cotMetrics } : null,
      },
      null,
      2
    )
  );
  console.log(`[8] wrote internal audit file ${OUT_RAW} (contains addresses — do not publish)`);

  console.log("\n=== AGGREGATES ===");
  console.log(JSON.stringify(aggregates, null, 2));
  console.log("=== DONE ===");
}

main().catch((e) => {
  console.error("SCAN FAILED:", e?.message ?? e);
  process.exit(1);
});
