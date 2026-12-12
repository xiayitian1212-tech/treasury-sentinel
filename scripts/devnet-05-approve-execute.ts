// Step 5 — Approve (member1, plus member0 if the creator was not
// auto-counted) until the 2-of-3 threshold is met, then execute the
// vault transaction and verify the transfer really happened.
//
// DEVNET ONLY.
import { PublicKey } from "@solana/web3.js";
import { getAccount } from "@solana/spl-token";
import * as multisig from "@sqds/multisig";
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

async function readProposal(conn: any, proposalPda: PublicKey) {
  const p = await multisig.accounts.Proposal.fromAccountAddress(conn, proposalPda);
  return {
    status: p.status.__kind as string,
    approved: p.approved.map((a: PublicKey) => a.toBase58()),
  };
}

async function main() {
  const conn = getConnection();
  const state = loadState();
  const member0 = loadKeypair("member0");
  const member1 = loadKeypair("member1");
  const multisigPda = pubkey(state.multisig, "multisig");
  const proposalPda = pubkey(state.proposalPda, "proposalPda");
  const txIndex = BigInt(state.transactionIndex ?? 1);
  const vaultAta = pubkey(state.vaultAta, "vaultAta");
  const destAta = pubkey(state.destAta, "destAta");
  const decimals = state.mintDecimals ?? 6;
  const amount = state.transferAmount ?? 100_000;

  const approveSigs: string[] = [...(state.approveSigs ?? [])];
  const threshold = 2;

  // Balances BEFORE execution.
  const beforeVault = Number((await getAccount(conn, vaultAta)).amount) / 10 ** decimals;
  const beforeDest = Number((await getAccount(conn, destAta)).amount) / 10 ** decimals;
  console.log(`balances before: vault ${beforeVault} SENT, dest ${beforeDest} SENT`);

  // 1. member1 approves.
  let cur = await readProposal(conn, proposalPda);
  console.log(`proposal before approve: ${cur.status}, approved=${cur.approved.length}`);
  if (!cur.approved.includes(member1.publicKey.toBase58())) {
    const sig = await withRetry("proposalApprove member1", () =>
      multisig.rpc.proposalApprove({
        connection: conn,
        feePayer: member1,
        member: member1,
        multisigPda,
        transactionIndex: txIndex,
        memo: "Treasury Sentinel devnet proof — member1 approves",
      })
    );
    await confirmSig(conn, sig, "proposalApprove (member1)");
    approveSigs.push(sig);
  } else {
    console.log("  member1 already approved — skipping");
  }

  // 2. If still below threshold (creator not auto-counted), member0 approves too.
  cur = await readProposal(conn, proposalPda);
  console.log(`proposal after member1 approve: ${cur.status}, approved=${cur.approved.length}`);
  if (cur.approved.length < threshold && !cur.approved.includes(member0.publicKey.toBase58())) {
    const sig = await withRetry("proposalApprove member0", () =>
      multisig.rpc.proposalApprove({
        connection: conn,
        feePayer: member0,
        member: member0,
        multisigPda,
        transactionIndex: txIndex,
        memo: "Treasury Sentinel devnet proof — member0 approves",
      })
    );
    await confirmSig(conn, sig, "proposalApprove (member0)");
    approveSigs.push(sig);
  }
  cur = await readProposal(conn, proposalPda);
  console.log(`proposal after approvals: ${cur.status}, approved=${cur.approved.length} (${cur.approved.join(", ")})`);
  if (cur.status !== "Approved" || cur.approved.length < threshold) {
    throw new Error(`proposal not Approved after voting: status=${cur.status}, approvals=${cur.approved.length}`);
  }

  // 3. Execute — any member with Execute permission can run it.
  const execSig = await withRetry("vaultTransactionExecute", () =>
    multisig.rpc.vaultTransactionExecute({
      connection: conn,
      feePayer: member1,
      multisigPda,
      transactionIndex: txIndex,
      member: member1.publicKey,
    })
  );
  await confirmSig(conn, execSig, "vaultTransactionExecute");

  // 4. Verify: proposal Executed + balances moved.
  const after = await readProposal(conn, proposalPda);
  const afterVault = Number((await getAccount(conn, vaultAta)).amount) / 10 ** decimals;
  const afterDest = Number((await getAccount(conn, destAta)).amount) / 10 ** decimals;
  console.log(`proposal after execute: ${after.status}`);
  console.log(`balances after: vault ${afterVault} SENT, dest ${afterDest} SENT`);
  if (after.status !== "Executed") throw new Error(`proposal status is ${after.status}, expected Executed`);
  if (afterVault !== beforeVault - amount) throw new Error(`vault balance wrong: ${afterVault} (expected ${beforeVault - amount})`);
  if (afterDest !== beforeDest + amount) throw new Error(`dest balance wrong: ${afterDest} (expected ${beforeDest + amount})`);

  saveState({
    approveSigs,
    approvedAfterApprove: cur.approved,
    proposalStatusAfterApprove: cur.status,
    executeSig: execSig,
    proposalStatusAfterExecute: after.status,
    balancesBefore: { vaultAta: beforeVault, destAta: beforeDest },
    balancesAfter: { vaultAta: afterVault, destAta: afterDest },
  });
  console.log("\nSTEP 5 DONE — ✅ THE VAULT REALLY EXECUTED THE TRANSFER");
  console.log(`  ${amount.toLocaleString()} SENT moved vault -> member1, proposal Executed`);
  console.log("  execute tx:", explorerTx(execSig));
  console.log("  Squads UI (devnet):", squadsUi(multisigPda.toBase58()));
  console.log("NEXT: write ~/workspace/long-tail-hackathon/devnet-proof/DEVNET_PROOF.md");
}

main().catch((e) => {
  console.error("STEP 5 FAILED:", e.message ?? e);
  process.exit(1);
});
