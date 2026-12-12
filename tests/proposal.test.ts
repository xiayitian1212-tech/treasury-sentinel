// Real Squads payload test: build the unsigned vaultTransactionCreate +
// proposalCreate payload from a mock inner message and verify it
// deserializes with the correct vault PDA and program IDs. No network,
// no signing, no sending.
import test from "node:test";
import assert from "node:assert/strict";
import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { buildSquadsPayload } from "../src/proposal.js";
import type { ReadOnlyConnection } from "../src/solana.js";

const MULTISIG = new PublicKey("8PXcoactRBSTRkpJRoVunqD7yJ5WBU5ha12XxtfnmiDz");
const VAULT = new PublicKey("A2SKbYVVSNgNvH8JtSiPvKpEsnrBmaRZG1171dMRSGuq");
const CREATOR = new PublicKey("11111111111111111111111111111111");
const BLOCKHASH = "DZWbbNp3hpiVuKgaAVbaRcZDR7vKrRSsU34zYbWWy9J9";

function mockConn(simErr: any = null): ReadOnlyConnection {
  return {
    getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 1 }),
    simulateTransaction: async () => ({ value: { err: simErr, logs: [], unitsConsumed: 0, returnData: null } }),
  } as unknown as ReadOnlyConnection;
}

test("payload: builds an unsigned tx that deserializes with the Squads program + vault PDA", async () => {
  // Inert inner instruction (compute budget only) — the test proves the
  // payload mechanics, not a real swap.
  const inner = new TransactionMessage({
    payerKey: VAULT,
    recentBlockhash: BLOCKHASH,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1000 })],
  });
  const p = await buildSquadsPayload({
    conn: mockConn(),
    multisigPda: MULTISIG,
    vaultPda: VAULT,
    vaultIndex: 0,
    creator: CREATOR,
    transactionIndex: 86,
    innerMessage: inner,
    addressLookupTableAccounts: [],
  });
  assert.equal(p.transactionIndex, 87);
  assert.equal(p.creator, CREATOR.toBase58());
  assert.ok(p.proposalPda.length > 30);
  assert.ok(p.vaultTransactionPda.length > 30);
  assert.ok(p.unsignedTxBase64.length > 100);
  assert.equal(p.verified.deserializes, true);
  assert.equal(p.verified.squadsProgramInPayload, true);
  assert.equal(p.verified.vaultPdaInPayload, true);
  assert.equal(p.simulation.ok, true);

  // Independent re-check: deserialize and confirm two Squads instructions.
  const rt = VersionedTransaction.deserialize(Buffer.from(p.unsignedTxBase64, "base64"));
  assert.equal(rt.signatures.length, 1);
  assert.ok(rt.signatures[0].every((b) => b === 0), "payload must be UNSIGNED");
  assert.equal(rt.message.compiledInstructions.length, 2);
  const squadsProgram = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
  for (const ci of rt.message.compiledInstructions) {
    assert.equal(rt.message.staticAccountKeys[ci.programIdIndex].toBase58(), squadsProgram);
  }
});

test("payload: a failed simulation is recorded, not hidden", async () => {
  const inner = new TransactionMessage({
    payerKey: VAULT,
    recentBlockhash: BLOCKHASH,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1000 })],
  });
  const p = await buildSquadsPayload({
    conn: mockConn({ InstructionError: [0, "Custom"] }),
    multisigPda: MULTISIG,
    vaultPda: VAULT,
    vaultIndex: 0,
    creator: CREATOR,
    transactionIndex: 86,
    innerMessage: inner,
    addressLookupTableAccounts: [],
  });
  assert.equal(p.simulation.ok, false);
  assert.ok(p.simulation.error);
  // The payload itself is still built and verified.
  assert.equal(p.verified.deserializes, true);
});
