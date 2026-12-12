// Find a good DEMO vault: a real Squads multisig whose vault holds real value.
// Samples multisig accounts, reads each vault's holdings, prices known mints,
// and prints the best candidates by total USD.
import { Connection, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import bs58 from "bs58";
import { KNOWN_MINTS } from "../src/config.js";

const RPC = "https://api.mainnet-beta.solana.com";
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

async function withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  let last: any;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e: any) { last = e; await new Promise((r) => setTimeout(r, 1200 * (i + 1))); }
  }
  throw last;
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const disc = bs58.encode(Buffer.from(multisig.accounts.multisigDiscriminator));
  const accounts = await withRetry(() =>
    conn.getProgramAccounts(multisig.PROGRAM_ID, {
      filters: [{ memcmp: { offset: 0, bytes: disc } }],
      dataSlice: { offset: 0, length: 0 },
    })
  );
  console.log(`multisigs: ${accounts.length}`);

  const SAMPLE = Number(process.env.SAMPLE || "30");
  const candidates: any[] = [];
  for (const { pubkey } of accounts.slice(0, SAMPLE)) {
    try {
      const info = await withRetry(() => conn.getAccountInfo(pubkey));
      if (!info) continue;
      const [decoded] = multisig.accounts.multisigBeet.deserialize(info.data);
      const [vaultPda] = multisig.getVaultPda({ multisigPda: pubkey, index: 0 });
      const solLamports = await withRetry(() => conn.getBalance(vaultPda));
      const accts = await withRetry(() =>
        conn.getParsedTokenAccountsByOwner(vaultPda, { programId: TOKEN_PROGRAM })
      );
      const holdings: any[] = [];
      if (solLamports > 0) holdings.push({ mint: "So11111111111111111111111111111111111111112", amount: solLamports / LAMPORTS_PER_SOL });
      for (const { account } of accts.value) {
        const p: any = (account.data as any).parsed?.info;
        const amt = Number(p?.tokenAmount?.uiAmount ?? 0);
        if (amt > 0) holdings.push({ mint: p.mint, amount: amt });
      }
      if (holdings.length > 0) candidates.push({ multisig: pubkey.toBase58(), vault: vaultPda.toBase58(), threshold: decoded.threshold, members: decoded.members.length, txIndex: decoded.transactionIndex, holdings });
    } catch { /* skip flaky ones */ }
  }
  console.log(`vaults with holdings: ${candidates.length}/${SAMPLE}`);

  // Price known mints once (batch).
  const mints = [...new Set(candidates.flatMap((c) => c.holdings.map((h: any) => h.mint)).filter((m: string) => KNOWN_MINTS[m]))];
  let prices: Record<string, number> = {};
  if (mints.length) {
    const ids = [...new Set(mints.map((m) => KNOWN_MINTS[m].id))].join(",");
    const data = await withRetry(() =>
      fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`).then((r) => r.json())
    );
    for (const m of mints) prices[m] = data[KNOWN_MINTS[m].id]?.usd ?? 0;
  }
  for (const c of candidates) {
    c.totalUsd = c.holdings.reduce((s: number, h: any) => s + (prices[h.mint] ?? 0) * h.amount, 0);
    c.knownUsd = c.totalUsd;
    c.holdings = c.holdings.map((h: any) => ({ ...h, symbol: KNOWN_MINTS[h.mint]?.symbol ?? h.mint.slice(0, 6), usd: Math.round(((prices[h.mint] ?? 0) * h.amount) * 100) / 100 }));
  }
  candidates.sort((a, b) => b.totalUsd - a.totalUsd);
  console.log("\nTOP CANDIDATES:");
  for (const c of candidates.slice(0, 5)) {
    console.log(`\n  multisig: ${c.multisig}\n  vault: ${c.vault}\n  ${c.threshold}/${c.members} members, txIndex ${c.txIndex}, total ~$${c.totalUsd.toFixed(2)}`);
    for (const h of c.holdings) console.log(`    ${h.symbol} ${h.amount}  ~$${h.usd}`);
  }
}
main().catch((e) => { console.error("FINDER FAILED:", e.message ?? e); process.exit(1); });
