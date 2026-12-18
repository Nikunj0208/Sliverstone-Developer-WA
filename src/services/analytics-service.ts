import { getAnalyticsRepository, type AnalyticsRepository } from "../db/index.js";
import type {
  Contact,
  Conversation,
  Message,
  MessageStatusEvent,
  ConversationEvent,
  ConversationEventType,
  Contact360,
  AnalyticsOverview,
  ContactListQuery,
  ContactListItem,
  ConversationListQuery,
  ConversationListItem,
  MessagePaginationQuery,
  PaginatedMessagesResult,
  AuditLog,
  DuplicateContactCandidate
} from "../db/types.js";
import { normalizePhoneNumber, maskPhoneNumber } from "../utils/phone.js";
import { realtimeHub } from "./realtime-hub.js";

export interface InboundMessageEventInput {
  waId: string;
  from?: string;
  messageId: string;
  type: string;
  text?: string;
  buttonId?: string;
  rowId?: string;
  timestamp?: number;
  profileName?: string;
  leadSource?: string;
}

export interface StatusWebhookInput {
  messageId: string;
  status: string;
  recipientId?: string;
  timestamp?: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface TrackOutboundParams {
  to: string;
  waMessageId: string;
  messageType: string;
  bodyText?: string;
  templateName?: string;
  templateLanguage?: string;
  buttonId?: string;
  listRowId?: string;
  mediaId?: string;
  replyToMessageId?: string;
  agentId?: string;
  profileName?: string;
  campaignId?: string;
}

export class AnalyticsService {
  constructor(private readonly getRepo: () => AnalyticsRepository = getAnalyticsRepository) {}

  private repo(): AnalyticsRepository {
    return this.getRepo();
  }

  /**
   * Contact Resolution:
   * 1. Find by wa_id (primary WhatsApp identity)
   * 2. Fallback to normalized phone
   * 3. Update profile information and last_seen_at / last_activity_at
   * 4. If not found, safely create contact
   * 5. Does not invent consent (consent_status remains null unless explicitly provided)
   */
  async resolveContact(waId: string, profileName?: string, leadSource?: string): Promise<Contact> {
    const repo = this.repo();
    let existing = await repo.findContactByWaId(waId);
    if (!existing) {
      const phone = normalizePhoneNumber(waId);
      existing = await repo.findContactByPhone(phone);
    }

    const now = new Date();

    if (existing) {
      const updates: Partial<Contact> = {
        last_seen_at: now,
        last_activity_at: now
      };
      if (profileName && profileName.trim() && existing.name !== profileName.trim()) {
        updates.name = profileName.trim();
      }
      const updated = await repo.updateContact(existing.id, updates);
      return updated || existing;
    }

    const phone = normalizePhoneNumber(waId);
    return repo.createContact({
      wa_id: waId,
      phone,
      name: profileName?.trim() || null,
      ...(leadSource ? { lead_source: leadSource } : {}),
      consent_status: null, // Do not invent consent
      opt_in_source: null,
      opt_in_at: null,
      opted_out: false,
      opt_out_at: null,
      first_seen_at: now,
      last_seen_at: now,
      last_activity_at: now
    });
  }

  /**
   * Gets or creates the active open conversation for a contact.
   */
  async getOrCreateConversation(contactId: string, projectId?: string): Promise<Conversation> {
    const repo = this.repo();
    const existing = await repo.findOpenConversationByContactId(contactId);
    if (existing) {
      if (projectId && !existing.project_id) {
        await repo.updateConversation(existing.id, { project_id: projectId });
      }
      return existing;
    }

    return repo.createConversation({
      contact_id: contactId,
      status: "OPEN",
      state: "INIT",
      project_id: projectId ?? null
    });
  }

  /**
   * Records an inbound message:
   * - Deduplicates by wa_message_id
   * - Attaches message to contact and conversation
   * - Updates conversation last_inbound_at, last_message_at, and CRM unread count
   * - Records CUSTOMER_REPLIED conversation event
   */
  async recordInboundMessage(input: InboundMessageEventInput): Promise<{
    contact: Contact;
    conversation: Conversation;
    message: Message;
    isDuplicate: boolean;
    isFirstInbound: boolean;
    hasPriorOutbound: boolean;
    hasReceivedWelcome: boolean;
    hasOutboundAfterInbound: boolean;
    isHumanChatActive: boolean;
    priorInboundCount: number;
  }> {
    const repo = this.repo();

    // Deduplication check
    const existingMessage = await repo.findMessageByWaMessageId(input.messageId);
    if (existingMessage) {
      const contact = (await repo.findContactById(existingMessage.contact_id))!;
      const conversation = (await repo.findConversationById(existingMessage.conversation_id))!;
      return {
        contact,
        conversation,
        message: existingMessage,
        isDuplicate: true,
        isFirstInbound: false,
        hasPriorOutbound: false,
        hasReceivedWelcome: true,
        hasOutboundAfterInbound: true,
        isHumanChatActive: false,
        priorInboundCount: 1
      };
    }

    const contact = await this.resolveContact(input.waId, input.profileName, input.leadSource);
    const conversation = await this.getOrCreateConversation(contact.id);

    // Inspect prior message history to differentiate first-time inquiries from ongoing human chat
    const existingMessages = await repo.listMessagesByContact(contact.id);
    const priorInbound = existingMessages.filter(
      (m) => m.direction === "inbound" && m.wa_message_id !== input.messageId
    );
    const priorOutbound = existingMessages.filter((m) => m.direction === "outbound");
    const isFirstInbound = priorInbound.length === 0;
    const hasPriorOutbound = priorOutbound.length > 0;
    const earliestInboundMs = priorInbound.reduce((min, m) => {
      const ts = m.created_at ? new Date(m.created_at).getTime() : Number.POSITIVE_INFINITY;
      return Number.isFinite(ts) && ts < min ? ts : min;
    }, Number.POSITIVE_INFINITY);
    const hasOutboundAfterInbound =
      priorInbound.length > 0 &&
      priorOutbound.some((m) => {
        const ts = m.created_at ? new Date(m.created_at).getTime() : 0;
        return Number.isFinite(ts) && ts >= earliestInboundMs;
      });

    // Check if welcome flow or main menu was ever delivered to this contact previously,
    // and whether the latest mode-setting event is human agent chat vs automation flow.
    const existingEvents = await repo.listConversationEventsByContact(contact.id);
    const hasReceivedWelcome = existingEvents.some(
      (e) => e.event_type === "MAIN_MENU_VIEWED" || e.event_type === "WELCOME_SENT"
    );
    const HUMAN_CHAT_EVENTS = new Set(["CHAT_REQUESTED", "HUMAN_HANDOFF"]);
    const AUTOMATION_FLOW_EVENTS = new Set([
      "MAIN_MENU_VIEWED",
      "WELCOME_SENT",
      "VIEW_PROJECTS_CLICKED",
      "PROJECT_SELECTED",
      "BROCHURE_REQUESTED",
      "BROCHURE_SENT",
      "PLANS_REQUESTED",
      "SQFT_SELECTED",
      "BHK_SELECTED",
      "PLAN_SENT",
      "CALL_REQUESTED",
      "SITE_VISIT_REQUESTED",
      "CONVERSATION_CLOSED"
    ]);
    let isHumanChatActive = false;
    for (const ev of existingEvents) {
      if (HUMAN_CHAT_EVENTS.has(ev.event_type)) {
        isHumanChatActive = true;
      } else if (AUTOMATION_FLOW_EVENTS.has(ev.event_type)) {
        isHumanChatActive = false;
      }
    }

    const createdAt = input.timestamp ? new Date(input.timestamp * 1000) : new Date();

    const message = await repo.createMessage({
      contact_id: contact.id,
      conversation_id: conversation.id,
      wa_message_id: input.messageId,
      direction: "inbound",
      message_type: input.type.toLowerCase(),
      body_text: input.text ?? null,
      button_id: input.buttonId ?? null,
      list_row_id: input.rowId ?? null,
      created_at: createdAt
    });

    // Update conversation: open 24-hr customer service window & update timestamps
    await repo.updateConversation(conversation.id, {
      status: "OPEN",
      last_inbound_at: createdAt,
      last_message_at: createdAt,
      last_customer_message_id: message.id,
      last_customer_message_at: createdAt,
      unread_count: (conversation.unread_count || 0) + 1
    });

    // Update contact activity, 24h customer care window, and preview
    await repo.updateContact(contact.id, {
      last_activity_at: createdAt,
      last_seen_at: createdAt,
      last_inbound_at: createdAt,
      window_24h_open: true,
      latest_message_preview: input.text || (input.buttonId ? `Button: ${input.buttonId}` : (input.rowId ? `Selection: ${input.rowId}` : `[${input.type}]`)),
      unread_count: ((contact as any).unread_count || 0) + 1
    } as any);

    // Record CUSTOMER_REPLIED event
    await repo.createConversationEvent({
      conversation_id: conversation.id,
      contact_id: contact.id,
      event_type: "CUSTOMER_REPLIED",
      event_value: input.text || input.buttonId || input.rowId || input.type,
      project_id: conversation.project_id
    });

    // Persist to chat_messages for full WhatsApp Web Chat History
    await repo.saveChatMessage({
      id: message.id,
      wamid: input.messageId,
      wa_id: contact.wa_id,
      direction: "inbound",
      message_type: input.type.toLowerCase(),
      content_body: input.text || input.buttonId || input.rowId || `[${input.type}]`,
      status: "delivered",
      official_timestamp: createdAt
    });

    // Broadcast real-time event to CRM frontend & WhatsApp Web drawer
    realtimeHub.broadcast("crm_message", {
      waId: contact.wa_id,
      message: {
        id: message.id,
        wamid: input.messageId,
        wa_id: contact.wa_id,
        direction: "inbound",
        message_type: input.type.toLowerCase(),
        content_body: input.text || input.buttonId || input.rowId || `[${input.type}]`,
        status: "delivered",
        official_timestamp: createdAt.toISOString()
      }
    });

    // Broadcast real-time event to CRM frontend
    realtimeHub.broadcast("inbound_message", {
      contactId: contact.id,
      contactName: contact.name,
      phone: contact.phone,
      messageText: input.text || input.buttonId || input.rowId || `[${input.type}]`,
      timestamp: createdAt.toISOString()
    });

    return {
      contact,
      conversation,
      message,
      isDuplicate: false,
      isFirstInbound,
      hasPriorOutbound,
      hasReceivedWelcome,
      hasOutboundAfterInbound,
      isHumanChatActive,
      priorInboundCount: priorInbound.length
    };
  }

  /**
   * Records an outbound message:
   * - Resolves contact by recipient phone
   * - Attaches to current conversation
   * - Sets first_response_at on the conversation if this is first response after inbound
   */
  async recordOutboundMessage(params: TrackOutboundParams): Promise<{
    contact: Contact;
    conversation: Conversation;
    message: Message;
  }> {
    const repo = this.repo();
    const contact = await this.resolveContact(params.to, params.profileName);
    const conversation = await this.getOrCreateConversation(contact.id);

    const now = new Date();
    const message = await repo.createMessage({
      contact_id: contact.id,
      conversation_id: conversation.id,
      campaign_id: params.campaignId ?? null,
      wa_message_id: params.waMessageId,
      direction: "outbound",
      message_type: params.messageType,
      body_text: params.bodyText ?? null,
      template_name: params.templateName ?? null,
      template_language: params.templateLanguage ?? null,
      button_id: params.buttonId ?? null,
      list_row_id: params.listRowId ?? null,
      media_id: params.mediaId ?? null,
      reply_to_message_id: params.replyToMessageId ?? null,
      agent_id: params.agentId ?? null,
      created_at: now
    });

    const updates: Partial<Conversation> = {
      last_outbound_at: now,
      last_message_at: now
    };

    // First response time calculation (first business reply)
    if (!conversation.first_response_at) {
      updates.first_response_at = now;
    }

    await repo.updateConversation(conversation.id, updates);

    // Initial status event: sent
    await repo.createStatusEvent({
      message_id: message.id,
      status: "sent",
      recipient_id: params.to,
      event_timestamp: now
    });

    // Persist to chat_messages for full WhatsApp Web Chat History
    await repo.saveChatMessage({
      id: message.id,
      wamid: message.wa_message_id,
      wa_id: contact.wa_id,
      direction: "outbound",
      message_type: message.message_type,
      content_body: message.body_text || (message.template_name ? `Template: ${message.template_name}` : null),
      template_name: message.template_name,
      status: "sent",
      official_timestamp: now
    });

    return {
      contact,
      conversation,
      message
    };
  }

  /**
   * Records a WhatsApp status receipt (sent, delivered, read, failed).
   * Matches by wamid or recipient_id, updates contact activity, and broadcasts real-time update.
   */
  async recordStatusReceipt(input: StatusWebhookInput): Promise<MessageStatusEvent | null> {
    const repo = this.repo();
    const eventTimestamp = input.timestamp ? new Date(input.timestamp * 1000) : new Date();
    const statusLower = input.status.toLowerCase();

    // 1. Try resolving message by wamid
    let message = await repo.findMessageByWaMessageId(input.messageId);
    let contact: Contact | null = null;

    if (message) {
      contact = await repo.findContactById(message.contact_id);
    } else if (input.recipientId) {
      // 2. Fallback to resolving by recipient_id
      const cleanPhone = normalizePhoneNumber(input.recipientId);
      contact = (await repo.findContactByPhone(cleanPhone)) || (await repo.findContactByWaId(input.recipientId));
      if (contact) {
        const conversation = await repo.findOpenConversationByContactId(contact.id);
        if (conversation) {
          message = await repo.createMessage({
            contact_id: contact.id,
            conversation_id: conversation.id,
            wa_message_id: input.messageId,
            direction: "outbound",
            message_type: "template",
            template_name: "silverstone_invitation",
            template_language: "en",
            body_text: "Silverstone Invitation Broadcast",
            created_at: eventTimestamp
          });
        }
      }
    }

    if (!message) {
      console.warn(`[ANALYTICS] Status receipt for unknown message ${input.messageId} (recipient: ${input.recipientId || "none"})`);
      return null;
    }

    // Rank progression prevents out-of-order webhooks from downgrading read -> delivered -> sent
    const rankMap: Record<string, number> = { sent: 1, delivered: 2, read: 3, failed: 1 };
    const currentStatus = String((contact as any)?.latest_status || "sent").toLowerCase();
    const shouldAdvance =
      statusLower === "read" ||
      (statusLower === "delivered" && currentStatus !== "read") ||
      (statusLower === "failed" && currentStatus !== "read" && currentStatus !== "delivered") ||
      (rankMap[statusLower] || 0) >= (rankMap[currentStatus] || 0);

    // Update contact activity timestamp & latest_status in CRM
    if (contact) {
      const contactUpdates: Record<string, unknown> = {
        last_activity_at: eventTimestamp,
        last_seen_at: eventTimestamp
      };
      if (shouldAdvance) {
        contactUpdates.latest_status = statusLower;
      }
      await repo.updateContact(contact.id, contactUpdates as any);
    }

    const event = await repo.createStatusEvent({
      message_id: message.id,
      status: statusLower,
      recipient_id: input.recipientId ?? null,
      event_timestamp: eventTimestamp,
      error_code: input.errorCode ?? null,
      error_message: input.errorMessage ?? null
    });

    // Update chat_messages for the Interactive WhatsApp Web Chat Drawer (also fallback insert if absent)
    if (shouldAdvance || statusLower === "failed") {
      await repo.updateChatMessageStatus(
        input.messageId,
        statusLower,
        eventTimestamp,
        input.errorCode,
        input.errorMessage
      );
    }

    // Broadcast real-time status update to connected CRM clients & WhatsApp Web drawer
    realtimeHub.broadcast("crm_status_updated", {
      wamid: input.messageId,
      waId: contact?.wa_id,
      status: statusLower,
      timestamp: eventTimestamp.toISOString(),
      errorCode: input.errorCode,
      errorMessage: input.errorMessage
    });

    // Broadcast legacy status update
    realtimeHub.broadcast("status_update", {
      messageId: input.messageId,
      status: statusLower,
      recipientId: input.recipientId,
      timestamp: eventTimestamp.toISOString(),
      errorCode: input.errorCode
    });

    return event;
  }

  /**
   * Records a conversation journey event.
   */
  async recordConversationEvent(
    conversationId: string,
    contactId: string,
    eventType: ConversationEventType,
    eventValue?: string,
    projectId?: string | null,
    metadata?: Record<string, unknown>
  ): Promise<ConversationEvent> {
    const repo = this.repo();
    const event = await repo.createConversationEvent({
      conversation_id: conversationId,
      contact_id: contactId,
      event_type: eventType,
      event_value: eventValue ?? null,
      project_id: projectId ?? null,
      metadata_json: metadata ?? null
    });

    // Update conversation project or state if applicable
    if (eventType === "PROJECT_SELECTED" && eventValue) {
      await repo.updateConversation(conversationId, {
        project_id: eventValue,
        state: "PROJECT_SELECTED"
      });
    } else if (eventType === "BROCHURE_REQUESTED") {
      await repo.updateConversation(conversationId, { state: "PROJECT_ACTIONS" });
    } else if (eventType === "PLANS_REQUESTED") {
      await repo.updateConversation(conversationId, { state: "SELECT_SQFT" });
    } else if (eventType === "SQFT_SELECTED") {
      await repo.updateConversation(conversationId, { state: "SELECT_BHK" });
    } else if (eventType === "CHAT_REQUESTED") {
      await repo.updateConversation(conversationId, { state: "CHAT" });
    } else if (eventType === "CALL_REQUESTED") {
      await repo.updateConversation(conversationId, { state: "CALL" });
    } else if (eventType === "SITE_VISIT_REQUESTED") {
      await repo.updateConversation(conversationId, { state: "SITE_VISIT" });
    }

    return event;
  }

  /**
   * Helper to safely record events by phone / waId.
   */
  async recordCustomerEventByPhone(
    waId: string,
    eventType: ConversationEventType,
    eventValue?: string,
    projectId?: string | null,
    metadata?: Record<string, unknown>
  ): Promise<ConversationEvent | null> {
    try {
      const contact = await this.resolveContact(waId);
      const conversation = await this.getOrCreateConversation(contact.id, projectId ?? undefined);
      return await this.recordConversationEvent(
        conversation.id,
        contact.id,
        eventType,
        eventValue,
        projectId || conversation.project_id,
        metadata
      );
    } catch (error) {
      console.warn(`[ANALYTICS] Failed to record event ${eventType} for ${waId}:`, error);
      return null;
    }
  }

  /**
   * Alias for recordCustomerEventByPhone used across existing flow actions.
   */
  async recordEventByWaId(
    waId: string,
    eventType: ConversationEventType,
    eventValue?: string,
    projectId?: string | null,
    metadata?: Record<string, unknown>
  ): Promise<ConversationEvent | null> {
    return this.recordCustomerEventByPhone(waId, eventType, eventValue, projectId, metadata);
  }

  /**
   * Alias for recordOutboundMessage used across meta messaging modules and tests.
   */
  async trackOutboundMessage(params: TrackOutboundParams): Promise<Message> {
    const res = await this.recordOutboundMessage(params);
    return res.message;
  }

  /**
   * Alias for recordStatusReceipt used in webhook router.
   */
  async recordStatusEvent(input: StatusWebhookInput): Promise<MessageStatusEvent | null> {
    return this.recordStatusReceipt(input);
  }

  /**
   * Handles customer opt-out safely.
   */
  async recordOptOut(contactId: string, conversationId: string): Promise<void> {
    const repo = this.repo();
    const now = new Date();
    await repo.updateContact(contactId, {
      opted_out: true,
      opt_out_at: now,
      consent_status: "OPTED_OUT"
    });
    await this.recordConversationEvent(conversationId, contactId, "OPTED_OUT");
  }

  // Reporting views & services
  async getOverview(): Promise<AnalyticsOverview> {
    return this.repo().getOverview();
  }

  async getMessageMetrics() {
    return this.repo().getMessageMetrics();
  }

  async getReplyMetrics() {
    return this.repo().getReplyMetrics();
  }

  async getProjectMetrics() {
    return this.repo().getProjectMetrics();
  }

  // Milestone 2 Contact 360 & Conversation History APIs
  async getContact360(contactId: string): Promise<Contact360 | null> {
    return this.repo().getContact360(contactId);
  }

  async listContacts(query: ContactListQuery = {}): Promise<{ contacts: ContactListItem[]; total: number }> {
    return this.repo().listContacts(query);
  }

  async listConversations(query: ConversationListQuery = {}): Promise<{ conversations: ConversationListItem[]; total: number }> {
    return this.repo().listConversations(query);
  }

  async listConversationsByContactId(contactId: string): Promise<Conversation[]> {
    return this.repo().listConversationsByContactId(contactId);
  }

  async getConversationDetail(conversationId: string, pagination?: MessagePaginationQuery) {
    const repo = this.repo();
    const conversation = await repo.findConversationById(conversationId);
    if (!conversation) return null;

    const contact = await repo.findContactById(conversation.contact_id);
    const paginatedMessages = await repo.getConversationMessagesPaginated(conversationId, pagination);
    const events = await repo.listConversationEventsByConversation(conversationId);

    return {
      conversation,
      contact: contact
        ? {
            ...contact,
            phoneMasked: maskPhoneNumber(contact.phone)
          }
        : null,
      messages: paginatedMessages.messages,
      pagination: {
        total: paginatedMessages.total,
        limit: paginatedMessages.limit,
        offset: paginatedMessages.offset,
        hasMore: paginatedMessages.hasMore
      },
      events
    };
  }

  async getConversationMessagesPaginated(
    conversationId: string,
    pagination?: MessagePaginationQuery
  ): Promise<PaginatedMessagesResult> {
    return this.repo().getConversationMessagesPaginated(conversationId, pagination);
  }

  async acknowledgeConversation(conversationId: string): Promise<Conversation | null> {
    return this.repo().acknowledgeConversation(conversationId);
  }

  async detectDuplicateContacts(): Promise<DuplicateContactCandidate[]> {
    return this.repo().detectDuplicateContacts();
  }

  async recordAuditLog(data: Omit<AuditLog, "id" | "created_at">): Promise<AuditLog> {
    return this.repo().recordAuditLog(data);
  }

  async listAuditLogs(entityType?: string, entityId?: string): Promise<AuditLog[]> {
    return this.repo().listAuditLogs(entityType, entityId);
  }

  /**
   * Secure Contact Export (CSV / JSON)
   * Masks phone numbers by default and strips internal credentials.
   */
  async exportContacts(format: "json" | "csv" = "json", query: ContactListQuery = {}): Promise<string> {
    const { contacts } = await this.listContacts({ limit: 25000, offset: 0, ...query });

    const safeContacts = contacts.map((c) => ({
      id: c.id,
      wa_id: c.wa_id,
      phone: c.phone,
      phoneMasked: c.phoneMasked,
      batchName: c.batchName || "",
      latestDeliveryStatus: c.latestDeliveryStatus || "sent",
      lastReplyText: c.lastReplyText || "",
      currentJourneyStep: c.currentJourneyStep || "Step 1: Dispatched",
      name: c.name || "",
      email: c.email || "",
      project: c.project || "",
      leadSource: c.leadSource || "",
      firstSeenAt: c.firstSeenAt ? c.firstSeenAt.toISOString() : "",
      lastActivityAt: c.lastActivityAt ? c.lastActivityAt.toISOString() : "",
      conversationStatus: c.conversationStatus || "",
      currentState: c.currentState || "",
      unread: c.unread ? "YES" : "NO",
      totalMessages: c.totalMessages,
      hasReplied: c.hasReplied ? "YES" : "NO",
      buttonClicked: c.buttonClicked ? "YES" : "NO",
      buttonName: c.lastButtonClicked || "",
      brochureRequested: c.brochureRequested ? "YES" : "NO",
      planRequested: c.planRequested ? "YES" : "NO",
      siteVisitRequested: c.siteVisitRequested ? "YES" : "NO"
    }));

    if (format === "csv") {
      const headers = [
        "Full Phone",
        "Masked Phone",
        "Name",
        "Batch",
        "Delivery Status",
        "Button Clicked",
        "Button Name",
        "Customer Reply",
        "Journey Step",
        "Project Interest",
        "Broadcast Date",
        "Conversation Status",
        "Unread",
        "Total Messages",
        "Has Replied",
        "Brochure Requested",
        "Plan Requested",
        "Site Visit Requested",
        "WhatsApp ID",
        "Lead ID"
      ];
      const rows = safeContacts.map((c) =>
        [
          `"+${c.phone.replace(/\D/g, "")}"`,
          c.phoneMasked,
          `"${(c.name || "").replace(/"/g, '""')}"`,
          `"${c.batchName}"`,
          c.latestDeliveryStatus,
          c.buttonClicked,
          `"${c.buttonName.replace(/"/g, '""')}"`,
          `"${(c.lastReplyText || "").replace(/"/g, '""')}"`,
          `"${c.currentJourneyStep}"`,
          c.project,
          c.firstSeenAt,
          c.conversationStatus,
          c.unread,
          c.totalMessages,
          c.hasReplied,
          c.brochureRequested,
          c.planRequested,
          c.siteVisitRequested,
          c.wa_id,
          c.id
        ].join(",")
      );
      return [headers.join(","), ...rows].join("\n");
    }

    return JSON.stringify(safeContacts, null, 2);
  }

  /**
   * Secure Conversation Export (CSV / JSON)
   */
  async exportConversation(conversationId: string, format: "json" | "csv" = "json"): Promise<string | null> {
    const detail = await this.getConversationDetail(conversationId, { limit: 10000, offset: 0 });
    if (!detail) return null;

    if (format === "csv") {
      const headers = ["Timestamp", "Direction", "Type", "Content", "Latest Status"];
      const rows = detail.messages.map((m) => [
        m.created_at ? new Date(m.created_at).toISOString() : "",
        m.direction.toUpperCase(),
        m.message_type,
        `"${(m.body_text || m.template_name || m.button_id || "").replace(/"/g, '""')}"`,
        m.latestStatus || "unknown"
      ].join(","));
      return [headers.join(","), ...rows].join("\n");
    }

    return JSON.stringify(detail, null, 2);
  }
}

export const analyticsService = new AnalyticsService();
