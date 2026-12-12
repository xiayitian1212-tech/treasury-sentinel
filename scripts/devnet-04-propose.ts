// Step 4 — Draft + submit the proposal, the Sentinel way.
//
// The inner instruction is a plain SPL transferChecked (100,000 SENT
// from the vault to member1) INSTEAD of a Jupiter swap: Jupiter does not
// operate on devnet, so a swap cannot be executed there. The outer
// wrapper is exactly the production path — src/proposal.ts
// buildSquadsPayload (vaultTransactionCreate + proposalCreate at
// transactionIndex+1, one unsigned VersionedTransaction, verified by
// deserialization + simulation). This script only ADDS the member's
// signature and sends it — signing/sending lives in scripts/ only,
// never in src/ (safety test).
//
// DEVNET ONLY.
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { createTransferCheckedInstruction } from "@solana/spl-token";
import * as multisig from "@sqds/multisig";
import { buildSquadsPayload } from "../src/proposal.js";
import {
  getConnection,
  withRetry,
  confirmSig,
  loadKeypair,
  loadState,
  saveState,
  pubkey,
  explorerTx,
  explorerAddress,
  squadsUi,
} from "./devnet-lib.js";

const TRANSFER_TOKENS = 100_000; // 10% of the vault's 1,000,000 SENT — a rebalance tranche

async function main() {
  const conn = getConnection();
  const state = loadState();
  const member0 = loadKeypair("member0");
  const multisigPda = pubkey(state.multisig, "multisig");
  const vault = pubkey(state.vault, "vault");
  const mint = pubkey(state.mint, "mint");
  const vaultAta = pubkey(state.vaultAta, "vaultAta");
  const destAta = pubkey(state.destAta, "destAta");
  const decimals = state.mintDecimals ?? 6;

  // Fresh transactionIndex (a cached one expires the moment anyone
  // creates a proposal).
  const ms = await multisig.accounts.Multisig.fromAccountAddress(conn, multisigPda);
  const txIndex = Number(ms.transactionIndex);
  console.log(`multisig txIndex (fresh): ${txIndex} -> proposal #${txIndex + 1}`);

  // Inner message: what the vault will execute once approved.
  // Payer/signer is the vault PDA (it owns the source token account).
  const { blockhash } = await conn.getLatestBlockhash();
  const inner = new TransactionMessage({
    payerKey: vault,
    recentBlockhash: blockhash,
    instructions: [
      createTransferCheckedInstruction(
        vaultAta,
        mint,
        destAta,
        vault,
        BigInt(TRANSFER_TOKENS) * BigInt(10 ** decimals),
        decimals
      ),
    ],
  });

  // Production draft path (src/proposal.ts) — unsigned payload.
  const payload = await buildSquadsPayload({
    conn,
    multisigPda,
    vaultPda: vault,
    vaultIndex: 0,
    creator: member0.publicKey,
    transactionIndex: txIndex,
    innerMessage: inner,
    addressLookupTableAccounts: [],
  });
  console.log("payload verification:", JSON.stringify(payload.verified));
  console.log("payload simulation:", JSON.stringify(payload.simulation));
  if (!payload.verified.deserializes || !payload.verified.squadsProgramInPayload || !payload.verified.vaultPdaInPayload) {
    throw new Error("payload verification failed — refusing to sign");
  }
  if (!payload.simulation.ok) {
    throw new Error(`payload simulation failed: ${payload.simulation.error} — refusing to sign`);
  }
  console.log("proposal PDA:", payload.proposalPda);
  console.log("vault tx PDA:", payload.vaultTransactionPda);

  // Member0 (creator) signs the exact payload the Sentinel drafted and
  // sends it: vaultTransactionCreate + proposalCreate in one tx.
  const tx = VersionedTransaction.deserialize(Buffer.from(payload.unsignedTxBase64, "base64"));
  tx.sign([member0]);
  const sig = await withRetry("send proposal tx", () => conn.sendRawTransaction(tx.serialize()));
  await confirmSig(conn, sig, "vaultTransactionCreate + proposalCreate");

  // Read the proposal back: status + who has approved so far.
  const proposal = await multisig.accounts.Proposal.fromAccountAddress(
    conn,
    new PublicKey(payload.proposalPda)
  );
  const status = proposal.status.__kind;
  const approved = proposal.approved.map((p: PublicKey) => p.toBase58());
  console.log(`  proposal status: ${status}`);
  console.log(`  approved so far (${approved.length}): ${approved.join(", ") || "(none)"}`);
  console.log(`  NOTE: creator auto-approval is ${approved.includes(member0.publicKey.toBase58()) ? "YES — member0 counts" : "NO — member0 must approve separately"}`);

  saveState({
    transactionIndex: txIndex + 1,
    proposalPda: payload.proposalPda,
    vaultTransactionPda: payload.vaultTransactionPda,
    proposeSig: sig,
    unsignedTxBase64: payload.unsignedTxBase64,
    payloadSimulationOk: payload.simulation.ok,
    payloadVerified: payload.verified,
    proposalStatusAfterCreate: status,
    approvedAfterCreate: approved,
    transferAmount: TRANSFER_TOKENS,
  });
  console.log("\nSTEP 4 DONE — proposal #1 is on-chain");
  console.log("  proposal:", explorerAddress(payload.proposalPda));
  console.log("  Squads UI (devnet):", squadsUi(multisigPda.toBase58()));
  console.log("NEXT: npx tsx scripts/devnet-05-approve-execute.ts");
}

main().catch((e) => {
  console.error("STEP 4 FAILED:", e.message ?? e);
  process.exit(1);
});
