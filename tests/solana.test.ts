// Outflow measurement tests (Quick B1–B4) with a mock RPC connection.
// No network is touched.
import test from "node:test";
import assert from "node:assert/strict";
import { measureStableOutflowUsd, type ReadOnlyConnection } from "../src/solana.js";

const VAULT = "A2SKbYVVSNgNvH8JtSiPvKpEsnrBmaRZG1171dMRSGuq";
const SENDER = "11111111111111111111111111111111";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const STABLES = new Set([USDC]);
const price = (m: string) => (m === USDC ? 1 : null);

function bal(accountIndex: number, mint: string, owner: string, uiAmount: number) {
  return { accountIndex, mint, owner, uiTokenAmount: { uiAmount } };
}

function makeConn(txs: Record<string, any>, sigs: { signature: string; blockTime: number }[]) {
  return {
    getSignaturesForAddress: async () => sigs,
    getTransaction: async (sig: string) => txs[sig] ?? null,
  } as unknown as ReadOnlyConnection;
}

const now = Math.floor(Date.now() / 1000);
const daysAgo = (d: number) => now - d * 86400;

test("B1: only vault-owned accounts count as outflow", async () => {
  // txA: the vault spends 100 USDC (its own account drops 1000 -> 900).
  // txB: someone pays the vault 100 USDC (sender drops 500 -> 400, vault rises).
  // Only txA is outflow (100). The sender's decrease in txB must NOT count.
  const txs: Record<string, any> = {
    sigA: {
      meta: {
        preTokenBalances: [bal(0, USDC, VAULT, 1000)],
        postTokenBalances: [bal(0, USDC, VAULT, 900)],
      },
    },
    sigB: {
      meta: {
        preTokenBalances: [bal(0, USDC, SENDER, 500), bal(1, USDC, VAULT, 900)],
        postTokenBalances: [bal(0, USDC, SENDER, 400), bal(1, USDC, VAULT, 1000)],
      },
    },
  };
  const conn = makeConn(txs, [
    { signature: "sigA", blockTime: daysAgo(2) },
    { signature: "sigB", blockTime: daysAgo(1) },
  ]);
  const r = await measureStableOutflowUsd(conn, VAULT, STABLES, price);
  assert.ok(r);
  assert.equal(r.outflowUsd, 100);
  assert.equal(r.txsScanned, 2);
  assert.equal(r.txsFailed, 0);
});

test("B2: a closed token account counts as a full drain, not zero", async () => {
  // The vault's USDC account held 1000 and is gone after the tx (closed).
  const txs: Record<string, any> = {
    sigA: {
      meta: {
        preTokenBalances: [bal(0, USDC, VAULT, 1000)],
        postTokenBalances: [],
      },
    },
  };
  const conn = makeConn(txs, [{ signature: "sigA", blockTime: daysAgo(1) }]);
  const r = await measureStableOutflowUsd(conn, VAULT, STABLES, price);
  assert.ok(r);
  assert.equal(r.outflowUsd, 1000);
});

test("B3: quiet vault uses the full window, not the oldest tx", async () => {
  // One payment 8 days ago, 30-day lookback, fewer than maxSigs seen:
  // the $100 must be spread over 30 days, not 8.
  const txs: Record<string, any> = {
    sigA: {
      meta: {
        preTokenBalances: [bal(0, USDC, VAULT, 1000)],
        postTokenBalances: [bal(0, USDC, VAULT, 900)],
      },
    },
  };
  const conn = makeConn(txs, [{ signature: "sigA", blockTime: daysAgo(8) }]);
  const r = await measureStableOutflowUsd(conn, VAULT, STABLES, price);
  assert.ok(r);
  assert.equal(r.windowDays, 30);
  assert.equal(r.outflowUsd, 100);
});

test("B3 (cap): hitting the 60-signature cap uses the oldest timestamp", async () => {
  // 60 signatures, oldest 8 days ago: window is 8 days (we did not see all history).
  // getSignaturesForAddress returns newest first, so the LAST entry is oldest.
  const txs: Record<string, any> = {};
  const sigs: { signature: string; blockTime: number }[] = [];
  for (let i = 0; i < 60; i++) {
    const sig = `sig${i}`;
    sigs.push({ signature: sig, blockTime: daysAgo(2.1 + i * 0.1) });
    txs[sig] = {
      meta: {
        preTokenBalances: [bal(0, USDC, VAULT, 1000)],
        postTokenBalances: [bal(0, USDC, VAULT, 1000)],
      },
    };
  }
  const conn = makeConn(txs, sigs);
  const r = await measureStableOutflowUsd(conn, VAULT, STABLES, price);
  assert.ok(r);
  assert.equal(r.windowDays, 8);
});

test("B4: too many failed loads fall back (null) instead of understating burn", async () => {
  const txs: Record<string, any> = {};
  const sigs: { signature: string; blockTime: number }[] = [];
  for (let i = 0; i < 5; i++) {
    sigs.push({ signature: `sig${i}`, blockTime: daysAgo(1) });
    // getTransaction returns null for all of them (load failed).
  }
  const conn = makeConn(txs, sigs);
  const r = await measureStableOutflowUsd(conn, VAULT, STABLES, price);
  assert.equal(r, null);
});

test("B4 (tolerance): one failed load out of twenty still measures", async () => {
  // 19 good txs (100 USDC outflow each) + 1 failed load = 5% failure rate,
  // within tolerance: the measurement stands and the failure is reported.
  const txs: Record<string, any> = {};
  const sigs: { signature: string; blockTime: number }[] = [];
  for (let i = 0; i < 19; i++) {
    const sig = `sig${i}`;
    sigs.push({ signature: sig, blockTime: daysAgo(1) });
    txs[sig] = {
      meta: {
        preTokenBalances: [bal(0, USDC, VAULT, 1000)],
        postTokenBalances: [bal(0, USDC, VAULT, 900)],
      },
    };
  }
  sigs.push({ signature: "sigMissing", blockTime: daysAgo(1) });
  const conn = makeConn(txs, sigs);
  const r = await measureStableOutflowUsd(conn, VAULT, STABLES, price);
  assert.ok(r);
  assert.equal(r.outflowUsd, 1900);
  assert.equal(r.txsFailed, 1);
});

test("B4 (tolerance): one failed load out of two falls back (50% failure rate)", async () => {
  const txs: Record<string, any> = {
    sigA: {
      meta: {
        preTokenBalances: [bal(0, USDC, VAULT, 1000)],
        postTokenBalances: [bal(0, USDC, VAULT, 900)],
      },
    },
  };
  const sigs = [
    { signature: "sigA", blockTime: daysAgo(1) },
    { signature: "sigMissing", blockTime: daysAgo(1) },
  ];
  const conn = makeConn(txs, sigs);
  const r = await measureStableOutflowUsd(conn, VAULT, STABLES, price);
  assert.equal(r, null);
});

test("no signatures -> null (falls back to policy burn)", async () => {
  const conn = makeConn({}, []);
  const r = await measureStableOutflowUsd(conn, VAULT, STABLES, price);
  assert.equal(r, null);
});
