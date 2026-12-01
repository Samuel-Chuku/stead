// The shipped replays' one-line summaries (web/public/replays/index.json), so the site's replay
// picker can list them before loading any: run after adding or re-recording a replay file.
//   npx tsx scripts/replay-index.ts
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { summarizeRecording } from "../src/recsummary.js";

const DIR = join(import.meta.dirname, "..", "..", "web", "public", "replays");
const out: Record<string, ReturnType<typeof summarizeRecording>> = {};
for (const f of readdirSync(DIR).filter((x) => /-rescue-\d+\.json$/.test(x)).sort()) {
  out[f] = summarizeRecording(JSON.parse(readFileSync(join(DIR, f), "utf8")));
}
writeFileSync(join(DIR, "index.json"), JSON.stringify({ version: 1, replays: out }, null, 1) + "\n");
console.log(`${Object.keys(out).length} replays → web/public/replays/index.json`);
