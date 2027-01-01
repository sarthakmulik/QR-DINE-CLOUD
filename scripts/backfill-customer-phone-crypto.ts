import { createInterface } from "readline/promises";
import { stdin as inputStream, stdout as outputStream } from "process";
import { Client } from "pg";
import { assertPhoneCryptoConfigured } from "../src/lib/phone-crypto";
import {
  extractSafeTargetLabel,
  redactDatabaseSecrets,
  runPhoneCryptoBackfill,
} from "../src/lib/phone-backfill";

async function main() {
  assertPhoneCryptoConfigured();

  const databaseUrl = (process.env.DATABASE_URL || "").trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to run phone crypto backfill.");
  }

  const supabaseHost = process.env.NEXT_PUBLIC_SUPABASE_URL
    ? (() => {
        try {
          return new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname;
        } catch {
          return "(invalid NEXT_PUBLIC_SUPABASE_URL)";
        }
      })()
    : "(not set)";

  const targetLabel = extractSafeTargetLabel(databaseUrl);
  const apply = process.argv.includes("--apply");

  console.log("=== Customer Phone Crypto Backfill ===");
  console.log(`Target DATABASE_URL : ${targetLabel}`);
  console.log(`Supabase Host Env   : ${supabaseHost}`);
  console.log(`Mode                : ${apply ? "APPLY (WRITES ENABLED)" : "DRY-RUN (READ ONLY)"}`);

  if (apply) {
    if (!inputStream.isTTY) {
      console.error(
        "Refusing to run --apply without interactive terminal confirmation. Re-run interactively."
      );
      process.exit(1);
    }

    const rl = createInterface({ input: inputStream, output: outputStream });
    const answer = await rl.question(
      `\nType "YES" to confirm running encrypted phone backfill against [${targetLabel}]: `
    );
    rl.close();

    if (answer.trim() !== "YES") {
      console.log("Aborted. Zero database changes made.");
      process.exit(0);
    }
  }

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    const stats = await runPhoneCryptoBackfill({
      db: {
        query: async <T = any>(sql: string, params: any[] = []) => {
          const res = await client.query(sql, params);
          return res.rows as T[];
        },
      },
      apply,
      batchSize: 500,
    });

    console.log("\n=== Summary (counts only — zero PII) ===");
    console.log(JSON.stringify(stats, null, 2));

    if (apply && (stats.remainingNullCustomers > 0 || stats.remainingNullUnsubLinks > 0)) {
      console.warn(
        "\nWarning: Some rows could not be hashed cleanly (likely unparseable legacy phone format). Inspect counts before dropping plaintext columns later."
      );
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  const rawMsg = err instanceof Error ? err.message : String(err);
  console.error("Backfill failed:", redactDatabaseSecrets(rawMsg, process.env.DATABASE_URL));
  process.exit(1);
});
