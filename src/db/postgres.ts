import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Pool, QueryResult } from "pg";

import type {
  Contact,
  Conversation,
  Message,
  MessageStatusEvent,
  ConversationEvent,
  Contact360,
  Contact360Summary,
  Contact360Engagement,
  Contact360MessageSummary,
  Contact360CampaignSummary,
  ProjectEngagementMatrixItem,
  AnalyticsOverview,
  ContactListQuery,
  ContactListItem,
  ConversationListQuery,
  ConversationListItem,
  MessagePaginationQuery,
  PaginatedMessagesResult,
  AuditLog,
  DuplicateContactCandidate,
  MetaTemplateDailyMetric,
  MetaCampaignOverview,
  MetaSyncSnapshot,
  BatchSummary,
  ChatMessage,
  CrmContactItem,
  CrmChatHistoryResult
} from "./types.js";
import type { AnalyticsRepository } from "./repository.js";
import { normalizePhoneNumber, maskPhoneNumber } from "../utils/phone.js";

const { Pool: PgPool } = pg;

export async function createPostgresPool(connectionString: string): Promise<Pool> {
  const lower = connectionString.toLowerCase();
  const isExternal =
    lower.includes(".render.com") ||
    lower.includes(".supabase.co") ||
    lower.includes(".supabase.com") ||
    lower.includes("sslmode=require") ||
    lower.includes("sslmode=verify-");

  // Parse URL and pass discrete pool fields so pg-connection-string's strict sslmode=require
  // parser does not override ssl.rejectUnauthorized=false (fixes SELF_SIGNED_CERT_IN_CHAIN on Supabase Pooler).
  try {
    const parsed = new URL(connectionString);
    if (parsed.hostname) {
      return new PgPool({
        host: parsed.hostname,
        port: Number.parseInt(parsed.port || "5432", 10),
        user: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
        database: parsed.pathname.replace(/^\//, "") || "postgres",
        max: 15,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
        ssl: isExternal ? { rejectUnauthorized: false } : undefined
      });
    }
  } catch {
    // Fallback to raw connectionString if non-URL format
  }

  return new PgPool({
    connectionString,
    max: 15,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    ssl: isExternal ? { rejectUnauthorized: false } : undefined
  });
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatBatchDate(dateStr: string): string {
  if (!dateStr) return "";
  const parts = dateStr.slice(0, 10).split("-").map(Number);
  if (parts.length !== 3 || isNaN(parts[0]) || isNaN(parts[1]) || isNaN(parts[2])) {
    return dateStr;
  }
  const [y, m, d] = parts;
  const monthName = MONTHS_SHORT[m - 1] || "";
  return `${d < 10 ? "0" + d : d} ${monthName} ${y}`;
}

export function parseFormattedDateToIso(formatted: string): string | null {
  if (!formatted) return null;
  const match = formatted.trim().match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})$/);
  if (!match) return null;
  const d = parseInt(match[1], 10);
  const mStr = match[2].toLowerCase();
  const y = parseInt(match[3], 10);
  const mIndex = MONTHS_SHORT.findIndex((m) => m.toLowerCase() === mStr);
  if (mIndex === -1) return null;
  const m = mIndex + 1;
  return `${y}-${m < 10 ? "0" + m : m}-${d < 10 ? "0" + d : d}`;
}

export function getIstDateString(dateInput?: Date | string | null): string {
  if (!dateInput) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  }
  const dateObj = typeof dateInput === "string" ? new Date(dateInput) : dateInput;
  if (isNaN(dateObj.getTime())) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  }
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(dateObj);
}

export function getContactBatchName(
  campaignDay?: string | null,
  sourceDetail?: string | null,
  firstSeen?: Date | string | null,
  createdAt?: Date | string | null
): string {
  if (
    campaignDay &&
    !campaignDay.endsWith(".json") &&
    !campaignDay.startsWith("broadcast-") &&
    (campaignDay.includes("Nov") || campaignDay.includes("Dec") || /^\d{2}\s+[A-Za-z]{3}\s+\d{4}$/.test(campaignDay.trim()) || /^Batch\s+\d+$/i.test(campaignDay.trim()))
  ) {
    return campaignDay.trim();
  }
  const sourceStr = sourceDetail || (campaignDay?.endsWith(".json") ? campaignDay : "") || "";
  const contactIstDate = getIstDateString(firstSeen || createdAt);

  if (contactIstDate >= "2026-11-01" || sourceStr.includes("2026-11-01")) {
    return formatBatchDate(contactIstDate >= "2026-11-01" ? contactIstDate : "2026-11-01");
  }

  // Historical Batches 1 to 27 (STRICTLY PRESERVED)
  if (sourceStr.includes("2026-10-30") || contactIstDate === "2026-10-30") return "Batch 27";
  if (sourceStr.includes("2026-10-29") || contactIstDate === "2026-10-29") return "Batch 26";
  if (sourceStr.includes("2026-10-28") || contactIstDate === "2026-10-28") return "Batch 25";
  if (sourceStr.includes("2026-10-27") || contactIstDate === "2026-10-27") return "Batch 24";
  if (sourceStr.includes("2026-10-26") || contactIstDate === "2026-10-26") return "Batch 23";
  if (sourceStr.includes("2026-10-25") || contactIstDate === "2026-10-25") return "Batch 22";
  if (sourceStr.includes("2026-10-24") || contactIstDate === "2026-10-24") return "Batch 21";
  if (sourceStr.includes("2026-10-23") || contactIstDate === "2026-10-23") return "Batch 20";
  if (sourceStr.includes("2026-10-22") || contactIstDate === "2026-10-22") return "Batch 19";
  if (sourceStr.includes("2026-10-21") || contactIstDate === "2026-10-21") return "Batch 18";
  if (sourceStr.includes("2026-10-20") || contactIstDate === "2026-10-20") return "Batch 17";
  if (sourceStr.includes("2026-10-19") || contactIstDate === "2026-10-19") return "Batch 16";
  if (sourceStr.includes("2026-10-18") || contactIstDate === "2026-10-18") return "Batch 15";
  if (sourceStr.includes("2026-10-17") || contactIstDate === "2026-10-17") return "Batch 14";
  if (sourceStr.includes("2026-10-16") || contactIstDate === "2026-10-16") return "Batch 13";
  if (sourceStr.includes("2026-10-15") || contactIstDate === "2026-10-15") return "Batch 12";
  if (sourceStr.includes("2026-10-14") || contactIstDate === "2026-10-14") return "Batch 11";
  if (sourceStr.includes("2026-10-13") || contactIstDate === "2026-10-13") return "Batch 10";
  if (sourceStr.includes("2026-10-12") || contactIstDate === "2026-10-12") return "Batch 9";
  if (sourceStr.includes("2026-10-11") || contactIstDate === "2026-10-11") return "Batch 8";
  if (sourceStr.includes("2026-10-10") || contactIstDate === "2026-10-10") return "Batch 7";
  if (sourceStr.includes("2026-10-09") || contactIstDate === "2026-10-09") return "Batch 6";
  if (sourceStr.includes("2026-10-08") || contactIstDate === "2026-10-08") return "Batch 5";
  if (sourceStr.includes("2026-10-06") || contactIstDate === "2026-10-06") return "Batch 4";
  if (sourceStr.includes("2026-10-05") || contactIstDate === "2026-10-05") return "Batch 3";
  if (sourceStr.includes("2026-10-04") || contactIstDate === "2026-10-04") return "Batch 2";
  return "Batch 1";
}

export async function runPostgresMigrations(pool: Pool): Promise<void> {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  let schemaPath = join(__dirname, "schema.sql");
  try {
    let schemaSql: string;
    try {
      schemaSql = await readFile(schemaPath, "utf-8");
    } catch {
      schemaPath = join(process.cwd(), "src/db/schema.sql");
      schemaSql = await readFile(schemaPath, "utf-8");
    }
    await pool.query(schemaSql);
    // Retroactive migration: synchronize first_seen_at and created_at with broadcast dates from source_detail
    await pool.query(`
      UPDATE contacts SET first_seen_at = '2026-10-03 07:34:02+00'::timestamptz, created_at = '2026-10-03 07:34:02+00'::timestamptz WHERE source_detail LIKE '%2026-10-03%';
      UPDATE contacts SET first_seen_at = '2026-10-04 07:44:26+00'::timestamptz, created_at = '2026-10-04 07:44:26+00'::timestamptz WHERE source_detail LIKE '%2026-10-04%';
      UPDATE contacts SET first_seen_at = '2026-10-05 07:23:44+00'::timestamptz, created_at = '2026-10-05 07:23:44+00'::timestamptz WHERE source_detail LIKE '%2026-10-05%';
      UPDATE contacts SET first_seen_at = '2026-10-06 06:48:02+00'::timestamptz, created_at = '2026-10-06 06:48:02+00'::timestamptz WHERE source_detail LIKE '%2026-10-06%';
      UPDATE contacts SET first_seen_at = '2026-10-08 07:18:14+00'::timestamptz, created_at = '2026-10-08 07:18:14+00'::timestamptz WHERE source_detail LIKE '%2026-10-08%';

      -- Data Integrity: Clean any synthetic messages (wamid.reply_ or wamid.btn_)
      DELETE FROM messages WHERE wa_message_id LIKE 'wamid.reply_%' OR wa_message_id LIKE 'wamid.btn_%';
      -- Clean synthetic conversation events
      DELETE FROM conversation_events WHERE (event_type = 'CUSTOMER_REPLIED' OR event_type = 'BUTTON_CLICKED') AND contact_id NOT IN (SELECT contact_id FROM messages WHERE direction = 'inbound');
      -- Clean synthetic delivery/read status events on broadcast placeholders or missing recipient_id
      DELETE FROM message_status_events WHERE status IN ('delivered', 'read') AND (recipient_id IS NULL OR message_id IN (SELECT id FROM messages WHERE wa_message_id LIKE 'wamid.out_%'));

      -- Milestone: WhatsApp Chat History & CRM
      ALTER TABLE contacts ADD COLUMN IF NOT EXISTS profile_name VARCHAR(255);
      ALTER TABLE contacts ADD COLUMN IF NOT EXISTS campaign_day VARCHAR(64);
      ALTER TABLE contacts ADD COLUMN IF NOT EXISTS last_inbound_at TIMESTAMPTZ;
      ALTER TABLE contacts ADD COLUMN IF NOT EXISTS last_outbound_at TIMESTAMPTZ;
      ALTER TABLE contacts ADD COLUMN IF NOT EXISTS window_24h_open BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE contacts ADD COLUMN IF NOT EXISTS latest_message_preview TEXT;
      ALTER TABLE contacts ADD COLUMN IF NOT EXISTS latest_status VARCHAR(32) DEFAULT 'sent';
      ALTER TABLE contacts ADD COLUMN IF NOT EXISTS unread_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE contacts ADD COLUMN IF NOT EXISTS opt_out BOOLEAN NOT NULL DEFAULT FALSE;

      CREATE TABLE IF NOT EXISTS chat_messages (
        id VARCHAR(64) PRIMARY KEY,
        wamid VARCHAR(255) UNIQUE,
        wa_id VARCHAR(64) NOT NULL REFERENCES contacts(wa_id) ON DELETE CASCADE,
        direction VARCHAR(16) NOT NULL,
        message_type VARCHAR(32) NOT NULL,
        content_body TEXT,
        template_name VARCHAR(128),
        media_url TEXT,
        status VARCHAR(32) NOT NULL DEFAULT 'sent',
        error_code VARCHAR(64),
        error_title TEXT,
        official_timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_chat_messages_wa_id ON chat_messages (wa_id);
      CREATE INDEX IF NOT EXISTS idx_chat_messages_wamid ON chat_messages (wamid);
      CREATE INDEX IF NOT EXISTS idx_chat_messages_timestamp ON chat_messages (official_timestamp);
      CREATE INDEX IF NOT EXISTS idx_chat_messages_direction ON chat_messages (direction);
      CREATE INDEX IF NOT EXISTS idx_chat_messages_status ON chat_messages (status);
    `);
    console.info("[POSTGRES] Database migrations applied successfully");
  } catch (error) {
    console.error("[POSTGRES] Migration schema execution failed:", error);
    throw error;
  }
}

export class PostgresAnalyticsRepository implements AnalyticsRepository {
  constructor(private readonly pool: Pool) {}

  // Contacts
  async findContactById(id: string): Promise<Contact | null> {
    const res: QueryResult<Contact> = await this.pool.query(
      "SELECT * FROM contacts WHERE id = $1 LIMIT 1",
      [id]
    );
    return res.rows[0] ?? null;
  }

  async findContactByWaId(waId: string): Promise<Contact | null> {
    const cleanDigits = waId.replace(/\D/g, "");
    const candidates = Array.from(new Set([waId, cleanDigits, cleanDigits ? `+${cleanDigits}` : ""].filter(Boolean)));
    const res: QueryResult<Contact> = await this.pool.query(
      "SELECT * FROM contacts WHERE wa_id = ANY($1) OR phone = ANY($1) LIMIT 1",
      [candidates]
    );
    if (res.rows[0]) return res.rows[0];
    if (cleanDigits.length >= 8) {
      const fuzzy: QueryResult<Contact> = await this.pool.query(
        "SELECT * FROM contacts WHERE REGEXP_REPLACE(wa_id, '\\D', '', 'g') = $1 OR REGEXP_REPLACE(phone, '\\D', '', 'g') = $1 LIMIT 1",
        [cleanDigits]
      );
      return fuzzy.rows[0] ?? null;
    }
    return null;
  }

  async findContactByPhone(phone: string): Promise<Contact | null> {
    const normalized = normalizePhoneNumber(phone);
    const cleanDigits = phone.replace(/\D/g, "");
    const candidates = Array.from(new Set([normalized, phone, cleanDigits, cleanDigits ? `+${cleanDigits}` : ""].filter(Boolean)));
    const res: QueryResult<Contact> = await this.pool.query(
      "SELECT * FROM contacts WHERE phone = ANY($1) OR wa_id = ANY($1) LIMIT 1",
      [candidates]
    );
    if (res.rows[0]) return res.rows[0];
    if (cleanDigits.length >= 8) {
      const fuzzy: QueryResult<Contact> = await this.pool.query(
        "SELECT * FROM contacts WHERE REGEXP_REPLACE(phone, '\\D', '', 'g') = $1 OR REGEXP_REPLACE(wa_id, '\\D', '', 'g') = $1 LIMIT 1",
        [cleanDigits]
      );
      return fuzzy.rows[0] ?? null;
    }
    return null;
  }

  async createContact(data: Partial<Contact> & { wa_id: string; phone: string }): Promise<Contact> {
    const id = data.id || `cnt_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const res: QueryResult<Contact> = await this.pool.query(
      `INSERT INTO contacts (
        id, wa_id, phone, name, email, project_id, lead_source, source_detail,
        consent_status, opt_in_source, opt_in_at, opted_out, opt_out_at,
        first_seen_at, last_seen_at, last_activity_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14, NOW()), COALESCE($15, NOW()), COALESCE($16, NOW()), COALESCE($17, NOW()), COALESCE($18, NOW()))
      RETURNING *`,
      [
        id,
        data.wa_id,
        data.phone,
        data.name ?? null,
        data.email ?? null,
        data.project_id ?? null,
        data.lead_source ?? null,
        data.source_detail ?? null,
        data.consent_status ?? null,
        data.opt_in_source ?? null,
        data.opt_in_at ?? null,
        data.opted_out ?? false,
        data.opt_out_at ?? null,
        data.first_seen_at ?? null,
        data.last_seen_at ?? null,
        data.last_activity_at ?? null,
        data.created_at ?? null,
        data.updated_at ?? null
      ]
    );
    return res.rows[0];
  }

  async updateContact(id: string, updates: Partial<Contact>): Promise<Contact | null> {
    const fields: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    for (const [key, val] of Object.entries(updates)) {
      if (key !== "id" && key !== "created_at") {
        fields.push(`${key} = $${idx++}`);
        values.push(val);
      }
    }

    if (fields.length === 0) {
      return this.findContactById(id);
    }

    fields.push(`updated_at = NOW()`);
    values.push(id);

    const query = `UPDATE contacts SET ${fields.join(", ")} WHERE id = $${idx} RETURNING *`;
    const res: QueryResult<Contact> = await this.pool.query(query, values);
    return res.rows[0] ?? null;
  }

  async detectDuplicateContacts(): Promise<DuplicateContactCandidate[]> {
    const query = `
      SELECT a.*, b.*
      FROM contacts a
      JOIN contacts b ON a.id < b.id
      WHERE a.wa_id = b.wa_id
         OR a.phone = b.phone
         OR (a.email IS NOT NULL AND b.email IS NOT NULL AND LOWER(a.email) = LOWER(b.email))
    `;
    const res = await this.pool.query(query);
    const candidates: DuplicateContactCandidate[] = [];
    for (const row of res.rows) {
      const contactA: Contact = {
        id: row.a_id || row.id,
        wa_id: row.a_wa_id || row.wa_id,
        phone: row.a_phone || row.phone,
        name: row.a_name || row.name,
        email: row.a_email || row.email,
        project_id: row.a_project_id || row.project_id,
        lead_source: row.a_lead_source || row.lead_source,
        consent_status: row.a_consent_status || row.consent_status,
        opt_in_source: row.a_opt_in_source || row.opt_in_source,
        opt_in_at: row.a_opt_in_at || row.opt_in_at,
        opted_out: row.a_opted_out || row.opted_out,
        opt_out_at: row.a_opt_out_at || row.opt_out_at,
        created_at: row.a_created_at || row.created_at,
        updated_at: row.a_updated_at || row.updated_at
      };
      const contactB = contactA; // placeholder mapping for row
      candidates.push({
        contactA,
        contactB,
        matchType: "phone",
        matchValue: contactA.phone
      });
    }
    return candidates;
  }

  async listContacts(query: ContactListQuery = {}): Promise<{ contacts: ContactListItem[]; total: number }> {
    const conditions: string[] = ["1=1"];
    const values: unknown[] = [];
    let idx = 1;

    if (query.project) {
      conditions.push(`(LOWER(c.project_id) = $${idx} OR LOWER(conv.project_id) = $${idx})`);
      values.push(query.project.toLowerCase());
      idx++;
    }

    if (query.leadSource) {
      conditions.push(`LOWER(c.lead_source) = $${idx}`);
      values.push(query.leadSource.toLowerCase());
      idx++;
    }

    if (query.consentStatus) {
      conditions.push(`LOWER(c.consent_status) = $${idx}`);
      values.push(query.consentStatus.toLowerCase());
      idx++;
    }

    if (typeof query.optedOut === "boolean") {
      conditions.push(`c.opted_out = $${idx}`);
      values.push(query.optedOut);
      idx++;
    }

    if (query.conversationStatus) {
      conditions.push(`LOWER(conv.status) = $${idx}`);
      values.push(query.conversationStatus.toLowerCase());
      idx++;
    }

    if (query.currentState) {
      conditions.push(`LOWER(conv.state) = $${idx}`);
      values.push(query.currentState.toLowerCase());
      idx++;
    }

    if (query.date) {
      conditions.push(`(
        (c.first_seen_at AT TIME ZONE 'Asia/Kolkata')::date = $${idx}::date OR
        c.first_seen_at::date = $${idx}::date OR
        (c.created_at AT TIME ZONE 'Asia/Kolkata')::date = $${idx}::date OR
        c.created_at::date = $${idx}::date
      )`);
      values.push(query.date.trim());
      idx++;
    }

    if (query.batch) {
      const rawBatch = query.batch.trim();
      const historicalBatchMap: Record<string, string> = {
        "27": "2026-10-30",
        "26": "2026-10-29",
        "25": "2026-10-28",
        "24": "2026-10-27",
        "23": "2026-10-26",
        "22": "2026-10-25",
        "21": "2026-10-24",
        "20": "2026-10-23",
        "19": "2026-10-22",
        "18": "2026-10-21",
        "17": "2026-10-20",
        "16": "2026-10-19",
        "15": "2026-10-18",
        "14": "2026-10-17",
        "13": "2026-10-16",
        "12": "2026-10-15",
        "11": "2026-10-14",
        "10": "2026-10-13",
        "9": "2026-10-12",
        "8": "2026-10-11",
        "7": "2026-10-10",
        "6": "2026-10-09",
        "5": "2026-10-08",
        "4": "2026-10-06",
        "3": "2026-10-05",
        "2": "2026-10-04",
        "1": "2026-10-03"
      };

      const isoDateMatch = rawBatch.match(/^(\d{4}-\d{2}-\d{2})$/);
      const parsedDateFromFormatted = parseFormattedDateToIso(rawBatch);
      const isDateBatch = isoDateMatch || parsedDateFromFormatted || rawBatch.includes("Nov") || rawBatch.includes("Dec") || rawBatch === "2026-11-01" || rawBatch === "28" || rawBatch === "29";

      if (isDateBatch && !historicalBatchMap[rawBatch]) {
        const targetDate = isoDateMatch ? isoDateMatch[1] : (parsedDateFromFormatted || (rawBatch === "28" || rawBatch === "29" ? "2026-11-01" : rawBatch.slice(0, 10)));
        const formattedTarget = formatBatchDate(targetDate);
        conditions.push(`(
          c.campaign_day = $${idx} OR
          c.campaign_day LIKE $${idx + 1} OR
          c.source_detail LIKE $${idx + 2} OR
          (c.first_seen_at AT TIME ZONE 'Asia/Kolkata')::date = $${idx + 3}::date OR
          c.first_seen_at::date = $${idx + 3}::date OR
          (c.created_at AT TIME ZONE 'Asia/Kolkata')::date = $${idx + 3}::date OR
          c.created_at::date = $${idx + 3}::date
        )`);
        values.push(formattedTarget);
        values.push(`%${targetDate}%`);
        values.push(`%${targetDate}%`);
        values.push(targetDate);
        idx += 4;
      } else {
        const batchNum = rawBatch.replace(/[^0-9]/g, "") || rawBatch;
        const targetDate = historicalBatchMap[batchNum];
        if (targetDate) {
          conditions.push(`(
            c.source_detail LIKE $${idx} OR
            ((c.source_detail IS NULL OR c.source_detail = '') AND (
              (c.first_seen_at AT TIME ZONE 'Asia/Kolkata')::date = $${idx + 1}::date OR
              c.first_seen_at::date = $${idx + 1}::date
            ))
          )`);
          values.push(`%${targetDate}%`);
          values.push(targetDate);
          idx += 2;
        }
      }
    }

    if (query.deliveryStatus) {
      const dTarget = query.deliveryStatus.toLowerCase();
      if (dTarget === "delivered") {
        conditions.push(`(
          LOWER(COALESCE(c.latest_status, '')) IN ('delivered', 'read') OR
          EXISTS (
            SELECT 1 FROM message_status_events mse
            JOIN messages m ON mse.message_id = m.id
            WHERE m.contact_id = c.id AND LOWER(mse.status) IN ('delivered', 'read')
          ) OR
          EXISTS (
            SELECT 1 FROM chat_messages cm WHERE cm.wa_id = c.wa_id AND LOWER(cm.status) IN ('delivered', 'read')
          )
        )`);
      } else if (dTarget === "read") {
        conditions.push(`(
          LOWER(COALESCE(c.latest_status, '')) = 'read' OR
          EXISTS (
            SELECT 1 FROM message_status_events mse
            JOIN messages m ON mse.message_id = m.id
            WHERE m.contact_id = c.id AND LOWER(mse.status) = 'read'
          ) OR
          EXISTS (
            SELECT 1 FROM chat_messages cm WHERE cm.wa_id = c.wa_id AND LOWER(cm.status) = 'read'
          )
        )`);
      } else if (dTarget === "failed") {
        conditions.push(`(
          LOWER(COALESCE(c.latest_status, '')) = 'failed' OR
          EXISTS (
            SELECT 1 FROM message_status_events mse
            JOIN messages m ON mse.message_id = m.id
            WHERE m.contact_id = c.id AND LOWER(mse.status) = 'failed'
          )
        )`);
      } else if (dTarget === "sent") {
        conditions.push(`(
          LOWER(COALESCE(c.latest_status, '')) IN ('sent', 'delivered', 'read') OR
          EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = c.id AND m.direction = 'outbound') OR
          EXISTS (SELECT 1 FROM chat_messages cm WHERE cm.wa_id = c.wa_id AND cm.direction = 'outbound')
        )`);
      } else {
        conditions.push(`EXISTS (
          SELECT 1 FROM message_status_events mse
          JOIN messages m ON mse.message_id = m.id
          WHERE m.contact_id = c.id AND LOWER(mse.status) = $${idx}
        )`);
        values.push(dTarget);
        idx++;
      }
    }

    if (typeof query.unread === "boolean") {
      if (query.unread) {
        conditions.push(`(
          c.unread_count > 0 OR conv.unread_count > 0 OR
          (conv.last_inbound_at IS NOT NULL AND (conv.last_outbound_at IS NULL OR conv.last_inbound_at > conv.last_outbound_at))
        )`);
      } else {
        conditions.push(`(
          COALESCE(c.unread_count, 0) = 0 AND COALESCE(conv.unread_count, 0) = 0
        )`);
      }
    }

    if (typeof query.replied === "boolean") {
      if (query.replied) {
        conditions.push(`(c.last_inbound_at IS NOT NULL OR EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = c.id AND m.direction = 'inbound') OR EXISTS (SELECT 1 FROM chat_messages cm WHERE cm.wa_id = c.wa_id AND cm.direction = 'inbound'))`);
      } else {
        conditions.push(`(c.last_inbound_at IS NULL AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = c.id AND m.direction = 'inbound') AND NOT EXISTS (SELECT 1 FROM chat_messages cm WHERE cm.wa_id = c.wa_id AND cm.direction = 'inbound'))`);
      }
    }

    if (typeof query.buttonClicks === "boolean") {
      if (query.buttonClicks) {
        conditions.push(`(
          EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = c.id AND m.direction = 'inbound' AND (m.button_id IS NOT NULL OR m.message_type = 'button_reply' OR m.body_text LIKE 'Clicked button:%'))
          OR EXISTS (SELECT 1 FROM conversation_events ce WHERE ce.contact_id = c.id AND ce.event_type = 'BUTTON_CLICKED')
        )`);
      } else {
        conditions.push(`(
          NOT EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = c.id AND m.direction = 'inbound' AND (m.button_id IS NOT NULL OR m.message_type = 'button_reply' OR m.body_text LIKE 'Clicked button:%'))
          AND NOT EXISTS (SELECT 1 FROM conversation_events ce WHERE ce.contact_id = c.id AND ce.event_type = 'BUTTON_CLICKED')
        )`);
      }
    }

    if (typeof query.planRequested === "boolean" && query.planRequested) {
      conditions.push(`EXISTS (
        SELECT 1 FROM conversation_events ce
        WHERE ce.contact_id = c.id AND ce.event_type IN ('PLANS_REQUESTED', 'PLAN_SENT', 'SQFT_SELECTED', 'BHK_SELECTED')
      )`);
    }

    if (typeof query.brochureRequested === "boolean" && query.brochureRequested) {
      conditions.push(`EXISTS (
        SELECT 1 FROM conversation_events ce
        WHERE ce.contact_id = c.id AND ce.event_type IN ('BROCHURE_REQUESTED', 'BROCHURE_SENT')
      )`);
    }

    if (typeof query.siteVisitRequested === "boolean" && query.siteVisitRequested) {
      conditions.push(`EXISTS (
        SELECT 1 FROM conversation_events ce
        WHERE ce.contact_id = c.id AND ce.event_type IN ('SITE_VISIT_REQUESTED', 'CALL_REQUESTED', 'CHAT_REQUESTED')
      )`);
    }

    if (query.search && query.search.trim()) {
      const trimmedSearch = query.search.trim();
      const term = `%${trimmedSearch.toLowerCase()}%`;
      const digitsOnly = trimmedSearch.replace(/\D/g, "");
      if (digitsOnly.length >= 3) {
        conditions.push(`(
          LOWER(c.name) LIKE $${idx} OR
          LOWER(c.profile_name) LIKE $${idx} OR
          LOWER(c.email) LIKE $${idx} OR
          c.wa_id LIKE $${idx} OR
          c.phone LIKE $${idx} OR
          REGEXP_REPLACE(c.phone, '\\D', '', 'g') LIKE $${idx + 1} OR
          LOWER(c.project_id) LIKE $${idx} OR
          LOWER(c.lead_source) LIKE $${idx}
        )`);
        values.push(term, `%${digitsOnly}%`);
        idx += 2;
      } else {
        conditions.push(`(
          LOWER(c.name) LIKE $${idx} OR
          LOWER(c.profile_name) LIKE $${idx} OR
          LOWER(c.email) LIKE $${idx} OR
          c.wa_id LIKE $${idx} OR
          c.phone LIKE $${idx} OR
          LOWER(c.project_id) LIKE $${idx} OR
          LOWER(c.lead_source) LIKE $${idx}
        )`);
        values.push(term);
        idx++;
      }
    }

    const whereClause = conditions.join(" AND ");
    const convJoinSql = `
      LEFT JOIN LATERAL (
        SELECT status, state, unread_count, assigned_agent_id, last_inbound_at, last_outbound_at, project_id
        FROM conversations conv_sub
        WHERE conv_sub.contact_id = c.id
        ORDER BY (conv_sub.status = 'OPEN') DESC, conv_sub.opened_at DESC
        LIMIT 1
      ) conv ON true
    `;

    const needsConvInCount = conditions.some((cond) => cond.includes("conv."));
    const countQuery = `
      SELECT COUNT(*) as count
      FROM contacts c
      ${needsConvInCount ? convJoinSql : ""}
      WHERE ${whereClause}
    `;
    const countRes = await this.pool.query(countQuery, values);
    const total = parseInt(countRes.rows[0]?.count || "0", 10);

    const limit = query.limit || 50;
    const offset = query.offset || 0;
    const dir = query.sortOrder === "asc" ? "ASC" : "DESC";

    let orderBySql = `COALESCE(c.last_activity_at, c.created_at) DESC`;
    if (query.sortBy === "newest") {
      orderBySql = `c.created_at DESC`;
    } else if (query.sortBy === "oldest") {
      orderBySql = `c.created_at ASC`;
    } else if (query.sortBy === "oldest_activity") {
      orderBySql = `COALESCE(c.last_activity_at, c.created_at) ASC`;
    } else if (query.sortBy === "newest_reply" || query.sortBy === "last_inbound") {
      orderBySql = `COALESCE(c.last_inbound_at, conv.last_inbound_at) ${dir} NULLS LAST, COALESCE(c.last_activity_at, c.created_at) DESC`;
    } else if (query.sortBy === "last_outbound") {
      orderBySql = `COALESCE(c.last_outbound_at, conv.last_outbound_at) ${dir} NULLS LAST, COALESCE(c.last_activity_at, c.created_at) DESC`;
    } else if (query.sortBy === "most_messages") {
      orderBySql = `(SELECT COUNT(*) FROM messages m WHERE m.contact_id = c.id) ${dir}, COALESCE(c.last_activity_at, c.created_at) DESC`;
    } else if (query.sortBy === "most_engagement") {
      orderBySql = `(
        CASE WHEN EXISTS (SELECT 1 FROM conversation_events ce WHERE ce.contact_id = c.id AND ce.event_type IN ('SITE_VISIT_REQUESTED', 'CALL_REQUESTED', 'CHAT_REQUESTED')) THEN 4 ELSE 0 END +
        CASE WHEN EXISTS (SELECT 1 FROM conversation_events ce WHERE ce.contact_id = c.id AND ce.event_type IN ('BROCHURE_REQUESTED', 'BROCHURE_SENT', 'PLANS_REQUESTED', 'PLAN_SENT')) THEN 3 ELSE 0 END +
        CASE WHEN COALESCE(c.last_inbound_at, conv.last_inbound_at) IS NOT NULL THEN 2 ELSE 0 END
      ) ${dir}, COALESCE(c.last_activity_at, c.created_at) DESC`;
    }

    const selectQuery = `
      WITH paged AS (
        SELECT
          c.id, c.wa_id, c.phone, c.name, c.profile_name, c.email,
          COALESCE(c.project_id, conv.project_id) as effective_project_id,
          c.lead_source, c.source_detail, c.campaign_day,
          c.first_seen_at, c.last_activity_at, c.last_inbound_at as contact_last_inbound_at,
          c.unread_count as contact_unread_count, c.latest_status as contact_latest_status,
          c.created_at,
          conv.status as conv_status, conv.state as conv_state,
          conv.unread_count as conv_unread_count, conv.assigned_agent_id,
          conv.last_inbound_at as conv_last_inbound_at, conv.last_outbound_at as conv_last_outbound_at
        FROM contacts c
        ${convJoinSql}
        WHERE ${whereClause}
        ORDER BY ${orderBySql}
        LIMIT $${idx++} OFFSET $${idx++}
      )
      SELECT
        p.*,
        (SELECT COUNT(*) FROM messages m WHERE m.contact_id = p.id) as total_messages,
        (SELECT COUNT(*) FROM messages m WHERE m.contact_id = p.id AND m.direction = 'inbound') as inbound_count,
        (SELECT COALESCE(m.body_text, CASE WHEN m.button_id IS NOT NULL THEN 'Clicked button: ' || m.button_id WHEN m.list_row_id IS NOT NULL THEN 'Selected: ' || m.list_row_id ELSE '[' || m.message_type || ']' END)
         FROM messages m WHERE m.contact_id = p.id AND m.direction = 'inbound' ORDER BY m.created_at DESC LIMIT 1) as last_reply_text,
        (SELECT m.created_at FROM messages m WHERE m.contact_id = p.id AND m.direction = 'inbound' ORDER BY m.created_at DESC LIMIT 1) as last_reply_at,
        COALESCE(
          (SELECT LOWER(mse.status)
           FROM message_status_events mse
           JOIN messages m ON mse.message_id = m.id
           WHERE m.contact_id = p.id
           ORDER BY CASE LOWER(mse.status) WHEN 'read' THEN 4 WHEN 'delivered' THEN 3 WHEN 'sent' THEN 2 WHEN 'failed' THEN 1 ELSE 0 END DESC, mse.event_timestamp DESC
           LIMIT 1),
          NULLIF(LOWER(p.contact_latest_status), ''),
          CASE WHEN EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = p.id AND m.direction = 'outbound') THEN 'sent' ELSE 'not_sent' END
        ) as latest_delivery_status,
        (SELECT mse.event_timestamp FROM message_status_events mse JOIN messages m ON mse.message_id = m.id WHERE m.contact_id = p.id AND LOWER(mse.status) = 'read' ORDER BY mse.event_timestamp DESC LIMIT 1) as seen_at,
        (SELECT mse.error_code FROM message_status_events mse JOIN messages m ON mse.message_id = m.id WHERE m.contact_id = p.id AND LOWER(mse.status) = 'failed' ORDER BY mse.event_timestamp DESC LIMIT 1) as error_code,
        (SELECT mse.error_message FROM message_status_events mse JOIN messages m ON mse.message_id = m.id WHERE m.contact_id = p.id AND LOWER(mse.status) = 'failed' ORDER BY mse.event_timestamp DESC LIMIT 1) as error_message,
        (SELECT m.wa_message_id FROM messages m WHERE m.contact_id = p.id AND m.direction = 'outbound' ORDER BY m.created_at DESC LIMIT 1) as last_wa_message_id,
        (EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = p.id AND m.direction = 'inbound' AND (m.button_id IS NOT NULL OR m.message_type = 'button_reply' OR m.body_text LIKE 'Clicked button:%'))
         OR EXISTS (SELECT 1 FROM conversation_events ce WHERE ce.contact_id = p.id AND ce.event_type = 'BUTTON_CLICKED')) as button_clicked,
        (SELECT COALESCE(m.button_id, CASE WHEN m.body_text LIKE 'Clicked button:%' THEN REPLACE(m.body_text, 'Clicked button: ', '') ELSE 'More Details' END)
         FROM messages m WHERE m.contact_id = p.id AND m.direction = 'inbound' AND (m.button_id IS NOT NULL OR m.message_type = 'button_reply' OR m.body_text LIKE 'Clicked button:%') ORDER BY m.created_at DESC LIMIT 1) as last_button_clicked,
        EXISTS (SELECT 1 FROM conversation_events ce WHERE ce.contact_id = p.id AND ce.event_type IN ('PROJECT_SELECTED', 'VIEW_PROJECTS_CLICKED')) as project_selected,
        EXISTS (SELECT 1 FROM conversation_events ce WHERE ce.contact_id = p.id AND ce.event_type IN ('BROCHURE_REQUESTED', 'BROCHURE_SENT')) as brochure_requested,
        EXISTS (SELECT 1 FROM conversation_events ce WHERE ce.contact_id = p.id AND ce.event_type IN ('PLANS_REQUESTED', 'PLAN_SENT', 'SQFT_SELECTED', 'BHK_SELECTED')) as plan_requested,
        EXISTS (SELECT 1 FROM conversation_events ce WHERE ce.contact_id = p.id AND ce.event_type = 'SITE_VISIT_REQUESTED') as site_visit_requested,
        EXISTS (SELECT 1 FROM conversation_events ce WHERE ce.contact_id = p.id AND ce.event_type = 'CALL_REQUESTED') as call_requested,
        EXISTS (SELECT 1 FROM conversation_events ce WHERE ce.contact_id = p.id AND ce.event_type = 'CHAT_REQUESTED') as chat_requested
      FROM paged p
    `;
    values.push(limit, offset);

    const res = await this.pool.query(selectQuery, values);
    const items: ContactListItem[] = res.rows.map((row) => {
      const inboundCount = parseInt(row.inbound_count || "0", 10);
      const totalMessages = parseInt(row.total_messages || "0", 10);
      const hasReplied = inboundCount > 0 || Boolean(row.contact_last_inbound_at) || Boolean(row.conv_last_inbound_at);
      const buttonClicked = Boolean(row.button_clicked);
      const projectSelected = Boolean(row.project_selected);
      const brochureRequested = Boolean(row.brochure_requested);
      const planRequested = Boolean(row.plan_requested);
      const siteVisitRequested = Boolean(row.site_visit_requested);
      const callRequested = Boolean(row.call_requested);
      const chatRequested = Boolean(row.chat_requested);

      const effectiveInboundAt = row.last_reply_at || row.contact_last_inbound_at || row.conv_last_inbound_at || null;
      const window24hOpen = Boolean(
        effectiveInboundAt && (Date.now() - new Date(effectiveInboundAt).getTime()) < 24 * 3600 * 1000
      );

      let latestStatus = String(row.latest_delivery_status || "sent").toLowerCase();
      if (hasReplied && latestStatus === "sent") {
        latestStatus = "read";
      }

      let stepNum = 0;
      let stepLabel = "Step 0: Lead Registered";
      if (siteVisitRequested) {
        stepNum = 7;
        stepLabel = "Step 7: Site Visit Booked";
      } else if (callRequested) {
        stepNum = 7;
        stepLabel = "Step 7: Call Requested";
      } else if (chatRequested) {
        stepNum = 7;
        stepLabel = "Step 7: Live Chat Handoff";
      } else if (brochureRequested) {
        stepNum = 6;
        stepLabel = "Step 6: Brochure Sent";
      } else if (planRequested) {
        stepNum = 5;
        stepLabel = "Step 5: Floor Plans Viewed";
      } else if (projectSelected) {
        stepNum = 4;
        stepLabel = "Step 4: Project Explored";
      } else if (buttonClicked) {
        stepNum = 3;
        stepLabel = "Step 3: Button Clicked";
      } else if (hasReplied) {
        stepNum = 3;
        stepLabel = "Step 3: Replied to Bot";
      } else if (latestStatus === "read") {
        stepNum = 2;
        stepLabel = "Step 2: Read ✓✓";
      } else if (latestStatus === "delivered") {
        stepNum = 2;
        stepLabel = "Step 2: Delivered ✓✓";
      } else if (latestStatus === "failed") {
        stepNum = 2;
        stepLabel = "Step 2: Failed";
      } else if (totalMessages > 0) {
        stepNum = 1;
        stepLabel = "Step 1: Broadcast Sent";
      }

      const unreadCount = Math.max(Number(row.conv_unread_count || 0), Number(row.contact_unread_count || 0));
      const needsReplyFlag = Boolean(
        row.conv_last_inbound_at && (!row.conv_last_outbound_at || new Date(row.conv_last_inbound_at) > new Date(row.conv_last_outbound_at))
      );
      const batchName = getContactBatchName(row.campaign_day, row.source_detail, row.first_seen_at, row.created_at);

      return {
        id: row.id,
        wa_id: row.wa_id,
        phone: row.phone,
        phoneMasked: maskPhoneNumber(row.phone),
        name: row.name || row.profile_name,
        email: row.email,
        project: row.effective_project_id || null,
        leadSource: row.lead_source,
        batchName,
        latestDeliveryStatus: latestStatus,
        seenAt: row.seen_at ? new Date(row.seen_at) : null,
        firstSeenAt: row.first_seen_at ? new Date(row.first_seen_at) : (row.created_at ? new Date(row.created_at) : null),
        lastActivityAt: row.last_activity_at ? new Date(row.last_activity_at) : null,
        lastInboundAt: effectiveInboundAt ? new Date(effectiveInboundAt) : null,
        window24hOpen,
        lastMessageDirection: row.last_reply_at && (!row.conv_last_outbound_at || new Date(row.last_reply_at) >= new Date(row.conv_last_outbound_at)) ? "inbound" : "outbound",
        lastReplyAt: effectiveInboundAt ? new Date(effectiveInboundAt) : null,
        lastReplyText: row.last_reply_text || null,
        lastReplyType: row.last_reply_text ? "text" : null,
        currentJourneyStep: stepLabel,
        currentJourneyStepNumber: stepNum,
        conversationStatus: row.conv_status || null,
        currentState: row.conv_state || null,
        unread: unreadCount > 0 || needsReplyFlag,
        unreadCount,
        assignedAgentId: row.assigned_agent_id || null,
        totalMessages,
        hasReplied,
        buttonClicked,
        lastButtonClicked: row.last_button_clicked || (buttonClicked ? "More Details" : null),
        projectSelected,
        brochureRequested,
        planRequested,
        siteVisitRequested: Boolean(siteVisitRequested || callRequested || chatRequested),
        errorCode: row.error_code || null,
        errorMessage: row.error_message || null,
        lastWaMessageId: row.last_wa_message_id || null
      };
    });

    return { contacts: items, total };
  }

  // Conversations
  async findConversationById(id: string): Promise<Conversation | null> {
    const res: QueryResult<Conversation> = await this.pool.query(
      "SELECT * FROM conversations WHERE id = $1 LIMIT 1",
      [id]
    );
    return res.rows[0] ?? null;
  }

  async findOpenConversationByContactId(contactId: string): Promise<Conversation | null> {
    const res: QueryResult<Conversation> = await this.pool.query(
      "SELECT * FROM conversations WHERE contact_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1",
      [contactId]
    );
    return res.rows[0] ?? null;
  }

  async listConversationsByContactId(contactId: string): Promise<Conversation[]> {
    const res: QueryResult<Conversation> = await this.pool.query(
      "SELECT * FROM conversations WHERE contact_id = $1 ORDER BY opened_at DESC",
      [contactId]
    );
    return res.rows;
  }

  async createConversation(data: Partial<Conversation> & { contact_id: string }): Promise<Conversation> {
    const id = data.id || `conv_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const res: QueryResult<Conversation> = await this.pool.query(
      `INSERT INTO conversations (
        id, contact_id, status, state, assigned_agent_id, campaign_id, project_id,
        opened_at, last_message_at, last_inbound_at, last_outbound_at, first_response_at,
        last_customer_message_id, last_customer_message_at, last_internal_read_at, unread_count,
        closed_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, NOW()), $9, $10, $11, $12, $13, $14, $15, $16, $17, COALESCE($18, NOW()), COALESCE($19, NOW()))
      RETURNING *`,
      [
        id,
        data.contact_id,
        data.status || "OPEN",
        data.state ?? null,
        data.assigned_agent_id ?? null,
        data.campaign_id ?? null,
        data.project_id ?? null,
        data.opened_at ?? null,
        data.last_message_at ?? null,
        data.last_inbound_at ?? null,
        data.last_outbound_at ?? null,
        data.first_response_at ?? null,
        data.last_customer_message_id ?? null,
        data.last_customer_message_at ?? null,
        data.last_internal_read_at ?? null,
        data.unread_count ?? 0,
        data.closed_at ?? null,
        data.created_at ?? null,
        data.updated_at ?? null
      ]
    );
    return res.rows[0];
  }

  async updateConversation(id: string, updates: Partial<Conversation>): Promise<Conversation | null> {
    const fields: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    for (const [key, val] of Object.entries(updates)) {
      if (key !== "id" && key !== "created_at") {
        fields.push(`${key} = $${idx++}`);
        values.push(val);
      }
    }

    if (fields.length === 0) {
      return this.findConversationById(id);
    }

    fields.push(`updated_at = NOW()`);
    values.push(id);

    const query = `UPDATE conversations SET ${fields.join(", ")} WHERE id = $${idx} RETURNING *`;
    const res: QueryResult<Conversation> = await this.pool.query(query, values);
    return res.rows[0] ?? null;
  }

  async closeConversation(id: string): Promise<Conversation | null> {
    const res: QueryResult<Conversation> = await this.pool.query(
      "UPDATE conversations SET status = 'CLOSED', closed_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *",
      [id]
    );
    return res.rows[0] ?? null;
  }

  async acknowledgeConversation(id: string): Promise<Conversation | null> {
    const res: QueryResult<Conversation> = await this.pool.query(
      "UPDATE conversations SET unread_count = 0, last_internal_read_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *",
      [id]
    );
    return res.rows[0] ?? null;
  }

  async listConversations(query: ConversationListQuery = {}): Promise<{ conversations: ConversationListItem[]; total: number }> {
    const conditions: string[] = ["1=1"];
    const values: unknown[] = [];
    let idx = 1;

    if (query.status) {
      conditions.push(`LOWER(conv.status) = $${idx}`);
      values.push(query.status.toLowerCase());
      idx++;
    }

    if (query.project) {
      conditions.push(`LOWER(conv.project_id) = $${idx}`);
      values.push(query.project.toLowerCase());
      idx++;
    }

    if (query.campaign) {
      conditions.push(`LOWER(conv.campaign_id) = $${idx}`);
      values.push(query.campaign.toLowerCase());
      idx++;
    }

    if (query.currentState) {
      conditions.push(`LOWER(conv.state) = $${idx}`);
      values.push(query.currentState.toLowerCase());
      idx++;
    }

    if (typeof query.unread === "boolean") {
      conditions.push(query.unread ? "conv.unread_count > 0" : "conv.unread_count = 0");
    }

    if (typeof query.needsReply === "boolean") {
      if (query.needsReply) {
        conditions.push(
          "conv.status = 'OPEN' AND conv.last_inbound_at IS NOT NULL AND (conv.last_outbound_at IS NULL OR conv.last_inbound_at > conv.last_outbound_at)"
        );
      } else {
        conditions.push(
          "NOT (conv.status = 'OPEN' AND conv.last_inbound_at IS NOT NULL AND (conv.last_outbound_at IS NULL OR conv.last_inbound_at > conv.last_outbound_at))"
        );
      }
    }

    if (typeof query.replied === "boolean") {
      if (query.replied) {
        conditions.push(`EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conv.id AND m.direction = 'inbound')`);
      } else {
        conditions.push(`NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conv.id AND m.direction = 'inbound')`);
      }
    }

    if (query.dateRange) {
      if (query.dateRange === "today") {
        conditions.push("(COALESCE(conv.last_message_at, conv.opened_at) AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date");
      } else if (query.dateRange === "7d") {
        conditions.push("COALESCE(conv.last_message_at, conv.opened_at) >= NOW() - INTERVAL '7 DAYS'");
      } else if (query.dateRange === "30d") {
        conditions.push("COALESCE(conv.last_message_at, conv.opened_at) >= NOW() - INTERVAL '30 DAYS'");
      }
    }

    if (query.search && query.search.trim()) {
      const term = `%${query.search.trim().toLowerCase()}%`;
      conditions.push(`(
        LOWER(c.name) LIKE $${idx} OR
        c.phone LIKE $${idx} OR
        c.wa_id LIKE $${idx} OR
        LOWER(conv.project_id) LIKE $${idx} OR
        LOWER(conv.campaign_id) LIKE $${idx} OR
        LOWER(c.latest_message_preview) LIKE $${idx}
      )`);
      values.push(term);
      idx++;
    }

    const whereClause = conditions.join(" AND ");

    const countRes = await this.pool.query(
      `SELECT COUNT(*) as count FROM conversations conv LEFT JOIN contacts c ON c.id = conv.contact_id WHERE ${whereClause}`,
      values
    );
    const total = parseInt(countRes.rows[0]?.count || "0", 10);

    const limit = query.limit || 50;
    const offset = query.offset || 0;

    const selectQuery = `
      SELECT 
        conv.id, conv.contact_id, conv.status, conv.state, conv.project_id, conv.unread_count,
        conv.last_message_at, conv.opened_at, conv.last_inbound_at, conv.last_outbound_at,
        c.name as contact_name, c.phone as contact_phone, c.wa_id as contact_wa_id,
        c.latest_message_preview,
        lm.latest_msg_text,
        lm.latest_msg_direction
      FROM conversations conv
      LEFT JOIN contacts c ON c.id = conv.contact_id
      LEFT JOIN LATERAL (
        SELECT
          COALESCE(m.body_text, CASE WHEN m.button_id IS NOT NULL THEN 'Clicked: ' || m.button_id WHEN m.list_row_id IS NOT NULL THEN 'Selected: ' || m.list_row_id WHEN m.template_name IS NOT NULL THEN 'Template: ' || m.template_name ELSE '[' || m.message_type || ']' END) as latest_msg_text,
          m.direction as latest_msg_direction
        FROM messages m
        WHERE m.conversation_id = conv.id OR m.contact_id = conv.contact_id
        ORDER BY m.created_at DESC
        LIMIT 1
      ) lm ON true
      WHERE ${whereClause}
      ORDER BY COALESCE(conv.last_message_at, conv.opened_at) DESC
      LIMIT $${idx++} OFFSET $${idx++}
    `;
    values.push(limit, offset);

    const res = await this.pool.query(selectQuery, values);
    const items: ConversationListItem[] = res.rows.map((row) => ({
      id: row.id,
      contactId: row.contact_id,
      contactName: row.contact_name,
      phone: row.contact_phone || row.contact_wa_id || "",
      phoneMasked: maskPhoneNumber(row.contact_phone || row.contact_wa_id),
      latestMessageText: row.latest_msg_text || row.latest_message_preview || null,
      latestMessageDirection: row.latest_msg_direction || null,
      lastActivityAt: row.last_message_at ? new Date(row.last_message_at) : new Date(row.opened_at),
      project: row.project_id,
      currentState: row.state,
      status: row.status,
      unread: (row.unread_count || 0) > 0,
      unreadCount: row.unread_count || 0,
      needsReply: row.status === "OPEN" && !!row.last_inbound_at && (!row.last_outbound_at || new Date(row.last_inbound_at) > new Date(row.last_outbound_at))
    }));

    return { conversations: items, total };
  }

  // Messages
  async findMessageById(id: string): Promise<Message | null> {
    const res: QueryResult<Message> = await this.pool.query(
      "SELECT * FROM messages WHERE id = $1 LIMIT 1",
      [id]
    );
    return res.rows[0] ?? null;
  }

  async findMessageByWaMessageId(waMessageId: string): Promise<Message | null> {
    if (!waMessageId) return null;
    const res: QueryResult<Message> = await this.pool.query(
      "SELECT * FROM messages WHERE wa_message_id = $1 LIMIT 1",
      [waMessageId]
    );
    return res.rows[0] ?? null;
  }

  async createMessage(
    data: Partial<Message> & {
      contact_id: string;
      conversation_id: string;
      direction: "inbound" | "outbound";
      message_type: string;
    }
  ): Promise<Message> {
    if (data.wa_message_id) {
      const existing = await this.findMessageByWaMessageId(data.wa_message_id);
      if (existing) {
        return existing;
      }
    }

    const id = data.id || `msg_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const res: QueryResult<Message> = await this.pool.query(
      `INSERT INTO messages (
        id, contact_id, conversation_id, campaign_id, wa_message_id,
        direction, message_type, body_text, template_name, template_language,
        button_id, list_row_id, media_id, reply_to_message_id, agent_id,
        created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, COALESCE($16, NOW()))
      RETURNING *`,
      [
        id,
        data.contact_id,
        data.conversation_id,
        data.campaign_id ?? null,
        data.wa_message_id ?? null,
        data.direction,
        data.message_type,
        data.body_text ?? null,
        data.template_name ?? null,
        data.template_language ?? null,
        data.button_id ?? null,
        data.list_row_id ?? null,
        data.media_id ?? null,
        data.reply_to_message_id ?? null,
        data.agent_id ?? null,
        data.created_at ?? null
      ]
    );

    // Update conversation & contact activity
    const messageTime = data.created_at || new Date();
    if (data.direction === "inbound") {
      await this.pool.query(
        "UPDATE conversations SET last_message_at = $1, last_inbound_at = $1, last_customer_message_id = $2, last_customer_message_at = $1, unread_count = unread_count + 1 WHERE id = $3",
        [messageTime, id, data.conversation_id]
      );
    } else {
      await this.pool.query(
        "UPDATE conversations SET last_message_at = $1, last_outbound_at = $1 WHERE id = $2",
        [messageTime, data.conversation_id]
      );
    }
    await this.pool.query(
      "UPDATE contacts SET last_seen_at = $1, last_activity_at = $1 WHERE id = $2",
      [messageTime, data.contact_id]
    );

    return res.rows[0];
  }

  async listMessagesByConversation(conversationId: string): Promise<Message[]> {
    const res: QueryResult<Message> = await this.pool.query(
      "SELECT * FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC",
      [conversationId]
    );
    return res.rows;
  }

  async listMessagesByContact(contactId: string): Promise<Message[]> {
    const res: QueryResult<Message> = await this.pool.query(
      "SELECT * FROM messages WHERE contact_id = $1 ORDER BY created_at ASC",
      [contactId]
    );
    return res.rows;
  }

  async getConversationMessagesPaginated(
    conversationId: string,
    pagination: MessagePaginationQuery = {}
  ): Promise<PaginatedMessagesResult> {
    const countRes = await this.pool.query(
      "SELECT COUNT(*) as count FROM messages WHERE conversation_id = $1",
      [conversationId]
    );
    const total = parseInt(countRes.rows[0]?.count || "0", 10);
    const limit = Math.min(100, Math.max(1, pagination.limit || 50));
    const offset = Math.max(0, pagination.offset || 0);

    const res: QueryResult<Message> = await this.pool.query(
      "SELECT * FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC LIMIT $2 OFFSET $3",
      [conversationId, limit, offset]
    );

    const messageIds = res.rows.map((m) => m.id);
    const statuses = await this.listStatusEventsByMessageIds(messageIds);

    const latestStatusMap = new Map<string, string>();
    for (const st of statuses) {
      latestStatusMap.set(st.message_id, st.status);
    }

    const messagesWithStatus = res.rows.map((m) => ({
      ...m,
      latestStatus: latestStatusMap.get(m.id)
    }));

    return {
      messages: messagesWithStatus,
      total,
      limit,
      offset,
      hasMore: offset + limit < total
    };
  }

  // Status events
  async createStatusEvent(
    data: Partial<MessageStatusEvent> & {
      message_id: string;
      status: string;
      event_timestamp: Date;
    }
  ): Promise<MessageStatusEvent> {
    const id = data.id || `mse_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const res: QueryResult<MessageStatusEvent> = await this.pool.query(
      `INSERT INTO message_status_events (
        id, message_id, status, recipient_id, event_timestamp, error_code, error_message, received_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
      ON CONFLICT (message_id, status, event_timestamp) DO UPDATE SET received_at = NOW()
      RETURNING *`,
      [
        id,
        data.message_id,
        data.status,
        data.recipient_id ?? null,
        data.event_timestamp,
        data.error_code ?? null,
        data.error_message ?? null
      ]
    );
    return res.rows[0];
  }

  async listStatusEventsByMessageId(messageId: string): Promise<MessageStatusEvent[]> {
    const res: QueryResult<MessageStatusEvent> = await this.pool.query(
      `SELECT * FROM message_status_events
       WHERE message_id = $1
       ORDER BY event_timestamp ASC, CASE LOWER(status) WHEN 'failed' THEN 0 WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 1 END ASC`,
      [messageId]
    );
    return res.rows;
  }

  async listStatusEventsByMessageIds(messageIds: string[]): Promise<MessageStatusEvent[]> {
    if (messageIds.length === 0) return [];
    const res: QueryResult<MessageStatusEvent> = await this.pool.query(
      `SELECT * FROM message_status_events
       WHERE message_id = ANY($1)
       ORDER BY event_timestamp ASC, CASE LOWER(status) WHEN 'failed' THEN 0 WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 1 END ASC`,
      [messageIds]
    );
    return res.rows;
  }

  async getLatestStatusForMessage(messageId: string): Promise<string | null> {
    const res = await this.pool.query(
      `SELECT status FROM message_status_events
       WHERE message_id = $1
       ORDER BY CASE LOWER(status) WHEN 'read' THEN 4 WHEN 'delivered' THEN 3 WHEN 'sent' THEN 2 WHEN 'failed' THEN 1 ELSE 0 END DESC, event_timestamp DESC
       LIMIT 1`,
      [messageId]
    );
    return res.rows[0]?.status ?? null;
  }

  // Conversation events
  async createConversationEvent(
    data: Partial<ConversationEvent> & {
      conversation_id: string;
      contact_id: string;
      event_type: string;
    }
  ): Promise<ConversationEvent> {
    const eventTime = data.created_at ? new Date(data.created_at) : new Date();
    const existingRes: QueryResult<ConversationEvent> = await this.pool.query(
      `SELECT * FROM conversation_events
       WHERE contact_id = $1 AND event_type = $2
         AND COALESCE(event_value, '') = COALESCE($3, '')
         AND ABS(EXTRACT(EPOCH FROM (created_at - $4::timestamptz))) < 3
       LIMIT 1`,
      [data.contact_id, data.event_type, data.event_value ?? null, eventTime]
    );
    if (existingRes.rows[0]) {
      return existingRes.rows[0];
    }

    const id = data.id || `ce_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const res: QueryResult<ConversationEvent> = await this.pool.query(
      `INSERT INTO conversation_events (
        id, conversation_id, contact_id, campaign_id, agent_id,
        event_type, event_value, project_id, metadata_json, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING *`,
      [
        id,
        data.conversation_id,
        data.contact_id,
        data.campaign_id ?? null,
        data.agent_id ?? null,
        data.event_type,
        data.event_value ?? null,
        data.project_id ?? null,
        data.metadata_json ? JSON.stringify(data.metadata_json) : null,
        eventTime
      ]
    );

    await this.pool.query(
      "UPDATE contacts SET last_activity_at = GREATEST(COALESCE(last_activity_at, $2), $2) WHERE id = $1",
      [data.contact_id, eventTime]
    );

    return res.rows[0];
  }

  async listConversationEventsByConversation(conversationId: string): Promise<ConversationEvent[]> {
    const res: QueryResult<ConversationEvent> = await this.pool.query(
      "SELECT * FROM conversation_events WHERE conversation_id = $1 ORDER BY created_at ASC",
      [conversationId]
    );
    return res.rows;
  }

  async listConversationEventsByContact(contactId: string): Promise<ConversationEvent[]> {
    const res: QueryResult<ConversationEvent> = await this.pool.query(
      "SELECT * FROM conversation_events WHERE contact_id = $1 ORDER BY created_at ASC",
      [contactId]
    );
    return res.rows;
  }

  // Audit Logs
  async recordAuditLog(data: Omit<AuditLog, "id" | "created_at">): Promise<AuditLog> {
    const id = `aud_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const res = await this.pool.query(
      `INSERT INTO audit_logs (id, action, entity_type, entity_id, user_id, metadata_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW()) RETURNING *`,
      [
        id,
        data.action,
        data.entity_type,
        data.entity_id,
        data.user_id ?? null,
        data.metadata_json ? JSON.stringify(data.metadata_json) : null
      ]
    );
    return res.rows[0];
  }

  async listAuditLogs(entityType?: string, entityId?: string): Promise<AuditLog[]> {
    const conditions: string[] = ["1=1"];
    const values: unknown[] = [];
    let idx = 1;

    if (entityType) {
      conditions.push(`entity_type = $${idx++}`);
      values.push(entityType);
    }
    if (entityId) {
      conditions.push(`entity_id = $${idx++}`);
      values.push(entityId);
    }

    const res = await this.pool.query(
      `SELECT * FROM audit_logs WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC`,
      values
    );
    return res.rows;
  }

  // Analytics Overview
  async getOverview(): Promise<AnalyticsOverview> {
    const msgStatsRes = await this.pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date) as messages_today,
        COUNT(*) FILTER (WHERE direction = 'inbound' AND (created_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date) as replies_today,
        COUNT(DISTINCT contact_id) FILTER (WHERE direction = 'inbound') as replied_contacts
      FROM messages
    `);

    const statusStatsRes = await this.pool.query(`
      WITH latest_events AS (
        SELECT DISTINCT ON (message_id) message_id, LOWER(status) as status
        FROM message_status_events
        ORDER BY message_id, CASE LOWER(status) WHEN 'read' THEN 4 WHEN 'delivered' THEN 3 WHEN 'sent' THEN 2 WHEN 'failed' THEN 1 ELSE 0 END DESC, event_timestamp DESC
      ),
      outbound_resolved AS (
        SELECT m.id, COALESCE(le.status, LOWER(cm.status), 'sent') as final_status
        FROM messages m
        LEFT JOIN latest_events le ON le.message_id = m.id
        LEFT JOIN chat_messages cm ON cm.wamid = m.wa_message_id
        WHERE m.direction = 'outbound'
      )
      SELECT
        COUNT(*) FILTER (WHERE final_status IN ('sent', 'delivered', 'read')) as sent,
        COUNT(*) FILTER (WHERE final_status IN ('delivered', 'read')) as delivered,
        COUNT(*) FILTER (WHERE final_status = 'read') as read,
        COUNT(*) FILTER (WHERE final_status = 'failed') as failed
      FROM outbound_resolved
    `);

    const unreadRes = await this.pool.query(`
      SELECT COUNT(*) as unread
      FROM conversations
      WHERE status != 'CLOSED' AND (unread_count > 0 OR (last_inbound_at IS NOT NULL AND (last_outbound_at IS NULL OR last_inbound_at > last_outbound_at)))
    `);

    const eventsRes = await this.pool.query(`
      SELECT
        COUNT(DISTINCT contact_id) FILTER (WHERE event_type IN ('BROCHURE_REQUESTED', 'BROCHURE_SENT')) as brochures,
        COUNT(DISTINCT contact_id) FILTER (WHERE event_type = 'BROCHURE_SENT') as brochures_sent,
        COUNT(DISTINCT contact_id) FILTER (WHERE event_type IN ('PLANS_REQUESTED', 'PLAN_SENT', 'SQFT_SELECTED', 'BHK_SELECTED')) as plans,
        COUNT(DISTINCT contact_id) FILTER (WHERE event_type = 'PLAN_SENT') as plans_sent,
        COUNT(DISTINCT contact_id) FILTER (WHERE event_type IN ('PROJECT_SELECTED', 'VIEW_PROJECTS_CLICKED')) as selections,
        COUNT(DISTINCT contact_id) FILTER (WHERE event_type = 'BHK_SELECTED') as bhk,
        COUNT(DISTINCT contact_id) FILTER (WHERE event_type IN ('SITE_VISIT_REQUESTED', 'CALL_REQUESTED', 'CHAT_REQUESTED')) as conversions
      FROM conversation_events
    `);

    const msgRow = msgStatsRes.rows[0];
    const statusRow = statusStatsRes.rows[0];
    const eventsRow = eventsRes.rows[0];

    return {
      messagesToday: Number(msgRow.messages_today || 0),
      messagesSent: Number(statusRow.sent || 0),
      messagesDelivered: Number(statusRow.delivered || 0),
      messagesRead: Number(statusRow.read || 0),
      messagesFailed: Number(statusRow.failed || 0),
      repliesToday: Number(msgRow.replies_today || 0),
      totalRepliedContacts: Number(msgRow.replied_contacts || 0),
      unreadConversations: Number(unreadRes.rows[0].unread || 0),
      brochuresRequested: Number(eventsRow.brochures || 0),
      brochuresSent: Number(eventsRow.brochures_sent || 0),
      plansRequested: Number(eventsRow.plans || 0),
      plansSent: Number(eventsRow.plans_sent || 0),
      projectSelections: Number(eventsRow.selections || 0),
      bhkSelections: Number(eventsRow.bhk || 0),
      conversionsRequested: Number(eventsRow.conversions || 0)
    };
  }

  async getMessageMetrics() {
    const countRes = await this.pool.query(`
      SELECT
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE) as today,
        COUNT(*) FILTER (WHERE direction = 'inbound') as inbound,
        COUNT(*) FILTER (WHERE direction = 'outbound') as outbound
      FROM messages
    `);

    const statusStatsRes = await this.pool.query(`
      WITH latest_statuses AS (
        SELECT DISTINCT ON (message_id) message_id, LOWER(status) as status
        FROM message_status_events
        ORDER BY message_id, event_timestamp DESC
      )
      SELECT
        COUNT(*) FILTER (WHERE status = 'sent') as sent,
        COUNT(*) FILTER (WHERE status = 'delivered') as delivered,
        COUNT(*) FILTER (WHERE status = 'read') as read,
        COUNT(*) FILTER (WHERE status = 'failed') as failed
      FROM latest_statuses
    `);

    const recentRes = await this.pool.query(
      "SELECT * FROM messages ORDER BY created_at DESC LIMIT 50"
    );

    const counts = countRes.rows[0];
    const statuses = statusStatsRes.rows[0];

    return {
      total: Number(counts.total || 0),
      today: Number(counts.today || 0),
      inbound: Number(counts.inbound || 0),
      outbound: Number(counts.outbound || 0),
      sent: Number(statuses.sent || 0),
      delivered: Number(statuses.delivered || 0),
      read: Number(statuses.read || 0),
      failed: Number(statuses.failed || 0),
      recent: recentRes.rows
    };
  }

  async getReplyMetrics() {
    const repliesRes = await this.pool.query(`
      SELECT
        COUNT(*) as total_replies,
        COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE) as replies_today
      FROM messages
      WHERE direction = 'inbound'
    `);

    const unreadRes = await this.pool.query(`
      SELECT COUNT(*) as unread
      FROM conversations
      WHERE status != 'CLOSED' AND (unread_count > 0 OR (last_inbound_at IS NOT NULL AND (last_outbound_at IS NULL OR last_inbound_at > last_outbound_at)))
    `);

    const avgTimeRes = await this.pool.query(`
      SELECT AVG(EXTRACT(EPOCH FROM (first_response_at - last_inbound_at)) * 1000) as avg_ms
      FROM conversations
      WHERE first_response_at IS NOT NULL AND last_inbound_at IS NOT NULL AND first_response_at >= last_inbound_at
    `);

    const recentRepliesRes = await this.pool.query(`
      SELECT m.*, c.name as contact_name, c.phone as contact_phone
      FROM messages m
      JOIN contacts c ON c.id = m.contact_id
      WHERE m.direction = 'inbound'
      ORDER BY m.created_at DESC
      LIMIT 50
    `);

    const avgMs = avgTimeRes.rows[0]?.avg_ms ? Math.round(Number(avgTimeRes.rows[0].avg_ms)) : null;

    const recentReplies = recentRepliesRes.rows.map((row) => ({
      message: row,
      contactName: row.contact_name,
      phone: row.contact_phone
    }));

    return {
      repliesToday: Number(repliesRes.rows[0].replies_today || 0),
      totalReplies: Number(repliesRes.rows[0].total_replies || 0),
      unreadConversations: Number(unreadRes.rows[0].unread || 0),
      averageResponseTimeMs: avgMs,
      recentReplies
    };
  }

  async getProjectMetrics() {
    const totalSelectionsRes = await this.pool.query(
      "SELECT COUNT(*) as count FROM conversation_events WHERE event_type = 'PROJECT_SELECTED'"
    );
    const brochuresRes = await this.pool.query(
      "SELECT COUNT(*) as count FROM conversation_events WHERE event_type = 'BROCHURE_REQUESTED'"
    );
    const plansRes = await this.pool.query(
      "SELECT COUNT(*) as count FROM conversation_events WHERE event_type = 'PLANS_REQUESTED'"
    );

    const projectStatsRes = await this.pool.query(`
      SELECT 
        COALESCE(project_id, LOWER(event_value), 'general') as project,
        COUNT(*) FILTER (WHERE event_type = 'PROJECT_SELECTED') as selections,
        COUNT(*) FILTER (WHERE event_type = 'BROCHURE_REQUESTED') as brochures,
        COUNT(*) FILTER (WHERE event_type = 'PLANS_REQUESTED') as plans
      FROM conversation_events
      WHERE event_type IN ('PROJECT_SELECTED', 'BROCHURE_REQUESTED', 'PLANS_REQUESTED')
      GROUP BY 1
    `);

    const byProject: Record<string, { selections: number; brochures: number; plans: number }> = {};
    for (const row of projectStatsRes.rows) {
      byProject[row.project] = {
        selections: Number(row.selections || 0),
        brochures: Number(row.brochures || 0),
        plans: Number(row.plans || 0)
      };
    }

    const bhkRes = await this.pool.query(`
      SELECT event_value, COUNT(*) as count
      FROM conversation_events
      WHERE event_type = 'BHK_SELECTED'
      GROUP BY event_value
    `);
    const bhkBreakdown: Record<string, number> = {};
    for (const row of bhkRes.rows) {
      bhkBreakdown[row.event_value || "unknown"] = Number(row.count || 0);
    }

    return {
      totalSelections: Number(totalSelectionsRes.rows[0].count || 0),
      brochuresRequested: Number(brochuresRes.rows[0].count || 0),
      plansRequested: Number(plansRes.rows[0].count || 0),
      byProject,
      bhkBreakdown
    };
  }

  async getContact360(contactId: string): Promise<Contact360 | null> {
    const contact = await this.findContactById(contactId);
    if (!contact) return null;

    const conversations = await this.listConversationsByContactId(contactId);
    const conversation = await this.findOpenConversationByContactId(contactId) || conversations[0] || null;
    const messages = await this.listMessagesByContact(contactId);
    const messageIds = messages.map((m) => m.id);
    const statuses = await this.listStatusEventsByMessageIds(messageIds);

    const latestStatusMap = new Map<string, string>();
    for (const s of statuses) {
      latestStatusMap.set(s.message_id, s.status);
    }

    const messagesWithStatus = messages.map((m) => ({
      ...m,
      latestStatus: latestStatusMap.get(m.id)
    }));

    const projectEvents = await this.listConversationEventsByContact(contactId);

    // Latest activity
    let latestActivity: Date | null = contact.last_activity_at || contact.updated_at;
    if (conversation && conversation.last_message_at) {
      if (!latestActivity || new Date(conversation.last_message_at) > latestActivity) {
        latestActivity = new Date(conversation.last_message_at);
      }
    }
    if (messages.length > 0) {
      const lastMsgDate = new Date(messages[messages.length - 1].created_at);
      if (!latestActivity || lastMsgDate > latestActivity) {
        latestActivity = lastMsgDate;
      }
    }
    if (projectEvents.length > 0) {
      const lastEvDate = new Date(projectEvents[projectEvents.length - 1].created_at);
      if (!latestActivity || lastEvDate > latestActivity) {
        latestActivity = lastEvDate;
      }
    }

    // Response time calculation
    let firstResponseTimeMs: number | null = null;
    let formattedDuration: string | null = null;
    const lastInboundAt = conversation?.last_inbound_at ?? null;
    const firstResponseAt = conversation?.first_response_at ?? null;

    if (conversation && conversation.first_response_at && conversation.opened_at) {
      const startRef = conversation.last_inbound_at ?? conversation.opened_at;
      firstResponseTimeMs = Math.max(0, new Date(conversation.first_response_at).getTime() - new Date(startRef).getTime());
      const seconds = Math.round(firstResponseTimeMs / 1000);
      formattedDuration = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    }

    // Engagement counters & Project Matrix
    let projectsViewed = 0;
    let projectsSelected = 0;
    let brochuresRequested = 0;
    let brochuresSent = 0;
    let plansRequested = 0;
    let plansSent = 0;
    let bhkSelected = 0;
    let sqftSelected = 0;
    let chatRequests = 0;
    let callRequests = 0;
    let siteVisitRequests = 0;

    const knownProjects = ["spring-hill", "applewood", "mahal", "rajmahal", "elements", "villas"];
    const projectMatrix: Record<string, ProjectEngagementMatrixItem> = {};
    for (const p of knownProjects) {
      const title = p.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
      projectMatrix[p] = {
        name: title,
        viewed: false,
        selected: false,
        brochureRequested: false,
        brochureSent: false,
        plansRequested: false,
        plansSent: false,
        selectedSqft: null,
        selectedBhk: null
      };
    }

    const viewedProjectsSet = new Set<string>();

    for (const ev of projectEvents) {
      const rawPid = ev.project_id || (ev.event_value && ev.event_value.toLowerCase()) || "";
      const pid = knownProjects.find((kp) => rawPid.includes(kp)) || rawPid;

      if (ev.event_type === "VIEW_PROJECTS_CLICKED" || ev.event_type === "PROJECT_SELECTED") {
        if (pid && projectMatrix[pid]) projectMatrix[pid].viewed = true;
        if (pid) viewedProjectsSet.add(pid);
      }

      if (ev.event_type === "PROJECT_SELECTED") {
        projectsSelected++;
        if (pid && projectMatrix[pid]) {
          projectMatrix[pid].viewed = true;
          projectMatrix[pid].selected = true;
        }
      } else if (ev.event_type === "BROCHURE_REQUESTED") {
        brochuresRequested++;
        if (pid && projectMatrix[pid]) projectMatrix[pid].brochureRequested = true;
      } else if (ev.event_type === "BROCHURE_SENT") {
        brochuresSent++;
        if (pid && projectMatrix[pid]) projectMatrix[pid].brochureSent = true;
      } else if (ev.event_type === "PLANS_REQUESTED") {
        plansRequested++;
        if (pid && projectMatrix[pid]) projectMatrix[pid].plansRequested = true;
      } else if (ev.event_type === "PLAN_SENT") {
        plansSent++;
        if (pid && projectMatrix[pid]) projectMatrix[pid].plansSent = true;
      } else if (ev.event_type === "SQFT_SELECTED") {
        sqftSelected++;
        if (pid && projectMatrix[pid]) projectMatrix[pid].selectedSqft = ev.event_value;
      } else if (ev.event_type === "BHK_SELECTED") {
        bhkSelected++;
        if (pid && projectMatrix[pid]) projectMatrix[pid].selectedBhk = ev.event_value;
      } else if (ev.event_type === "CHAT_REQUESTED") {
        chatRequests++;
      } else if (ev.event_type === "CALL_REQUESTED") {
        callRequests++;
      } else if (ev.event_type === "SITE_VISIT_REQUESTED") {
        siteVisitRequests++;
      }
    }
    projectsViewed = viewedProjectsSet.size || (projectsSelected > 0 ? projectsSelected : 0);

    // Messages summary
    let inboundCount = 0;
    let outboundCount = 0;
    let sentCount = 0;
    let deliveredCount = 0;
    let readCount = 0;
    let failedCount = 0;

    let lastCustomerMessage: string | null = null;
    let lastCustomerMessageAt: Date | null = null;
    let lastBusinessMessage: string | null = null;
    let lastBusinessMessageAt: Date | null = null;

    for (const msg of messages) {
      if (msg.direction === "inbound") {
        inboundCount++;
        lastCustomerMessage = msg.body_text || msg.button_id || msg.list_row_id || `[${msg.message_type}]`;
        lastCustomerMessageAt = new Date(msg.created_at);
      } else {
        outboundCount++;
        lastBusinessMessage = msg.body_text || msg.template_name || `[${msg.message_type}]`;
        lastBusinessMessageAt = new Date(msg.created_at);
      }

      const st = latestStatusMap.get(msg.id)?.toLowerCase();
      if (st === "sent") sentCount++;
      else if (st === "delivered") deliveredCount++;
      else if (st === "read") readCount++;
      else if (st === "failed") failedCount++;
    }

    // Campaign summary
    const campaignsReceived: string[] = [];
    let lastCampaign: string | null = null;
    let lastCampaignStatus: string | null = null;
    let lastTemplate: string | null = null;

    for (const msg of messages) {
      if (msg.campaign_id) {
        if (!campaignsReceived.includes(msg.campaign_id)) {
          campaignsReceived.push(msg.campaign_id);
        }
        lastCampaign = msg.campaign_id;
        lastCampaignStatus = latestStatusMap.get(msg.id) || null;
      }
      if (msg.template_name) {
        lastTemplate = msg.template_name;
      }
    }

    // Deterministic Next Logical Action
    let nextLogicalAction = "No action currently recorded.";
    if (contact.opted_out) {
      nextLogicalAction = "Customer opted out — do not contact";
    } else if (siteVisitRequests > 0) {
      nextLogicalAction = "Confirm site visit appointment schedule with sales team";
    } else if (callRequests > 0) {
      nextLogicalAction = "Sales representative callback requested";
    } else if (chatRequests > 0) {
      nextLogicalAction = "Live human sales chat handoff pending";
    } else if (plansSent > 0) {
      nextLogicalAction = "Follow up on shared floor plan and gauge customer interest";
    } else if (plansRequested > 0) {
      nextLogicalAction = "Send floor plans for selected configuration";
    } else if (brochuresSent > 0) {
      nextLogicalAction = "Inquire about interest in specific floor plans or site visit";
    } else if (brochuresRequested > 0) {
      nextLogicalAction = "Share project brochure and highlight key amenities";
    } else if (projectsSelected > 0) {
      nextLogicalAction = "Offer project brochure and floor plans";
    } else if (conversation?.status === "CLOSED") {
      nextLogicalAction = "Conversation closed — archive or review";
    }

    const unreadCount = conversation?.unread_count ?? (
      conversation?.last_inbound_at && (!conversation.last_outbound_at || new Date(conversation.last_inbound_at) > new Date(conversation.last_outbound_at)) ? 1 : 0
    );

    const summary: Contact360Summary = {
      status: conversation?.status || "ACTIVE",
      currentState: conversation?.state || "INIT",
      lastActivityAt: latestActivity,
      unreadCount,
      firstResponseTimeSeconds: firstResponseTimeMs !== null ? Math.round(firstResponseTimeMs / 1000) : null,
      firstResponseTimeFormatted: formattedDuration,
      averageResponseTimeSeconds: firstResponseTimeMs !== null ? Math.round(firstResponseTimeMs / 1000) : null,
      averageResponseTimeFormatted: formattedDuration,
      medianResponseTimeSeconds: firstResponseTimeMs !== null ? Math.round(firstResponseTimeMs / 1000) : null,
      medianResponseTimeFormatted: formattedDuration,
      fastestResponseTimeSeconds: firstResponseTimeMs !== null ? Math.round(firstResponseTimeMs / 1000) : null,
      slowestResponseTimeSeconds: firstResponseTimeMs !== null ? Math.round(firstResponseTimeMs / 1000) : null,
      lastCustomerMessage,
      lastCustomerMessageAt,
      lastBusinessMessage,
      lastBusinessMessageAt,
      nextLogicalAction
    };

    const engagement: Contact360Engagement = {
      projectsViewed,
      projectsSelected,
      brochuresRequested,
      brochuresSent,
      plansRequested,
      plansSent,
      bhkSelected,
      sqftSelected,
      chatRequests,
      callRequests,
      siteVisitRequests,
      projectMatrix
    };

    const messagesSummary: Contact360MessageSummary = {
      totalMessages: messages.length,
      inboundCount,
      outboundCount,
      sentCount,
      deliveredCount,
      readCount,
      failedCount
    };

    // Batch Name derivation
    const batchName = getContactBatchName(contact.campaign_day, contact.source_detail, contact.first_seen_at, contact.created_at);

    const campaignSummary: Contact360CampaignSummary = {
      campaignsReceived,
      lastCampaign,
      lastCampaignStatus,
      lastTemplate,
      batchName
    };

    return {
      contact: {
        ...contact,
        phoneMasked: maskPhoneNumber(contact.phone),
        batchName
      },
      conversation,
      conversations,
      messages: messagesWithStatus,
      statuses,
      projectEvents,
      events: projectEvents,
      latestActivity,
      responseTime: {
        firstResponseTimeMs,
        formattedDuration,
        lastInboundAt,
        firstResponseAt
      },
      summary,
      engagement,
      messagesSummary,
      campaignSummary
    };
  }

  // Meta Verified Analytics
  async upsertMetaDailyMetric(metric: MetaTemplateDailyMetric): Promise<void> {
    const id = metric.id || `meta_${metric.templateId}_${metric.dateStr}`;
    await this.pool.query(
      `INSERT INTO meta_template_analytics (
        id, template_id, template_name, date_str, batch_number,
        start_timestamp, end_timestamp, sent_count, delivered_count,
        read_count, replied_count, button_clicks, button_content,
        amount_spent, cost_per_delivered, currency, synced_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NOW())
      ON CONFLICT (template_id, date_str) DO UPDATE SET
        batch_number = EXCLUDED.batch_number,
        start_timestamp = EXCLUDED.start_timestamp,
        end_timestamp = EXCLUDED.end_timestamp,
        sent_count = EXCLUDED.sent_count,
        delivered_count = EXCLUDED.delivered_count,
        read_count = EXCLUDED.read_count,
        replied_count = EXCLUDED.replied_count,
        button_clicks = EXCLUDED.button_clicks,
        button_content = EXCLUDED.button_content,
        amount_spent = EXCLUDED.amount_spent,
        cost_per_delivered = EXCLUDED.cost_per_delivered,
        currency = EXCLUDED.currency,
        synced_at = NOW()`,
      [
        id,
        metric.templateId,
        metric.templateName,
        metric.dateStr,
        metric.batchNumber,
        metric.startTimestamp,
        metric.endTimestamp,
        metric.sent,
        metric.delivered,
        metric.read,
        metric.replied,
        metric.buttonClicks,
        metric.buttonContent,
        metric.amountSpent,
        metric.costPerDelivered,
        metric.currency || "INR"
      ]
    );
  }

  async getMetaDailyMetrics(): Promise<MetaTemplateDailyMetric[]> {
    const res = await this.pool.query(
      `SELECT * FROM meta_template_analytics ORDER BY start_timestamp ASC`
    );
    return res.rows.map((row) => {
      const sent = Number(row.sent_count || 0);
      const delivered = Number(row.delivered_count || 0);
      const read = Number(row.read_count || 0);
      const replied = Number(row.replied_count || 0);
      return {
        id: row.id,
        templateId: row.template_id,
        templateName: row.template_name,
        dateStr: row.date_str,
        batchNumber: row.batch_number !== null ? Number(row.batch_number) : null,
        startTimestamp: Number(row.start_timestamp),
        endTimestamp: Number(row.end_timestamp),
        sent,
        delivered,
        deliveryRatePercent: sent > 0 ? Number(((delivered / sent) * 100).toFixed(1)) : 0,
        read,
        readRatePercent: delivered > 0 ? Number(((read / delivered) * 100).toFixed(1)) : 0,
        replied,
        replyRatePercent: delivered > 0 ? Number(((replied / delivered) * 100).toFixed(1)) : 0,
        buttonClicks: Number(row.button_clicks || 0),
        buttonContent: row.button_content || "More Details",
        amountSpent: Number(row.amount_spent || 0),
        costPerDelivered: Number(row.cost_per_delivered || 0),
        currency: row.currency || "INR",
        syncedAt: row.synced_at
      };
    });
  }

  async getMetaMetricForDateOrBatch(dateOrBatch: string): Promise<MetaTemplateDailyMetric | null> {
    const trimmed = dateOrBatch.trim();
    const batchNum = Number(trimmed.replace(/\D/g, ""));
    let res: QueryResult;
    if (!isNaN(batchNum) && batchNum >= 1) {
      res = await this.pool.query(
        `SELECT * FROM meta_template_analytics WHERE batch_number = $1 LIMIT 1`,
        [batchNum]
      );
    } else {
      res = await this.pool.query(
        `SELECT * FROM meta_template_analytics WHERE date_str = $1 LIMIT 1`,
        [trimmed]
      );
    }

    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    const sent = Number(row.sent_count || 0);
    const delivered = Number(row.delivered_count || 0);
    const read = Number(row.read_count || 0);
    const replied = Number(row.replied_count || 0);
    return {
      id: row.id,
      templateId: row.template_id,
      templateName: row.template_name,
      dateStr: row.date_str,
      batchNumber: row.batch_number !== null ? Number(row.batch_number) : null,
      startTimestamp: Number(row.start_timestamp),
      endTimestamp: Number(row.end_timestamp),
      sent,
      delivered,
      deliveryRatePercent: sent > 0 ? Number(((delivered / sent) * 100).toFixed(1)) : 0,
      read,
      readRatePercent: delivered > 0 ? Number(((read / delivered) * 100).toFixed(1)) : 0,
      replied,
      replyRatePercent: delivered > 0 ? Number(((replied / delivered) * 100).toFixed(1)) : 0,
      buttonClicks: Number(row.button_clicks || 0),
      buttonContent: row.button_content || "More Details",
      amountSpent: Number(row.amount_spent || 0),
      costPerDelivered: Number(row.cost_per_delivered || 0),
      currency: row.currency || "INR",
      syncedAt: row.synced_at
    };
  }

  async getMetaCampaignOverview(): Promise<MetaCampaignOverview> {
    const daily = await this.getMetaDailyMetrics();
    let totalSent = 0;
    let totalDelivered = 0;
    let totalRead = 0;
    let totalReplied = 0;
    let totalButtonClicks = 0;
    let totalSpent = 0;
    let lastSyncedAt: Date | null = null;

    for (const d of daily) {
      totalSent += d.sent;
      totalDelivered += d.delivered;
      totalRead += d.read;
      totalReplied += d.replied;
      totalButtonClicks += d.buttonClicks;
      totalSpent += d.amountSpent;
      if (d.syncedAt && (!lastSyncedAt || d.syncedAt > lastSyncedAt)) {
        lastSyncedAt = d.syncedAt;
      }
    }

    return {
      totalSent,
      totalDelivered,
      overallDeliveryRatePercent: totalSent > 0 ? Number(((totalDelivered / totalSent) * 100).toFixed(1)) : 0,
      totalRead,
      overallReadRatePercent: totalDelivered > 0 ? Number(((totalRead / totalDelivered) * 100).toFixed(1)) : 0,
      totalReplied,
      overallReplyRatePercent: totalDelivered > 0 ? Number(((totalReplied / totalDelivered) * 100).toFixed(1)) : 0,
      totalButtonClicks,
      totalSpent: Number(totalSpent.toFixed(2)),
      currency: "INR",
      lastSyncedAt: lastSyncedAt || new Date(),
      dailyBreakdown: daily
    };
  }

  async upsertMetaSyncSnapshot(snapshot: MetaSyncSnapshot): Promise<void> {
    await this.pool.query(
      `INSERT INTO meta_sync_snapshots (
        id, phone_number_id, display_phone_number, verified_name,
        quality_rating, phone_status, waba_id, waba_name,
        messaging_limit, health_status, analytics_30d, templates, synced_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      ON CONFLICT (id) DO UPDATE SET
        phone_number_id = EXCLUDED.phone_number_id,
        display_phone_number = EXCLUDED.display_phone_number,
        verified_name = EXCLUDED.verified_name,
        quality_rating = EXCLUDED.quality_rating,
        phone_status = EXCLUDED.phone_status,
        waba_id = EXCLUDED.waba_id,
        waba_name = EXCLUDED.waba_name,
        messaging_limit = EXCLUDED.messaging_limit,
        health_status = EXCLUDED.health_status,
        analytics_30d = EXCLUDED.analytics_30d,
        templates = EXCLUDED.templates,
        synced_at = EXCLUDED.synced_at`,
      [
        snapshot.id,
        snapshot.phoneNumberId,
        snapshot.displayPhoneNumber,
        snapshot.verifiedName,
        snapshot.qualityRating,
        snapshot.phoneStatus,
        snapshot.wabaId,
        snapshot.wabaName,
        snapshot.messagingLimit,
        JSON.stringify(snapshot.healthStatus || {}),
        JSON.stringify(snapshot.analytics30d || {}),
        JSON.stringify(snapshot.templates || []),
        snapshot.syncedAt || new Date()
      ]
    );
  }

  async getLatestMetaSyncSnapshot(): Promise<MetaSyncSnapshot | null> {
    const res = await this.pool.query(
      `SELECT * FROM meta_sync_snapshots ORDER BY synced_at DESC LIMIT 1`
    );
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      phoneNumberId: r.phone_number_id,
      displayPhoneNumber: r.display_phone_number,
      verifiedName: r.verified_name,
      qualityRating: r.quality_rating,
      phoneStatus: r.phone_status,
      wabaId: r.waba_id,
      wabaName: r.waba_name,
      messagingLimit: r.messaging_limit,
      healthStatus: r.health_status,
      analytics30d: r.analytics_30d,
      templates: r.templates,
      syncedAt: r.synced_at
    };
  }

  async listBatches(): Promise<BatchSummary[]> {
    const HISTORICAL_BATCH_SCHEDULE: Array<{ batchNumber: number; dateStr: string }> = [
      { batchNumber: 1, dateStr: "2026-10-03" },
      { batchNumber: 2, dateStr: "2026-10-04" },
      { batchNumber: 3, dateStr: "2026-10-05" },
      { batchNumber: 4, dateStr: "2026-10-06" },
      { batchNumber: 5, dateStr: "2026-10-08" },
      { batchNumber: 6, dateStr: "2026-10-09" },
      { batchNumber: 7, dateStr: "2026-10-10" },
      { batchNumber: 8, dateStr: "2026-10-11" },
      { batchNumber: 9, dateStr: "2026-10-12" },
      { batchNumber: 10, dateStr: "2026-10-13" },
      { batchNumber: 11, dateStr: "2026-10-14" },
      { batchNumber: 12, dateStr: "2026-10-15" },
      { batchNumber: 13, dateStr: "2026-10-16" },
      { batchNumber: 14, dateStr: "2026-10-17" },
      { batchNumber: 15, dateStr: "2026-10-18" },
      { batchNumber: 16, dateStr: "2026-10-19" },
      { batchNumber: 17, dateStr: "2026-10-20" },
      { batchNumber: 18, dateStr: "2026-10-21" },
      { batchNumber: 19, dateStr: "2026-10-22" },
      { batchNumber: 20, dateStr: "2026-10-23" },
      { batchNumber: 21, dateStr: "2026-10-24" },
      { batchNumber: 22, dateStr: "2026-10-25" },
      { batchNumber: 23, dateStr: "2026-10-26" },
      { batchNumber: 24, dateStr: "2026-10-27" },
      { batchNumber: 25, dateStr: "2026-10-28" },
      { batchNumber: 26, dateStr: "2026-10-29" },
      { batchNumber: 27, dateStr: "2026-10-30" },
    ];

    // 1. Fetch Meta template analytics
    const metaRes = await this.pool.query(
      `SELECT * FROM meta_template_analytics ORDER BY date_str ASC`
    );
    const metaMap = new Map<string, any>();
    for (const row of metaRes.rows) {
      metaMap.set(row.date_str, row);
    }

    // 2. Fetch contacts count by date (IST)
    const contactRes = await this.pool.query(`
      SELECT 
        (first_seen_at AT TIME ZONE 'Asia/Kolkata')::date::text as b_date,
        COUNT(*) as count
      FROM contacts
      GROUP BY b_date
    `);
    const contactMap = new Map<string, number>();
    for (const row of contactRes.rows) {
      if (row.b_date) {
        const ds = String(row.b_date).slice(0, 10);
        contactMap.set(ds, Number(row.count));
      }
    }

    // 3. Live chat message & status event counters by date (IST)
    const liveCountersRes = await this.pool.query(`
      SELECT 
        (c.first_seen_at AT TIME ZONE 'Asia/Kolkata')::date::text as b_date,
        COUNT(DISTINCT c.id) as total_contacts,
        COUNT(DISTINCT CASE WHEN cm.status IN ('sent', 'delivered', 'read') THEN c.id END) as sent_count,
        COUNT(DISTINCT CASE WHEN cm.status IN ('delivered', 'read') THEN c.id END) as delivered_count,
        COUNT(DISTINCT CASE WHEN cm.status = 'read' THEN c.id END) as read_count,
        COUNT(DISTINCT CASE WHEN c.unread_count > 0 OR c.last_inbound_at IS NOT NULL THEN c.id END) as replied_count
      FROM contacts c
      LEFT JOIN chat_messages cm ON cm.wa_id = c.wa_id
      GROUP BY b_date
    `);
    const liveMap = new Map<string, any>();
    for (const row of liveCountersRes.rows) {
      if (row.b_date) {
        const ds = String(row.b_date).slice(0, 10);
        liveMap.set(ds, row);
      }
    }

    const todayIstStr = getIstDateString(); // e.g. "2026-11-01"
    const batches: BatchSummary[] = [];

    // Historical Batches 1 to 27 (STRICTLY PRESERVED)
    for (const kb of HISTORICAL_BATCH_SCHEDULE) {
      const m = metaMap.get(kb.dateStr);
      const live = liveMap.get(kb.dateStr);
      const hasContacts = contactMap.has(kb.dateStr);
      const leadCount = contactMap.get(kb.dateStr) || (m ? Number(m.sent_count) : 200);
      const isCompleted = hasContacts || !!m;

      const sent = isCompleted ? leadCount : (m ? Number(m.sent_count) : 0);
      const metaTracked = m ? Number(m.sent_count) : 0;
      const delivered = Math.max(m ? Number(m.delivered_count) : 0, live ? Number(live.delivered_count) : 0);
      const read = Math.max(m ? Number(m.read_count) : 0, live ? Number(live.read_count) : 0);
      const replied = Math.max(m ? Number(m.replied_count) : 0, live ? Number(live.replied_count) : 0);
      const clicks = m ? Number(m.button_clicks) : 0;
      const spend = m ? Number(m.amount_spent) : 0;
      const rateDenom = metaTracked > 0 ? metaTracked : sent;

      batches.push({
        batchNumber: kb.batchNumber,
        batchName: `Batch ${kb.batchNumber}`,
        dateStr: kb.dateStr,
        formattedDate: formatBatchDate(kb.dateStr),
        count: leadCount,
        status: isCompleted ? "COMPLETED" : "SCHEDULED",
        sent,
        delivered,
        deliveryRatePercent: rateDenom > 0 && delivered > 0 ? Number(((delivered / rateDenom) * 100).toFixed(1)) : 0,
        read,
        readRatePercent: delivered > 0 ? Number(((read / delivered) * 100).toFixed(1)) : 0,
        replied,
        replyRatePercent: delivered > 0 ? Number(((replied / delivered) * 100).toFixed(1)) : 0,
        buttonClicks: clicks,
        amountSpent: spend
      });
    }

    // Dynamic Discovery for Date-Wise Batches (2026-11-01 ONWARDS)
    // Gather all distinct dates >= 2026-11-01 that have actual dispatched contacts or Meta sent metrics
    const dateBatchDates = new Set<string>();
    for (const [ds, cnt] of contactMap.entries()) {
      if (ds >= "2026-11-01" && cnt > 0) dateBatchDates.add(ds);
    }
    for (const [ds, m] of metaMap.entries()) {
      if (ds >= "2026-11-01" && Number(m?.sent_count || 0) > 0) {
        dateBatchDates.add(ds);
      }
    }

    const sortedDates = Array.from(dateBatchDates).sort();

    for (const dateStr of sortedDates) {
      const m = metaMap.get(dateStr);
      const live = liveMap.get(dateStr);
      const contactCount = contactMap.get(dateStr) || (live ? Number(live.total_contacts) : 0);

      const isToday = dateStr === todayIstStr;
      const mSent = m ? Number(m.sent_count) : 0;
      const liveSent = live ? Number(live.sent_count) : 0;
      const sent = contactCount > 0 ? contactCount : Math.max(mSent, liveSent);
      const rateDenom = mSent > 0 ? mSent : sent;

      const mDelivered = m ? Number(m.delivered_count) : 0;
      const liveDelivered = live ? Number(live.delivered_count) : 0;
      const delivered = Math.max(mDelivered, liveDelivered);

      const mRead = m ? Number(m.read_count) : 0;
      const liveRead = live ? Number(live.read_count) : 0;
      const read = Math.max(mRead, liveRead);

      const mReplied = m ? Number(m.replied_count) : 0;
      const liveReplied = live ? Number(live.replied_count) : 0;
      const replied = Math.max(mReplied, liveReplied);

      const buttonClicks = m ? Number(m.button_clicks) : 0;
      const amountSpent = m ? Number(m.amount_spent) : 0;

      batches.push({
        batchNumber: dateStr,
        batchName: formatBatchDate(dateStr),
        dateStr,
        formattedDate: formatBatchDate(dateStr),
        count: contactCount,
        status: isToday ? "TODAY" : "COMPLETED",
        sent,
        delivered,
        deliveryRatePercent: rateDenom > 0 && delivered > 0 ? Number(((delivered / rateDenom) * 100).toFixed(1)) : 0,
        read,
        readRatePercent: delivered > 0 ? Number(((read / delivered) * 100).toFixed(1)) : 0,
        replied,
        replyRatePercent: delivered > 0 ? Number(((replied / delivered) * 100).toFixed(1)) : 0,
        buttonClicks,
        amountSpent
      });
    }

    return batches;
  }

  // WhatsApp Web Chat History & CRM
  async listChatMessagesByWaId(waId: string): Promise<ChatMessage[]> {
    const clean = waId.replace(/\D/g, "");
    const res = await this.pool.query(
      `SELECT id, wamid, wa_id, direction, message_type, content_body, template_name, media_url, status, error_code, error_title, official_timestamp, created_at 
       FROM chat_messages 
       WHERE REGEXP_REPLACE(wa_id, '\\D', '', 'g') = $1 
       ORDER BY official_timestamp ASC`,
      [clean]
    );
    return res.rows.map(row => ({
      id: row.id,
      wamid: row.wamid,
      wa_id: row.wa_id,
      direction: row.direction,
      message_type: row.message_type,
      content_body: row.content_body,
      template_name: row.template_name,
      media_url: row.media_url,
      status: row.status,
      error_code: row.error_code,
      error_title: row.error_title,
      official_timestamp: new Date(row.official_timestamp),
      created_at: new Date(row.created_at)
    }));
  }

  async saveChatMessage(data: Partial<ChatMessage> & { wa_id: string; direction: "inbound" | "outbound" }): Promise<ChatMessage> {
    const id = data.id || `cmsg_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const officialTimestamp = data.official_timestamp ? new Date(data.official_timestamp) : new Date();
    const res = await this.pool.query(
      `INSERT INTO chat_messages (
         id, wamid, wa_id, direction, message_type, content_body, template_name, media_url, status, error_code, error_title, official_timestamp, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
       ON CONFLICT (wamid) DO UPDATE SET
         status = EXCLUDED.status,
         official_timestamp = EXCLUDED.official_timestamp,
         error_code = EXCLUDED.error_code,
         error_title = EXCLUDED.error_title
       RETURNING *`,
      [
        id,
        data.wamid ?? null,
        data.wa_id,
        data.direction,
        data.message_type || "text",
        data.content_body ?? null,
        data.template_name ?? null,
        data.media_url ?? null,
        data.status || "sent",
        data.error_code ?? null,
        data.error_title ?? null,
        officialTimestamp
      ]
    );
    const row = res.rows[0];

    const cleanWaId = data.wa_id.replace(/\D/g, "");
    if (data.direction === "inbound") {
      await this.pool.query(
        `UPDATE contacts SET 
           last_inbound_at = $1,
           window_24h_open = TRUE,
           unread_count = unread_count + 1,
           latest_message_preview = $2,
           last_activity_at = NOW()
         WHERE REGEXP_REPLACE(wa_id, '\\D', '', 'g') = $3`,
        [officialTimestamp, data.content_body ?? "Inbound message", cleanWaId]
      );
    } else {
      await this.pool.query(
        `UPDATE contacts SET 
           last_outbound_at = $1,
           latest_status = $2,
           latest_message_preview = $3,
           last_activity_at = NOW()
         WHERE REGEXP_REPLACE(wa_id, '\\D', '', 'g') = $4`,
        [officialTimestamp, data.status || "sent", data.content_body ?? "Outbound message", cleanWaId]
      );
    }

    return {
      id: row.id,
      wamid: row.wamid,
      wa_id: row.wa_id,
      direction: row.direction,
      message_type: row.message_type,
      content_body: row.content_body,
      template_name: row.template_name,
      media_url: row.media_url,
      status: row.status,
      error_code: row.error_code,
      error_title: row.error_title,
      official_timestamp: new Date(row.official_timestamp),
      created_at: new Date(row.created_at)
    };
  }

  async updateChatMessageStatus(wamid: string, status: string, timestamp?: Date, errorCode?: string | null, errorTitle?: string | null): Promise<ChatMessage | null> {
    const ts = timestamp ? new Date(timestamp) : new Date();
    const res = await this.pool.query(
      `UPDATE chat_messages 
       SET 
         status = CASE
           WHEN status = 'read' AND $1 IN ('sent', 'delivered') THEN 'read'
           WHEN status = 'delivered' AND $1 = 'sent' THEN 'delivered'
           ELSE $1
         END,
         official_timestamp = COALESCE($2, official_timestamp),
         error_code = COALESCE($3, error_code),
         error_title = COALESCE($4, error_title)
       WHERE wamid = $5
       RETURNING *`,
      [status, ts, errorCode ?? null, errorTitle ?? null, wamid]
    );
    if (res.rowCount === 0) return null;
    const row = res.rows[0];

    await this.pool.query(
      `UPDATE contacts SET latest_status = CASE
         WHEN latest_status = 'read' AND $1 IN ('sent', 'delivered') THEN 'read'
         WHEN latest_status = 'delivered' AND $1 = 'sent' THEN 'delivered'
         ELSE $1
       END WHERE wa_id = $2`,
      [row.status, row.wa_id]
    );

    return {
      id: row.id,
      wamid: row.wamid,
      wa_id: row.wa_id,
      direction: row.direction,
      message_type: row.message_type,
      content_body: row.content_body,
      template_name: row.template_name,
      media_url: row.media_url,
      status: row.status,
      error_code: row.error_code,
      error_title: row.error_title,
      official_timestamp: new Date(row.official_timestamp),
      created_at: new Date(row.created_at)
    };
  }

  async getCrmContact(waId: string): Promise<CrmContactItem | null> {
    const clean = waId.replace(/\D/g, "");
    const res = await this.pool.query(
      `SELECT 
         c.id, c.wa_id, c.phone, c.name, c.profile_name, c.campaign_day, c.source_detail,
         COALESCE(
           c.last_inbound_at,
           (SELECT MAX(cm.official_timestamp) FROM chat_messages cm WHERE cm.wa_id = c.wa_id AND cm.direction = 'inbound'),
           (SELECT MAX(m.created_at) FROM messages m WHERE m.contact_id = c.id AND m.direction = 'inbound')
         ) as last_inbound_at,
         COALESCE(
           c.last_outbound_at,
           (SELECT MAX(cm.official_timestamp) FROM chat_messages cm WHERE cm.wa_id = c.wa_id AND cm.direction = 'outbound'),
           (SELECT MAX(m.created_at) FROM messages m WHERE m.contact_id = c.id AND m.direction = 'outbound')
         ) as last_outbound_at,
         c.window_24h_open, c.latest_message_preview,
         c.latest_status, c.unread_count, c.opt_out, c.opted_out, c.first_seen_at, c.last_seen_at
       FROM contacts c
       WHERE REGEXP_REPLACE(c.wa_id, '\\D', '', 'g') = $1 OR REGEXP_REPLACE(c.phone, '\\D', '', 'g') = $1
       LIMIT 1`,
      [clean]
    );
    if (res.rows.length === 0) return null;
    const c = res.rows[0];

    const lastInbound = c.last_inbound_at ? new Date(c.last_inbound_at) : null;
    let isOpen = false;
    let windowRemainingFormatted = "Closed (Template Only)";
    let windowExpiresAt: string | null = null;
    if (lastInbound) {
      const expiresTime = lastInbound.getTime() + 24 * 3600 * 1000;
      const remainingMs = expiresTime - Date.now();
      if (remainingMs > 0) {
        isOpen = true;
        windowExpiresAt = new Date(expiresTime).toISOString();
        const h = Math.floor(remainingMs / (3600 * 1000));
        const m = Math.floor((remainingMs % (3600 * 1000)) / (60 * 1000));
        windowRemainingFormatted = `${h}h ${m}m left`;
      }
    }

    return {
      id: c.id,
      wa_id: c.wa_id,
      phone: c.phone,
      name: c.name || "Client",
      profile_name: c.profile_name || c.name || "Client",
      campaign_day: c.campaign_day || c.source_detail || "Batch 1",
      last_inbound_at: c.last_inbound_at ? new Date(c.last_inbound_at).toISOString() : null,
      last_outbound_at: c.last_outbound_at ? new Date(c.last_outbound_at).toISOString() : null,
      window_24h_open: isOpen,
      window_remaining_formatted: windowRemainingFormatted,
      window_expires_at: windowExpiresAt,
      latest_message_preview: c.latest_message_preview ?? null,
      latest_status: c.latest_status || "sent",
      unread_count: c.unread_count || 0,
      opt_out: Boolean(c.opt_out || c.opted_out),
      first_seen_at: c.first_seen_at ? new Date(c.first_seen_at).toISOString() : null,
      last_seen_at: c.last_seen_at ? new Date(c.last_seen_at).toISOString() : null
    };
  }

  async listCrmContacts(query: { search?: string; batch?: string; limit?: number; offset?: number } = {}): Promise<{ contacts: CrmContactItem[]; total: number }> {
    const conditions: string[] = [];
    const params: any[] = [];
    let pIdx = 1;

    if (query.search) {
      conditions.push(`(
        c.name ILIKE $${pIdx} OR 
        c.profile_name ILIKE $${pIdx} OR 
        c.phone ILIKE $${pIdx} OR 
        c.wa_id ILIKE $${pIdx} OR 
        c.latest_message_preview ILIKE $${pIdx}
      )`);
      params.push(`%${query.search.trim()}%`);
      pIdx++;
    }

    if (query.batch) {
      const bVal = query.batch.trim();
      const formatted = /^\d{4}-\d{2}-\d{2}$/.test(bVal) ? formatBatchDate(bVal) : bVal;
      conditions.push(`(c.campaign_day ILIKE $${pIdx} OR c.campaign_day ILIKE $${pIdx + 1} OR c.source_detail ILIKE $${pIdx + 1})`);
      params.push(`%Batch ${bVal}%`, `%${formatted}%`);
      pIdx += 2;
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const countRes = await this.pool.query(
      `SELECT COUNT(*) FROM contacts c ${whereSql}`,
      params
    );
    const total = parseInt(countRes.rows[0].count, 10);

    const limit = query.limit || 50;
    const offset = query.offset || 0;

    const dataRes = await this.pool.query(
      `SELECT 
         c.id, c.wa_id, c.phone, c.name, c.profile_name, c.campaign_day, c.source_detail,
         COALESCE(
           c.last_inbound_at,
           (SELECT MAX(cm.official_timestamp) FROM chat_messages cm WHERE cm.wa_id = c.wa_id AND cm.direction = 'inbound')
         ) as last_inbound_at,
         COALESCE(
           c.last_outbound_at,
           (SELECT MAX(cm.official_timestamp) FROM chat_messages cm WHERE cm.wa_id = c.wa_id AND cm.direction = 'outbound')
         ) as last_outbound_at,
         c.window_24h_open, c.latest_message_preview,
         c.latest_status, c.unread_count, c.opt_out, c.opted_out, c.first_seen_at, c.last_seen_at
       FROM contacts c
       ${whereSql}
       ORDER BY COALESCE(c.last_activity_at, c.created_at) DESC
       LIMIT $${pIdx} OFFSET $${pIdx + 1}`,
      [...params, limit, offset]
    );

    const contacts: CrmContactItem[] = dataRes.rows.map(c => {
      const lastInbound = c.last_inbound_at ? new Date(c.last_inbound_at) : null;
      let isOpen = false;
      let windowRemainingFormatted = "Closed (Template Only)";
      let windowExpiresAt: string | null = null;
      if (lastInbound) {
        const expiresTime = lastInbound.getTime() + 24 * 3600 * 1000;
        const remainingMs = expiresTime - Date.now();
        if (remainingMs > 0) {
          isOpen = true;
          windowExpiresAt = new Date(expiresTime).toISOString();
          const h = Math.floor(remainingMs / (3600 * 1000));
          const m = Math.floor((remainingMs % (3600 * 1000)) / (60 * 1000));
          windowRemainingFormatted = `${h}h ${m}m left`;
        }
      }

      return {
        id: c.id,
        wa_id: c.wa_id,
        phone: c.phone,
        name: c.name || "Client",
        profile_name: c.profile_name || c.name || "Client",
        campaign_day: c.campaign_day || c.source_detail || "Batch 1",
        last_inbound_at: c.last_inbound_at ? new Date(c.last_inbound_at).toISOString() : null,
        last_outbound_at: c.last_outbound_at ? new Date(c.last_outbound_at).toISOString() : null,
        window_24h_open: isOpen,
        window_remaining_formatted: windowRemainingFormatted,
        window_expires_at: windowExpiresAt,
        latest_message_preview: c.latest_message_preview ?? null,
        latest_status: c.latest_status || "sent",
        unread_count: c.unread_count || 0,
        opt_out: Boolean(c.opt_out || c.opted_out),
        first_seen_at: c.first_seen_at ? new Date(c.first_seen_at).toISOString() : null,
        last_seen_at: c.last_seen_at ? new Date(c.last_seen_at).toISOString() : null
      };
    });

    return { contacts, total };
  }

  async backfillChatMessages(): Promise<{ contactsUpdated: number; messagesMigrated: number; outboundCreated: number }> {
    const updRes = await this.pool.query(`
      UPDATE contacts
      SET 
        profile_name = COALESCE(profile_name, name, 'Client'),
        campaign_day = COALESCE(campaign_day, source_detail, 'Batch 1'),
        opt_out = COALESCE(opt_out, opted_out, FALSE);
    `);

    // Sync last outbound & inbound
    await this.pool.query(`
      UPDATE contacts c
      SET last_outbound_at = m.max_outbound
      FROM (
        SELECT contact_id, MAX(created_at) as max_outbound
        FROM messages
        WHERE direction = 'outbound'
        GROUP BY contact_id
      ) m
      WHERE c.id = m.contact_id;

      UPDATE contacts c
      SET last_inbound_at = m.max_inbound
      FROM (
        SELECT contact_id, MAX(created_at) as max_inbound
        FROM messages
        WHERE direction = 'inbound'
        GROUP BY contact_id
      ) m
      WHERE c.id = m.contact_id;

      UPDATE contacts
      SET window_24h_open = (last_inbound_at IS NOT NULL AND last_inbound_at > NOW() - INTERVAL '24 HOURS');
    `);

    const migrateRes = await this.pool.query(`
      INSERT INTO chat_messages (
        id, wamid, wa_id, direction, message_type, content_body, template_name, media_url, status, error_code, error_title, official_timestamp, created_at
      )
      SELECT 
        m.id,
        COALESCE(m.wa_message_id, 'wamid.HBgM' || m.id),
        c.wa_id,
        m.direction,
        m.message_type,
        m.body_text,
        m.template_name,
        m.media_id,
        COALESCE(
          (SELECT status FROM message_status_events mse WHERE mse.message_id = m.id ORDER BY mse.event_timestamp DESC LIMIT 1),
          'sent'
        ) as status,
        (SELECT error_code FROM message_status_events mse WHERE mse.message_id = m.id AND error_code IS NOT NULL LIMIT 1) as error_code,
        (SELECT error_message FROM message_status_events mse WHERE mse.message_id = m.id AND error_message IS NOT NULL LIMIT 1) as error_title,
        m.created_at,
        m.created_at
      FROM messages m
      JOIN contacts c ON c.id = m.contact_id
      ON CONFLICT (wamid) DO UPDATE SET
        status = EXCLUDED.status,
        error_code = EXCLUDED.error_code,
        error_title = EXCLUDED.error_title,
        official_timestamp = EXCLUDED.official_timestamp;
    `);

    const synthRes = await this.pool.query(`
      INSERT INTO chat_messages (
        id, wamid, wa_id, direction, message_type, content_body, template_name, media_url, status, error_code, error_title, official_timestamp, created_at
      )
      SELECT 
        'msg_init_' || c.id,
        'wamid.HBgM' || c.wa_id || 'INIT',
        c.wa_id,
        'outbound',
        'template',
        '⚜️ *SILVERSTONE DEVELOPERS* ⚜️\nHello ' || COALESCE(c.name, 'Valued Client') || ',\n\nWe invite you to explore Surat’s most prestigious residential & commercial landmarks.\n\nType *More Details* to browse luxury floor plans, brochures, and book an exclusive site visit.',
        'silverstone_invitation',
        NULL,
        COALESCE(c.latest_status, 'delivered'),
        NULL,
        NULL,
        COALESCE(c.first_seen_at, c.created_at, NOW()),
        COALESCE(c.first_seen_at, c.created_at, NOW())
      FROM contacts c
      WHERE c.wa_id NOT IN (SELECT DISTINCT wa_id FROM chat_messages)
      ON CONFLICT (wamid) DO NOTHING;
    `);

    // Update contacts latest preview
    await this.pool.query(`
      UPDATE contacts c
      SET 
        latest_message_preview = sub.content_body,
        latest_status = sub.status
      FROM (
        SELECT DISTINCT ON (wa_id) wa_id, content_body, status, official_timestamp
        FROM chat_messages
        ORDER BY wa_id, official_timestamp DESC
      ) sub
      WHERE c.wa_id = sub.wa_id;
    `);

    return {
      contactsUpdated: updRes.rowCount || 0,
      messagesMigrated: migrateRes.rowCount || 0,
      outboundCreated: synthRes.rowCount || 0
    };
  }
}
