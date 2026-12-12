// Step 3 — Give the vault a concentrated position: create a fresh devnet
// SPL mint (SENT, 6 decimals), mint 1,000,000 SENT to the vault's ATA
// (its largest holding), and fund the vault with 0.5 devnet SOL.
// Also pre-create member1's ATA — it is the destination of the proposal
// in step 4, so execution cannot fail on a missing account.
//
// DEVNET ONLY. Free devnet SOL + a worthless test mint.
//
// REWRITTEN Dec 9, 2026: the @solana/spl-token high-level helpers
// (createMint, getOrCreateAssociatedTokenAccount, mintTo) confirm via
// sendAndConfirmTransaction, which subscribes over websocket. The sandbox
// proxy breaks the devnet websocket, so those helpers time out with
// "Signature has expired" even though the txs finalize on-chain — the
// first run of this script created TWO orphan mints this way (each
// withRetry attempt minted a fresh keypair; both txs finalized). This
// version builds the instructions manually and confirms via HTTP polling
// (confirmSig in devnet-lib.ts). The two orphan mints are unused and
// hold 0 supply; they are recorded in DEVNET_PROOF.md.
import { SystemProgram, LAMPORTS_PER_SOL, Transaction, Keypair } from "@solana/web3.js";
import {
  createInitializeMintInstruction,
  createAssociatedTokenAccountInstruction,
  createMintToInstruction,
  getAssociatedTokenAddress,
  getAccount,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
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
} from "./devnet-lib.js";

const DECIMALS = 6;
const MINT_AMOUNT = 1_000_000; // 1,000,000 SENT — the vault's largest holding
const VAULT_SOL = 0.5;

async function sendAndConfirm(
  conn: ReturnType<typeof getConnection>,
  member0: Keypair,
  label: string,
  build: (blockhash: string, lastValidBlockHeight: number) => Transaction,
  extraSigners: Keypair[] = []
): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
  const tx = build(blockhash, lastValidBlockHeight);
  tx.sign(member0, ...extraSigners);
  const sig = await withRetry(label, () => conn.sendRawTransaction(tx.serialize()));
  await confirmSig(conn, sig, label);
  return sig;
}

async function main() {
  const conn = getConnection();
  const state = loadState();
  const member0 = loadKeypair("member0");
  const member1 = loadKeypair("member1");
  const vault = pubkey(state.vault, "vault");

  // 1. New test mint, mint authority = member0 (throwaway test key).
  const mintKp = Keypair.generate();
  const mint = mintKp.publicKey;
  const rent = await conn.getMinimumBalanceForRentExemption(MINT_SIZE);
  const createSig = await sendAndConfirm(
    conn,
    member0,
    "createMint SENT",
    (blockhash, lastValidBlockHeight) =>
      new Transaction({ feePayer: member0.publicKey, blockhash, lastValidBlockHeight }).add(
        SystemProgram.createAccount({
          fromPubkey: member0.publicKey,
          newAccountPubkey: mint,
          lamports: rent,
          space: MINT_SIZE,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMintInstruction(mint, DECIMALS, member0.publicKey, null)
      ),
    [mintKp]
  );
  console.log("mint SENT:", mint.toBase58(), `(decimals ${DECIMALS})`);
  console.log("  ", explorerAddress(mint.toBase58()));
  console.log("  create tx:", explorerTx(createSig));

  // 2. Vault ATA + mint 1,000,000 SENT into it.
  const vaultAta = await getAssociatedTokenAddress(mint, vault, true);
  const ataSig = await sendAndConfirm(
    conn,
    member0,
    "create vault ATA",
    (blockhash, lastValidBlockHeight) =>
      new Transaction({ feePayer: member0.publicKey, blockhash, lastValidBlockHeight }).add(
        createAssociatedTokenAccountInstruction(member0.publicKey, vaultAta, vault, mint)
      )
  );
  console.log("vault ATA:", vaultAta.toBase58());
  const mintSig = await sendAndConfirm(
    conn,
    member0,
    "mintTo 1,000,000 SENT -> vault",
    (blockhash, lastValidBlockHeight) =>
      new Transaction({ feePayer: member0.publicKey, blockhash, lastValidBlockHeight }).add(
        createMintToInstruction(
          mint,
          vaultAta,
          member0.publicKey,
          BigInt(MINT_AMOUNT) * BigInt(10 ** DECIMALS)
        )
      )
  );

  // 3. Destination ATA for member1 (proposal target in step 4).
  const destAta = await getAssociatedTokenAddress(mint, member1.publicKey);
  await sendAndConfirm(
    conn,
    member0,
    "create member1 ATA",
    (blockhash, lastValidBlockHeight) =>
      new Transaction({ feePayer: member0.publicKey, blockhash, lastValidBlockHeight }).add(
        createAssociatedTokenAccountInstruction(member0.publicKey, destAta, member1.publicKey, mint)
      )
  );
  console.log("dest ATA (member1):", destAta.toBase58());

  // 4. 0.5 devnet SOL into the vault.
  const solSig = await sendAndConfirm(
    conn,
    member0,
    `fund vault ${VAULT_SOL} SOL`,
    (blockhash, lastValidBlockHeight) =>
      new Transaction({ feePayer: member0.publicKey, blockhash, lastValidBlockHeight }).add(
        SystemProgram.transfer({
          fromPubkey: member0.publicKey,
          toPubkey: vault,
          lamports: Math.round(VAULT_SOL * LAMPORTS_PER_SOL),
        })
      )
  );

  // Verify balances.
  const vaultBal = await getAccount(conn, vaultAta);
  const solBal = await conn.getBalance(vault);
  console.log(`  vault holds: ${Number(vaultBal.amount) / 10 ** DECIMALS} SENT + ${solBal / LAMPORTS_PER_SOL} SOL`);
  if (Number(vaultBal.amount) !== MINT_AMOUNT * 10 ** DECIMALS) throw new Error("vault SENT balance mismatch");
  if (solBal < VAULT_SOL * LAMPORTS_PER_SOL) throw new Error("vault SOL balance mismatch");

  saveState({
    mint: mint.toBase58(),
    mintDecimals: DECIMALS,
    mintCreateSig: createSig,
    mintToSig: mintSig,
    vaultAta: vaultAta.toBase58(),
    destAta: destAta.toBase58(),
    fundSolSig: solSig,
    fundedVaultSol: VAULT_SOL,
    fundedVaultTokens: MINT_AMOUNT,
  });
  console.log("\nSTEP 3 DONE — vault's largest holding is 1,000,000 SENT (+ 0.5 SOL)");
  console.log("  mint:", explorerAddress(mint.toBase58()));
  console.log("NEXT: npx tsx scripts/devnet-04-propose.ts");
}

main().catch((e) => {
  console.error("STEP 3 FAILED:", e.message ?? e);
  process.exit(1);
});
