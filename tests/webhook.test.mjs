import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import { createApp } from "../dist/src/app.js";
import { env } from "../dist/src/config/env.js";
import {
  shouldTriggerWelcomeAutomation,
  isQrAutomationMessage,
  isWelcomeGreetingOrIntent
} from "../dist/src/routes/webhook.js";
import { AnalyticsService } from "../dist/src/services/analytics-service.js";
import { InMemoryAnalyticsRepository } from "../dist/src/db/repository.js";
import { parseWebhookEvents } from "../dist/src/webhooks/parser.js";

async function withServer(run) {
  const app = createApp();
  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    instance.once("error", reject);
  });

  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Test server did not provide a TCP address.");
    }

    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

function signature(body) {
  return `sha256=${createHmac("sha256", env.metaAppSecret).update(body).digest("hex")}`;
}

function webhookPayload(message) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            field: "messages",
            value: {
              messages: [message]
            }
          }
        ]
      }
    ]
  };
}

test("GET /webhook returns the challenge for a valid verification request", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(env.webhookVerifyToken)}&hub.challenge=challenge-value`
    );

    assert.equal(response.status, 200);
    assert.equal(await response.text(), "challenge-value");
  });
});

test("GET /webhook rejects an invalid verification token", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/webhook?hub.mode=subscribe&hub.verify_token=invalid-token&hub.challenge=challenge-value`
    );

    assert.equal(response.status, 403);
  });
});

test("POST /webhook parses a text message", async () => {
  const body = JSON.stringify(
    webhookPayload({ id: "message-text", from: "test-user", type: "text", text: { body: "Hello" } })
  );
  assert.deepEqual(parseWebhookEvents(JSON.parse(body)), [
    { type: "TEXT", waId: "test-user", messageId: "message-text", text: "Hello" }
  ]);

  await withServer(async (baseUrl) => {
    const deliveryBody = JSON.stringify(
      webhookPayload({ id: "message-status", status: "sent" })
    );
    const response = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": signature(deliveryBody) },
      body: deliveryBody
    });

    assert.equal(response.status, 200);
  });
});

test("POST /webhook parses an interactive button reply", async () => {
  const body = JSON.stringify(
    webhookPayload({
      id: "message-button",
      from: "test-user",
      type: "interactive",
      interactive: { type: "button_reply", button_reply: { id: "button-id" } }
    })
  );
  assert.deepEqual(parseWebhookEvents(JSON.parse(body)), [
    { type: "BUTTON_REPLY", waId: "test-user", messageId: "message-button", buttonId: "button-id" }
  ]);

  await withServer(async (baseUrl) => {
    const deliveryBody = JSON.stringify(
      webhookPayload({ id: "message-status", status: "sent" })
    );
    const response = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": signature(deliveryBody) },
      body: deliveryBody
    });

    assert.equal(response.status, 200);
  });
});

test("POST /webhook parses an interactive list reply", async () => {
  const body = JSON.stringify(
    webhookPayload({
      id: "message-list",
      from: "test-user",
      type: "interactive",
      interactive: { type: "list_reply", list_reply: { id: "row-id" } }
    })
  );
  assert.deepEqual(parseWebhookEvents(JSON.parse(body)), [
    { type: "LIST_REPLY", waId: "test-user", messageId: "message-list", rowId: "row-id" }
  ]);

  await withServer(async (baseUrl) => {
    const deliveryBody = JSON.stringify(
      webhookPayload({ id: "message-status", status: "sent" })
    );
    const response = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": signature(deliveryBody) },
      body: deliveryBody
    });

    assert.equal(response.status, 200);
  });
});

test("parseWebhookEvents captures QR referral metadata and stickers without breaking plain text", () => {
  const qrPayload = webhookPayload({
    id: "msg-qr",
    from: "919825499951",
    type: "text",
    text: { body: "Hello Silverstone Developers! I want to explore your projects." },
    referral: { source_url: "https://wa.me/message/BXLQJCMWGVWKF1", source_type: "post" }
  });
  assert.deepEqual(parseWebhookEvents(qrPayload), [
    {
      type: "TEXT",
      waId: "919825499951",
      messageId: "msg-qr",
      text: "Hello Silverstone Developers! I want to explore your projects.",
      hasReferral: true
    }
  ]);

  const stickerPayload = webhookPayload({
    id: "msg-sticker",
    from: "919913078649",
    type: "sticker",
    sticker: { id: "sticker-123" }
  });
  assert.deepEqual(parseWebhookEvents(stickerPayload), [
    {
      type: "TEXT",
      waId: "919913078649",
      messageId: "msg-sticker",
      text: "[Sticker]"
    }
  ]);
});

test("welcome automation triggers for QR scans, explicit commands, outbound broadcast first replies, and unwelcomed retries", async () => {
  assert.equal(
    isQrAutomationMessage("Hello Silverstone Developers! I want to explore your projects."),
    true
  );

  // QR scan triggers even if contact already received welcome or chatted before
  assert.deepEqual(
    shouldTriggerWelcomeAutomation({
      text: "Hello Silverstone Developers! I want to explore your projects.",
      isFirstInbound: false,
      hasReceivedWelcome: true,
      hasOutboundAfterInbound: true,
      conversationState: "CHAT"
    }),
    { trigger: true, reason: "qr_code" }
  );

  // Referral triggers QR automation even with custom text
  assert.deepEqual(
    shouldTriggerWelcomeAutomation({
      text: "Custom message",
      hasReferral: true,
      isFirstInbound: false,
      hasReceivedWelcome: true
    }),
    { trigger: true, reason: "qr_code" }
  );

  // Explicit commands including typed "More Details" always trigger
  assert.deepEqual(
    shouldTriggerWelcomeAutomation({
      text: "More Details",
      isFirstInbound: false,
      hasReceivedWelcome: true,
      hasOutboundAfterInbound: true
    }),
    { trigger: true, reason: "explicit_command" }
  );

  // First inbound reply after outbound broadcast triggers on ANY message
  const repo = new InMemoryAnalyticsRepository();
  const service = new AnalyticsService(() => repo);
  await service.trackOutboundMessage({
    to: "919825499951",
    waMessageId: "wamid.outbound_broadcast_1",
    messageType: "template",
    templateName: "silverstone_invitation"
  });
  const firstReply = await service.recordInboundMessage({
    waId: "919825499951",
    messageId: "wamid.inbound_1",
    type: "TEXT",
    text: "Hi"
  });
  assert.equal(firstReply.isFirstInbound, true);
  assert.equal(firstReply.hasPriorOutbound, true);
  assert.equal(firstReply.hasReceivedWelcome, false);
  assert.equal(firstReply.hasOutboundAfterInbound, false);

  assert.deepEqual(
    shouldTriggerWelcomeAutomation({
      text: "Hi",
      isFirstInbound: firstReply.isFirstInbound,
      hasReceivedWelcome: firstReply.hasReceivedWelcome,
      hasOutboundAfterInbound: firstReply.hasOutboundAfterInbound
    }),
    { trigger: true, reason: "first_inbound" }
  );

  // Previously silenced retry with no outbound reply yet still recovers and triggers welcome
  assert.deepEqual(
    shouldTriggerWelcomeAutomation({
      text: "Hi",
      isFirstInbound: false,
      hasReceivedWelcome: false,
      hasOutboundAfterInbound: false
    }),
    { trigger: true, reason: "unanswered_welcome" }
  );

  // Ongoing 1-on-1 agent chat stays silent for arbitrary follow-up text
  assert.deepEqual(
    shouldTriggerWelcomeAutomation({
      text: "What is the 4 BHK price?",
      isFirstInbound: false,
      hasReceivedWelcome: true,
      hasOutboundAfterInbound: true
    }),
    { trigger: false, reason: "silent" }
  );
  assert.deepEqual(
    shouldTriggerWelcomeAutomation({
      text: "Call me tomorrow",
      isFirstInbound: true,
      hasReceivedWelcome: false,
      conversationState: "CHAT"
    }),
    { trigger: false, reason: "silent" }
  );
});

test("in-flow greetings and welcome keywords restart welcome flow except during active human chat", async () => {
  for (const phrase of [
    "Hi",
    "Hii!",
    "Hello sir",
    "Hey",
    "Namaste",
    "Home",
    "Back to menu",
    "Details",
    "Projects",
    "Send welcome flow",
    "Hi i want more details"
  ]) {
    assert.equal(isWelcomeGreetingOrIntent(phrase), true, `expected welcome intent for: ${phrase}`);
  }

  for (const nonGreeting of [
    "What is the 4 BHK price?",
    "Can I visit tomorrow at 5pm?",
    "Yes please call me",
    "Thanks"
  ]) {
    assert.equal(isWelcomeGreetingOrIntent(nonGreeting), false, `expected non-welcome for: ${nonGreeting}`);
  }

  // Mid-automation flow (e.g. after viewing project plans or project list): greetings restart Welcome
  for (const msg of ["Hi", "Hii", "Hello!", "Home", "Back", "Details", "Projects"]) {
    assert.deepEqual(
      shouldTriggerWelcomeAutomation({
        text: msg,
        isFirstInbound: false,
        hasReceivedWelcome: true,
        hasOutboundAfterInbound: true,
        isHumanChatActive: false
      }),
      { trigger: true, reason: "in_flow_welcome" }
    );
  }

  // During active 1-on-1 human chat (from DB CHAT_REQUESTED / HUMAN_HANDOFF), greetings stay silent
  // while explicit MENU / START / QR scans still restart automation
  assert.deepEqual(
    shouldTriggerWelcomeAutomation({
      text: "Hi",
      isFirstInbound: false,
      hasReceivedWelcome: true,
      hasOutboundAfterInbound: true,
      isHumanChatActive: true
    }),
    { trigger: false, reason: "silent" }
  );
  assert.deepEqual(
    shouldTriggerWelcomeAutomation({
      text: "Menu",
      isFirstInbound: false,
      hasReceivedWelcome: true,
      hasOutboundAfterInbound: true,
      isHumanChatActive: true
    }),
    { trigger: true, reason: "explicit_command" }
  );
  assert.deepEqual(
    shouldTriggerWelcomeAutomation({
      text: "Hello Silverstone Developers! I want to explore your projects.",
      isFirstInbound: false,
      hasReceivedWelcome: true,
      hasOutboundAfterInbound: true,
      isHumanChatActive: true
    }),
    { trigger: true, reason: "qr_code" }
  );

  // Verify AnalyticsService persists isHumanChatActive accurately across event transitions
  const repo = new InMemoryAnalyticsRepository();
  const service = new AnalyticsService(() => repo);
  await service.recordInboundMessage({
    waId: "919900001111",
    messageId: "wamid.m1",
    type: "TEXT",
    text: "Hi"
  });
  await service.recordEventByWaId("919900001111", "VIEW_PROJECTS_CLICKED");
  const midFlow = await service.recordInboundMessage({
    waId: "919900001111",
    messageId: "wamid.m2",
    type: "TEXT",
    text: "Hi"
  });
  assert.equal(midFlow.isHumanChatActive, false);

  await service.recordEventByWaId("919900001111", "HUMAN_HANDOFF", "CRM_AGENT_REPLY");
  const inHumanChat = await service.recordInboundMessage({
    waId: "919900001111",
    messageId: "wamid.m3",
    type: "TEXT",
    text: "Hi"
  });
  assert.equal(inHumanChat.isHumanChatActive, true);

  await service.recordEventByWaId("919900001111", "MAIN_MENU_VIEWED");
  const backInBot = await service.recordInboundMessage({
    waId: "919900001111",
    messageId: "wamid.m4",
    type: "TEXT",
    text: "Hello"
  });
  assert.equal(backInBot.isHumanChatActive, false);
});
