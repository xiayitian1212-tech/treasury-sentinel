// CLI: one Treasury Sentinel check cycle.
// Usage: npm run check   (reads .env; defaults to the demo vault)
// For the hourly loop: npm run watch
import { checkVault } from "./sentinel.js";
import { saveCheck } from "./store.js";
import { cfg, validateConfig } from "./config.js";
import { scrubSecrets } from "./coingecko.js";

async function main() {
  validateConfig();
  console.log("Treasury Sentinel — one check cycle");
  console.log(`multisig: ${cfg.multisig}  vaultIndex: ${cfg.vaultIndex}`);
  console.log(`policy: runway >= ${cfg.minRunwayMonths}mo, concentration <= ${cfg.maxConcentrationPct}%, burn $${cfg.monthlyBurnUsd}/mo`);
  const result = await checkVault();
  saveCheck(result);

  console.log(`\nmode: ${result.mode}  at: ${result.at}`);
  console.log(`vault: ${result.vault}`);
  console.log(`mandate: ${result.mandate.map((r) => `${r.id} (${r.statement.split(".")[0]})`).join(" | ")}`);
  console.log(`total: $${result.totalUsd}  stablecoin: $${result.stablecoinUsd} (${result.stablecoinPct}%)  unpriced: ${result.unpricedCount}`);
  console.log(`runway: ${result.runway.months ?? "?"} months (${result.runway.basis})`);
  if (result.largestHolding) console.log(`largest: ${result.largestHolding.symbol} ${result.largestHolding.pct}% of priced value`);
  console.log(`holdings (${result.holdings.length}):`);
  for (const h of result.holdings) {
    console.log(`  ${h.symbol} ${h.amount}  usd=${h.usd ?? "n/a"}  (${h.priceSource})  ${h.tokenAccounts.length} account(s)  mint ${h.mint.slice(0, 12)}...`);
  }
  console.log(`alerts (${result.alerts.length}):`);
  for (const a of result.alerts) console.log(`  [${a.level}] ${a.code}${a.mandateRule ? ` (${a.mandateRule})` : ""}: ${a.message}`);
  if (result.stressTest) {
    const s = result.stressTest;
    console.log(`\nSTRESS TEST: if ${s.symbol} repeated its worst ${s.days}d drawdown (${s.worstDrawdownPct}%), treasury would be $${s.stressedTreasuryUsd.toLocaleString()} (from $${s.currentTreasuryUsd.toLocaleString()}).`);
  }
  if (result.proposalDraft) {
    const d = result.proposalDraft;
    console.log(`\nPROPOSAL DRAFT: swap $${d.amountUsd} ${d.fromSymbol} -> USDC (tranche 1 of ${d.tranches.length})`);
    console.log(`  reason: ${d.reason}`);
    console.log(`  liquidity: ${d.liquidity.verified ? `pool ${d.liquidity.poolName} reserve $${d.liquidity.reserveUsd?.toLocaleString()}, max tranche $${d.liquidity.maxTrancheUsd}` : "UNVERIFIED"}`);
    for (const t of d.tranches) {
      console.log(`  tranche ${t.index}: $${t.amountUsd} (${t.status})`);
    }
    if (d.quote) {
      console.log(`  quote: out $${d.quote.minOutputUsd.toFixed(2)} min (of $${(Number(d.quote.outAmountBaseUnits) / 1e6).toFixed(2)}), impact ${d.quote.priceImpactPct ?? "?"}%, route ${d.quote.routeLabels.join(" -> ") || "n/a"}, fee ${d.quote.platformFeeBps}bps, at ${d.quote.quoteAt}`);
    }
    if (d.impactCurve) {
      console.log(`  impact curve: ${d.impactCurve.map((p) => `$${p.sizeUsd.toLocaleString()}→${p.ok && p.impactPct != null ? p.impactPct.toFixed(3) + "%" : "n/a"}`).join(", ")} (binding cap: ${d.liquidity.bindingCap})`);
    }
    console.log(`  mandate: ${d.mandateRules.join(", ")}`);
    if (d.signerMemo) {
      console.log(`\n  SIGNER MEMO:\n${d.signerMemo.plainText.split("\n").map((l) => "    " + l).join("\n")}`);
    }
    if (d.squadsPayload) {
      const p = d.squadsPayload;
      console.log(`  squads payload: tx #${p.transactionIndex}, proposal PDA ${p.proposalPda}`);
      console.log(`    verified: deserializes=${p.verified.deserializes} squadsProgram=${p.verified.squadsProgramInPayload} vaultPda=${p.verified.vaultPdaInPayload}`);
      console.log(`    simulation: ${p.simulation.ok ? "OK" : "FAILED: " + (p.simulation.error ?? "?")}`);
      console.log(`    unsigned tx (base64, ${p.unsignedTxBase64.length} chars) — members sign in their own wallets; the agent never signs.`);
    } else {
      console.log(`  payload unavailable: ${d.payloadUnavailableReason}`);
    }
    console.log(`  squads proposal PDA: ${d.squadsProposalPda ?? "n/a (not a Squads vault)"}`);
  }
  console.log("\nwrote data/latest.json (+ dashboard/public/latest.json), data/history.json, data/alerts.json");
}

main().catch((e) => {
  console.error("CHECK FAILED:", scrubSecrets(e.message ?? String(e)));
  process.exit(1);
});
