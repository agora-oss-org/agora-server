// Cron-able sweep: move the stored files of deleted and removed chat messages, and of deleted chats and spaces, that are still at
// their old address (lib/chat-files.ts). Standalone: needs DATABASE_URL and the storage settings, not a running
// server. Run from apps/api/ via tsx (resolves the .js import to the TS source):
//   npx tsx scripts/relocate-chat-files.mjs                 # up to 500 files
//   npx tsx scripts/relocate-chat-files.mjs --limit 5000
// It stops at the limit, and starts nothing more after 4 minutes. When files are left it says so and exits 1: run it again.
// (The same work runs via POST /internal/cron/relocate-chat-files when CRON_SECRET is set.)
import "dotenv/config";
import { hiddenFilesLeft, relocateHiddenFiles } from "../src/lib/chat-files.js";

const argv = process.argv.slice(2);
const i = argv.indexOf("--limit");
const limit = i !== -1 ? Math.max(1, Number(argv[i + 1]) || 500) : 500;

const { moved, failed, missing } = await relocateHiddenFiles(null, limit);
console.log(`✓ hidden chat files: ${moved} moved, ${failed} failed, ${missing} not in storage`);
const left = await hiddenFilesLeft();
if (left) console.error("✗ files are left at their old address: run this again until none are");
process.exit(failed || left ? 1 : 0);
