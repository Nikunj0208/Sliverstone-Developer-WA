import { spawn, execSync } from "node:child_process";
import { readdirSync } from "node:fs";
import axios from "axios";
import { initDatabase, getAnalyticsRepository } from "../src/db/index.js";
import { metaInsightsService } from "../src/services/meta-insights-service.js";

function runCommand(cmd: string) {
  console.log(`[CMD] ${cmd}`);
  return execSync(cmd, { stdio: "inherit" });
}

export interface DailyBatchConfig {
  dateStr: string;
  batchName: string;
  offset: number;
  limit: number;
}

function getTodayIstConfig(offset: number, limit: number): DailyBatchConfig {
  const dateStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const parts = dateStr.split("-");
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const batchName = `${parts[2]} ${monthNames[parseInt(parts[1], 10) - 1]} ${parts[0]}`;
  return { dateStr, batchName, offset, limit };
}

// Continuing sequentially after 03 Dec 2026 (#7803 to #8802):
// Next 1,000 contacts = Contact #8803 to #9802 (offset 8802, limit 1000) in contacts.csv
const offsetArg = process.argv.find((arg) => arg.startsWith("--offset="));
const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
const parsedOffset = offsetArg ? parseInt(offsetArg.split("=")[1], 10) : 8802;
const parsedLimit = limitArg ? parseInt(limitArg.split("=")[1], 10) : 1000;
export const TODAY_1000_BATCH: DailyBatchConfig = getTodayIstConfig(parsedOffset, parsedLimit);

async function runDateBatch(batch: DailyBatchConfig, isDryRun: boolean): Promise<void> {
  const startContact = batch.offset + 1;
  const endContact = batch.offset + batch.limit;
  console.log("\n==================================================================");
  console.log(` 🚀 DISPATCHING UNIFIED DATE BATCH: ${batch.batchName}`);
  console.log(` Contacts #${startContact} to #${endContact} (${batch.limit} recipients)`);
  console.log(` Target Date: ${batch.dateStr} (IST) | Anti-ban Pacing: 1.0s - 1.5s jittered`);
  console.log(` Header Media: Fresh upload of client-assets/organized/welcome/Welcome image.jpeg`);
  console.log("==================================================================\n");

  const startTime = Date.now();
  const args = [
    "node_modules/.bin/tsx",
    "scripts/broadcast.ts",
    `--offset=${batch.offset}`,
    `--limit=${batch.limit}`,
    "--min-delay=1000",
    "--max-delay=1500",
    "--skip-log-sync"
  ];
  if (isDryRun) {
    args.push("--dry-run");
  }

  const broadcastProcess = spawn(process.execPath, args, {
    stdio: "inherit",
    env: process.env
  });

  const exitCode = await new Promise<number>((resolve) => {
    broadcastProcess.on("close", resolve);
  });

  if (exitCode !== 0) {
    console.error(`\n❌ Date batch ${batch.batchName} exited with code ${exitCode}`);
    throw new Error(`Broadcast failed for ${batch.batchName} with code ${exitCode}`);
  }

  if (isDryRun) {
    console.log(`✅ [DRY RUN] Date batch ${batch.batchName} validated successfully.`);
    return;
  }

  // 1. Locate newly generated broadcast log
  const files = readdirSync("data/broadcasts")
    .filter((f) => f.startsWith(`broadcast-${batch.dateStr}`) && f.endsWith(".json"))
    .sort();
  const latestLog = files[files.length - 1];
  console.log(`\n[STEP 1/4] Latest broadcast log: data/broadcasts/${latestLog}`);

  // 2. Direct database consolidation & Meta insights refresh
  console.log("[STEP 2/4] Consolidating batch & syncing Meta insights in PostgreSQL CRM...");
  try {
    await initDatabase();
    const repo = getAnalyticsRepository();
    if (repo) {
      const pool = (repo as any).pool;
      if (pool) {
        await pool.query(
          `
          UPDATE contacts
          SET 
            campaign_day = $1,
            source_detail = COALESCE(source_detail, 'broadcast-' || $2 || '.json')
          WHERE (first_seen_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date
             OR (created_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date
          `,
          [batch.batchName, batch.dateStr]
        );
      }
      await metaInsightsService.syncToDatabase(repo);
      console.log(`✅ Synced and consolidated all contacts & Meta insights for ${batch.batchName}.`);
    }
  } catch (err: any) {
    console.warn("⚠️ Direct DB sync notice:", err.message);
  }

  // 3. Notify local CRM server if running
  console.log("[STEP 3/4] Refreshing local Meta insights endpoint...");
  try {
    await axios.post("http://localhost:3000/api/sync/meta", {}, { timeout: 20000 });
    console.log("✅ Local CRM Meta insights synced.");
  } catch (err: any) {
    console.warn("⚠️ Local CRM sync note:", err.message);
  }

  // 4. Commit to GitHub and push for Render auto-deploy
  console.log("[STEP 4/4] Committing and pushing broadcast logs to GitHub main...");
  try {
    runCommand("git add data/broadcasts/ inactive-numbers.txt");
    runCommand(`git commit -m "feat(broadcast): dispatch Date Batch ${batch.batchName} (contacts #${startContact} to #${endContact})"`);
    runCommand("git push origin main");
    console.log(`✅ Pushed ${batch.batchName} to GitHub main!`);
  } catch (err: any) {
    console.warn("⚠️ Git commit/push note:", err.message);
  }

  const RENDER_BASE = "https://sliverstone-developer-wa1.onrender.com";
  console.log(`Notifying Render CRM at ${RENDER_BASE}...`);
  try {
    await axios.post(`${RENDER_BASE}/api/sync/broadcasts`, {}, { timeout: 30000 });
    console.log("✅ Render sync triggered.");
  } catch (err: any) {
    console.warn("⚠️ Render sync note:", err.message);
  }

  const durationMin = ((Date.now() - startTime) / 60000).toFixed(1);
  console.log(`\n🎉 UNIFIED DATE BATCH ${batch.batchName} COMPLETED in ${durationMin} minutes!`);
}

async function main() {
  const isDryRun = process.argv.includes("--dry-run");

  console.log("==================================================================");
  console.log(" 🌟 SILVERSTONE 1,000 CONTACTS DISPATCH PIPELINE");
  console.log("==================================================================");
  console.log(`Date Batch: ${TODAY_1000_BATCH.batchName} (${TODAY_1000_BATCH.dateStr})`);
  console.log(`Recipient Range: Contact #${TODAY_1000_BATCH.offset + 1} to #${TODAY_1000_BATCH.offset + TODAY_1000_BATCH.limit} in contacts.csv`);
  console.log(`Mode: ${isDryRun ? "DRY RUN (Preview Only)" : "LIVE SENDING VIA META CLOUD API"}`);
  console.log("==================================================================\n");

  await runDateBatch(TODAY_1000_BATCH, isDryRun);

  console.log("\n==================================================================");
  console.log(" 🏆 DATE BATCH COMPLETED SUCCESSFULLY!");
  console.log("==================================================================");
  process.exit(0);
}

main().catch((err) => {
  console.error("Fatal dispatch error:", err);
  process.exit(1);
});

