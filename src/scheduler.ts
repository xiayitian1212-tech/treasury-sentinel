// Hourly scheduler — runs checkVault on a loop.
//  - Lock file (with PID) + in-memory guard so two runs never overlap.
//  - A failed check logs and does NOT crash the loop.
//  - Alerts are change-based (see store.ts): a code fires once when it
//    starts and once when it clears, not once an hour.
//  - Every RPC / CoinGecko call has a 15s timeout with jittered backoff
//    (see solana.ts withRetry / coingecko.ts fetchJson).
// Usage: npm run watch
import { existsSync, readFileSync, writeFileSync, unlinkSync, appendFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { checkVault } from "./sentinel.js";
import { saveCheck } from "./store.js";
import { cfg, validateConfig } from "./config.js";
import { scrubSecrets } from "./coingecko.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = join(root, "data");
const lockPath = join(dataDir, ".scheduler.lock");
const logPath = join(dataDir, "scheduler.log");

function log(line: string) {
  const entry = `[${new Date().toISOString()}] ${line}\n`;
  process.stdout.write(entry);
  try {
    mkdirSync(dataDir, { recursive: true });
    appendFileSync(logPath, entry);
  } catch {
    // Logging is best-effort; never crash the scheduler over it.
  }
}

function acquireLock(): boolean {
  try {
    mkdirSync(dataDir, { recursive: true });
    if (existsSync(lockPath)) {
      const pid = Number(readFileSync(lockPath, "utf8").trim());
      if (pid && pid !== process.pid) {
        try {
          process.kill(pid, 0); // throws if the process is gone
          return false; // live scheduler already running
        } catch {
          // Stale lock (PID dead) — take over.
        }
      }
    }
    writeFileSync(lockPath, String(process.pid));
    return true;
  } catch {
    return false;
  }
}

function releaseLock() {
  try {
    unlinkSync(lockPath);
  } catch {
    // Best-effort.
  }
}

let running = false;
async function runOnce(reason: string) {
  if (running) {
    log(`skip (${reason}): previous run still in progress`);
    return;
  }
  running = true;
  try {
    const result = await checkVault();
    saveCheck(result);
    log(
      `check ok (${reason}): mode=${result.mode} total=$${result.totalUsd} runway=${result.runway.months ?? "?"}mo (${result.runway.basis}) alerts=[${result.alerts.map((a) => a.code).join(",") || "none"}] draft=${result.proposalDraft ? "yes" : "no"}`
    );
  } catch (e: any) {
    log(`check FAILED (${reason}): ${scrubSecrets(e?.message ?? String(e)).slice(0, 300)}`);
  } finally {
    running = false;
  }
}

async function main() {
  validateConfig();
  if (!acquireLock()) {
    console.error("Another scheduler instance is already running (lock file with a live PID). Exiting.");
    process.exit(1);
  }
  process.on("SIGINT", () => {
    releaseLock();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    releaseLock();
    process.exit(0);
  });
  const intervalMs = cfg.schedulerIntervalMinutes * 60_000;
  console.log(`Treasury Sentinel scheduler — every ${cfg.schedulerIntervalMinutes} min, multisig ${cfg.multisig}`);
  await runOnce("startup");
  setInterval(() => {
    void runOnce("hourly");
  }, intervalMs);
}

main();
