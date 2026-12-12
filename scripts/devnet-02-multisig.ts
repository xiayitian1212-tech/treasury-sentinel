// Step 2 — Create a 2-of-3 Squads multisig on devnet with the 3 test
// members, then derive its vault PDA (index 0).
//
// DEVNET ONLY. Uses @sqds/multisig rpc.multisigCreateV2 (builds + sends);
// the treasury address is read live from the Squads program config.
import * as multisig from "@sqds/multisig";
import {
  getConnection,
  withRetry,
  confirmSig,
  loadKeypair,
  loadState,
  saveState,
  pubkey,
  explorerAddress,
  squadsUi,
} from "./devnet-lib.js";

async function main() {
  const conn = getConnection();
  const state = loadState();
  const member0 = loadKeypair("member0");
  const member1 = loadKeypair("member1");
  const member2 = loadKeypair("member2");
  const createKey = loadKeypair("createKey");

  // Treasury: read from the Squads program config (the account that
  // receives creation fees). Do not hard-code it.
  const [programConfigPda] = multisig.getProgramConfigPda({});
  const programConfig = await multisig.accounts.ProgramConfig.fromAccountAddress(conn, programConfigPda);
  const treasury = programConfig.treasury;
  console.log("program config:", programConfigPda.toBase58());
  console.log("program treasury:", treasury.toBase58());

  const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  console.log("multisig PDA:", multisigPda.toBase58());

  const members = [member0, member1, member2].map((m) => ({
    key: m.publicKey,
    // mask 7 = all permissions (Vote | Propose | Execute).
    permissions: { mask: 7 },
  }));

  const sig = await withRetry("multisigCreateV2", () =>
    multisig.rpc.multisigCreateV2({
      connection: conn,
      treasury,
      createKey,
      creator: member0,
      multisigPda,
      configAuthority: null, // the multisig itself governs config changes
      threshold: 2,
      members,
      timeLock: 0,
      rentCollector: null,
      memo: "Treasury Sentinel devnet proof — 2-of-3",
    })
  );
  await confirmSig(conn, sig, "multisigCreateV2");

  // Verify on-chain.
  const ms = await multisig.accounts.Multisig.fromAccountAddress(conn, multisigPda);
  console.log(`  on-chain: threshold ${ms.threshold}/${ms.members.length}, txIndex ${ms.transactionIndex}, timeLock ${ms.timeLock}`);
  if (ms.threshold !== 2 || ms.members.length !== 3) throw new Error("multisig config mismatch");
  const [vaultPda] = multisig.getVaultPda({ multisigPda, index: 0 });
  console.log("vault[0] PDA:", vaultPda.toBase58());

  saveState({
    multisig: multisigPda.toBase58(),
    vault: vaultPda.toBase58(),
    multisigCreateSig: sig,
    programTreasury: treasury.toBase58(),
  });
  console.log("\nSTEP 2 DONE");
  console.log("  multisig:", explorerAddress(multisigPda.toBase58()));
  console.log("  vault:   ", explorerAddress(vaultPda.toBase58()));
  console.log("  Squads UI (devnet):", squadsUi(multisigPda.toBase58()));
  console.log("NEXT: npx tsx scripts/devnet-03-fund-vault.ts");
}

main().catch((e) => {
  console.error("STEP 2 FAILED:", e.message ?? e);
  process.exit(1);
});
