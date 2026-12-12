// Public-API fallback tests (Dec 9): when the pro API fails, known mints
// must be repriced from the public API instead of showing $0. The demo
// vault's holdings (SOL + COT) are both known mints.
import test from "node:test";
import assert from "node:assert/strict";
import { CoinGeckoClient, worstDrawdown } from "../src/coingecko.js";

const SOL = "So11111111111111111111111111111111111111112";
const COT = "5kqi4kDq56H9UfHq14jXtmy189zpyxaYdXCQ4qHvDtHW";

function fakeResponse(status: number, body: any) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    json: async () => body,
  };
}

function stubFetch(handler: (url: string) => any) {
  const orig = globalThis.fetch;
  // @ts-expect-error stubbing fetch for tests
  globalThis.fetch = async (url: string) => handler(url);
  return () => {
    globalThis.fetch = orig;
  };
}

test("pro failure falls back to the public API for known mints", async () => {
  const client = new CoinGeckoClient();
  if (client.mode !== "pro") {
    // No key in this environment: public mode already prices known mints
    // from the public API, so the fallback path is not exercisable here.
    test.skip("no API key loaded, client is in public mode");
    return;
  }
  const restore = stubFetch((url: string) => {
    if (url.startsWith("https://pro-api.coingecko.com")) {
      return fakeResponse(403, { error: "blocked" });
    }
    return fakeResponse(200, { solana: { usd: 60 }, "crypto-of-thrones": { usd: 0.004 } });
  });
  try {
    const out = await client.pricesByMint([SOL, COT]);
    assert.equal(out[SOL].usd, 60);
    assert.equal(out[SOL].source, "coingecko-public");
    assert.equal(out[COT].usd, 0.004);
    assert.equal(out[COT].source, "coingecko-public");
  } finally {
    restore();
  }
});

test("pro success keeps the pro source label", async () => {
  const client = new CoinGeckoClient();
  if (client.mode !== "pro") {
    test.skip("no API key loaded, client is in public mode");
    return;
  }
  const restore = stubFetch((url: string) => {
    if (url.startsWith("https://pro-api.coingecko.com")) {
      return fakeResponse(200, { solana: { usd: 61 }, "crypto-of-thrones": { usd: 0.005 } });
    }
    return fakeResponse(429, {});
  });
  try {
    const out = await client.pricesByMint([SOL, COT]);
    assert.equal(out[SOL].usd, 61);
    assert.equal(out[SOL].source, "coingecko-pro");
    assert.equal(out[COT].usd, 0.005);
  } finally {
    restore();
  }
});

test("both tiers failing leaves known mints honestly unpriced", async () => {
  const client = new CoinGeckoClient();
  const restore = stubFetch(() => fakeResponse(500, {}));
  try {
    const out = await client.pricesByMint([SOL]);
    assert.equal(out[SOL].usd, null);
  } finally {
    restore();
  }
});

// Phase 3: worst drawdown (stress test).
test("worstDrawdown: finds the largest peak-to-trough fall", () => {
  // Prices: 100 -> 120 (peak) -> 90 (trough, -25%) -> 110.
  const dd = worstDrawdown([
    [1000, 100],
    [2000, 120],
    [3000, 90],
    [4000, 110],
  ]);
  assert.ok(dd);
  assert.equal(dd.pct, 25);
  assert.equal(dd.peakPrice, 120);
  assert.equal(dd.troughPrice, 90);
  assert.equal(dd.peakAt, 2000);
  assert.equal(dd.troughAt, 3000);
});

test("worstDrawdown: monotonically rising series -> null (no drawdown)", () => {
  const dd = worstDrawdown([
    [1000, 100],
    [2000, 110],
    [3000, 120],
  ]);
  assert.equal(dd, null);
});

test("worstDrawdown: too short -> null", () => {
  assert.equal(worstDrawdown([[1000, 100]]), null);
  assert.equal(worstDrawdown([]), null);
});
