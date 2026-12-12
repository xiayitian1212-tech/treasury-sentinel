// JSON store: latest check + append-only history + alert log.
// No DB server ($0). The dashboard reads data/latest.json.
//
// Hardening (Quick review):
//  - Atomic writes (temp file + rename) so a crash mid-write cannot
//    corrupt history.json/alerts.json.
//  - JSON.parse wrapped in try/catch with fallback to empty.
//  - Alerts are logged on CHANGE only (started / cleared), not every
//    cycle — at one check/hour the old 200-entry alerts.json filled in
//    about a week. Alert state lives in data/alert-state.json.
import {
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  copyFileSync,
  renameSync,
} from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import type { CheckResult, Alert } from "./sentinel.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = join(root, "data");
const dashPublic = join(root, "dashboard", "public");

function writeAtomic(path: string, content: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

function readJson<T>(path: string, fallback: T): T {
  try {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

type AlertState = Record<string, { active: boolean; since: string; lastTransitionAt: string }>;
type AlertEvent = Alert & { event: "started" | "cleared"; vault: string };

export function saveCheck(result: CheckResult) {
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(dashPublic, { recursive: true });
  const latestPath = join(dataDir, "latest.json");
  const latestJson = JSON.stringify(result, null, 2);
  writeAtomic(latestPath, latestJson);
  // Dashboard serves a copy at /latest.json
  copyFileSync(latestPath, join(dashPublic, "latest.json"));

  const histPath = join(dataDir, "history.json");
  const hist: any[] = readJson(histPath, []);
  hist.push({
    at: result.at,
    totalUsd: result.totalUsd,
    stablecoinUsd: result.stablecoinUsd,
    runwayMonths: result.runway.months,
    alerts: result.alerts.map((a) => a.code),
  });
  writeAtomic(histPath, JSON.stringify(hist.slice(-200), null, 2));

  // Alert transitions only.
  const statePath = join(dataDir, "alert-state.json");
  const state: AlertState = readJson(statePath, {});
  const now = result.at;
  const currentCodes = new Set(result.alerts.map((a) => a.code));
  const events: AlertEvent[] = [];
  for (const a of result.alerts) {
    if (!state[a.code]?.active) {
      state[a.code] = { active: true, since: now, lastTransitionAt: now };
      events.push({ ...a, event: "started", vault: result.vault });
    }
  }
  for (const [code, s] of Object.entries(state)) {
    if (s.active && !currentCodes.has(code)) {
      state[code] = { ...s, active: false, lastTransitionAt: now };
      events.push({
        level: "info",
        code,
        message: `${code} cleared — treasury is back within policy.`,
        at: now,
        mandateRule: null,
        event: "cleared",
        vault: result.vault,
      });
    }
  }
  writeAtomic(statePath, JSON.stringify(state, null, 2));
  if (events.length) {
    const alertsPath = join(dataDir, "alerts.json");
    const prev: any[] = readJson(alertsPath, []);
    writeAtomic(alertsPath, JSON.stringify([...events, ...prev].slice(0, 200), null, 2));
  }
}
