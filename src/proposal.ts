// Build the REAL Squads instruction payload (Phase 2 differentiator).
//
// OFFLINE ONLY: `instructions.*` builders return TransactionInstruction
// objects. Nothing here signs, sends, or loads a keypair — there is no
// Keypair, wallet, or signing call anywhere in src/ (enforced by the
// safety test in tests/safety.test.ts).
//
// SAFETY: this file imports ONLY `instructions` + PDA helpers from
// @sqds/multisig. `rpc.*` (builds AND sends) and `transactions.*`
// (returns a signed transaction) are never imported anywhere in src/.
//
// Flow (loar production pattern): build the inner swap message, wrap it
// in vaultTransactionCreate + proposalCreate at transactionIndex+1, put
// both into ONE outer TransactionMessage paid by the creator member, and
// output the UNSIGNED VersionedTransaction (base64) for members to
// review and sign in their own wallets. The payload is verified by
// deserializing it back and by a simulateTransaction with sigVerify:false
// (feasibility check only — simulation never sends).
import {
  AddressLookupTableAccount,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  instructions,
  getProposalPda,
  getTransactionPda,
  PROGRAM_ID as SQUADS_PROGRAM_ID,
} from "@sqds/multisig";
import type { ReadOnlyConnection } from "./solana.js";
import { scrubSecrets } from "./coingecko.js";

export type SquadsPayload = {
  transactionIndex: number;
  proposalPda: string;
  vaultTransactionPda: string;
  creator: string;
  unsignedTxBase64: string;
  simulation: { ok: boolean; error: string | null };
  verified: { deserializes: boolean; squadsProgramInPayload: boolean; vaultPdaInPayload: boolean };
};

export async function buildSquadsPayload(args: {
  conn: ReadOnlyConnection;
  multisigPda: PublicKey;
  vaultPda: PublicKey;
  vaultIndex: number;
  creator: PublicKey;
  /** Freshly re-read transactionIndex — a cached PDA expires the moment
   *  anyone creates a new proposal (Quick rec #1). */
  transactionIndex: number;
  innerMessage: TransactionMessage;
  addressLookupTableAccounts: AddressLookupTableAccount[];
}): Promise<SquadsPayload> {
  const nextIndex = BigInt(args.transactionIndex + 1);

  // The inner swap message is what the vault will execute once the
  // proposal reaches threshold. The vault PDA is its payer/signer.
  const vaultTxIx = instructions.vaultTransactionCreate({
    multisigPda: args.multisigPda,
    transactionIndex: nextIndex,
    creator: args.creator,
    vaultIndex: args.vaultIndex,
    ephemeralSigners: 0,
    transactionMessage: args.innerMessage,
    addressLookupTableAccounts: args.addressLookupTableAccounts,
  });
  const proposalIx = instructions.proposalCreate({
    multisigPda: args.multisigPda,
    creator: args.creator,
    transactionIndex: nextIndex,
  });

  const { blockhash } = await args.conn.getLatestBlockhash();
  const outer = new TransactionMessage({
    payerKey: args.creator,
    recentBlockhash: blockhash,
    instructions: [vaultTxIx, proposalIx],
  });
  const outerTx = new VersionedTransaction(outer.compileToV0Message());
  const unsignedTxBase64 = Buffer.from(outerTx.serialize()).toString("base64");

  const [proposalPda] = getProposalPda({ multisigPda: args.multisigPda, transactionIndex: nextIndex });
  const [vaultTxPda] = getTransactionPda({ multisigPda: args.multisigPda, index: nextIndex });

  // Verify: deserialize the payload back and check it is what we built.
  // The vault PDA lives INSIDE the serialized inner-message data, not
  // necessarily in the outer message's static keys, so it is checked
  // against the raw payload bytes.
  const roundtrip = VersionedTransaction.deserialize(Buffer.from(unsignedTxBase64, "base64"));
  const msg = roundtrip.message;
  const programIds = new Set(
    msg.compiledInstructions.map((ci) => msg.staticAccountKeys[ci.programIdIndex]?.toBase58())
  );
  const payloadBytes = Buffer.from(unsignedTxBase64, "base64");
  const verified = {
    deserializes:
      roundtrip.signatures.length === 1 && roundtrip.signatures[0].every((b) => b === 0),
    squadsProgramInPayload: programIds.has(SQUADS_PROGRAM_ID.toBase58()),
    vaultPdaInPayload: payloadBytes.includes(args.vaultPda.toBuffer()),
  };

  // Feasibility simulation (sigVerify:false). Executes nothing, sends
  // nothing, persists nothing. A failed simulation is recorded on the
  // draft (review before signing) but does not block it.
  let simulation: SquadsPayload["simulation"] = { ok: false, error: null };
  try {
    const res = await args.conn.simulateTransaction(outerTx, { sigVerify: false });
    if (res.value.err) {
      simulation = { ok: false, error: scrubSecrets(JSON.stringify(res.value.err)).slice(0, 300) };
    } else {
      simulation = { ok: true, error: null };
    }
  } catch (e: any) {
    simulation = { ok: false, error: scrubSecrets(e?.message ?? String(e)).slice(0, 300) };
  }

  return {
    transactionIndex: args.transactionIndex + 1,
    proposalPda: proposalPda.toBase58(),
    vaultTransactionPda: vaultTxPda.toBase58(),
    creator: args.creator.toBase58(),
    unsignedTxBase64,
    simulation,
    verified,
  };
}
