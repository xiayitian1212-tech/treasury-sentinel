// TWAP tranche sizing tests (SquadSentinel pattern).
import test from "node:test";
import assert from "node:assert/strict";
import {
  computeTranches,
  computeTranchesSlippageAware,
  impactCapUsd,
  type ImpactPoint,
} from "../src/jupiter.js";

test("tranches: $24,235 swap vs $121,012 pool at 5% -> 5 even tranches", () => {
  const r = computeTranches(24235.11, 121012.21, 5);
  assert.equal(r.liquidityVerified, true);
  assert.equal(r.maxTrancheUsd, 6050.61);
  assert.equal(r.tranchesUsd.length, 5);
  // Even split: 4 x 4847.02 + 1 x 4847.03 (rounding remainder on the last).
  assert.deepEqual(r.tranchesUsd, [4847.02, 4847.02, 4847.02, 4847.02, 4847.03]);
  const sum = r.tranchesUsd.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 24235.11) < 0.01);
  for (const t of r.tranchesUsd) assert.ok(t <= r.maxTrancheUsd!);
});

test("tranches: small swap fits in one tranche", () => {
  const r = computeTranches(1000, 121012.21, 5);
  assert.equal(r.tranchesUsd.length, 1);
  assert.equal(r.tranchesUsd[0], 1000);
});

test("tranches: no pool data -> single tranche, liquidity unverified", () => {
  const r = computeTranches(24235.11, null, 5);
  assert.equal(r.liquidityVerified, false);
  assert.equal(r.maxTrancheUsd, null);
  assert.deepEqual(r.tranchesUsd, [24235.11]);
});

test("tranches: swap exactly at the cap -> one tranche", () => {
  const r = computeTranches(6050.61, 121012.21, 5);
  assert.equal(r.tranchesUsd.length, 1);
});

// Phase 3: slippage-aware sizing (mandate M3).
test("impactCapUsd: largest size within the 1% budget", () => {
  const curve: ImpactPoint[] = [
    { sizeUsd: 1000, impactPct: 0.05, ok: true },
    { sizeUsd: 5000, impactPct: 0.4, ok: true },
    { sizeUsd: 10000, impactPct: 0.9, ok: true },
    { sizeUsd: 25000, impactPct: 2.1, ok: true },
  ];
  assert.equal(impactCapUsd(curve, 1), 10000);
});

test("impactCapUsd: no size within budget -> null (warn, do not oversize)", () => {
  const curve: ImpactPoint[] = [
    { sizeUsd: 1000, impactPct: 1.5, ok: true },
    { sizeUsd: 5000, impactPct: 3.0, ok: true },
  ];
  assert.equal(impactCapUsd(curve, 1), null);
});

test("impactCapUsd: failed quotes are skipped", () => {
  const curve: ImpactPoint[] = [
    { sizeUsd: 1000, impactPct: 0.1, ok: true },
    { sizeUsd: 5000, impactPct: null, ok: false },
    { sizeUsd: 10000, impactPct: 0.8, ok: true },
  ];
  assert.equal(impactCapUsd(curve, 1), 10000);
});

test("slippage-aware: impact cap binds when smaller than TVL cap", () => {
  // $24,235 swap, pool $121,012 -> TVL cap $6,050.61 (5%). Impact cap $5,000.
  const r = computeTranchesSlippageAware(24235.11, 121012.21, 5, 5000);
  assert.equal(r.bindingCap, "impact");
  assert.equal(r.maxTrancheUsd, 5000);
  assert.equal(r.tranchesUsd.length, 5);
  for (const t of r.tranchesUsd) assert.ok(t <= 5000);
});

test("slippage-aware: TVL cap binds when smaller than impact cap", () => {
  const r = computeTranchesSlippageAware(24235.11, 121012.21, 5, 10000);
  assert.equal(r.bindingCap, "tvl");
  assert.equal(r.maxTrancheUsd, 6050.61);
});

test("slippage-aware: no impact cap -> TVL cap governs (impact unverified)", () => {
  const r = computeTranchesSlippageAware(24235.11, 121012.21, 5, null);
  assert.equal(r.bindingCap, "tvl");
  assert.equal(r.impactCapUsd, null);
});

test("slippage-aware: no caps at all -> single tranche, unverified", () => {
  const r = computeTranchesSlippageAware(24235.11, null, 5, null);
  assert.equal(r.bindingCap, "none");
  assert.equal(r.liquidityVerified, false);
  assert.deepEqual(r.tranchesUsd, [24235.11]);
});
