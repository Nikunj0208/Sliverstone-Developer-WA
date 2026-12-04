import { readFile, writeFile, mkdir, appendFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import axios from "axios";
import { env } from "../src/config/env.js";
import { uploadMedia } from "../src/meta/media.js";
import { analyticsService } from "../src/services/analytics-service.js";
import { initDatabase, getAnalyticsRepository } from "../src/db/index.js";
import { syncBroadcastLogsToRepository } from "../src/db/sync-logs.js";

type Contact = {
  phone: string;
  name?: string;
};

function parseCsv(content: string): Contact[] {
  const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return [];

  const headers = lines[0].split(",").map((h) => h.trim().toLowerCase());
  const phoneIdx = headers.findIndex((h) => h === "phone" || h === "mobile" || h === "number");
  const nameIdx = headers.findIndex((h) => h === "name" || h === "customer");

  const contacts: Contact[] = [];
  const startIndex = phoneIdx >= 0 ? 1 : 0;

  for (let i = startIndex; i < lines.length; i++) {
    const cols = lines[i].split(",").map((c) => c.trim().replace(/^["']|["']$/g, ""));
    const rawPhone = phoneIdx >= 0 ? cols[phoneIdx] : cols[0];
    const rawName = nameIdx >= 0 ? cols[nameIdx] : cols[1];

    if (!rawPhone) continue;

    // Sanitize phone number
    const cleanPhone = rawPhone.replace(/\D/g, "");
    let formattedPhone = cleanPhone;
    if (cleanPhone.length === 10) {
      formattedPhone = `91${cleanPhone}`;
    }

    if (formattedPhone.length >= 10 && formattedPhone.length <= 15) {
      contacts.push({ phone: formattedPhone, name: rawName || "" });
    }
  }

  return contacts;
}

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const isDryRun = process.argv.includes("--dry-run");
  const contactsPath = "contacts.csv";

  console.log("==========================================");
  console.log(" SILVERSTONE OUTBOUND INVITATION BROADCAST");
  console.log("==========================================");

  if (!isDryRun) {
    await initDatabase();
  }

  const graphVersion = env.metaGraphApiVersion || "v26.0";

  // 1. Check template status
  console.log(`\n[1/4] Checking Meta Template: silverstone_invitation (ID: 1409540194136378) via ${graphVersion}...`);
  let templateStatus = "UNKNOWN";
  try {
    const res = await axios.get(
      `https://graph.facebook.com/${graphVersion}/1409540194136378`,
      { headers: { Authorization: `Bearer ${env.metaAccessToken}` } }
    );
    templateStatus = res.data.status;
    console.log(`Template Status on Meta: [${templateStatus}]`);
  } catch (error: any) {
    console.error("Failed to fetch template status:", error.response?.data || error.message);
  }

  if (templateStatus !== "APPROVED") {
    console.log(`\n⚠️  Template is currently '${templateStatus}'.`);
    console.log("Meta typically approves marketing templates in 5 to 30 minutes.");
    console.log("You can check status anytime using: npm run meta:check-template");
    if (!isDryRun) {
      console.log("\nStopping broadcast because template is not approved yet.");
      process.exit(0);
    }
  }

  // 2. Read contacts.csv
  console.log(`\n[2/4] Reading contacts from: ${contactsPath}...`);
  if (!existsSync(contactsPath)) {
    console.error(`Error: File '${contactsPath}' not found!`);
    console.log("Please create a 'contacts.csv' file in the project root with columns: phone,name");
    process.exit(1);
  }

  const csvContent = await readFile(contactsPath, "utf-8");
  const contacts = parseCsv(csvContent);
  console.log(`Found ${contacts.length} valid contact(s).`);

  if (contacts.length === 0) {
    console.error("No valid contacts found in contacts.csv.");
    process.exit(1);
  }

  const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
  const offsetArg = process.argv.find((arg) => arg.startsWith("--offset="));
  const minDelayArg = process.argv.find((arg) => arg.startsWith("--min-delay="));
  const maxDelayArg = process.argv.find((arg) => arg.startsWith("--max-delay="));
  const waitUntilArg = process.argv.find((arg) => arg.startsWith("--wait-until="));

  const limit = limitArg ? parseInt(limitArg.split("=")[1], 10) : 200;
  const offset = offsetArg ? parseInt(offsetArg.split("=")[1], 10) : 0;
  const minDelay = minDelayArg ? parseInt(minDelayArg.split("=")[1], 10) : 1500;
  const maxDelay = maxDelayArg ? parseInt(maxDelayArg.split("=")[1], 10) : 2500;

  const targetContacts = contacts.slice(offset, offset + limit);
  console.log(`Target batch: ${targetContacts.length} contacts (from #${offset + 1} to #${offset + targetContacts.length} of ${contacts.length} total).`);

  if (isDryRun) {
    console.log(`\n[DRY RUN MODE] Previewing batch of ${targetContacts.length} contacts (showing first 5):`);
    console.table(targetContacts.slice(0, 5));
    console.log(`\nTotal to be sent in this batch: ${targetContacts.length} messages.`);
    console.log(`Pacing delay configured: ${(minDelay / 1000).toFixed(1)}s - ${(maxDelay / 1000).toFixed(1)}s per message.`);
    if (waitUntilArg) {
      console.log(`Scheduled wait-until argument: ${waitUntilArg.split("=")[1]}`);
    }
    console.log(`To send for real, run: npm run broadcast -- --offset=${offset} --limit=${limit} --min-delay=${minDelay} --max-delay=${maxDelay}`);
    process.exit(0);
  }

  // Scheduled execution handler
  if (waitUntilArg) {
    const rawVal = waitUntilArg.split("=")[1].trim();
    let targetTime: number | null = null;
    if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(rawVal)) {
      const parts = rawVal.split(":").map(Number);
      const target = new Date();
      target.setHours(parts[0], parts[1], parts[2] || 0, 0);
      targetTime = target.getTime();
      // If target time is earlier than now, schedule for tomorrow
      if (targetTime < Date.now()) {
        targetTime += 24 * 60 * 60 * 1000;
      }
    } else {
      const parsed = new Date(rawVal).getTime();
      if (!isNaN(parsed)) {
        targetTime = parsed;
      }
    }

    if (targetTime && targetTime > Date.now()) {
      const waitMs = targetTime - Date.now();
      const targetDate = new Date(targetTime);
      console.log(`\n⏳ [SCHEDULED EXECUTION] Broadcast is scheduled for: ${targetDate.toLocaleTimeString()} (${targetDate.toLocaleString()})`);
      console.log(`Waiting ${(waitMs / 60000).toFixed(1)} minutes (~${Math.round(waitMs / 1000)} seconds)...`);
      console.log(`Process will stay active in the background and trigger automatically at 3:00 PM without requiring manual permission.\n`);

      while (Date.now() < targetTime) {
        const remainingMs = targetTime - Date.now();
        if (remainingMs <= 0) break;
        const sleepChunk = Math.min(remainingMs, 10 * 60 * 1000); // 10 minute heartbeat
        await sleep(sleepChunk);
        const remMin = Math.max(0, Math.round((targetTime - Date.now()) / 60000));
        if (remMin > 0) {
          console.log(`[HEARTBEAT] ${new Date().toLocaleTimeString()} - Waiting for schedule... ~${remMin} min remaining until scheduled broadcast.`);
        }
      }
      console.log(`\n⏰ [SCHEDULE TIME REACHED: ${new Date().toLocaleTimeString()}] Resuming broadcast now!`);
    }
  }

  // Meta Rolling 24-Hour Safeguard Check (TIER_2K Aware)
  if (existsSync("logs")) {
    const logFiles = (await readdir("logs")).filter((f) => f.startsWith("broadcast-") && f.endsWith(".json")).sort();
    if (logFiles.length > 0) {
      const now = Date.now();
      const rollingWindowMs = 24 * 60 * 60 * 1000;
      let sentInLast24h = 0;
      for (const f of logFiles) {
        const m = /broadcast-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.json/.exec(f);
        if (m) {
          const iso = m[1].replace(/-/g, (match, offset) => (offset > 10 ? ":" : "-")).replace(/:(\d{3}Z)$/, ".$1");
          const t = new Date(iso).getTime();
          if (now - t < rollingWindowMs) {
            try {
              const raw = await readFile(`logs/${f}`, "utf-8");
              const parsed = JSON.parse(raw);
              if (Array.isArray(parsed)) {
                sentInLast24h += parsed.filter((r) => r.status === "SENT").length;
              }
            } catch {}
          }
        }
      }

      let tierLimit = 10000; // Meta officially upgraded to TIER_10K (10,000 allowance / day)
      try {
        const repo = getAnalyticsRepository();
        const snapshot = await repo?.getLatestMetaSyncSnapshot();
        if (snapshot?.messagingLimit === "TIER_10K") {
          tierLimit = 10000;
        } else if (snapshot?.messagingLimit === "TIER_2K") {
          tierLimit = 2000;
        }
      } catch {}
      console.log(`\n📊 [META CAPACITY CHECK: ${tierLimit >= 10000 ? "TIER_10K (10,000 / day)" : "TIER_2K"}]`);
      console.log(`Total sent in rolling 24-hr window: ${sentInLast24h} / ${tierLimit}`);
      console.log(`Current batch size: ${targetContacts.length}`);

      if (sentInLast24h + targetContacts.length > tierLimit && !process.argv.includes("--force")) {
        const excess = (sentInLast24h + targetContacts.length) - tierLimit;
        console.error(`\n🚨 [SAFETY HALT] Current batch (${targetContacts.length}) exceeds rolling 24h limit by ${excess}.`);
        console.error(`Meta rolling 24-hour capacity available: ${Math.max(0, tierLimit - sentInLast24h)}`);
        process.exit(1);
      } else {
        console.log(`✅ Safe to proceed: ${tierLimit - sentInLast24h - targetContacts.length} recipient headroom remaining in 24h window.`);
      }
    }
  }

  // 3. Prepare Header Media
  console.log("\n[3/4] Uploading header banner image for template...");
  const bannerPath = "client-assets/organized/welcome/Welcome image.jpeg";
  const mediaIdArg = process.argv.find((arg) => arg.startsWith("--media-id="));
  let headerMediaId = mediaIdArg ? mediaIdArg.split("=")[1].trim() : "";
  if (!headerMediaId) {
    headerMediaId = await uploadMedia(bannerPath);
    console.log(`Header banner uploaded freshly to Meta. Media ID: ${headerMediaId}`);
  } else {
    console.log(`Using provided Meta Media ID: ${headerMediaId}`);
  }

  // Load inactive numbers blacklist if exists
  const inactivePath = "inactive-numbers.txt";
  let inactiveSet = new Set<string>();
  if (existsSync(inactivePath)) {
    const inactiveRaw = await readFile(inactivePath, "utf-8");
    inactiveSet = new Set(inactiveRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  }

  // Ensure output dirs exist early for incremental persistence
  if (!existsSync("logs")) {
    await mkdir("logs", { recursive: true });
  }
  if (!existsSync("data/broadcasts")) {
    await mkdir("data/broadcasts", { recursive: true });
  }

  const istDateStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const dailyDataFile = `data/broadcasts/broadcast-${istDateStr}.json`;
  const dailyLogFile = `logs/broadcast-${istDateStr}.json`;

  // Build deduplication set from DB + today's existing daily log (unless --allow-resends)
  const allowResends = process.argv.includes("--allow-resends");
  const alreadySentSet = new Set<string>();
  const existingDailyResults: Array<{ phone: string; name?: string; status: "SENT" | "FAILED"; messageId?: string; error?: string }> = [];

  if (existsSync(dailyDataFile)) {
    try {
      const existingRaw = await readFile(dailyDataFile, "utf-8");
      const parsed = JSON.parse(existingRaw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          existingDailyResults.push(item);
          if (!allowResends && item.phone && item.status === "SENT") {
            alreadySentSet.add(String(item.phone).replace(/\D/g, ""));
          }
        }
      }
    } catch {}
  }

  if (!allowResends) {
    try {
      const repo = getAnalyticsRepository();
      const pool = (repo as any)?.pool;
      if (pool) {
        const dbRes = await pool.query(
          `SELECT DISTINCT REGEXP_REPLACE(wa_id, '\\D', '', 'g') as p FROM contacts`
        );
        for (const row of dbRes.rows) {
          if (row.p) alreadySentSet.add(row.p);
        }
      }
    } catch {}
  }

  // 4. Dispatch Broadcast
  console.log(`\n[4/4] Starting broadcast to ${targetContacts.length} recipients (${alreadySentSet.size} known in CRM/today dedupe set)...`);
  console.log(`Applying Meta anti-ban pacing: ${(minDelay / 1000).toFixed(1)}s - ${(maxDelay / 1000).toFixed(1)}s randomized interval per message.\n`);
  const results: Array<{ phone: string; name?: string; status: "SENT" | "FAILED"; messageId?: string; error?: string }> = [];

  const persistDailyProgress = async () => {
    if (istDateStr < "2026-11-01") return;
    const phoneMap = new Map<string, any>();
    for (const item of existingDailyResults) {
      if (item.phone) phoneMap.set(item.phone, item);
    }
    for (const item of results) {
      if (item.phone) phoneMap.set(item.phone, item);
    }
    const merged = Array.from(phoneMap.values());
    const dailySerialized = JSON.stringify(merged, null, 2);
    await writeFile(dailyDataFile, dailySerialized);
    await writeFile(dailyLogFile, dailySerialized);
  };

  for (let i = 0; i < targetContacts.length; i++) {
    const contact = targetContacts[i];
    const progress = `[${i + 1}/${targetContacts.length}] ${contact.phone} (${contact.name || "No name"})`;

    if (inactiveSet.has(contact.phone)) {
      console.log(`${progress} -> SKIPPED (Inactive / Not on WhatsApp)`);
      results.push({ phone: contact.phone, name: contact.name, status: "FAILED", error: "Previously identified as inactive" });
      continue;
    }

    if (!allowResends && alreadySentSet.has(contact.phone)) {
      console.log(`${progress} -> SKIPPED (Already sent in CRM/today log)`);
      continue;
    }

    try {
      const response = await axios.post(
        `https://graph.facebook.com/${graphVersion}/${env.whatsappPhoneNumberId}/messages`,
        {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: contact.phone,
          type: "template",
          template: {
            name: "silverstone_invitation",
            language: { code: "en" },
            components: [
              {
                type: "header",
                parameters: [
                  {
                    type: "image",
                    image: { id: headerMediaId }
                  }
                ]
              }
            ]
          }
        },
        {
          headers: {
            Authorization: `Bearer ${env.metaAccessToken}`,
            "Content-Type": "application/json"
          },
          timeout: 15000
        }
      );

      const msgId = response.data.messages?.[0]?.id;
      console.log(`${progress} -> SUCCESS (ID: ${msgId})`);
      results.push({ phone: contact.phone, name: contact.name, status: "SENT", messageId: msgId });
      alreadySentSet.add(contact.phone);

      if (msgId) {
        try {
          const trackRes = await analyticsService.trackOutboundMessage({
            to: contact.phone,
            profileName: contact.name,
            waMessageId: msgId,
            messageType: "template",
            templateName: "silverstone_invitation",
            bodyText: `Invitation to ${contact.name || "Customer"}`
          });

          // Starting 01 Nov 2026 onwards: associate with unified single date batch immediately
          const istToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
          if (istToday >= "2026-11-01") {
            const dateParts = istToday.split("-");
            const day = dateParts[2];
            const monthNames = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
            const month = monthNames[parseInt(dateParts[1], 10) - 1];
            const formattedDay = `${day} ${month} ${dateParts[0]}`;
            
            const repo = getAnalyticsRepository();
            if (repo) {
              await (repo as any).pool?.query(
                `UPDATE contacts
                 SET campaign_day = $1,
                     source_detail = COALESCE(source_detail, $2),
                     name = COALESCE(NULLIF($3, ''), name),
                     lead_source = COALESCE(lead_source, 'broadcast_invitation'),
                     last_outbound_at = NOW(),
                     latest_message_preview = COALESCE(latest_message_preview, $4),
                     latest_status = 'sent'
                 WHERE id = $5`,
                [formattedDay, `broadcast-${istToday}.json`, contact.name || null, "Template: silverstone_invitation", trackRes.contact_id]
              );
            }
          }
        } catch (trackErr: any) {
          console.warn("[CRM-TRACK] Note recording outbound message:", trackErr.message);
        }
      }
    } catch (err: any) {
      const errMsg = err.response?.data?.error?.message || err.message;
      const errCode = Number(err.response?.data?.error?.code || 0);
      console.error(`${progress} -> FAILED [${errCode || "ERR"}]: ${errMsg}`);
      results.push({ phone: contact.phone, name: contact.name, status: "FAILED", error: errMsg });

      const permanentRecipientErrors = new Set([131026, 131030, 131051, 131021]);
      if (permanentRecipientErrors.has(errCode)) {
        try {
          await appendFile(inactivePath, `${contact.phone}\n`);
          inactiveSet.add(contact.phone);
        } catch { }
      }

      // Circuit breaker: halt immediately if rate limit, tier limit, auth, or account block is hit
      if ([131056, 131048, 130429, 131042, 131031, 190, 4].includes(errCode)) {
        console.error(`\n🚨 [SAFETY HALT] Meta limit/restriction error (${errCode}) reached: ${errMsg}`);
        console.error("Stopping broadcast immediately and saving progress to protect phone number health.");
        await persistDailyProgress().catch(() => {});
        break;
      }
    }

    if ((i + 1) % 25 === 0) {
      await persistDailyProgress().catch(() => {});
    }

    // Pacing delay
    if (i < targetContacts.length - 1) {
      const delayDiff = Math.max(0, maxDelay - minDelay);
      const delay = minDelay + (delayDiff > 0 ? Math.floor(Math.random() * delayDiff) : 0);
      console.log(`[PACING] Waiting ${(delay / 1000).toFixed(1)}s before next recipient...`);
      await sleep(delay);
    }
  }

  // Save results log
  const timestampStr = new Date().toISOString().replace(/[:.]/g, "-");
  const logFile = `logs/broadcast-${timestampStr}.json`;
  const dataFile = `data/broadcasts/broadcast-${timestampStr}.json`;
  const serialized = JSON.stringify(results, null, 2);
  await writeFile(logFile, serialized);
  await writeFile(dataFile, serialized);
  console.log(`\nBroadcast complete! Detailed log saved to: ${logFile} and ${dataFile}`);

  // Starting 01 Nov 2026 onwards: maintain unified 1-batch-per-date file
  await persistDailyProgress();
  if (istDateStr >= "2026-11-01") {
    console.log(`[DAILY-BATCH] Unified single date batch for ${istDateStr} updated: ${dailyDataFile}`);
  }

  const sentCount = results.filter((r) => r.status === "SENT").length;
  const failCount = results.filter((r) => r.status === "FAILED").length;
  console.log(`Summary: ${sentCount} sent successfully, ${failCount} failed.`);

  // Direct CRM repository sync (skippable when real-time DB tracking already persisted records)
  if (!process.argv.includes("--skip-log-sync")) {
    try {
      const repo = getAnalyticsRepository();
      if (repo) {
        await syncBroadcastLogsToRepository(repo);
        console.log("[CRM] Synced new broadcast batch directly into database repository.");
      }
    } catch (err: any) {
      console.warn("[CRM] Direct sync note:", err.message);
    }

    // Auto-notify local dev CRM if running
    try {
      await axios.post("http://localhost:3000/api/sync/broadcasts", {}, { timeout: 3000 });
      console.log("[CRM] Automatically synced new broadcast batch with local CRM database.");
    } catch { }
  } else {
    console.log("[CRM] Skipped redundant full log resync (real-time PostgreSQL writes already applied).");
  }

  process.exit(0);
}

main();
