// Make a swarm steward's key on this machine: npx tsx scripts/steward-init.ts <name> <strategy>
// Writes `.env.swarm` at the repo root (private key inside, readable by you only) and prints the
// public key to paste into the site's Run a steward page, which asks for the account
// <name>-<strategy>.swarm.steadfi.testnet. The private key never leaves this machine.
//   options: --out <file> (another path), --force (replace an existing file)
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { KeyPair } from "near-api-js";
import { REPO } from "../src/config.js";
import { nameProblem, swarmAccount, swarmEnvFile, type Strategy } from "../src/swarmmsg.js";

const [name, strategy] = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--out");
const bad = nameProblem(name, strategy);
if (bad) {
  console.error(`usage: npx tsx scripts/steward-init.ts <name> <patient|swift|deep|pool>\n${bad}`);
  process.exit(1);
}
const outArg = process.argv.indexOf("--out");
const out = outArg > 0 ? resolve(process.argv[outArg + 1]) : join(REPO, ".env.swarm");
if (existsSync(out) && !process.argv.includes("--force")) {
  console.error(`${out} already exists (it may hold a steward's key): pass --force to replace it, or --out <file>`);
  process.exit(1);
}
const account = swarmAccount(name, strategy);
const kp = KeyPair.fromRandom("ed25519");
writeFileSync(out, swarmEnvFile({ account, strategy: strategy as Strategy, privateKey: kp.toString() }), { mode: 0o600 });
console.log(`Steward account: ${account}`);
console.log(`Settings and private key written to ${out} (readable by you only; never share it)`);
console.log(`\nPublic key, to paste into the Run a steward page:\n\n  ${kp.getPublicKey().toString()}\n`);
console.log(`Then start it from the repo root:\n  docker compose -f stewards/deploy/docker-compose.swarm.yml up -d --build\nor without Docker:\n  cd stewards && npm ci --ignore-scripts && STEAD_ENV_FILE=../.env.swarm npx tsx scripts/steward.ts`);
