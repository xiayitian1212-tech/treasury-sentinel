// Safety tests: the agent must never be able to sign or send.
//  - No banned call/import appears in src/ (comments stripped, so the
//    SAFETY comments explaining the ban do not trip the test).
//  - The connection object exposed to the agent has no send method.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { getConnection } from "../src/solana.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

function stripComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const BANNED = [
  "multisig.rpc.",
  "multisig.transactions.",
  "sendTransaction",
  "sendRawTransaction",
  "signTransaction",
  "Keypair",
  "secretKey",
  "requestAirdrop",
  "* as multisig",
  ".execute(",
  "sign(",
];

test("safety: no signing/sending call in src/", () => {
  const files = readdirSync(SRC).filter((f) => f.endsWith(".ts"));
  assert.ok(files.length > 0);
  for (const f of files) {
    const code = stripComments(readFileSync(join(SRC, f), "utf8"));
    for (const banned of BANNED) {
      assert.ok(
        !code.includes(banned),
        `${f} contains banned pattern: ${banned}`
      );
    }
  }
});

test("safety: the agent connection exposes no send method", () => {
  const conn = getConnection() as unknown as Record<string, unknown>;
  for (const m of ["sendTransaction", "sendRawTransaction", "requestAirdrop", "signTransaction"]) {
    assert.equal(m in conn, false, `connection exposes ${m}`);
  }
  // But the read methods it needs are present.
  for (const m of ["getAccountInfo", "getBalance", "getTransaction", "simulateTransaction"]) {
    assert.equal(typeof conn[m], "function", `connection missing ${m}`);
  }
});

test("safety: no private-key material anywhere in src/", () => {
  const files = readdirSync(SRC).filter((f) => f.endsWith(".ts"));
  for (const f of files) {
    const code = stripComments(readFileSync(join(SRC, f), "utf8"));
    assert.ok(!/bs58\.decode|fromSecretKey|secret[_-]?key/i.test(code), `${f} references secret-key material`);
  }
});
