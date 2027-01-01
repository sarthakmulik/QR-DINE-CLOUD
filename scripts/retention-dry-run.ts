import { createAdminClient } from "../src/lib/supabase/admin";
import { getRetentionDryRunReport } from "../src/lib/customer-privacy";

async function main() {
  const sb = createAdminClient();
  const report = await getRetentionDryRunReport(sb);

  console.log("=== Customer Retention Dry-Run Report ===");
  console.log(JSON.stringify(report, null, 2));
  console.log(
    "Note: Read-only dry-run complete. No rows were modified or purged, and table_sessions.customer_phone remains untouched."
  );
}

main().catch((err) => {
  console.error("Retention dry-run failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
