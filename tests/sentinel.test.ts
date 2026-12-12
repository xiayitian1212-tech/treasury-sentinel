// Grouping (B5) + policy evaluation edge-case tests. Pure functions only.
import test from "node:test";
import assert from "node:assert/strict";
import {
  groupHoldingsByMint,
  evaluatePolicy,
  buildSignerMemo,
  type GroupedHolding,
} from "../src/sentinel.js";
import { mandateRules, ruleForAlert } from "../src/mandate.js";
import type { Holding } from "../src/solana.js";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const COT = "5kqi4kDq56H9UfHq14jXtmy189zpyxaYdXCQ4qHvDtHW";
const XYZ = "Xyz11111111111111111111111111111111111111111";

function holding(mint: string, rawAmount: string, decimals: number, tokenAccount: string, isNativeSol = false): Holding {
  return {
    mint,
    symbol: null,
    rawAmount,
    amount: Number(rawAmount) / 10 ** decimals,
    decimals,
    tokenAccounts: [tokenAccount],
    isNativeSol,
  };
}

function grouped(mint: string, symbol: string, amount: number, usd: number | null, source = "coingecko-public"): GroupedHolding {
  return {
    mint,
    symbol,
    decimals: 6,
    rawAmount: String(Math.round(amount * 1e6)),
    amount,
    tokenAccounts: ["acct1"],
    isNativeSol: false,
    usd,
    priceSource: source,
  };
}

const AT = "2026-12-09T00:00:00.000Z";

test("B5: holdings split across two accounts merge into one mint", () => {
  const hs = [
    holding(COT, "1000000000000", 6, "acctA"),
    holding(COT, "2000000000000", 6, "acctB"),
  ];
  const g = groupHoldingsByMint(hs);
  assert.equal(g.length, 1);
  assert.equal(g[0].mint, COT);
  assert.equal(g[0].rawAmount, "3000000000000");
  assert.equal(g[0].amount, 3_000_000);
  assert.deepEqual(g[0].tokenAccounts, ["acctA", "acctB"]);
});

test("B5: native SOL and wrapped SOL merge (same mint)", () => {
  const hs = [
    holding(SOL, "72000000000", 9, "vault", true),
    holding(SOL, "1000000000", 9, "wsolAcct"),
  ];
  const g = groupHoldingsByMint(hs);
  assert.equal(g.length, 1);
  assert.equal(g[0].amount, 73);
  assert.equal(g[0].isNativeSol, true);
  assert.deepEqual(g[0].tokenAccounts, ["vault", "wsolAcct"]);
});

test("policy: all-stable vault does not trigger CONCENTRATION_HIGH", () => {
  const r = evaluatePolicy({
    at: AT,
    grouped: [grouped(USDC, "USDC", 1000, 1000)],
    totalUsd: 1000,
    stablecoinUsd: 1000,
    runway: { months: 10, basis: "policy-burn", monthlyOutflowUsd: 100, windowDays: null },
    unpricedCount: 0,
    vaultEmpty: false,
  });
  assert.deepEqual(r.alerts.map((a) => a.code), []);
  assert.equal(r.largestNonStable, null);
});

test("policy: largest holding is a stable, runway low -> draft from largest non-stable", () => {
  const r = evaluatePolicy({
    at: AT,
    grouped: [grouped(USDC, "USDC", 100, 100), grouped(COT, "COT", 900, 900)],
    totalUsd: 1000,
    stablecoinUsd: 100,
    runway: { months: 0.5, basis: "policy-burn", monthlyOutflowUsd: 200, windowDays: null },
    unpricedCount: 0,
    vaultEmpty: false,
  });
  assert.ok(r.alerts.some((a) => a.code === "RUNWAY_LOW"));
  assert.ok(r.alerts.some((a) => a.code === "CONCENTRATION_HIGH"));
  assert.ok(r.draftSizing);
  // Need 6mo*200=1200, have 100 -> need 1100, but only 900 of COT -> swap 900.
  assert.equal(r.draftSizing.swapUsd, 900);
  assert.equal(r.draftSizing.reachesTarget, false);
  assert.equal(r.largestNonStable?.symbol, "COT");
});

test("policy: empty vault -> VAULT_EMPTY only, no RUNWAY_LOW", () => {
  const r = evaluatePolicy({
    at: AT,
    grouped: [],
    totalUsd: 0,
    stablecoinUsd: 0,
    runway: { months: 0, basis: "policy-burn", monthlyOutflowUsd: 5000, windowDays: null },
    unpricedCount: 0,
    vaultEmpty: true,
  });
  assert.deepEqual(r.alerts.map((a) => a.code), ["VAULT_EMPTY"]);
  assert.equal(r.draftSizing, null);
});

test("policy: unpriced non-stable + peg-priced stables still measures runway", () => {
  const r = evaluatePolicy({
    at: AT,
    grouped: [grouped(USDC, "USDC", 500, 500, "peg-price"), grouped(XYZ, "XYZ", 10, null)],
    totalUsd: 500,
    stablecoinUsd: 500,
    runway: { months: 0.1, basis: "policy-burn", monthlyOutflowUsd: 5000, windowDays: null },
    unpricedCount: 1,
    vaultEmpty: false,
  });
  assert.ok(r.alerts.some((a) => a.code === "RUNWAY_LOW"));
  assert.ok(r.alerts.some((a) => a.code === "UNPRICED_HOLDINGS"));
  assert.equal(r.draftSizing, null); // largest non-stable is unpriced -> no sizing
});

test("policy: concentration is % of priced value (unpriced excluded)", () => {
  const r = evaluatePolicy({
    at: AT,
    grouped: [
      grouped(COT, "COT", 600, 600),
      grouped(XYZ, "XYZ", 400, 400),
      grouped("Unpriced11111111111111111111111111111111", "???", 999, null),
    ],
    totalUsd: 1000,
    stablecoinUsd: 0,
    runway: { months: 10, basis: "policy-burn", monthlyOutflowUsd: 100, windowDays: null },
    unpricedCount: 1,
    vaultEmpty: false,
  });
  const conc = r.alerts.find((a) => a.code === "CONCENTRATION_HIGH");
  assert.ok(conc);
  assert.match(conc.message, /priced treasury value/);
  assert.match(conc.message, /60\.0%/);
});

test("policy: unknown runway -> no RUNWAY_LOW, no draft", () => {
  const r = evaluatePolicy({
    at: AT,
    grouped: [grouped(COT, "COT", 100, 100)],
    totalUsd: 100,
    stablecoinUsd: 0,
    runway: { months: null, basis: "unknown", monthlyOutflowUsd: null, windowDays: null },
    unpricedCount: 0,
    vaultEmpty: false,
  });
  assert.deepEqual(r.alerts.map((a) => a.code), ["CONCENTRATION_HIGH"]);
  assert.equal(r.draftSizing, null);
});

test("policy: draft reaches target when the treasury is big enough", () => {
  const r = evaluatePolicy({
    at: AT,
    grouped: [grouped(USDC, "USDC", 1000, 1000), grouped(COT, "COT", 9000, 9000)],
    totalUsd: 10000,
    stablecoinUsd: 1000,
    runway: { months: 1, basis: "policy-burn", monthlyOutflowUsd: 1000, windowDays: null },
    unpricedCount: 0,
    vaultEmpty: false,
  });
  assert.ok(r.draftSizing);
  // Need 6*1000=6000, have 1000 -> need 5000, COT has 9000 -> swap 5000.
  assert.equal(r.draftSizing.swapUsd, 5000);
  assert.equal(r.draftSizing.reachesTarget, true);
});

// Phase 3: mandate citations.
test("mandate: every alert cites the rule it enforces", () => {
  const r = evaluatePolicy({
    at: AT,
    grouped: [grouped(USDC, "USDC", 100, 100), grouped(COT, "COT", 900, 900)],
    totalUsd: 1000,
    stablecoinUsd: 100,
    runway: { months: 0.5, basis: "policy-burn", monthlyOutflowUsd: 200, windowDays: null },
    unpricedCount: 0,
    vaultEmpty: false,
  });
  const runway = r.alerts.find((a) => a.code === "RUNWAY_LOW");
  assert.equal(runway?.mandateRule, "M1-RUNWAY");
  const conc = r.alerts.find((a) => a.code === "CONCENTRATION_HIGH");
  assert.equal(conc?.mandateRule, "M2-CONCENTRATION");
});

test("mandate: ruleForAlert maps codes to rule IDs", () => {
  assert.equal(ruleForAlert("RUNWAY_LOW"), "M1-RUNWAY");
  assert.equal(ruleForAlert("CONCENTRATION_HIGH"), "M2-CONCENTRATION");
  assert.equal(ruleForAlert("UNPRICED_HOLDINGS"), null);
  assert.equal(ruleForAlert("VAULT_EMPTY"), null);
});

test("mandate: mandateRules() returns four rules with live thresholds", () => {
  const rules = mandateRules();
  assert.equal(rules.length, 4);
  assert.deepEqual(rules.map((r) => r.id), ["M1-RUNWAY", "M2-CONCENTRATION", "M3-SLIPPAGE", "M4-HUMAN"]);
  assert.match(rules[0].statement, /6 months/);
  assert.match(rules[1].statement, /50%/);
  assert.match(rules[2].statement, /1%/);
});

// Phase 3: signer memo.
test("signer memo: cites the numbers and the mandate, honestly notes a shortfall", () => {
  const memo = buildSignerMemo({
    fromSymbol: "COT",
    swapUsd: 24260.77,
    trancheCount: 4,
    tranche1Usd: 6065.19,
    runwayMonths: 0,
    runwayBasis: "policy-burn",
    postSwapRunway: 4.9,
    reachesTarget: false,
    minRunwayMonths: 6,
    monthlyBurnUsd: 5000,
    concentrationPct: 84.8,
    maxConcentrationPct: 50,
    totalUsd: 28617.42,
    stablecoinUsd: 0,
    quoteImpactPct: 0.09,
    bindingCap: "impact",
    simulationOk: true,
    mandateRules: ["M1-RUNWAY", "M2-CONCENTRATION", "M3-SLIPPAGE", "M4-HUMAN"],
  });
  assert.match(memo.problem, /0\.0 months/);
  assert.match(memo.problem, /84\.8%/);
  assert.match(memo.action, /4\.9 months/);
  assert.match(memo.action, /still short of the 6-month target/);
  assert.match(memo.risk, /0\.09%/);
  assert.match(memo.ifNotSigned, /stays at 0\.0 months/);
  assert.deepEqual(memo.mandateRules, ["M1-RUNWAY", "M2-CONCENTRATION", "M3-SLIPPAGE", "M4-HUMAN"]);
  assert.match(memo.plainText, /SIGNER MEMO/);
  assert.match(memo.plainText, /M1-RUNWAY/);
});
