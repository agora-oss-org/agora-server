// Cron-able security check: runs every project's detection rules over the signal ledger, raises and
// expires flags. Standalone — connects via DATABASE_URL; the Agora server need not be running, and
// CRON_SECRET is not needed. Run from apps/api/ via tsx (resolves the .js import to the TS source),
// every 2 minutes:
//   npx tsx scripts/security-detect.mjs
// (The same work runs via POST /internal/cron/security-detect when CRON_SECRET is set.)
import "dotenv/config";
import { runSecurityDetection } from "../src/lib/security-detector.js";

const { projects, flagsRaised, rulesFailed } = await runSecurityDetection();
console.log(`✓ security check: ${projects} project(s), ${flagsRaised} flag(s) raised, ${rulesFailed} rule failure(s)`);
process.exit(0);
