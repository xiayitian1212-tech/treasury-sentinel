// Solana reader: vault holdings from RPC + Squads multisig decoding.
// No CoinGecko key needed here — holdings come from the chain, prices
// come from coingecko.ts. This is the zero-key fallback the plan calls for.
//
// SAFETY: this module exposes only a READ-ONLY view of the RPC connection
// (a Pick of the get* methods). sendTransaction / sendRawTransaction /
// requestAirdrop are not reachable from it — the agent can never move
// funds, by construction (Quick security note). Likewise only the
// non-signing parts of @sqds/multisig are imported (accounts + PDA
// helpers); `instructions` lives in proposal.ts and `rpc.*` /
// `transactions.*` are never imported anywhere in src/.
import { Connection, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  accounts as squadsAccounts,
  getVaultPda,
  getProposalPda,
  PROGRAM_ID as SQUADS_PROGRAM_ID,
} from "@sqds/multisig";
import { cfg } from "./config.js";
import { scrubSecrets } from "./coingecko.js";

export const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const SQUADS_PROGRAM = SQUADS_PROGRAM_ID;

/** Read-only RPC surface: only the get* methods the agent uses. */
export type ReadOnlyConnection = Pick<
  Connection,
  | "getAccountInfo"
  | "getBalance"
  | "getParsedTokenAccountsByOwner"
  | "getSignaturesForAddress"
  | "getTransaction"
  | "getLatestBlockhash"
  | "getAddressLookupTable"
  | "simulateTransaction"
>;

export function getConnection(): ReadOnlyConnection {
  const conn = new Connection(cfg.rpcUrl, "confirmed");
  return {
    getAccountInfo: conn.getAccountInfo.bind(conn),
    getBalance: conn.getBalance.bind(conn),
    getParsedTokenAccountsByOwner: conn.getParsedTokenAccountsByOwner.bind(conn),
    getSignaturesForAddress: conn.getSignaturesForAddress.bind(conn),
    getTransaction: conn.getTransaction.bind(conn),
    getLatestBlockhash: conn.getLatestBlockhash.bind(conn),
    getAddressLookupTable: conn.getAddressLookupTable.bind(conn),
    simulateTransaction: conn.simulateTransaction.bind(conn),
  };
}

export type Holding = {
  mint: string;
  symbol: string | null;
  /** Base units, exact (string so BigInt math never loses precision). */
  rawAmount: string;
  /** UI amount (raw / 10^decimals), for display. */
  amount: number;
  decimals: number;
  /** The token account(s) holding this mint (one per account pre-grouping). */
  tokenAccounts: string[];
  isNativeSol: boolean;
};

export type MultisigInfo = {
  address: string;
  threshold: number;
  memberCount: number;
  members: string[];
  transactionIndex: number;
  vaultPda: string;
};

/** The configured address is not a Squads multisig at all (missing account,
 *  owned by another program, or undecodable). The caller may fall back to
 *  treating it as a plain vault address. Distinct from an RPC error, which
 *  must stop the cycle (Quick B6). */
export class NotAMultisigError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p.finally(() => clearTimeout(timer)), timeout]);
}

async function withRetry<T>(label: string, fn: () => Promise<T>, tries = 3): Promise<T> {
  let last: any;
  for (let i = 0; i < tries; i++) {
    try {
      return await withTimeout(fn(), 15_000, label);
    } catch (e: any) {
      last = e;
      await new Promise((r) => setTimeout(r, 1200 * (i + 1) + Math.random() * 500));
    }
  }
  throw new Error(`${label} failed after ${tries} tries: ${scrubSecrets(last?.message ?? String(last))}`);
}

/** Read a Squads multisig: config + derived vault PDA. */
export async function readMultisig(conn: ReadOnlyConnection, address: string): Promise<MultisigInfo> {
  const pda = new PublicKey(address);
  const info = await withRetry("getAccountInfo(multisig)", () => conn.getAccountInfo(pda));
  if (!info) throw new NotAMultisigError(`multisig account not found: ${address}`);
  if (!info.owner.equals(SQUADS_PROGRAM_ID)) {
    throw new NotAMultisigError(`account ${address} is not owned by the Squads program`);
  }
  let decoded: any;
  try {
    [decoded] = squadsAccounts.multisigBeet.deserialize(info.data);
  } catch {
    throw new NotAMultisigError(`account ${address} does not decode as a Squads multisig`);
  }
  const [vaultPda] = getVaultPda({ multisigPda: pda, index: cfg.vaultIndex });
  return {
    address,
    threshold: decoded.threshold,
    memberCount: decoded.members.length,
    members: decoded.members.map((m: any) => m.key.toBase58()),
    transactionIndex: Number(decoded.transactionIndex),
    vaultPda: vaultPda.toBase58(),
  };
}

/** Next proposal PDA for a multisig (used to anchor a draft proposal). */
export function nextProposalPda(multisigAddress: string, transactionIndex: number): string {
  const [pda] = getProposalPda({
    multisigPda: new PublicKey(multisigAddress),
    transactionIndex: BigInt(transactionIndex + 1),
  });
  return pda.toBase58();
}

/** Holdings of any Solana vault address: native SOL + SPL token accounts.
 *  One record per token account — grouping by mint happens in sentinel.ts
 *  (B5) so a token split across accounts is never under-counted. */
export async function getVaultHoldings(
  conn: ReadOnlyConnection,
  vaultAddress: string
): Promise<Holding[]> {
  const vault = new PublicKey(vaultAddress);
  const holdings: Holding[] = [];

  const solLamports = await withRetry("getBalance", () => conn.getBalance(vault));
  if (solLamports > 0) {
    holdings.push({
      mint: "So11111111111111111111111111111111111111112",
      symbol: "SOL",
      rawAmount: String(solLamports),
      amount: solLamports / LAMPORTS_PER_SOL,
      decimals: 9,
      tokenAccounts: [vaultAddress],
      isNativeSol: true,
    });
  }

  for (const programId of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
    const accts = await withRetry("getParsedTokenAccountsByOwner", () =>
      conn.getParsedTokenAccountsByOwner(vault, { programId })
    );
    for (const { pubkey, account } of accts.value) {
      const info: any = (account.data as any).parsed?.info;
      const raw = info?.tokenAmount?.amount as string | undefined;
      if (!info || !raw || BigInt(raw) <= 0n) continue;
      holdings.push({
        mint: info.mint,
        symbol: null,
        rawAmount: raw,
        // uiAmountString is exact; uiAmount is lossy/deprecated.
        amount: Number(info.tokenAmount.uiAmountString ?? info.tokenAmount.uiAmount ?? 0),
        decimals: Number(info.tokenAmount.decimals),
        tokenAccounts: [pubkey.toBase58()],
        isNativeSol: false,
      });
    }
  }
  return holdings;
}

/**
 * Measured trailing-N-day stablecoin outflow from the vault's own
 * transactions (RPC, no key needed). Parses pre/post token balances of
 * the vault's token accounts. Returns null when it cannot be measured
 * (too few txs / RPC failure / too many failed loads) so the caller can
 * fall back to the policy monthly-burn estimate — and say so.
 *
 * Fixes applied (Quick B1–B4):
 *  B1: only vault-owned accounts count (skip b.owner !== vaultAddress).
 *  B2: a closed/missing post account counts as a full drain (default 0).
 *  B3: if fewer than maxSigs signatures were seen, all history is in hand,
 *      so the window is the full N days (not the oldest scanned tx).
 *  B4: failed tx loads are counted; too many -> null (fall back to policy).
 */
export async function measureStableOutflowUsd(
  conn: ReadOnlyConnection,
  vaultAddress: string,
  stableMints: Set<string>,
  priceUsd: (mint: string) => number | null,
  days = 30,
  maxSigs = 60
): Promise<{ outflowUsd: number; windowDays: number; txsScanned: number; txsFailed: number } | null> {
  try {
    const vault = new PublicKey(vaultAddress);
    const sigs = await withRetry("getSignaturesForAddress", () =>
      conn.getSignaturesForAddress(vault, { limit: maxSigs })
    );
    if (sigs.length === 0) return null;
    const cutoff = Date.now() / 1000 - days * 86400;
    const inWindow = sigs.filter((s) => (s.blockTime ?? 0) >= cutoff);
    if (inWindow.length === 0) return null;

    let outflowUsd = 0;
    let scanned = 0;
    let failed = 0;
    // Batch in groups of 10 to stay kind to the public RPC.
    for (let i = 0; i < inWindow.length; i += 10) {
      const batch = inWindow.slice(i, i + 10);
      const txs = await Promise.all(
        batch.map((s) =>
          withRetry(`getTransaction ${s.signature.slice(0, 8)}`, () =>
            conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0 })
          )
            .then((tx) => tx)
            .catch(() => null)
        )
      );
      for (const tx of txs) {
        if (!tx) {
          failed++;
          continue;
        }
        if (!tx.meta) {
          scanned++;
          continue;
        }
        scanned++;
        const pre = tx.meta.preTokenBalances ?? [];
        const post = tx.meta.postTokenBalances ?? [];
        const postByAcct = new Map(post.map((b: any) => [b.accountIndex, b]));
        for (const b of pre) {
          if (!stableMints.has(b.mint)) continue;
          if (b.owner !== vaultAddress) continue; // B1: vault-owned only
          const after = postByAcct.get(b.accountIndex);
          const beforeAmt = Number(b.uiTokenAmount?.uiAmount ?? 0);
          const afterAmt = Number(after?.uiTokenAmount?.uiAmount ?? 0); // B2: closed = 0
          const delta = beforeAmt - afterAmt; // positive = outflow
          if (delta > 0) {
            const p = priceUsd(b.mint);
            if (p) outflowUsd += delta * p;
          }
        }
      }
    }
    // B4: too many failed loads understates burn (and overstates runway) —
    // the error direction hides problems, so fall back to policy burn.
    const total = scanned + failed;
    if (failed > 0 && (failed >= 3 || failed / Math.max(1, total) > 0.1)) return null;
    // B3: saw fewer than maxSigs -> all history in hand -> full window.
    const oldest = inWindow[inWindow.length - 1]?.blockTime ?? Date.now() / 1000;
    const windowDays =
      sigs.length < maxSigs ? days : Math.max(1, Math.round((Date.now() / 1000 - oldest) / 86400));
    return { outflowUsd, windowDays, txsScanned: scanned, txsFailed: failed };
  } catch {
    return null;
  }
}
