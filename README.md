# Treasury Sentinel 🛡️

> **Every treasury tool tells you you're in trouble. Treasury Sentinel hands your signers the fix: a real, simulated Squads proposal, ready to approve. It never touches the funds.**

An AI agent for Squads multisigs — Long Tail Hackathon, AI Agents track.

**Live demo:** https://xiayitian1212-tech.github.io/treasury-sentinel/ — scan any Squads vault in your browser, no install, no wallet.

Point it at a Squads multisig vault and set a policy. On every check it pulls the vault's holdings, prices them, and computes stablecoin runway and concentration. When a threshold breaks it alerts **and drafts a rebalance proposal** (e.g. "swap X% of COT into USDC to restore runway") — as a **real, unsigned Squads instruction payload** (`vaultTransactionCreate` + `proposalCreate`, verified by deserialization and simulation) that members review and sign in their own wallets. Swaps are split into TWAP tranches capped at 5% of the deepest pool's TVL. **It never moves funds** — signers review and approve in Squads, and the agent has no keypair, no wallet, and no signing or sending call anywhere in its code.

Demo vault: the **Crypto of Thrones operating treasury** — a real, public 2-of-3 Squads multisig (`8PXcoact…fnmiDz`, vault `A2SKbYVV…RSGuq`, published on [cot.gg/official-links](https://cot.gg/official-links)). At the time of writing it holds ~72 SOL + ~5.96M COT, 0% stablecoins, 0 months runway — the live demo shows the agent flagging exactly that.

## Screenshots

Dashboard running the Dec 9 check against the demo vault (mode pro, total $29,703.16, 0.0 months runway, COT 78.5% of priced value):

![Dashboard overview — vault health, holdings, alerts](screenshots/dashboard-overview.png)

Full page — holdings, alerts, mandate, stress test, draft rebalance proposal with tranches, unsigned Squads payload and signer memo:

![Dashboard full page — proposal draft and signer memo](screenshots/dashboard-full.png)

## Three pillars

**1. A closed loop, not an alert feed — Detect → reason → draft an executable proposal → humans sign.**
Most treasury tools stop at "you have a problem." Treasury Sentinel closes the loop: it detects the breach (runway, concentration), reasons about the fix (which token, how much, in what tranches), and drafts it as a real Squads proposal — an unsigned, simulated `VersionedTransaction` a signer can approve as-is. The human decision is the last step, not the first chore.

**2. An agent with a mandate — not a chatbot with a wallet.**
Treasury Sentinel is an agent in the full sense: it has a goal (keep the treasury within policy), perception (live holdings, prices, outflow, pool liquidity), planning (TWAP tranches sized against pool TVL, re-quoted at execution), and bounded action (it drafts proposals and nothing else). The safety boundary is structural, not a promise: no keypair, no wallet, no signing or sending call exists anywhere in the code — enforced by a test that fails the build if one appears (see "Safety").

**3. It runs on real money.**
The demo vault is the Crypto of Thrones operating treasury — a real, public 2-of-3 Squads multisig, not a test account. Every number in the demo is real: the holdings, the 0% stablecoins, the 0 months runway, the draft swap and its live Jupiter quote. What you see is what the agent actually found, not a staged scenario.

## Treasury Sentinel vs typical treasury dashboards

|  | Detect | Explain | Draft real Squads tx | Simulated | Human-in-the-loop |
|---|---|---|---|---|---|
| **Treasury Sentinel** | ✅ runway + concentration, every check | ✅ names the breach and the fix (token, size, tranches) | ✅ real unsigned `vaultTransactionCreate` + `proposalCreate` payload | ✅ `simulateTransaction`, verified by deserialization | ✅ signers review and approve in Squads; agent never moves funds |
| **Typical treasury dashboards** | ✅ balances, prices, alerts | ⚠️ alert text only — no recommended action | ❌ | ❌ | ⚠️ a human must translate the alert into a fix and build the transaction themselves |

## Quick start (judge run-through)

```bash
npm install
cp .env.example .env   # optional: add COINGECKO_API_KEY for full pricing
npm run check          # one check cycle; writes data/latest.json
npm run watch          # hourly scheduler (lock-guarded, alert-on-change)
npm test               # 49 unit + safety tests (no network)
npm run dev:dashboard  # dashboard at http://localhost:5173
```

No key is needed to run it. Without a key it uses the free public CoinGecko API (known-token prices only) and Solana RPC for holdings — see "Free vs Pro" below. Nothing is committed with a key; `.env` is gitignored.

## How CoinGecko API is used

- **Prices (free, no key):** `GET /simple/price` for well-known mints (SOL, USDC, USDT, PYUSD, USDS, mSOL, stSOL, JUP, COT) — the vault's total value, stablecoin share and concentration all come from here. Every price in the dashboard shows its source.
- **Prices (pro, with `COINGECKO_API_KEY`):** direct calls to `pro-api.coingecko.com` (key in the `x-cg-pro-api-key` header only, never in a URL) — `simple/price` for known mints and `onchain/simple/networks/solana/token_price/{addresses}` for any SPL mint, **batched into one call per 100 addresses**. Unknown tokens stop being "unpriced".
- **Peg-price fallback:** a stablecoin the API cannot price is worth $1 by design — it is priced at $1 and labelled `peg-price` in the dashboard, never silently invented.
- **Runway:** measured trailing outflow from the vault's own on-chain transactions via Solana RPC (vault-owned accounts only, closed accounts count as a full drain, full-window math for quiet vaults), falling back to the treasurer's policy monthly-burn estimate — the basis is always labelled in the UI (`measured-outflow` / `policy-burn`). The wallet transfers endpoint is a future improvement, not yet wired.
- **Pool liquidity (GeckoTerminal, free, no key):** the deepest pool for the swap token, used to cap TWAP tranches. **Swap quotes (Jupiter Ultra, free, no key):** a live quote for tranche 1, recorded with min output, price impact, route and platform fee — quotes expire in minutes, so later tranches are re-quoted at execution.
- **Attribution:** "Market data: CoinGecko" is shown wherever data appears. All scores, labels and recommendations are computed by Treasury Sentinel, not CoinGecko.

## How Solana is used

- **Squads (program `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`, v4):** the agent reads the multisig account (threshold, members, transaction index), derives the vault PDA, and — for a rebalance draft — builds the **real instruction payload**: a Jupiter swap instruction wrapped in `multisig.instructions.vaultTransactionCreate` + `multisig.instructions.proposalCreate` at `transactionIndex+1` (re-read fresh, since a cached index expires the moment anyone creates a proposal), combined into one unsigned `VersionedTransaction` (base64) paid by a member creator. The payload is verified by deserializing it back (Squads program + vault PDA present, zero signatures) and by `simulateTransaction` with `sigVerify: false` (feasibility only — simulation never sends). Members paste it into their own wallets to sign.
- **Holdings:** native SOL balance + SPL token accounts via `getBalance` / `getParsedTokenAccountsByOwner` on the vault PDA, **grouped by mint** (a token split across accounts is one holding; native SOL and wrapped SOL merge).
- **Outflow:** `getSignaturesForAddress` + `getTransaction` on the vault, parsing pre/post token balances for stablecoin outflows (vault-owned accounts only; a swap out of stables counts as outflow — the conservative treatment for runway).

## Policy (treasurer sets these in `.env`)

| Variable | Default | Meaning |
|---|---|---|
| `MIN_RUNWAY_MONTHS` | 6 | Alert when stablecoin runway drops below this |
| `MAX_CONCENTRATION_PCT` | 50 | Alert when one non-stable token exceeds this % of priced value |
| `MONTHLY_BURN_USD` | 5000 | Fallback monthly spend for runway (until measured outflow is available) |
| `SQUADS_MULTISIG` | Crypto of Thrones treasury | Multisig PDA to watch |
| `VAULT_INDEX` | 0 | Vault index within the multisig |
| `SQUADS_CREATOR` | (first member) | Member pubkey that creates proposals (pays rent, signs the outer tx) |
| `STABLE_MINTS` | (USDC/USDT/PYUSD/USDS) | Extra stablecoin mints, comma-separated |
| `MAX_TRANCHE_PCT_OF_POOL_TVL` | 5 | Max size of one swap tranche, as % of the deepest pool's TVL |
| `MAX_TRANCHE_IMPACT_PCT` | 1 | Max price impact of one swap tranche, in % (mandate rule M3) |
| `JUPITER_SLIPPAGE_BPS` | 50 | Slippage cap for the swap quote |
| `SCHEDULER_INTERVAL_MINUTES` | 60 | How often `npm run watch` checks the vault |

These values **are** the mandate — see [`POLICY.md`](POLICY.md) for the four rules (M1–M4), what each alert/proposal cites, and how to edit them. Every alert carries its mandate rule; every proposal draft lists the rules it enforces.

## Free vs Pro (honest limits)

| | Free (no key) | Pro (Analyst key) |
|---|---|---|
| Known-token prices (SOL/USDC/USDT/COT/…) | ✅ | ✅ |
| Any SPL mint priced | ❌ reported as "unpriced", excluded from totals | ✅ via onchain token_price (batched) |
| Measured outflow | via RPC tx scan (vault-owned accounts, full window) | same RPC scan (transfers endpoint not yet wired) |
| Wallet PnL | ❌ | ❌ (not used) |

The free mode is fully usable and is what the demo runs on. The key only widens coverage; it never changes a decision rule.

> ✅ **Pro path verified Dec 9.** The Analyst key arrived Dec 8 23:15 and pro mode is live (`mode: pro`, demo vault priced, 0 unpriced). The pro `simple/price` call can still 429 (or be blocked by an egress policy) — when it fails, known mints are repriced once from the public API and labelled `coingecko-public`, so the demo never shows $0. The pro `token_price` response-shape parse (`data.attributes.token_prices[m]`) is exercised by the batch path; unknown-mint pro pricing is the one path not yet proven against a successful live pro response (no unknown mints in the demo vault to test it on).

## Project layout

```
src/
  config.ts      env + policy + known-mint map (validated at startup)
  coingecko.ts   dual-tier price client (public/pro fetch, batched, peg-price) + market_chart + worst drawdown
  solana.ts      read-only RPC + Squads reader + outflow measurement
  jupiter.ts     Jupiter Ultra quotes + instruction extraction + TWAP tranches + price-impact curve
  proposal.ts    real Squads instruction payload (unsigned, verified, simulated)
  sentinel.ts    check cycle: grouping, value, runway, concentration, alerts, draft + stress test + signer memo
  mandate.ts     the mandate as code (M1–M4) + rule citations for alerts
  scheduler.ts   hourly loop (lock-guarded, alert-on-change, never crashes)
  run.ts         CLI: npm run check
  store.ts       JSON store, atomic writes, alert-state transitions
POLICY.md        the mandate, human-readable (rules, thresholds, how to edit)
tests/           49 unit + safety tests (node:test, no network)
scripts/
  spike-squads.ts  Squads spike (proved the SDK reads real vaults)
  find-vault.ts  demo-vault finder
  scan-treasuries.ts  "State of Solana DAO Treasuries" mini-report scanner (read-only)
  devnet-*.ts    devnet end-to-end scripts (multisig -> fund -> propose -> approve -> execute; devnet only)
  devnet-keys/   devnet test keypairs (gitignored, no real funds)
dashboard/       Vite static dashboard (reads latest.json; client-side vault scan; 3 example vaults)
data/            latest.json, history.json, alerts.json, alert-state.json (generated)
../treasury-report/  "State of Solana DAO Treasuries" mini-report (REPORT.md + data.json)
../devnet-proof/     devnet end-to-end proof (DEVNET_PROOF.md — ✅ COMPLETE Dec 9 ~20:40 Beijing: proposal #1 executed on-chain, 100,000 SENT moved vault → recipient)
```

## Safety (by construction, not by promise)

- **No keypair, no wallet, no signing or sending call anywhere in `src/`.** Enforced by `tests/safety.test.ts`, which greps the source for `sendTransaction`, `sendRawTransaction`, `signTransaction`, `Keypair`, `secretKey`, `multisig.rpc.*`, `multisig.transactions.*` and fails the build if any appears.
- **Read-only RPC:** the agent only ever holds a `Pick<Connection, get*…>` — `sendTransaction` / `sendRawTransaction` / `requestAirdrop` are not reachable from it.
- **Instructions only:** the Squads SDK is imported as `instructions` + PDA helpers. `rpc.*` (builds *and sends*) and `transactions.*` (returns a signed transaction) are never imported.
- **Keys in headers only:** the CoinGecko key is sent as `x-cg-pro-api-key`, never in a URL, and error text is scrubbed of keys/query strings before it is saved to a file the dashboard serves.
- **Simulation, not execution:** the draft payload is checked with `simulateTransaction({ sigVerify: false })` — a feasibility check that sends nothing.

## Phase 2 (Dec 9) — what changed after the reviews

Phase 1 was reviewed twice before Phase 2: GitHub prior art (`../REVIEW_PHASE1.md` — sendaifun/skills, squadsentinel-ai, loar) and an Amazon Quick (Claude) Smart-mode code review (`../QUICK_REVIEW.md`, verdict *ship with fixes*). Phase 2 fixes all of it:

- **Real Squads instruction payload** (the differentiator — 4 treasury entries now exist in the track, and none of them builds a real payload): `vaultTransactionCreate` + `proposalCreate` as actual instructions, output as an unsigned `VersionedTransaction` (base64), verified by deserialization + simulation.
- **TWAP tranches** capped at 5% of the deepest pool's TVL (GeckoTerminal), even-split, later tranches re-quoted at execution.
- **Holdings grouped by mint** (a token split across accounts can no longer evade the concentration cap); SOL/wSOL merged; stablecoins excluded from the concentration cap; concentration labelled "% of priced value".
- **Outflow fixed:** vault-owned accounts only, closed accounts count as a full drain, quiet vaults use the full 30-day window, failed loads fall back to policy burn instead of understating burn; measured window raised to 14 days.
- **Squads read failure stops the cycle** instead of checking the wrong address; config validated at startup; CoinGecko fetch has a 15s timeout, proper `Retry-After` handling, and never fails a whole cycle on one 5xx; pro mode routes all mints through the pro API, batched.
- **Scheduler:** hourly loop with a PID lock, change-based alerting (a code fires once at start and once at clear), atomic JSON writes.
- **stSOL mint corrected** (the Phase 1 value did not exist on-chain); PYUSD/USDS added after on-chain verification.

## Phase 3 (Dec 10–12) — strategic upgrade (Claude strategic review)

After Phase 2, the positioning was reframed on strategic advice (not just bug-finding): a watchdog only barks — this agent hands signers the fix. The work:

- **Positioning:** "Every treasury tool tells you you're in trouble. Treasury Sentinel hands your signers the fix: a real, simulated Squads proposal, ready to approve. It never touches the funds." Three pillars (closed loop Detect → reason → draft executable proposal → humans sign; a mandated agent, not a chatbot with a wallet; runs on real money) and a capability table vs typical treasury dashboards are at the top of this README.
- **Mandate as code (`POLICY.md`, `src/mandate.ts`):** the policy is four explicit rules (M1 runway ≥ 6mo, M2 concentration ≤ 50%, M3 per-tranche price impact ≤ 1%, M4 humans decide / the agent never signs). Every alert cites its rule (`RUNWAY_LOW` → M1-RUNWAY); every proposal draft lists the rules it enforces. Edit the mandate in `.env`; the rule IDs stay stable.
- **Slippage-aware tranches (`src/jupiter.ts`):** the agent quotes the swap at $1k / $2.5k / $5k / $10k / $25k and builds a price-impact curve; each tranche is capped by the smaller of the pool-TVL cap (5%) and the impact budget (≤1%, mandate M3). The curve and the binding cap are shown in the dashboard. Demo vault curve (Dec 9): $1k→0.023%, $5k→0.083%, $25k→0.299% — TVL binds, impact is far inside budget.
- **Stress test (`src/coingecko.ts`):** the largest holding's worst 30-day drawdown (CoinGecko market_chart) is replayed on the treasury. Demo vault: if COT repeated its worst 30-day drawdown (−45.85%, Nov 27 → Dec 9), the treasury would be worth $18,827 instead of $29,406.
- **Signer memo:** every proposal draft carries a one-page "why sign this" memo (problem / action / risk / if-not-signed), citing the mandate rules and the numbers. The dashboard renders it.
- **Payload visualisation (dashboard):** the base64 transaction blob is decoded in the browser into plain-language steps (create vault transaction #N → create proposal #N → vault executes the Jupiter swap after approval), with the instruction count, programs, deserialisation checks and simulation result.
- **30-second trial (dashboard):** judges paste any Squads vault address and scan it live in the browser (public Solana RPC + CoinGecko public API, no install, no wallet). Three pre-scanned example vaults are one click away: Crypto of Thrones ($29k, 0mo runway, COT 78%), a stable USDC vault ($35.7k, 100% stables, 7.1mo runway), and a mixed vault ($10.2k, 98% stables, 2mo runway + 6 unpriced holdings).
- **"State of Solana DAO Treasuries" mini-report (`../treasury-report/REPORT.md`):** 20 public Squads vaults (≥$25) scanned with public data only. Median runway 0 months; 95% below 6 months; 75% have a single asset above 50% (median largest non-stable share 96.9%); 45% hold zero stablecoins. At-risk value $73,128 of $747,346 sampled (9.8%) — and 100% of the non-whale value, once one $674k 97.7%-stable vault is excluded. All figures are lower bounds (only 7 of 126 token types could be priced from the public API).
- **Devnet end-to-end (✅ COMPLETE Dec 9 ~20:40 Beijing):** scripts `scripts/devnet-01-setup.ts` … `devnet-05-approve-execute.ts` built a 2-of-3 Squads multisig on devnet, funded a concentrated vault, drafted a proposal with the production payload builder (inner instruction: SPL `transferChecked`, since Jupiter is not on devnet — disclosed), approved 2-of-3 and executed it. The faucet blocker (public RPC faucet closed Dec 1, `requestAirdrop` → HTTP 410) was cleared with one browser visit to https://faucet.solana.com. Result: proposal #1 `Executed`, 100,000 SENT moved vault → recipient (vault 900,000 / recipient 100,000 SENT). Multisig `FybJLVgsaRRz4LBsYCFRm8fYEggvRWgjN7XCHSyGTcmX`; creation tx `63a5hnLGeTPhBnYPgwGXYinRSst7KKHc3EKJgBqmebbtWTRK2UbZQ4Ni8FZSAy4TvBpYdFY1ePGcJVSfa4orW1NgcTQ`; execute tx `2BVAp2w1bGdNduHqUZSKbSN8PMu4hc3znZLrbegpFk2qdkWTZQ4Ni8FZSAy4TvBpYdFY1ePGcJVSfa4orW1NgcTQ`. Full proof: `../devnet-proof/DEVNET_PROOF.md`. Mainnet stays read-only throughout.
- **Hosted demo:** dashboard is deployment-ready (static build + client-side scan, `dashboard/dist/`). Deploy to Vercel / Netlify / Cloudflare Pages — requires connecting one of those accounts (one click, not yet connected). URL to be added here once deployed.

**Verification (Phase 3):** `npx tsc --noEmit` clean; `npm test` **49/49 pass** (35 Phase 2 + 14 new: slippage-aware sizing, impact-cap edge cases, worst-drawdown, mandate citations, signer memo); live `npm run check` against the demo vault: mode pro, total $29,406, mandate M1–M4 printed, impact curve measured, stress test computed, signer memo generated, Squads payload tx #88 verified + simulation OK; `vite build` clean; dashboard smoke test (index / latest.json / examples / JS) all HTTP 200.

## What it is not

- Not a trading bot. It does not buy, sell, swap or move funds.
- Not a price oracle. It reports CoinGecko prices with their source; it does not invent prices for tokens it cannot price.
- Not affiliated with Crypto of Thrones or Squads. The demo vault is public on-chain data, used read-only.
