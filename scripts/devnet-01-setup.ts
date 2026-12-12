// Step 1 — Devnet setup: generate 3 throwaway member keypairs + 1
// createKey, save them under scripts/devnet-keys/ (gitignored, mode
// 600), and fund each member with free devnet SOL via requestAirdrop.
//
// DEVNET ONLY. No mainnet, no real money.
//
// NOTE (Dec 9, 2026): the public devnet RPC faucet is CLOSED —
// requestAirdrop returns HTTP 410 ("The RPC faucet is closed on this
// cluster. Request test SOL at https://faucet.solana.com") since
// Dec 1, 2026. This script still tries it first (it works again on a
// provider RPC that runs its own faucet, or on a local validator), but
// if it 410s it stops and prints the manual funding step instead of
// retrying forever. Fund member0 from the web faucet, then re-run this
// script: it reuses the existing keypairs and tops up what is missing.
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import fs from "node:fs";
import path from "node:path";
import {
  getConnection,
  withRetry,
  confirmSig,
  saveKeypair,
  saveState,
  loadState,
  KEYS_DIR,
  explorerTx,
} from "./devnet-lib.js";

function loadOrGenerate(name: string): Keypair {
  const p = path.join(KEYS_DIR, `${name}.json`);
  if (fs.existsSync(p)) {
    const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf-8"))));
    console.log(`reusing ${name}: ${kp.publicKey.toBase58()}`);
    return kp;
  }
  const kp = Keypair.generate();
  saveKeypair(name, kp);
  console.log(`generated ${name}: ${kp.publicKey.toBase58()}  (saved, mode 600)`);
  return kp;
}

async function main() {
  const conn = getConnection();
  console.log("RPC:", conn.rpcEndpoint, "(devnet only)");

  const member0 = loadOrGenerate("member0");
  const member1 = loadOrGenerate("member1");
  const member2 = loadOrGenerate("member2");
  const createKey = loadOrGenerate("createKey");
  const members = [member0, member1, member2].map((m, i) => ({
    name: `member${i}`,
    pubkey: m.publicKey.toBase58(),
  }));

  // Fund each member with 2 SOL (devnet per-request cap) from the faucet.
  const airdrops: Record<string, string> = { ...(loadStateSafe().airdrops ?? {}) };
  let faucetClosed = false;
  for (const [name, kp] of [
    ["member0", member0],
    ["member1", member1],
    ["member2", member2],
  ] as const) {
    const bal = await conn.getBalance(kp.publicKey);
    if (bal >= 1 * LAMPORTS_PER_SOL) {
      console.log(`  ${name} already funded: ${bal / LAMPORTS_PER_SOL} SOL — skipping airdrop`);
      continue;
    }
    try {
      const sig = await conn.requestAirdrop(kp.publicKey, 2 * LAMPORTS_PER_SOL);
      console.log(`  airdrop ${name}: ${sig}\n    ${explorerTx(sig)}`);
      await confirmSig(conn, sig, `airdrop ${name}`);
      airdrops[name] = sig;
    } catch (e: any) {
      const msg = e?.message ?? String(e);
      if (msg.includes("410") || msg.toLowerCase().includes("faucet is closed")) {
        faucetClosed = true;
        console.log(`  !! RPC faucet closed (410) — requestAirdrop no longer works on the public devnet endpoint.`);
        break;
      }
      throw e;
    }
  }

  // If the RPC faucet is closed but member0 was funded from the web
  // faucet, spread a little of it to member1/member2 (they only pay
  // small tx fees; member2 never signs at all).
  const bal0 = await conn.getBalance(member0.publicKey);
  if (faucetClosed && bal0 >= 0.5 * LAMPORTS_PER_SOL) {
    const { SystemProgram, Transaction } = await import("@solana/web3.js");
    for (const [kp, target] of [
      [member1, 0.05],
      [member2, 0.02],
    ] as const) {
      const bal = await conn.getBalance(kp.publicKey);
      if (bal >= target * LAMPORTS_PER_SOL) continue;
      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
      const tx = new Transaction({ feePayer: member0.publicKey, blockhash, lastValidBlockHeight }).add(
        SystemProgram.transfer({
          fromPubkey: member0.publicKey,
          toPubkey: kp.publicKey,
          lamports: Math.round(target * LAMPORTS_PER_SOL) - bal,
        })
      );
      tx.sign(member0);
      const sig = await withRetry(`fund ${kp.publicKey.toBase58().slice(0, 8)} from member0`, () =>
        conn.sendRawTransaction(tx.serialize())
      );
      await confirmSig(conn, sig, `fund member from member0`);
    }
    faucetClosed = false; // recovered via member0
  }

  saveState({
    network: "devnet",
    rpc: conn.rpcEndpoint,
    members,
    createKey: createKey.publicKey.toBase58(),
    airdrops,
  });

  if (faucetClosed) {
    console.log(`
================================================================
STEP 1 BLOCKED — devnet SOL needed (free, no real money).
The public RPC faucet is closed since Dec 1, 2026, so
requestAirdrop returns 410. Fund member0 once from the web faucet:

  1. Open https://faucet.solana.com (Solana Foundation web faucet)
  2. Paste member0: ${member0.publicKey.toBase58()}
  3. Network: Devnet, amount: 2 SOL (or 5 SOL), confirm.
     (Anonymous: 2 requests / 8h. No wallet connect needed.)
  4. Re-run: npx tsx scripts/devnet-01-setup.ts
     (it reuses these keypairs, then member0 funds member1/member2)

Then continue: npx tsx scripts/devnet-02-multisig.ts
================================================================`);
    process.exit(2);
  }

  for (const kp of [member0, member1, member2]) {
    const bal = await withRetry("getBalance", () => conn.getBalance(kp.publicKey));
    console.log(`  balance ${kp.publicKey.toBase58().slice(0, 8)}...: ${bal / LAMPORTS_PER_SOL} SOL`);
  }
  console.log("\nSTEP 1 DONE — state saved to scripts/devnet-keys/state.json");
  console.log("NEXT: npx tsx scripts/devnet-02-multisig.ts");
}

function loadStateSafe(): { airdrops?: Record<string, string> } {
  try {
    return loadState();
  } catch {
    return {};
  }
}

main().catch((e) => {
  console.error("STEP 1 FAILED:", e.message ?? e);
  process.exit(1);
});
