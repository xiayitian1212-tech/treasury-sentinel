// Shared helpers for the devnet proof scripts (Phase 3).
//
// DEVNET ONLY. These scripts sign and send transactions with throwaway
// test keypairs on Solana devnet. They never touch mainnet, never use
// real funds — only free devnet SOL from requestAirdrop.
//
// Nothing in this file is imported by src/ (the safety test greps src/
// for signing/sending calls; all signing lives in scripts/ only).
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import fs from "node:fs";
import path from "node:path";

export const RPC_URL = "https://api.devnet.solana.com";
export const KEYS_DIR = path.resolve(import.meta.dirname, "devnet-keys");
export const STATE_PATH = path.join(KEYS_DIR, "state.json");

export function explorerTx(sig: string): string {
  return `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
}
export function explorerAddress(addr: string): string {
  return `https://explorer.solana.com/address/${addr}?cluster=devnet`;
}
export function squadsUi(multisig: string): string {
  // Devnet Squads app deep link (mainnet equivalent is app.squads.so).
  return `https://devnet.squads.so/squads/${multisig}/home`;
}

export function getConnection(): Connection {
  return new Connection(RPC_URL, "confirmed");
}

export async function withRetry<T>(label: string, fn: () => Promise<T>, tries = 6): Promise<T> {
  let last: any;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e: any) {
      last = e;
      const msg = e?.message ?? String(e);
      console.log(`  [retry ${i + 1}/${tries}] ${label}: ${msg.slice(0, 120)}`);
      // Devnet airdrop / RPC rate limits: back off longer each time.
      await new Promise((r) => setTimeout(r, 3000 * (i + 1) + Math.random() * 2000));
    }
  }
  throw new Error(`${label} failed after ${tries} tries: ${last?.message ?? String(last)}`);
}

/** Send a signature to "confirmed" and throw if the tx errored on-chain.
 * NOTE (Dec 9, 2026): polls getSignatureStatuses over HTTP instead of
 * conn.confirmTransaction. The sandbox proxy breaks the devnet websocket
 * (wss TLS fails with EPROTO "wrong version number"), so confirmTransaction
 * — which subscribes via ws — never observes confirmations and times out
 * with "Signature has expired" even though the tx finalizes on-chain
 * (verified live: the member1 funding tx finalized while its confirm
 * loop was still retrying). HTTP polling works fine here. */
export async function confirmSig(conn: Connection, sig: string, label: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const res = await conn.getSignatureStatuses([sig]);
    const st = res.value[0];
    if (st) {
      if (st.err) {
        throw new Error(`${label} failed on-chain: ${JSON.stringify(st.err)} (sig ${sig})`);
      }
      if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") {
        console.log(`  ✅ ${label} confirmed (${st.confirmationStatus}): ${sig}`);
        console.log(`     ${explorerTx(sig)}`);
        return;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`${label} not confirmed within 90s (sig ${sig}) — check ${explorerTx(sig)}`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

export function saveKeypair(name: string, kp: Keypair): string {
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  const p = path.join(KEYS_DIR, `${name}.json`);
  fs.writeFileSync(p, JSON.stringify(Array.from(kp.secretKey)));
  fs.chmodSync(p, 0o600);
  return p;
}

export function loadKeypair(name: string): Keypair {
  const p = path.join(KEYS_DIR, `${name}.json`);
  const raw = JSON.parse(fs.readFileSync(p, "utf-8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

export type DevnetState = {
  network: "devnet";
  rpc: string;
  members: { name: string; pubkey: string }[];
  createKey: string;
  airdrops?: Record<string, string>;
  multisig?: string;
  vault?: string;
  multisigCreateSig?: string;
  programTreasury?: string;
  mint?: string;
  mintDecimals?: number;
  mintCreateSig?: string; // (unused: createMint does not return its tx sig)
  mintToSig?: string;
  vaultAta?: string;
  destAta?: string;
  fundSolSig?: string;
  fundedVaultSol?: number;
  fundedVaultTokens?: number;
  transactionIndex?: number;
  proposalPda?: string;
  vaultTransactionPda?: string;
  proposeSig?: string;
  unsignedTxBase64?: string;
  payloadSimulationOk?: boolean;
  payloadVerified?: { deserializes: boolean; squadsProgramInPayload: boolean; vaultPdaInPayload: boolean };
  proposalStatusAfterCreate?: string;
  approvedAfterCreate?: string[];
  approveSigs?: string[];
  approvedAfterApprove?: string[];
  proposalStatusAfterApprove?: string;
  executeSig?: string;
  proposalStatusAfterExecute?: string;
  balancesBefore?: { vaultAta: number; destAta: number };
  balancesAfter?: { vaultAta: number; destAta: number };
  transferAmount?: number;
};

export function loadState(): DevnetState {
  if (!fs.existsSync(STATE_PATH)) throw new Error(`state not found at ${STATE_PATH} — run devnet-01-setup.ts first`);
  return JSON.parse(fs.readFileSync(STATE_PATH, "utf-8")) as DevnetState;
}

export function saveState(patch: Partial<DevnetState>): DevnetState {
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  const cur: DevnetState = fs.existsSync(STATE_PATH)
    ? (JSON.parse(fs.readFileSync(STATE_PATH, "utf-8")) as DevnetState)
    : { network: "devnet", rpc: RPC_URL, members: [], createKey: "" };
  const next = { ...cur, ...patch };
  fs.writeFileSync(STATE_PATH, JSON.stringify(next, null, 2));
  return next;
}

export function requireState(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

export function pubkey(s: string | undefined, label: string): PublicKey {
  if (!s) throw new Error(`missing state field: ${label}`);
  return new PublicKey(s);
}
