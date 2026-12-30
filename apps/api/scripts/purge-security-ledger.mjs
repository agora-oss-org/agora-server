// Cron-able cleanup: apply the signal-ledger retention windows (SECURITY_EVENT_RETENTION_DAYS /
// SECURITY_ACTIVITY_RETENTION_DAYS) across all projects. Uses the built kernel, so build it first
// outside the container (pnpm -r build). Run from apps/api with the server env set:
//   node scripts/purge-security-ledger.mjs
// (The same work runs via POST /internal/cron/purge-security-ledger when CRON_SECRET is set.)
import "dotenv/config";
import { purgeSecurityLedger } from "@agora/core/lib/security-ledger-purge";

const { events, activity, flags, deliveries } = await purgeSecurityLedger();
console.log(`✓ purged ${events} security event(s), ${activity} activity bucket(s), ${flags} flag(s) and ${deliveries} alert record(s)`);
process.exit(0);
