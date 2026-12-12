// CoinGecko client — dual tier.
//  FREE mode (no key): public api.coingecko.com, simple/price for known
//  coin ids only. Unknown SPL mints cannot be priced without a key
//  (the onchain token_price endpoint 401s) — they are reported as
//  price: null and labelled honestly in the UI.
//  PRO mode (COINGECKO_API_KEY set): pro-api.coingecko.com. ALL mints go
//  through the pro API (known mints via simple/price, unknown mints via
//  onchain token_price, batched into one call for up to 100 addresses).
//  The key is sent ONLY as the x-cg-pro-api-key header, never in a URL.
// Every price returned carries its source so the dashboard can attribute it.
//
// NOTE (untested until the Analyst key arrives): the pro onchain
// token_price response-shape parse (data.attributes.token_prices[m]) has
// not been exercised against the real pro API yet — the key was claimed
// Dec 8 and is still pending by email. Verify it against a known vault
// the moment the key lands; until then the pro path is flagged as such.
import { KNOWN_MINTS, STABLE_MINTS, cfg } from "./config.js";

export type PriceQuote = {
  usd: number | null;
  source: "coingecko-public" | "coingecko-pro" | "peg-price" | "unavailable-no-key";
  at: string;
};

const PUBLIC_BASE = "https://api.coingecko.com/api/v3";
const PRO_BASE = "https://pro-api.coingecko.com/api/v3";
const FETCH_TIMEOUT_MS = 15_000;

/**
 * Strip anything that could leak a key from text before it is saved to a
 * file the dashboard serves (latest.json is copied to dashboard/public/).
 * Keys go in headers only — but defence in depth: scrub the key value
 * itself and any URL query string from error text.
 */
export function scrubSecrets(text: string): string {
  let out = text;
  if (cfg.coingeckoApiKey) out = out.split(cfg.coingeckoApiKey).join("<redacted-key>");
  out = out.replace(/(https?:\/\/[^\s?"']+)\?[^\s"']*/g, "$1");
  return out;
}

/** Retry-After can be seconds ("5") or an HTTP date — Number("Wed, ...") is NaN. */
function parseRetryAfter(raw: string | null): number {
  if (!raw) return 5000;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.min(Math.max(secs, 0), 60) * 1000;
  const date = Date.parse(raw);
  if (!Number.isNaN(date)) return Math.max(0, Math.min(date - Date.now(), 60000));
  return 5000;
}

async function fetchJson(url: string, headers: Record<string, string> = {}, tries = 3): Promise<any> {
  let last: any;
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        headers: { accept: "application/json", ...headers },
        signal: ctrl.signal,
      });
      if (res.status === 429) {
        last = new Error(`CoinGecko 429 on ${scrubSecrets(url)}`);
        await new Promise((r) => setTimeout(r, parseRetryAfter(res.headers.get("retry-after"))));
        continue;
      }
      if (!res.ok) {
        const err = new Error(`CoinGecko ${res.status} on ${scrubSecrets(url)}`);
        if (res.status >= 500) {
          last = err; // 5xx: retry with jittered backoff
          await new Promise((r) => setTimeout(r, 800 * (i + 1) + Math.random() * 400));
          continue;
        }
        throw err; // other 4xx: fail fast, do not retry
      }
      return await res.json();
    } catch (e: any) {
      if (e?.name === "AbortError") {
        last = new Error(`CoinGecko fetch timed out after ${FETCH_TIMEOUT_MS}ms on ${scrubSecrets(url)}`);
      } else if (e?.message?.startsWith("CoinGecko")) {
        last = e;
      } else {
        last = new Error(`CoinGecko network error on ${scrubSecrets(url)}: ${scrubSecrets(e?.message ?? String(e))}`);
      }
      if (i < tries - 1) {
        await new Promise((r) => setTimeout(r, 800 * (i + 1) + Math.random() * 400));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw last ?? new Error("CoinGecko fetch failed");
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export class CoinGeckoClient {
  readonly mode: "public" | "pro";

  constructor() {
    this.mode = cfg.coingeckoApiKey ? "pro" : "public";
  }

  private get base(): string {
    return this.mode === "pro" ? PRO_BASE : PUBLIC_BASE;
  }

  private get headers(): Record<string, string> {
    return this.mode === "pro" ? { "x-cg-pro-api-key": cfg.coingeckoApiKey } : {};
  }

  /** USD prices for a list of SPL mints. Never throws: a failed CoinGecko
   *  call marks the affected mints unpriced instead of failing the cycle. */
  async pricesByMint(mints: string[]): Promise<Record<string, PriceQuote>> {
    const at = new Date().toISOString();
    const out: Record<string, PriceQuote> = {};
    const pro = this.mode === "pro";
    const known = mints.filter((m) => KNOWN_MINTS[m]);
    const unknown = mints.filter((m) => !KNOWN_MINTS[m]);

    // Known mints: simple/price, batched, one call. In pro mode this goes
    // through the pro API (B8: known mints no longer burn public quota).
    // PUBLIC FALLBACK (Dec 9): if the pro call fails for any reason — 429,
    // key not yet activated, egress block, outage — retry the SAME known
    // ids against the public API before marking anything unpriced. The
    // demo vault's holdings (SOL + COT) are both known mints, so this keeps
    // the dashboard from ever showing $0 for coins the public API can
    // price. Fallback prices are labelled "coingecko-public" so the
    // dashboard attribution stays honest about where each price came from.
    if (known.length) {
      const ids = [...new Set(known.map((m) => KNOWN_MINTS[m].id))].join(",");
      let data: any = null;
      let source: PriceQuote["source"] = pro ? "coingecko-pro" : "coingecko-public";
      try {
        data = await fetchJson(
          `${this.base}/simple/price?ids=${encodeURIComponent(ids)}&vs_currencies=usd`,
          this.headers
        );
      } catch {
        if (pro) {
          try {
            data = await fetchJson(
              `${PUBLIC_BASE}/simple/price?ids=${encodeURIComponent(ids)}&vs_currencies=usd`
            );
            source = "coingecko-public";
          } catch {
            data = null;
          }
        }
      }
      for (const m of known) {
        const id = KNOWN_MINTS[m].id;
        const usd = data && typeof data[id]?.usd === "number" ? data[id].usd : null;
        out[m] = { usd, source, at };
      }
    }

    // Unknown mints: pro onchain token_price, BATCHED into one call per
    // 100 addresses (comma-separated). Free mode cannot price them at all.
    if (unknown.length) {
      if (pro) {
        for (const group of chunk(unknown, 100)) {
          try {
            const data = await fetchJson(
              `${this.base}/onchain/simple/networks/solana/token_price/${group.join(",")}`,
              this.headers
            );
            const tp = data?.data?.attributes?.token_prices ?? {};
            for (const m of group) {
              const raw = tp[m];
              const v =
                typeof raw === "string" ? parseFloat(raw) : typeof raw === "number" ? raw : null;
              out[m] = { usd: v != null && !Number.isNaN(v) ? v : null, source: "coingecko-pro", at };
            }
          } catch {
            for (const m of group) out[m] = { usd: null, source: "coingecko-pro", at };
          }
        }
      } else {
        for (const m of unknown) out[m] = { usd: null, source: "unavailable-no-key", at };
      }
    }

    // Peg-price fallback: a stablecoin the API could not price is worth $1
    // by design. Labelled "peg-price" so the dashboard never silently
    // invents a price — and so runway is still measurable when CoinGecko
    // is down or a stable is unlisted.
    for (const m of mints) {
      if (out[m]?.usd == null && STABLE_MINTS.has(m)) {
        out[m] = { usd: 1, source: "peg-price", at };
      }
    }
    return out;
  }

  /**
   * 30-day price history for a CoinGecko coin id (public market_chart —
   * free, no key needed; pro key also works). Returns [timestamp, price]
   * pairs, or null when the history cannot be fetched. Used by the stress
   * test: "if this token repeated its worst drawdown, what would the
   * treasury be worth?" Falls back to the public API when the pro call
   * fails (same pattern as pricesByMint) — the demo vault's stress test
   * must not die on a pro 429.
   */
  async marketChart(id: string, days = 30): Promise<[number, number][] | null> {
    const parse = (data: any): [number, number][] | null => {
      const prices = data?.prices;
      if (!Array.isArray(prices) || prices.length < 2) return null;
      const out = prices
        .map((p: any) => [Number(p[0]), Number(p[1])] as [number, number])
        .filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[1] > 0);
      return out.length >= 2 ? out : null;
    };
    const url = (base: string) =>
      `${base}/coins/${encodeURIComponent(id)}/market_chart?vs_currency=usd&days=${days}`;
    try {
      const data = await fetchJson(url(this.base), this.headers);
      const parsed = parse(data);
      if (parsed) return parsed;
    } catch {
      // fall through to the public fallback (pro mode only)
    }
    if (this.mode === "pro") {
      try {
        const data = await fetchJson(url(PUBLIC_BASE), {});
        return parse(data);
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Worst peak-to-trough drawdown in a price series (pure function).
 * Returns the largest percentage fall from a prior peak, with the peak
 * and trough prices and timestamps. Null when the series is too short.
 */
export function worstDrawdown(
  prices: [number, number][]
): { pct: number; peakPrice: number; troughPrice: number; peakAt: number; troughAt: number } | null {
  if (prices.length < 2) return null;
  let peak = prices[0][1];
  let peakAt = prices[0][0];
  let worst: { pct: number; peakPrice: number; troughPrice: number; peakAt: number; troughAt: number } | null = null;
  for (const [t, p] of prices) {
    if (p > peak) {
      peak = p;
      peakAt = t;
    }
    const dd = ((peak - p) / peak) * 100;
    if (!worst || dd > worst.pct) {
      worst = { pct: dd, peakPrice: peak, troughPrice: p, peakAt, troughAt: t };
    }
  }
  return worst && worst.pct > 0 ? worst : null;
}
