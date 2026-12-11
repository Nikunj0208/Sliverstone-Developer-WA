import { type AnalyticsRepository } from "../db/repository.js";

const STATUS_RANK: Record<string, number> = {
  failed: 1,
  sent: 2,
  delivered: 3,
  read: 4
};

function pickHigherStatus(current?: string | null, incoming?: string | null): string {
  const cur = String(current || "sent").toLowerCase();
  const inc = String(incoming || "sent").toLowerCase();
  return (STATUS_RANK[inc] || 0) >= (STATUS_RANK[cur] || 0) ? inc : cur;
}

async function fetchJsonSafe(url: string, timeoutMs = 25000): Promise<any | null> {
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function collectPagedContactIds(baseUrl: string, queryParams: string, targetIds: Set<string>, maxPages = 5): Promise<void> {
  const limit = 200;
  for (let page = 0; page < maxPages; page++) {
    const data = await fetchJsonSafe(`${baseUrl}/api/contacts?${queryParams}&limit=${limit}&offset=${page * limit}`, 30000);
    if (!data || !Array.isArray(data.contacts) || data.contacts.length === 0) break;
    for (const c of data.contacts) {
      if (c?.id) targetIds.add(String(c.id));
    }
    if ((page + 1) * limit >= Number(data.total || 0)) break;
  }
}

export async function syncFromLiveRender(repo: AnalyticsRepository): Promise<{
  synced: boolean;
  candidatesChecked: number;
  importedContacts: number;
  importedMessages: number;
  importedStatuses: number;
  importedEvents: number;
  message?: string;
}> {
  const liveUrl = (process.env.LIVE_RENDER_URL || "https://sliverstone-developer-wa1.onrender.com").replace(/\/$/, "");
  const contactIds = new Set<string>();
  let importedContacts = 0;
  let importedMessages = 0;
  let importedStatuses = 0;
  let importedEvents = 0;

  try {
    // 0. Fast reachability pre-check so sleeping/503 Render doesn't stall CRM startup
    const health = await fetchJsonSafe(`${liveUrl}/health`, 7000);
    if (!health) {
      return {
        synced: false,
        candidatesChecked: 0,
        importedContacts: 0,
        importedMessages: 0,
        importedStatuses: 0,
        importedEvents: 0,
        message: "Live Render deployment is sleeping or unavailable right now"
      };
    }

    // 1. Collect replied & active contacts gently (fast endpoints first, minimal paging to avoid overloading Render free tier)
    const [repliesRes, msgMetricsRes, crmRes] = await Promise.all([
      fetchJsonSafe(`${liveUrl}/api/analytics/replies?limit=200`, 20000),
      fetchJsonSafe(`${liveUrl}/api/analytics/messages?limit=200`, 20000),
      fetchJsonSafe(`${liveUrl}/api/crm/contacts?limit=500`, 15000)
    ]);

    for (const item of repliesRes?.recentReplies || []) {
      if (item?.message?.contact_id) contactIds.add(String(item.message.contact_id));
    }
    for (const msg of msgMetricsRes?.recent || []) {
      if (msg?.contact_id) contactIds.add(String(msg.contact_id));
    }
    for (const c of crmRes?.contacts || []) {
      if (c?.id && (c.last_inbound_at || Number(c.unread_count || 0) > 0 || (c.latest_status && c.latest_status !== "sent"))) {
        contactIds.add(String(c.id));
      }
    }

    await collectPagedContactIds(liveUrl, "replied=true", contactIds, 2);

    const candidateList = Array.from(contactIds);
    const BATCH_SIZE = 2;

    for (let i = 0; i < candidateList.length; i += BATCH_SIZE) {
      const slice = candidateList.slice(i, i + BATCH_SIZE);
      await Promise.all(
        slice.map(async (remoteContactId) => {
          const detail = await fetchJsonSafe(`${liveUrl}/api/contacts/${encodeURIComponent(remoteContactId)}`, 15000);
          if (!detail || !detail.contact) return;

          const rc = detail.contact;
          const cleanWaDigits = String(rc.wa_id || rc.phone || "").replace(/\D/g, "");
          if (!cleanWaDigits) return;

          // Match cleanly against existing Supabase contact by wa_id or digits
          let localContact =
            (await repo.findContactByWaId(cleanWaDigits)) ||
            (await repo.findContactByPhone(rc.phone || cleanWaDigits));

          let contactId: string;
          if (!localContact) {
            const created = await repo.createContact({
              wa_id: cleanWaDigits,
              phone: rc.phone || cleanWaDigits,
              name: rc.name || rc.profile_name || null,
              email: rc.email ?? null,
              project_id: rc.project_id ?? null,
              lead_source: rc.lead_source || "inbound_webhook",
              source_detail: rc.source_detail ?? null,
              campaign_day: rc.campaign_day ?? null,
              first_seen_at: rc.first_seen_at ? new Date(rc.first_seen_at) : new Date(),
              last_seen_at: rc.last_seen_at ? new Date(rc.last_seen_at) : new Date(),
              last_activity_at: rc.last_activity_at ? new Date(rc.last_activity_at) : new Date(),
              created_at: rc.created_at ? new Date(rc.created_at) : new Date(),
              updated_at: rc.updated_at ? new Date(rc.updated_at) : new Date()
            });
            localContact = created;
            contactId = created.id;
            importedContacts++;
          } else {
            contactId = localContact.id;
          }

          // Determine highest delivery status and activity timestamps
          let bestStatus = String((localContact as any).latest_status || "sent").toLowerCase();
          for (const st of detail.statuses || []) {
            bestStatus = pickHigherStatus(bestStatus, st?.status);
          }

          const remoteMsgs = Array.isArray(detail.messages) ? detail.messages : [];
          let latestInboundAt: Date | null = localContact.last_inbound_at ? new Date(localContact.last_inbound_at) : null;
          let latestOutboundAt: Date | null = localContact.last_outbound_at ? new Date(localContact.last_outbound_at) : null;
          let latestPreview: string | null = (localContact as any).latest_message_preview || null;
          let latestMsgTime = 0;

          for (const m of remoteMsgs) {
            const mt = m.created_at ? new Date(m.created_at) : null;
            if (mt && !isNaN(mt.getTime())) {
              if (m.direction === "inbound" && (!latestInboundAt || mt > latestInboundAt)) {
                latestInboundAt = mt;
              }
              if (m.direction === "outbound" && (!latestOutboundAt || mt > latestOutboundAt)) {
                latestOutboundAt = mt;
              }
              if (mt.getTime() >= latestMsgTime) {
                latestMsgTime = mt.getTime();
                latestPreview = m.body_text || m.button_id || m.list_row_id || (m.template_name ? `Template: ${m.template_name}` : latestPreview);
              }
            }
          }

          const isWindowOpen = Boolean(latestInboundAt && Date.now() - latestInboundAt.getTime() < 24 * 3600 * 1000);
          const remoteConv = detail.conversation || detail.conversations?.[0];
          const remoteProject = rc.project_id || remoteConv?.project_id || null;

          // Ensure active conversation exists cleanly
          let conv = await repo.findOpenConversationByContactId(contactId);
          if (!conv) {
            conv = await repo.createConversation({
              contact_id: contactId,
              status: remoteConv?.status || "OPEN",
              state: remoteConv?.state || "INIT",
              project_id: remoteProject,
              opened_at: remoteConv?.opened_at ? new Date(remoteConv.opened_at) : new Date(),
              last_message_at: remoteConv?.last_message_at ? new Date(remoteConv.last_message_at) : undefined,
              last_inbound_at: latestInboundAt || undefined,
              last_outbound_at: latestOutboundAt || undefined,
              first_response_at: remoteConv?.first_response_at ? new Date(remoteConv.first_response_at) : undefined,
              unread_count: Number(remoteConv?.unread_count || 0)
            });
          } else {
            const convUpdates: Record<string, unknown> = {};
            if (latestInboundAt && (!conv.last_inbound_at || latestInboundAt > new Date(conv.last_inbound_at))) {
              convUpdates.last_inbound_at = latestInboundAt;
              convUpdates.last_customer_message_at = latestInboundAt;
            }
            if (latestOutboundAt && (!conv.last_outbound_at || latestOutboundAt > new Date(conv.last_outbound_at))) {
              convUpdates.last_outbound_at = latestOutboundAt;
            }
            if (remoteConv?.state && (!conv.state || conv.state === "INIT")) {
              convUpdates.state = remoteConv.state;
            }
            if (remoteProject && !conv.project_id) {
              convUpdates.project_id = remoteProject;
            }
            if (Object.keys(convUpdates).length > 0) {
              await repo.updateConversation(conv.id, convUpdates as any);
            }
          }

          // Map remote message.id -> Supabase message.id & wamid
          const existingLocalMsgs = await repo.listMessagesByContact(contactId);
          const localOutboundMsgs = existingLocalMsgs.filter((m) => m.direction === "outbound");
          const renderMsgIdToLocal = new Map<string, { id: string; wamid: string | null }>();

          for (const m of remoteMsgs) {
            const msgCreatedAt = m.created_at ? new Date(m.created_at) : new Date();
            let localMsg = m.wa_message_id ? await repo.findMessageByWaMessageId(m.wa_message_id) : null;

            if (!localMsg) {
              // Avoid duplicating same timestamp+direction+content if wamid is null
              localMsg =
                existingLocalMsgs.find(
                  (em) =>
                    em.direction === m.direction &&
                    (em.body_text || "") === (m.body_text || "") &&
                    Math.abs(new Date(em.created_at).getTime() - msgCreatedAt.getTime()) < 5000
                ) || null;
            }

            if (!localMsg) {
              localMsg = await repo.createMessage({
                contact_id: contactId,
                conversation_id: conv.id,
                wa_message_id: m.wa_message_id ?? null,
                direction: m.direction,
                message_type: m.message_type || "text",
                template_name: m.template_name ?? null,
                template_language: m.template_language ?? null,
                body_text: m.body_text ?? null,
                button_id: m.button_id ?? null,
                list_row_id: m.list_row_id ?? null,
                media_id: m.media_id ?? null,
                created_at: msgCreatedAt
              });
              existingLocalMsgs.push(localMsg);
              if (localMsg.direction === "outbound") localOutboundMsgs.push(localMsg);
              importedMessages++;
            }

            if (m.id) {
              renderMsgIdToLocal.set(String(m.id), { id: localMsg.id, wamid: localMsg.wa_message_id });
            }

            // Mirror cleanly to chat_messages so WhatsApp Web Drawer shows full thread
            const msgStatus = m.direction === "inbound" ? "delivered" : String(m.latestStatus || "sent").toLowerCase();
            try {
              await repo.saveChatMessage({
                id: localMsg.id,
                wamid: m.wa_message_id ?? localMsg.wa_message_id ?? `wamid.sync.${localMsg.id}`,
                wa_id: localContact.wa_id,
                direction: m.direction,
                message_type: m.message_type || "text",
                template_name: m.template_name ?? null,
                content_body: m.body_text || (m.button_id ? `Clicked button: ${m.button_id}` : m.list_row_id ? `Selected: ${m.list_row_id}` : m.template_name ? `Template: ${m.template_name}` : `[${m.message_type}]`),
                status: msgStatus as any,
                official_timestamp: msgCreatedAt
              });
            } catch {}
          }

          // Map & import message_status_events safely onto Supabase message IDs
          for (const st of detail.statuses || []) {
            const mapped = st.message_id ? renderMsgIdToLocal.get(String(st.message_id)) : undefined;
            const fallbackOutbound = localOutboundMsgs[localOutboundMsgs.length - 1];
            const targetMsgId = mapped?.id || fallbackOutbound?.id;
            const targetWamid = mapped?.wamid || fallbackOutbound?.wa_message_id;

            if (!targetMsgId) continue;

            const statusLower = String(st.status || "sent").toLowerCase();
            const evTs = st.event_timestamp ? new Date(st.event_timestamp) : new Date();
            await repo.createStatusEvent({
              message_id: targetMsgId,
              status: statusLower,
              recipient_id: st.recipient_id || cleanWaDigits,
              event_timestamp: evTs,
              error_code: st.error_code ?? null,
              error_message: st.error_message ?? null,
              received_at: st.received_at ? new Date(st.received_at) : evTs
            });
            if (targetWamid) {
              await repo.updateChatMessageStatus(targetWamid, statusLower, evTs, st.error_code ?? null, st.error_message ?? null);
            }
            bestStatus = pickHigherStatus(bestStatus, statusLower);
            importedStatuses++;
          }

          // Update contact summary fields cleanly (without wiping existing name or unread state inaccurately)
          const contactPatch: Record<string, unknown> = {
            latest_status: bestStatus,
            window_24h_open: isWindowOpen
          };
          if (latestInboundAt) contactPatch.last_inbound_at = latestInboundAt;
          if (latestOutboundAt) contactPatch.last_outbound_at = latestOutboundAt;
          if (latestPreview) contactPatch.latest_message_preview = latestPreview;
          if (remoteProject && !localContact.project_id) contactPatch.project_id = remoteProject;
          if (rc.name && !localContact.name) contactPatch.name = rc.name;
          if (rc.profile_name && !(localContact as any).profile_name) contactPatch.profile_name = rc.profile_name;
          if (rc.last_activity_at && (!localContact.last_activity_at || new Date(rc.last_activity_at) > new Date(localContact.last_activity_at))) {
            contactPatch.last_activity_at = new Date(rc.last_activity_at);
            contactPatch.last_seen_at = new Date(rc.last_seen_at || rc.last_activity_at);
          }
          await repo.updateContact(contactId, contactPatch as any);

          // Import conversation_events idempotently preserving original timestamps
          for (const ev of detail.events || detail.projectEvents || []) {
            if (!ev?.event_type) continue;
            await repo.createConversationEvent({
              conversation_id: conv.id,
              contact_id: contactId,
              event_type: ev.event_type,
              event_value: ev.event_value ?? null,
              project_id: ev.project_id ?? null,
              metadata_json: ev.metadata_json ?? null,
              created_at: ev.created_at ? new Date(ev.created_at) : new Date()
            });
            importedEvents++;
          }
        })
      );
    }

    return {
      synced: true,
      candidatesChecked: candidateList.length,
      importedContacts,
      importedMessages,
      importedStatuses,
      importedEvents
    };
  } catch (err: any) {
    return {
      synced: false,
      candidatesChecked: contactIds.size,
      importedContacts,
      importedMessages,
      importedStatuses,
      importedEvents,
      message: err.message
    };
  }
}
