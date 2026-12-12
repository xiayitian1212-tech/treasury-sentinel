// Config validation tests (Quick B7).
import test from "node:test";
import assert from "node:assert/strict";
import { validateConfig, cfg } from "../src/config.js";

test("validateConfig passes on the default config", () => {
  validateConfig(cfg);
});

test("validateConfig rejects NaN (e.g. MIN_RUNWAY_MONTHS=six)", () => {
  assert.throws(() => validateConfig({ ...cfg, minRunwayMonths: NaN }), /MIN_RUNWAY_MONTHS/);
});

test("validateConfig rejects a non-integer VAULT_INDEX", () => {
  assert.throws(() => validateConfig({ ...cfg, vaultIndex: 1.5 }), /VAULT_INDEX/);
});

test("validateConfig rejects a negative monthly burn", () => {
  assert.throws(() => validateConfig({ ...cfg, monthlyBurnUsd: -1 }), /MONTHLY_BURN_USD/);
});

test("validateConfig rejects a concentration cap above 100", () => {
  assert.throws(() => validateConfig({ ...cfg, maxConcentrationPct: 101 }), /MAX_CONCENTRATION_PCT/);
});

test("validateConfig rejects a tranche cap above 100", () => {
  assert.throws(() => validateConfig({ ...cfg, maxTranchePct: 0 }), /MAX_TRANCHE_PCT_OF_POOL_TVL/);
});
