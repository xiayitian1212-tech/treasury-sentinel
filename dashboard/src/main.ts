// Treasury Sentinel dashboard — Phase 3.
// Reads the latest check (data/latest.json, copied to dashboard/public/latest.json)
// and renders it. Judges can also paste ANY Squads vault address and scan it
// live in the browser (public Solana RPC + CoinGecko public API, no install,
// no wallet) — or load one of the three pre-scanned example vaults.
//
// Positioning (Phase 3): "Every treasury tool tells you you're in trouble.
// Treasury Sentinel hands your signers the fix: a real, simulated Squads
// proposal, ready to approve. It never touches the funds."
import { Connection, PublicKey, VersionedTransaction } from "@solana/web3.js";

type Check = any;

const app = document.getElementById("app")!;
const RPC_URL = "https://api.mainnet-beta.solana.com";

// Known mints -> CoinGecko ids (client-side pricing, public API, no key).
// Mirrors src/config.ts KNOWN_MINTS.
const KNOWN_MINTS: Record<string, { id: string; symbol: string; stable: boolean }> = {
  So11111111111111111111111111111111111111112: { id: "solana", symbol: "SOL", stable: false },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { id: "usd-coin", symbol: "USDC", stable: true },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { id: "tether", symbol: "USDT", stable: true },
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo": { id: "paypal-usd", symbol: "PYUSD", stable: true },
  USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA: { id: "usds", symbol: "USDS", stable: true },
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: { id: "msol", symbol: "mSOL", stable: false },
  "7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj": { id: "lido-staked-sol", symbol: "stSOL", stable: false },
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: { id: "jupiter", symbol: "JUP", stable: false },
  "5kqi4kDq56H9UfHq14jXtmy189zpyxaYdXCQ4qHvDtHW": { id: "crypto-of-thrones", symbol: "COT", stable: false },
};
const SOL_MINT = "So11111111111111111111111111111111111111112";
const SQUADS_PROGRAM = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
const JUPITER_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";

function esc(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
function fmtUsd(n: number | null | undefined): string {
  if (n == null) return "n/a";
  return "$" + n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}
function solscan(addr: string): string {
  return `https://solscan.io/account/${addr}`;
}
function short(addr: string): string {
  return addr.length > 16 ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : addr;
}

/**
 * Decode the unsigned Squads payload (base64 VersionedTransaction) into
 * human-readable steps. The outer transaction has exactly two instructions
 * (vaultTransactionCreate + proposalCreate, both Squads program); the inner
 * swap is described from the quote (which the agent recorded), because the
 * raw Jupiter swap instructions are opaque program calls. Returns null
 * when the blob cannot be deserialised.
 */
function decodePayload(base64: string, draft: any): {
  instructionCount: number;
  programs: string[];
  steps: string[];
} | null {
  try {
    const tx = VersionedTransaction.deserialize(Buffer.from(base64, "base64"));
    const msg: any = tx.message;
    const keys: string[] = (msg.staticAccountKeys ?? []).map((k: any) => k.toBase58());
    const programs = [...new Set(
      (msg.compiledInstructions ?? []).map((ci: any) => keys[ci.programIdIndex] ?? "?")
    )];
    const label = (p: string) =>
      p === SQUADS_PROGRAM ? "Squads program" :
      p === JUPITER_PROGRAM ? "Jupiter Aggregator" :
      short(p);
    const steps: string[] = [];
    const idx = draft?.squadsPayload?.transactionIndex ?? "?";
    steps.push(`1. Create Squads vault transaction #${idx} — the vault will execute a Jupiter swap of ${fmtUsd(draft?.amountUsd)} ${esc(draft?.fromSymbol ?? "")} → ≥ ${fmtUsd(draft?.quote?.minOutputUsd)} ${esc(draft?.toSymbol ?? "USDC")}.`);
    steps.push(`2. Create Squads proposal #${idx} — the proposal is now open for the multisig's signers to review and approve in Squads.`);
    steps.push(`3. After the threshold of signers approve, the vault executes the swap (route: ${esc((draft?.quote?.routeLabels ?? []).join(" → ") || "Jupiter")}, slippage ≤ ${esc(String(draft?.quote?.slippageBps ?? ""))}bps, price impact ${draft?.quote?.priceImpactPct ?? "?"}%). Nothing moves until humans approve.`);
    return {
      instructionCount: (msg.compiledInstructions ?? []).length,
      programs: programs.map(label),
      steps,
    };
  } catch {
    return null;
  }
}

function renderCheck(d: Check, sourceLabel: string): string {
  const runway = d.runway?.months;
  const minRunway = d.policy?.minRunwayMonths ?? 6;
  const runwayCls = runway == null ? "" : runway < 2 ? "bad" : runway < minRunway ? "warn" : "";
  const runwayPct = runway == null ? 0 : Math.min(100, (runway / 12) * 100);

  const holdingsRows = (d.holdings ?? []).map((h: any) => `
    <tr>
      <td>${esc(h.symbol ?? h.mint.slice(0, 8))}</td>
      <td>${Number(h.amount).toLocaleString("en-US", { maximumFractionDigits: 4 })}</td>
      <td>${fmtUsd(h.usd)}</td>
      <td>${esc(h.priceSource ?? "")}</td>
      <td>${h.tokenAccounts ? h.tokenAccounts.length : 1} account(s)</td>
      <td><a href="${solscan(h.tokenAccounts?.[0] ?? h.mint)}" target="_blank" rel="noreferrer">Solscan ↗</a></td>
    </tr>`).join("");

  const alerts = (d.alerts ?? []).map((a: any) => `
    <div class="alert ${esc(a.level)}"><code>${esc(a.code)}</code>${a.mandateRule ? ` <span class="mono">(${esc(a.mandateRule)})</span>` : ""} — ${esc(a.message)}</div>`).join("") || "<p>No alerts — treasury is within policy.</p>";

  // Mandate (Phase 3): the rules this check enforced.
  const mandateHtml = (d.mandate ?? []).length ? `
    <section>
      <h2>📜 Mandate — the rules this check enforced</h2>
      <table><thead><tr><th>Rule</th><th>What it says</th></tr></thead><tbody>
      ${(d.mandate ?? []).map((r: any) => `<tr><td><code>${esc(r.id)}</code> — ${esc(r.title)}</td><td>${esc(r.statement)}</td></tr>`).join("")}
      </tbody></table>
      <p class="note">Full mandate + how to edit it: <code>POLICY.md</code> in the repo. The agent drafts; humans decide (M4).</p>
    </section>` : "";

  // Stress test (Phase 3).
  const stressHtml = d.stressTest ? `
    <section>
      <h2>📉 Stress test — worst 30-day drawdown, replayed</h2>
      <p>${esc(d.stressTest.note)}</p>
      <p class="note">Worst ${esc(String(d.stressTest.days))}-day drawdown for ${esc(d.stressTest.symbol)}: ${esc(String(d.stressTest.worstDrawdownPct))}% (${esc(d.stressTest.peakAt.slice(0, 10))} → ${esc(d.stressTest.troughAt.slice(0, 10))}). Source: CoinGecko market chart.</p>
    </section>` : "";

  // Proposal draft — tranche 1 is a REAL unsigned Squads payload.
  let draft = "";
  if (d.proposalDraft) {
    const p = d.proposalDraft;
    const trancheRows = (p.tranches ?? []).map((t: any) => `
      <tr><td>${t.index}</td><td>${fmtUsd(t.amountUsd)}</td><td>${t.status === "ready" ? "✅ ready — payload built" : "🕐 planned — re-quoted at execution"}</td></tr>`).join("");
    const liq = p.liquidity ?? {};
    const liquidityHtml = liq.verified
      ? `<p>Deepest pool: <strong>${esc(liq.poolName ?? "")}</strong> — reserve ${fmtUsd(liq.reserveUsd)}, max tranche ${fmtUsd(liq.maxTrancheUsd)} (${d.policy?.maxTranchePct ?? 5}% of TVL). Binding cap: <strong>${esc(liq.bindingCap ?? "tvl")}</strong>${liq.bindingCap === "impact" ? ` (price-impact budget ≤${d.policy?.maxTrancheImpactPct ?? 1}% per tranche)` : ""}.</p>`
      : `<p>⚠️ Pool liquidity could not be verified — check the pool depth before signing.</p>`;
    const curveHtml = (p.impactCurve ?? []).length ? `
      <p>Price-impact curve (multi-size Jupiter quotes): ${p.impactCurve.map((c: any) => `$${Number(c.sizeUsd).toLocaleString()} → ${c.ok && c.impactPct != null ? Number(c.impactPct).toFixed(3) + "%" : "n/a"}`).join(" · ")}. Mandate M3 caps each tranche at ≤${d.policy?.maxTrancheImpactPct ?? 1}% impact.</p>` : "";
    const quoteHtml = p.quote ? `
      <p>Quote (${esc(p.quote.quoteAt)}): out ${fmtUsd(Number(p.quote.outAmountBaseUnits) / 1e6)} USDC, min out ${fmtUsd(p.quote.minOutputUsd)} at ${esc(String(p.quote.slippageBps ?? ""))}bps slippage, price impact ${p.quote.priceImpactPct ?? "?"}%, route ${esc((p.quote.routeLabels ?? []).join(" → ") || "n/a")}, Jupiter platform fee ${p.quote.platformFeeBps}bps.</p>` : "";
    const payload = p.squadsPayload;
    let payloadHtml = "";
    if (payload) {
      const decoded = decodePayload(payload.unsignedTxBase64, p);
      const stepsHtml = decoded ? `
        <h3>What this transaction does (decoded, in plain language)</h3>
        <ol>${decoded.steps.map((s) => `<li>${s}</li>`).join("")}</ol>
        <p class="note">Decoded from the base64 blob: ${decoded.instructionCount} instruction(s) · programs: ${esc(decoded.programs.join(", "))} · ${payload.verified.deserializes ? "deserialises ✅" : "deserialise ❌"} · Squads program in payload ${payload.verified.squadsProgramInPayload ? "✅" : "❌"} · vault PDA in payload ${payload.verified.vaultPdaInPayload ? "✅" : "❌"} · simulation ${payload.simulation.ok ? "✅ OK" : "❌ FAILED: " + esc(payload.simulation.error ?? "?")}</p>` : "";
      payloadHtml = `
      <h3>Unsigned Squads transaction — members sign in their own wallets</h3>
      <p>Transaction #${payload.transactionIndex} · proposal PDA <span class="mono">${esc(payload.proposalPda)}</span></p>
      <p>Creator: <span class="mono">${esc(payload.creator)}</span> · vault transaction PDA <span class="mono">${esc(payload.vaultTransactionPda)}</span></p>
      ${stepsHtml}
      <details><summary>Unsigned VersionedTransaction (base64, ${payload.unsignedTxBase64.length} chars) — paste into a wallet to review &amp; sign</summary>
      <pre class="mono payload">${esc(payload.unsignedTxBase64)}</pre></details>
      <p class="note">The agent never signs or sends anything. This payload creates the vault transaction + proposal on-chain; members then approve it in Squads. Quotes expire within minutes — re-run the agent for a fresh quote before signing.</p>`;
    } else {
      payloadHtml = `<p>⚠️ No on-chain payload: ${esc(p.payloadUnavailableReason ?? "unknown reason")}</p>`;
    }
    const memoHtml = p.signerMemo ? `
      <h3>📋 Signer memo — why sign this?</h3>
      <div class="memo">
        <p><strong>Problem:</strong> ${esc(p.signerMemo.problem)}</p>
        <p><strong>Action:</strong> ${esc(p.signerMemo.action)}</p>
        <p><strong>Risk:</strong> ${esc(p.signerMemo.risk)}</p>
        <p><strong>If not signed:</strong> ${esc(p.signerMemo.ifNotSigned)}</p>
        <p class="note">Mandate: ${esc((p.signerMemo.mandateRules ?? []).join(", "))} — see POLICY.md.</p>
      </div>` : "";
    draft = `
    <section>
      <h2>📝 Rebalance proposal — DRAFT (not executed)</h2>
      <div class="draft">
        <div class="amount">Swap ${fmtUsd(p.amountUsd)} ${esc(p.fromSymbol)} → ${esc(p.toSymbol)} (tranche 1 of ${p.tranches?.length ?? 1})</div>
        <p>${esc(p.reason)}</p>
        <p>${esc(p.note)}</p>
        <p class="note">Mandate: ${esc((p.mandateRules ?? []).join(", "))}</p>
        ${liquidityHtml}
        ${curveHtml}
        <table><thead><tr><th>Tranche</th><th>Amount</th><th>Status</th></tr></thead><tbody>${trancheRows}</tbody></table>
        ${quoteHtml}
        ${payloadHtml}
        ${memoHtml}
        <p class="mono">Next Squads proposal slot: ${esc(p.squadsProposalPda ?? "n/a")}</p>
        <p class="mono">Created ${esc(p.createdAt)}</p>
      </div>
    </section>`;
  }

  const evidence = (d.evidence ?? []).map((e: any) => `<li><strong>${esc(e.endpoint)}</strong> — ${esc(e.note)}</li>`).join("");

  return `
    <p class="note">Showing: <strong>${esc(sourceLabel)}</strong> · checked ${esc(d.at)} · mode ${esc(d.mode)}</p>
    <div class="cards">
      <div class="card"><div class="label">Total value</div><div class="value">${fmtUsd(d.totalUsd)}</div><div class="note">mode: ${esc(d.mode)} · ${esc(d.at)}</div></div>
      <div class="card"><div class="label">Stablecoins</div><div class="value">${fmtUsd(d.stablecoinUsd)}</div><div class="note">${d.stablecoinPct}% of treasury</div></div>
      <div class="card"><div class="label">Runway</div><div class="value">${runway == null ? "—" : runway.toFixed(1) + " mo"}</div><div class="note">basis: ${esc(d.runway?.basis ?? "?")} · policy ≥ ${minRunway} mo</div><div class="gauge ${runwayCls}"><div style="width:${runwayPct}%"></div></div></div>
      <div class="card"><div class="label">Largest holding</div><div class="value">${d.largestHolding ? esc(d.largestHolding.symbol) : "—"}</div><div class="note">${d.largestHolding ? d.largestHolding.pct + "% of priced value" : ""}</div></div>
    </div>

    <section>
      <h2>Vault</h2>
      <p class="mono">multisig ${esc(d.multisig?.address ?? "n/a")} — ${d.multisig ? `${d.multisig.threshold}/${d.multisig.memberCount} signers, tx #${d.multisig.transactionIndex}` : "plain address (not a Squads multisig)"}</p>
      <p class="mono">vault <a href="${solscan(d.vault)}" target="_blank" rel="noreferrer">${esc(d.vault)}</a></p>
    </section>

    <section>
      <h2>Holdings</h2>
      <table><thead><tr><th>Asset</th><th>Amount</th><th>USD</th><th>Price source</th><th>Accounts</th><th>On-chain</th></tr></thead><tbody>${holdingsRows}</tbody></table>
      ${d.unpricedCount ? `<p class="note">⚠️ ${d.unpricedCount} holding(s) could not be priced without a CoinGecko API key — excluded from totals. Concentration is % of priced value.</p>` : ""}
    </section>

    <section><h2>Alerts</h2>${alerts}</section>
    ${mandateHtml}
    ${stressHtml}
    ${draft}

    <section>
      <h2>Evidence — every number traceable</h2>
      <ul class="evidence">${evidence}</ul>
      <p class="evidence">Prices via CoinGecko (public API in free mode; pro API with a key). Holdings and transactions via Solana RPC + the Squads program. Swap quotes via Jupiter Ultra. Pool data via GeckoTerminal. No number is invented.</p>
    </section>`;
}

/**
 * Client-side scan (no install, no wallet): read a vault address from the
 * public Solana RPC, price known mints from the CoinGecko public API, and
 * evaluate the same policy as the CLI agent (runway ≥ 6mo, concentration
 * ≤ 50%, $5,000/mo policy burn). Returns a Check-shaped object the same
 * renderer can display. Full proposal drafting (Jupiter quote + Squads
 * payload + simulation) runs in the CLI agent — the COT example below
 * shows a real, simulated payload.
 */
async function scanVaultClientSide(vaultAddress: string, monthlyBurnUsd = 5000): Promise<Check> {
  const at = new Date().toISOString();
  const conn = new Connection(RPC_URL, "confirmed");
  const vault = new PublicKey(vaultAddress);
  const lamports = await conn.getBalance(vault);
  const holdings: any[] = [];
  if (lamports > 0) {
    holdings.push({
      mint: SOL_MINT, symbol: "SOL", decimals: 9,
      rawAmount: String(lamports), amount: lamports / 1e9,
      tokenAccounts: [vaultAddress], isNativeSol: true,
    });
  }
  for (const programId of ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]) {
    const accts = await conn.getParsedTokenAccountsByOwner(vault, { programId: new PublicKey(programId) });
    for (const { pubkey, account } of accts.value) {
      const info: any = (account.data as any).parsed?.info;
      const raw = info?.tokenAmount?.amount as string | undefined;
      if (!info || !raw || BigInt(raw) <= 0n) continue;
      holdings.push({
        mint: info.mint, symbol: null, decimals: Number(info.tokenAmount.decimals),
        rawAmount: raw, amount: Number(info.tokenAmount.uiAmountString ?? info.tokenAmount.uiAmount ?? 0),
        tokenAccounts: [pubkey.toBase58()], isNativeSol: false,
      });
    }
  }
  // Group by mint.
  const byMint = new Map<string, any>();
  for (const h of holdings) {
    const ex = byMint.get(h.mint);
    if (ex) {
      ex.rawAmount = (BigInt(ex.rawAmount) + BigInt(h.rawAmount)).toString();
      ex.amount += h.amount;
      ex.tokenAccounts.push(...h.tokenAccounts);
    } else {
      byMint.set(h.mint, { ...h, symbol: KNOWN_MINTS[h.mint]?.symbol ?? h.mint.slice(0, 8) });
    }
  }
  const grouped = [...byMint.values()];
  // Prices (public API, known mints only).
  const ids = [...new Set(grouped.filter((g) => KNOWN_MINTS[g.mint]).map((g) => KNOWN_MINTS[g.mint].id))].join(",");
  let prices: Record<string, number> = {};
  if (ids) {
    const res = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids)}&vs_currencies=usd`);
    const data = await res.json();
    for (const g of grouped) {
      const id = KNOWN_MINTS[g.mint]?.id;
      if (id && typeof data[id]?.usd === "number") prices[g.mint] = data[id].usd;
    }
  }
  const priced = grouped.map((g) => {
    const p = prices[g.mint];
    const usd = p != null ? p * g.amount : (KNOWN_MINTS[g.mint]?.stable ? 1 * g.amount : null);
    return { ...g, usd, priceSource: p != null ? "coingecko-public" : KNOWN_MINTS[g.mint]?.stable ? "peg-price" : "unavailable-no-key" };
  });
  const totalUsd = priced.reduce((s, h) => s + (h.usd ?? 0), 0);
  const unpricedCount = priced.filter((h) => h.usd == null).length;
  const stablecoinUsd = priced.filter((h) => KNOWN_MINTS[h.mint]?.stable).reduce((s, h) => s + (h.usd ?? 0), 0);
  const stablecoinPct = totalUsd > 0 ? (stablecoinUsd / totalUsd) * 100 : 0;
  const runwayMonths = monthlyBurnUsd > 0 ? stablecoinUsd / monthlyBurnUsd : null;
  let largest: any = null;
  let largestNonStable: any = null;
  for (const h of priced) {
    if (h.usd == null || totalUsd <= 0) continue;
    const pct = (h.usd / totalUsd) * 100;
    if (!largest || pct > largest.pct) largest = { symbol: h.symbol, mint: h.mint, pct: Math.round(pct * 10) / 10 };
    if (!KNOWN_MINTS[h.mint]?.stable && (!largestNonStable || pct > largestNonStable.pct)) {
      largestNonStable = { symbol: h.symbol, mint: h.mint, pct: Math.round(pct * 10) / 10, usd: h.usd };
    }
  }
  const alerts: any[] = [];
  if (runwayMonths != null && runwayMonths < 6 && priced.length > 0) {
    alerts.push({ level: "critical", code: "RUNWAY_LOW", message: `Stablecoin runway ${runwayMonths.toFixed(1)} months is below the 6-month policy (basis: policy-burn).`, at, mandateRule: "M1-RUNWAY" });
  }
  if (largestNonStable && largestNonStable.pct > 50) {
    alerts.push({ level: "warning", code: "CONCENTRATION_HIGH", message: `${largestNonStable.symbol} is ${largestNonStable.pct.toFixed(1)}% of priced treasury value, above the 50% policy cap.`, at, mandateRule: "M2-CONCENTRATION" });
  }
  if (unpricedCount > 0) {
    alerts.push({ level: "info", code: "UNPRICED_HOLDINGS", message: `${unpricedCount} holding(s) could not be priced without a CoinGecko API key — their USD value is excluded from totals.`, at, mandateRule: null });
  }
  if (priced.length === 0) {
    alerts.push({ level: "warning", code: "VAULT_EMPTY", message: "Vault holds no SOL and no token accounts with a balance.", at, mandateRule: null });
  }
  return {
    at,
    mode: "public",
    policy: { minRunwayMonths: 6, maxConcentrationPct: 50, monthlyBurnUsd, maxTranchePct: 5, maxTrancheImpactPct: 1 },
    mandate: [
      { id: "M1-RUNWAY", title: "Stablecoin runway", statement: "Stablecoin runway must stay ≥ 6 months. When it drops below, the agent drafts a rebalance into stablecoins." },
      { id: "M2-CONCENTRATION", title: "Single-asset concentration", statement: "No single non-stable asset may exceed 50% of priced treasury value." },
      { id: "M3-SLIPPAGE", title: "Per-tranche price impact", statement: "No swap tranche may move the market more than 1% (price impact)." },
      { id: "M4-HUMAN", title: "Humans decide, the agent drafts", statement: "No funds move without a human signer approving the Squads proposal." },
    ],
    multisig: null,
    vault: vaultAddress,
    holdings: priced,
    totalUsd: Math.round(totalUsd * 100) / 100,
    unpricedCount,
    stablecoinUsd: Math.round(stablecoinUsd * 100) / 100,
    stablecoinPct: Math.round(stablecoinPct * 10) / 10,
    largestHolding: largest,
    runway: { months: runwayMonths != null ? Math.round(runwayMonths * 10) / 10 : null, basis: "policy-burn", monthlyOutflowUsd: monthlyBurnUsd, windowDays: null },
    alerts,
    proposalDraft: null,
    stressTest: null,
    evidence: [
      { endpoint: "solana.getBalance + getTokenAccountsByOwner(vault)", note: "live scan from your browser — public RPC, no key" },
      { endpoint: "coingecko public: simple/price (known mints only)", note: "mode=public" },
    ],
  };
}

const EXAMPLES = [
  { key: "cot", label: "Crypto of Thrones — $29k, 0mo runway, COT 78% (the problem vault)", file: "latest.json" },
  { key: "stable", label: "Stable USDC vault — $35.7k, 100% stables, 7.1mo runway (healthy)", file: "examples/stable-usdc-vault.json" },
  { key: "mixed", label: "Mixed vault — $10.2k, 98% stables, 2mo runway + 6 unpriced (edge cases)", file: "examples/mixed-vault.json" },
];

async function loadJson(file: string): Promise<Check> {
  const res = await fetch(file, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function scannerHtml(): string {
  return `
  <section>
    <h2>🔍 Try it — scan any Squads vault in 30 seconds</h2>
    <p class="note">No install, no wallet. Paste a vault address; the scan runs live in your browser (public Solana RPC + CoinGecko public API). Full proposal drafting (Jupiter quote + Squads payload + simulation) runs in the CLI agent — the Crypto of Thrones example below shows a real, simulated payload.</p>
    <div class="scanrow">
      <input id="vaultInput" type="text" placeholder="Paste a Squads vault address (e.g. A2SKbYVVSNgNvH8JtSiPvKpEsnrBmaRZG1171dMRSGuq)" />
      <button id="scanBtn">Scan</button>
    </div>
    <div class="examples">
      ${EXAMPLES.map((e) => `<button class="exbtn" data-file="${esc(e.file)}" data-label="${esc(e.label)}">${esc(e.label)}</button>`).join("")}
    </div>
    <p id="scanStatus" class="note"></p>
  </section>`;
}

async function main() {
  // Clear the static "Loading latest check…" fallback in index.html —
  // the app appends its own UI below, so without this the stale line
  // stays visible above the rendered dashboard.
  app.innerHTML = "";
  // Scanner UI always on top.
  const shell = document.createElement("div");
  shell.innerHTML = scannerHtml();
  app.appendChild(shell);
  const result = document.createElement("div");
  result.id = "result";
  app.appendChild(result);

  const status = document.getElementById("scanStatus")!;
  const render = (d: Check, label: string) => {
    result.innerHTML = renderCheck(d, label);
    result.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  // Default: the COT demo vault (pre-scanned by the agent).
  try {
    status.textContent = "Loading the Crypto of Thrones demo vault…";
    const d = await loadJson("latest.json");
    render(d, "Crypto of Thrones demo vault (pre-scanned by the agent)");
    status.textContent = "";
  } catch (e) {
    result.innerHTML = `<p class="loading">No check data yet — run <code>npm run check</code> in the repo, then refresh. (${esc(String(e))})</p>`;
  }

  // Example buttons.
  for (const btn of Array.from(document.querySelectorAll(".exbtn"))) {
    btn.addEventListener("click", async () => {
      const file = (btn as HTMLElement).dataset.file!;
      const label = (btn as HTMLElement).dataset.label!;
      status.textContent = `Loading ${label}…`;
      try {
        const d = await loadJson(file);
        render(d, label);
        status.textContent = "";
      } catch (e) {
        status.textContent = `Could not load that example (${esc(String(e))}).`;
      }
    });
  }

  // Live scan.
  document.getElementById("scanBtn")!.addEventListener("click", async () => {
    const input = document.getElementById("vaultInput") as HTMLInputElement;
    const addr = input.value.trim();
    if (!addr) { status.textContent = "Paste a vault address first."; return; }
    try {
      new PublicKey(addr);
    } catch {
      status.textContent = "That does not look like a valid Solana address.";
      return;
    }
    status.textContent = "Scanning (public RPC + CoinGecko public API)…";
    try {
      const d = await scanVaultClientSide(addr);
      render(d, `Live browser scan of ${addr}`);
      status.textContent = "Live scan done. Note: the full proposal payload (Jupiter quote + Squads instructions + simulation) is built by the CLI agent — see the COT example for a real one.";
    } catch (e) {
      status.textContent = `Scan failed: ${esc(String(e))}. The public RPC is sometimes rate-limited — try again in a minute, or load an example vault.`;
    }
  });
}

main();
