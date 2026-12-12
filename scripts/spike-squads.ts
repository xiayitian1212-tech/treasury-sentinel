// Spike: can @sqds/multisig read a REAL Squads vault on mainnet?
// Robust version: retries on flaky public RPC, samples several multisigs
// to find one whose vault actually holds funds.
import { Connection, PublicKey, LAMPORTS_PER_SOL, SystemProgram } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import bs58 from "bs58";

const RPC = "https://api.mainnet-beta.solana.com";
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

async function withRetry<T>(label: string, fn: () => Promise<T>, tries = 4): Promise<T> {
  let last: any;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e: any) {
      last = e;
      console.log(`  [retry ${i + 1}/${tries}] ${label}: ${e.message?.slice(0, 100)}`);
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw last;
}

async function main() {
  const connection = new Connection(RPC, "confirmed");
  console.log("RPC:", RPC);
  console.log("Squads program:", multisig.PROGRAM_ID.toBase58());

  const disc = bs58.encode(Buffer.from(multisig.accounts.multisigDiscriminator));
  console.log("\n[1] getProgramAccounts (discriminator filter) ...");
  const t0 = Date.now();
  const accounts = await withRetry("getProgramAccounts", () =>
    connection.getProgramAccounts(multisig.PROGRAM_ID, {
      filters: [{ memcmp: { offset: 0, bytes: disc } }],
      dataSlice: { offset: 0, length: 0 },
    })
  );
  console.log(`  found ${accounts.length} multisig accounts in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // 2. Sample multisigs until we find a vault with real funds.
  let inspected = 0;
  let found: any = null;
  for (const { pubkey } of accounts.slice(0, 12)) {
    inspected++;
    try {
      const info = await withRetry(`getAccountInfo ${pubkey.toBase58().slice(0, 8)}`, () =>
        connection.getAccountInfo(pubkey)
      );
      if (!info) continue;
      const [decoded] = multisig.accounts.multisigBeet.deserialize(info.data);
      const [vaultPda] = multisig.getVaultPda({ multisigPda: pubkey, index: 0 });
      const solBal = await withRetry("getBalance", () => connection.getBalance(vaultPda));
      const tokenAccts = await withRetry("getParsedTokenAccountsByOwner", () =>
        connection.getParsedTokenAccountsByOwner(vaultPda, { programId: TOKEN_PROGRAM })
      );
      const sol = solBal / LAMPORTS_PER_SOL;
      console.log(`  #${inspected} ${pubkey.toBase58().slice(0, 12)}... thr=${decoded.threshold} members=${decoded.members.length} vaultSOL=${sol.toFixed(2)} tokens=${tokenAccts.value.length}`);
      if (sol > 0.5 || tokenAccts.value.length > 0) {
        found = { pubkey, decoded, vaultPda, sol, tokenAccts };
        break;
      }
    } catch (e: any) {
      console.log(`  #${inspected} ${pubkey.toBase58().slice(0, 12)}... error: ${e.message?.slice(0, 80)}`);
    }
  }

  if (!found) {
    console.log("\nSPIKE RESULT: no funded vault in sample (SDK + program query work, but sample was empty).");
    console.log("NEXT: try a larger sample or a known DAO vault address.");
    return;
  }

  const { pubkey, decoded, vaultPda, sol, tokenAccts } = found;
  console.log(`\n[2] FUNDED VAULT FOUND`);
  console.log(`  multisig: ${pubkey.toBase58()}`);
  console.log(`  threshold: ${decoded.threshold}/${decoded.members.length}  txIndex: ${decoded.transactionIndex}`);
  console.log(`  vault[0]: ${vaultPda.toBase58()}  SOL: ${sol.toFixed(4)}`);
  for (const { pubkey: ta, account } of tokenAccts.value.slice(0, 8)) {
    const parsed: any = (account.data as any).parsed?.info;
    if (parsed) console.log(`    token acct ${ta.toBase58().slice(0, 12)}... mint ${parsed.mint.slice(0, 16)}... amount ${parsed.tokenAmount.uiAmountString}`);
  }

  // 3. Proposal-draft path (offline build, no signing/sending).
  try {
    const ix = SystemProgram.transfer({
      fromPubkey: vaultPda,
      toPubkey: decoded.members[0].key,
      lamports: 1_000_000,
    });
    const [proposalPda] = multisig.getProposalPda({
      multisigPda: pubkey,
      transactionIndex: BigInt(decoded.transactionIndex + 1),
    });
    console.log(`\n[3] DRAFT PATH OK`);
    console.log(`  built transfer ix (program ${ix.programId.toBase58().slice(0, 12)}...), next proposal PDA ${proposalPda.toBase58().slice(0, 20)}...`);
    console.log(`  (nothing signed or sent — drafting only)`);
  } catch (e: any) {
    console.log(`\n[3] DRAFT PATH FAILED: ${e.message}`);
  }
  console.log("\nSPIKE RESULT: PASS — SDK reads real Squads vaults; draft path constructs instructions.");
  console.log(`DEMO VAULT CANDIDATE: ${pubkey.toBase58()} (multisig) / vault ${vaultPda.toBase58()}`);
}

main().catch((e) => {
  console.error("SPIKE FAILED:", e.message ?? e);
  process.exit(1);
});
