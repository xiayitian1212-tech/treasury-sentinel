# Build log

## Dec 8 evening (Phase 1 start — tonight, not Dec 9)

**Squads spike: PASS.** `@sqds/multisig` v2.1.4 reads real mainnet vaults.
- `getProgramAccounts` (multisig discriminator memcmp) found 162,147 multisig accounts on the Squads v4 program (`SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`).
- Decoded a real 2-of-3 multisig, derived its vault PDA, read SOL + token accounts.
- Draft path verified: can construct a vault transfer instruction and derive the next proposal PDA offline (nothing signed/sent).
- Public RPC (`api.mainnet-beta.solana.com`) is flaky (fetch failures, 429s) — all RPC calls use retry with backoff.

**CoinGecko: verified.**
- Public API works without a key: `simple/price`, `coins/{id}/market_chart`, `search`.
- `onchain/simple/.../token_price` **401s without a key** — this is why free mode can only price known mints (mint→coin-id map) and unknown SPL tokens are honestly reported as "unpriced". The Analyst key unlocks it.
- TS SDK uses `.get()` style (`client.simple.price.get(...)`); the demo environment requires a demo key, so the client is dual-tier: direct fetch for public, SDK for pro. Pro token price is `onchain.simple.networks.tokenPrice.getAddresses(mint, { network: "solana" })`, prices returned as strings.

**Demo vault: Crypto of Thrones operating treasury.**
- Multisig `8PXcoactRBSTRkpJRoVunqD7yJ5WBU5ha12XxtfnmiDz` (2-of-3, txIndex 86, actively used), vault[0] `A2SKbYVVSNgNvH8JtSiPvKpEsnrBmaRZG1171dMRSGuq` — verified against the project's own published list (cot.gg/official-links). Earlier random sampling only found dust vaults (top ~$38); this one is real.
- Current state: 72.095 SOL ($4,297) + 5,958,218 COT ($24,235) = **$28,532 total, 0% stablecoins, COT 84.9% concentration, 0 months runway** at the $5k/mo policy burn. The agent flags RUNWAY_LOW (critical) + CONCENTRATION_HIGH and drafts "swap $24,235 COT → USDC", honestly noting it only lifts runway to 4.8 months (treasury too small for 6mo) — the burn/funding is the real problem, not just the mix.
- COT priced via the free API after verifying its CoinGecko id (`crypto-of-thrones`, rank 1569) through CoinGecko search.

**Built tonight:**
- `src/config.ts` (env + policy + known-mint map), `coingecko.ts` (dual-tier price client), `solana.ts` (holdings + Squads reader + RPC outflow measurement), `sentinel.ts` (check cycle + alerts + proposal draft), `run.ts` (CLI), `store.ts` (JSON store), `spike-squads.ts`, `find-vault.ts`.
- `dashboard/` — Vite static dashboard (holdings, runway gauge, alerts, proposal draft, evidence links, CoinGecko attribution). `vite build` clean; served smoke test: index.html 200, latest.json 200, JS bundle 200.
- `README.md` (setup, How CoinGecko API is used, How Solana is used, free-vs-pro limits), `.env.example`, `.gitignore`.
- `npm run check` end-to-end works; `npx tsc --noEmit` clean.

**Bugs fixed tonight:**
- Unquoted object key starting with a digit (`7dHbWX…`) — syntax error.
- `getTokenAccountsByOwner` with `"jsonParsed"` string was silently returning unparsed data (token accounts dropped). Fixed to `getParsedTokenAccountsByOwner`.
- SDK method names: `.get()` style, `getAddresses` for onchain token price, string prices.

**Not done / needs the user:**
- Superteam Earn registration + Analyst API key claim (form tally.so/r/4arjxO) — user only. Do Dec 9, deadline Dec 12 23:59 UTC.
- GitHub repo + push — not yet; local only tonight.
- Demo video, screenshots, final submit — Dec 12–14.
- Scheduler (hourly loop) — currently one-shot `npm run check`; add cron/interval Dec 10.
- Measured outflow: implemented via RPC tx scan but falls back to policy-burn when the vault has no recent stable outflows (this vault: no stables, so policy-burn is correct). With the Analyst key, switch to the transfers endpoint.

**Fallback status:** NOT needed — the Squads spike passed, so Treasury Sentinel stays the build. "Why did it move?" remains the fallback if Squads drafting hits a wall in Phase 2.

## Dec 9 (Phase 2 — scheduler + real Squads instruction payload + all review fixes)

**Reviews incorporated:** `../REVIEW_PHASE1.md` (GitHub prior art: sendaifun/skills 130★, squadsentinel-ai closest competitor, loar squads.ts; 4 treasury entries now, so the REAL instruction payload is the differentiator) + `../QUICK_REVIEW.md` (Amazon Quick Smart-mode, verdict "ship with fixes", bugs B1–B9).

**The differentiator works live.** Against the demo vault (Crypto of Thrones, $27,923, 0 months runway, COT 84.8%):
- Draft: swap $23,683.69 COT → USDC, split into **4 TWAP tranches** of ~$5,920.92, capped at 5% of the deepest pool's TVL (CoT/SOL, reserve $120,494.59).
- Tranche 1 has a **real Jupiter Ultra quote** (out $5,385.32 USDC, min $5,358.39 at 50bps slippage, impact −0.09%, route Pump.fun Amm → Obsidian → Kipseli, 10bps platform fee) and a **real Squads instruction payload**: `vaultTransactionCreate` + `proposalCreate` at tx #87, output as an unsigned `VersionedTransaction` (base64, 1,260 chars). Verified: deserializes ✓, Squads program in payload ✓, vault PDA in payload ✓, **`simulateTransaction` (sigVerify:false) OK**. Nothing signed, nothing sent.
- Jupiter's legacy quote API (`quote-api.jup.ag`) is unreachable from this VM (proxy CONNECT stalls); the Ultra API (`api.jup.ag`) works — the agent uses Ultra only.

**Bugs fixed (Quick B1–B9 + REVIEW §C):**
- B1 outflow counts vault-owned accounts only; B2 closed account = full drain; B3 quiet vault uses the full 30d window (cap case uses oldest tx); B4 failed loads counted, too many → policy-burn fallback; measured window raised 7d → 14d.
- B5 holdings grouped by mint (SOL/wSOL merged); concentration on non-stables, "% of priced value"; draft from the largest non-stable; stables excluded from the concentration cap.
- B6 Squads read failure (RPC error) stops the cycle instead of checking the wrong address; only a confirmed non-multisig falls back to a plain address.
- B7 config validated at startup (NaN / bad index / bad pct exits loudly).
- B8 CoinGecko: 15s timeout, proper Retry-After (seconds or HTTP date), one 5xx never fails the cycle, pro mode routes ALL mints through the pro API, unknown mints batched (1 call / 100). `fetchJson` `last` now assigned.
- B9 stSOL mint corrected on-chain (old value did not exist; correct `…Xgycu7Y3iL6trKn1Y7ARj`). PYUSD + USDS added after on-chain verification against CoinGecko's published contracts. DAI skipped — no verified Solana mint/id.
- Peg-price fallback: unpriced stablecoins priced at $1, labelled `peg-price`. VAULT_EMPTY suppresses RUNWAY_LOW. `pricedUsd` (duplicate of totalUsd) removed.
- `spike-squads.ts` + `find-vault.ts` moved to `scripts/` (out of `src/`).

**Safety (by construction):**
- Read-only RPC: `Pick<Connection, get*…>` — no sendTransaction/sendRawTransaction/requestAirdrop reachable.
- Squads SDK imported as `instructions` + PDA helpers only; `rpc.*` / `transactions.*` never imported anywhere in `src/`.
- Keys in headers only; error text scrubbed of keys/query strings before saving.
- `tests/safety.test.ts` greps `src/` for all banned patterns and fails the build if any appears.

**Scheduler:** `npm run watch` — hourly loop, PID lock file (released on SIGINT/SIGTERM), in-memory overlap guard, change-based alerting (a code fires once at start, once at clear — verified: 3 live runs, alerts.json stayed at 15 entries), atomic JSON writes, try/catch JSON parsing. Verified live: startup check logged, lock released on kill.

**Verification (all green, Dec 9 00:41 Beijing):**
- `npx tsc --noEmit` clean.
- `npm test`: **32/32 pass** (config validation, B1–B4 outflow with mock RPC, B5 grouping, policy edge cases, tranche math, payload deserialization, safety grep).
- `npm run check` live (x2 + scheduler startup): real payload, simulation OK, all verifications true.
- `vite build` clean; dashboard smoke test: index / latest.json / JS all HTTP 200.
- Dashboard updated: grouped holdings, "% of priced value", tranches, quote, unsigned payload (base64 in a details block), simulation + verification badges.

**API key ARRIVED Dec 9 ~07:15 Beijing (email from Brian at CoinGecko, Analyst plan to Dec 31, 2026):** key installed in `treasury-sentinel/.env` as `COINGECKO_API_KEY` (from `.env.example`, file is gitignored, never committed, never pasted in chat). **Live pro verification NOT yet done:** the research-stage sandbox blocks outbound calls to pro-api.coingecko.com, so the ping and the pro `onchain token_price` response-shape parse are still untested. Next step (main agent, normal network): run `npm run check` in `treasury-sentinel/` and confirm `mode` flips to `pro`, prices come back with source `coingecko-pro`, and the demo vault still totals ~$27,923 with no unpriced holdings; then re-run `npm test` (32/32) and flip the scheduler to pro mode. Free mode remains fully working and is what the demo runs on until then.

## Dec 9 (morning) — Pro-mode pricing failure fixed with public-API fallback

**Diagnosis.** `data/latest.json` (Dec 9 07:19 Beijing) showed mode `pro`, both holdings
`usd: null`, `totalUsd: 0`. Reproduced live 08:03 Beijing: `pricesByMint` returned
null for SOL + COT in pro mode. The research sandbox blocks `pro-api.coingecko.com`
(403, sentinel policy) and earlier checks saw CoinGecko 429s; either way the client
had no fallback — one failed pro call zeroed the whole demo vault.

**Fix (`src/coingecko.ts`).** When the pro `simple/price` call fails for any reason
(429, key not yet active, egress block, outage), known mints are repriced once
against the public API before anything is marked unpriced. Fallback prices carry
source `"coingecko-public"` so dashboard attribution stays honest. Unknown mints
still have no public route and stay honestly unpriced.

**Verification.**
- `npx tsc --noEmit` clean; `npm test`: **35/35 pass** (32 old + 3 new in
  `tests/coingecko.test.ts`: pro-fail → public fallback, pro-success keeps the
  `coingecko-pro` label, both-tiers-fail stays null).
- Live probe 08:04 Beijing (mode pro, pro API blocked): SOL $59.79, COT $0.00398146,
  both `coingecko-public` — implied vault total **$28,117.85** (vs $27,923 in Phase 2
  free mode; small price move, same vault).
- **Not yet done:** a full `npm run check` cycle could not run in this sandbox
  (Solana mainnet RPC is blocked here too — `CHECK FAILED: Squads read failed`),
  so `data/latest.json` still holds the stale $0 state. Re-run `npm run check` on a
  normal network: if pro works there, prices come back `coingecko-pro`; if pro
  still 429s, the fallback now covers the demo. Then rebuild the dashboard.

## Dec 9–10 (Phase 3 — Claude strategic upgrade, not bug-finding)

**Trigger:** user direction 2026-12-09 18:50 Beijing — "让claude 帮忙找bug太低级了，想法要大胆，可以让他帮你出谋划策，想法无限" (use Claude for bold strategy, not just bug-finding). Claude (Quick Smart) strategic advice: stop calling it a "treasury watchdog" (a watchdog only barks); reframe as "from alert to a signer-approvable proposal, closed loop"; the strongest proof is a devnet end-to-end run.

**What was built (items 1, 3, 5, 6, 7, 8 done; item 2 deployment-ready but not deployed; item 4 blocked on the faucet):**

1. **Positioning refactor (README + dashboard):** "watchdog" removed (0 occurrences). New positioning: "Every treasury tool tells you you're in trouble. Treasury Sentinel hands your signers the fix: a real, simulated Squads proposal, ready to approve. It never touches the funds." Three pillars + capability comparison table vs "typical treasury dashboards" (no competitor named). README also fixed two stale items: test count 32 → 49, and the "Pro path untested" warning replaced with the verified Dec 9 status.
2. **Hosted 30-second trial (dashboard, deployment-ready):** judges paste any Squads vault address and scan it live in the browser (public Solana RPC + CoinGecko public API, no install, no wallet). Three pre-scanned example vaults one click away: COT ($29k, 0mo runway, COT 78%), a stable USDC vault ($35.7k, 100% stables, 7.1mo runway, measured-outflow), a mixed vault ($10.2k, 98% stables, 2mo runway + 6 unpriced). `vite build` clean; smoke test (index / latest.json / examples / JS) all HTTP 200. **NOT deployed:** Vercel / Cloudflare / GitHub connectors are all `not_connected` — deployment needs the user to connect one (one click). Dashboard is deployment-ready (`dashboard/dist/`).
3. **Payload visualisation (dashboard):** the base64 blob is decoded in the browser (`VersionedTransaction.deserialize`) into plain-language steps (create vault tx #N → create proposal #N → vault executes the Jupiter swap after approval), with instruction count, programs, deserialisation checks and simulation result.
4. **Devnet end-to-end — BLOCKED on the faucet.** Scripts `scripts/devnet-01-setup.ts` … `devnet-05-approve-execute.ts` are written and type-check; keypairs generated (`scripts/devnet-keys/`, mode 600, gitignored); proof doc `../devnet-proof/DEVNET_PROOF.md` written. **Blocker:** Solana closed the public devnet faucet on Dec 1, 2026 — `requestAirdrop` returns HTTP 410 ("The RPC faucet is closed on this cluster"). Alternative RPCs (Ankr/PublicNode/ExtrNode/Triton) unreachable from this VM; devnet-pow needs ~10,000 lamports seed (chicken-and-egg, all wallets are 0); DevnetFaucet.org needs GitHub OAuth. **Recovery:** one browser visit to https://faucet.solana.com (Devnet, no wallet needed) to send 2 SOL to member0 `2M4e2SQddiJVVCUKuHxUyf6QXqbYv44YNCHM6ZC93roL`, then re-run scripts 02–05. Inner instruction is SPL `transferChecked` (Jupiter is not on devnet — disclosed in the proof doc). Mainnet untouched.
5. **Slippage-aware tranches + stress test:** Jupiter multi-size quotes ($1k/$2.5k/$5k/$10k/$25k) build a price-impact curve; each tranche is capped by the smaller of the pool-TVL cap (5%) and the impact budget (≤1%, mandate M3). Demo vault curve: $1k→0.023%, $5k→0.083%, $25k→0.299% — TVL binds. Stress test: COT worst 30-day drawdown −45.85% (Nov 27 → Dec 9) replayed → treasury $18,827 (from $29,406). `marketChart` has the same public-API fallback as prices (pro 429 → public).
6. **Mandate as code (`POLICY.md`, `src/mandate.ts`):** four rules (M1 runway ≥ 6mo, M2 concentration ≤ 50%, M3 impact ≤ 1%, M4 humans decide). Every alert cites its rule; every proposal lists the rules it enforces. New config `MAX_TRANCHE_IMPACT_PCT` (default 1).
7. **"State of Solana DAO Treasuries" mini-report (`../treasury-report/`):** 20 public Squads vaults (≥$25) from 600 screened. Median runway 0 months; 95% below 6 months; 75% single asset > 50% (median largest non-stable 96.9%); 45% zero stablecoins. At-risk $73,128 of $747,346 (9.8%) — 100% of non-whale value once one $674k 97.7%-stable vault is excluded. All figures are lower bounds (public API priced only 7 of 126 token types).
8. **Signer memo:** every proposal draft carries a one-page "why sign this" memo (problem / action / risk / if-not-signed) citing the mandate rules and the numbers; dashboard renders it.

**Verification (Phase 3, all green):**
- `npx tsc --noEmit` clean (src/ + devnet scripts).
- `npm test`: **49/49 pass** (35 Phase 2 + 14 new: slippage-aware sizing, impact-cap edge cases, worst-drawdown, mandate citations, signer memo).
- Live `npm run check` (Dec 9 11:01–11:28 Beijing): mode pro, demo vault $29,406–$29,703, mandate M1–M4 printed, impact curve measured (6 points, all ok), stress test computed, signer memo generated, Squads payload tx #88 verified + simulation OK. Example vaults scanned live (stable $35,678, mixed $10,197).
- `vite build` clean (294KB JS incl. @solana/web3.js, 89KB gzip); dashboard smoke test all HTTP 200.
- `src/` untouched by devnet work: safety grep still green (signing code only in `scripts/devnet-*.ts`); no keys committed; `.env` gitignored; no spend; nothing submitted to Superteam (submission is Dec 14, parent handles).

**Still open (for the parent agent):**
- **Devnet faucet (1 browser step):** https://faucet.solana.com → Devnet → 2 SOL to `2M4e2SQddiJVVCUKuHxUyf6QXqbYv44YNCHM6ZC93roL` → re-run `scripts/devnet-02` … `devnet-05` → fill in `DEVNET_PROOF.md` + Squads UI screenshot (devnet.squads.so).
- **Hosted demo deploy:** connect Vercel or Cloudflare (one click) and deploy `dashboard/dist/`, then put the URL in the README + Superteam submission. (Alternative if the user prefers no new account: GitHub Pages via the repo push.)
- **Unknown-mint pro `token_price` parse:** still not proven against a successful live pro response (no unknown mints in the demo vault). Not blocking — the fallback covers the demo.
- **Exec approval timeouts:** several long `exec` calls (live checks, RPC probes) reported "approval not answered in time / what it covered was not performed" but still returned full output and wrote files. Flagged to the parent agent; do not retry blindly.

## Dec 11 (push-readiness pass, ahead of Dec 12 public repo + GitHub Pages)

**Correction — devnet proof was COMPLETE, README said blocked.** `../devnet-proof/DEVNET_PROOF.md` records the full loop closed Dec 9 ~20:40 Beijing (proposal #1 executed, 100,000 SENT moved; creation tx `63a5hn…`, execute tx `2BVAp2…`). The faucet step was cleared via a browser visit to faucet.solana.com that evening. But README lines 113/148 and this log's "Still open" section still said "blocked on faucet" — fixed in README Dec 11 (both spots now state ✅ COMPLETE with tx refs). Nothing was re-run; the proof doc was already complete.

**Dashboard bug found by screenshot + fixed.** The built dashboard showed a stale `Loading latest check…` line above the rendered content in every screenshot: `dashboard/src/main.ts` used `app.appendChild(...)` without clearing the static fallback `<p>` in `dist/index.html`. Fix: `app.innerHTML = ""` at the top of `main()` (one line). Note for next time: `npm run build` in this repo is only `tsc` — the dashboard bundle is rebuilt with `npx vite build --config dashboard/vite.config.ts` (the first rebuild attempt silently left the Dec 9 bundle in place; verified by bundle hash/date before re-shooting).

**Screenshots generated (submission needs 2–4 in README).** `screenshots/dashboard-overview.png` (1440×900) + `screenshots/dashboard-full.png` (1440×5600), shot headless from the rebuilt `dashboard/dist/` against the Dec 9 check data (total $29,703.16, mode pro). Visually verified: real holdings/alerts/proposal/signer memo, no API key or secret visible (public on-chain data only). Added as a Screenshots section in README. `npx tsc --noEmit` clean after the fix.

**Still open for Dec 12:** no git repo exists yet in `treasury-sentinel/` — `git init` + create the public repo under xiayitian1212-tech + push (`.env` mode 600 and `scripts/devnet-keys/` are gitignored; verified). Then GitHub Pages from `dashboard/dist/` (or Vercel/Cloudflare) for the hosted demo URL, Dec 13 demo video, Dec 14 morning submit.
