import { Router, type Request } from "express";

import { env } from "../config/env.js";
import { routeButtonAction } from "../flows/actions.js";
import { enqueueConversationAction } from "../flows/conversation-queue.js";
import { getConversationState } from "../flows/conversation-state.js";
import { projectIdFromTrigger, sendProjectDetails } from "../flows/projects.js";
import { continueSiteVisitBooking } from "../flows/site-visit.js";
import { acceptIncomingMessage } from "../webhooks/dedupe.js";
import { sendWelcomeFlow } from "../flows/welcome.js";
import { parseWebhookEvents } from "../webhooks/parser.js";
import { isValidWebhookSignature } from "../webhooks/signature.js";
import { analyticsService } from "../services/analytics-service.js";

const EXPLICIT_WELCOME_COMMANDS = new Set([
  "MENU",
  "START",
  "MAIN MENU",
  "HELP",
  "MORE DETAILS",
  "VIEW DETAILS",
  "WELCOME",
  "RESTART"
]);

/** Detects messages sent by scanning Silverstone's WhatsApp QR deep link or referral payload. */
export function isQrAutomationMessage(text: string, hasReferral?: boolean): boolean {
  if (hasReferral) {
    return true;
  }
  const normalized = text.trim().replace(/\s+/g, " ").toUpperCase();
  if (!normalized) {
    return false;
  }
  return normalized.includes("SILVERSTONE DEVELOPERS") && normalized.includes("EXPLORE YOUR PROJECTS");
}

/**
 * Decides whether an inbound free-text message should launch the welcome automation.
 * Triggers on QR scans, explicit welcome/menu commands, any user's first inbound reply
 * (including broadcast/outbound recipients), or prior silenced inquiries with no reply yet.
 */
export function shouldTriggerWelcomeAutomation(params: {
  text: string;
  hasReferral?: boolean;
  isFirstInbound?: boolean;
  hasReceivedWelcome?: boolean;
  hasOutboundAfterInbound?: boolean;
  conversationState?: string;
}): {
  trigger: boolean;
  reason: "qr_code" | "explicit_command" | "first_inbound" | "unanswered_welcome" | "silent";
} {
  if (isQrAutomationMessage(params.text, params.hasReferral)) {
    return { trigger: true, reason: "qr_code" };
  }

  const normalized = params.text.trim().replace(/\s+/g, " ").toUpperCase();
  if (EXPLICIT_WELCOME_COMMANDS.has(normalized)) {
    return { trigger: true, reason: "explicit_command" };
  }

  if (params.conversationState === "CHAT" || params.conversationState === "CALL") {
    return { trigger: false, reason: "silent" };
  }

  if (params.isFirstInbound && !params.hasReceivedWelcome) {
    return { trigger: true, reason: "first_inbound" };
  }

  if (!params.hasReceivedWelcome && !params.hasOutboundAfterInbound) {
    return { trigger: true, reason: "unanswered_welcome" };
  }

  return { trigger: false, reason: "silent" };
}

export const webhookRouter = Router();

webhookRouter.get("/webhook", (request, response) => {
  const mode = request.query["hub.mode"];
  const token = request.query["hub.verify_token"];
  const challenge = request.query["hub.challenge"];

  if (
    mode === "subscribe" &&
    token === env.webhookVerifyToken &&
    typeof challenge === "string"
  ) {
    response.status(200).send(challenge);
    return;
  }

  response.sendStatus(403);
});

webhookRouter.post("/webhook", async (request, response) => {
  const signature = request.header("x-hub-signature-256");
  console.info("[WEBHOOK] POST RECEIVED");
  console.info(`timestamp: ${new Date().toISOString()}`);
  console.info(`content-type: ${request.header("content-type") ?? "MISSING"}`);
  console.info(`content-length: ${request.header("content-length") ?? "MISSING"}`);
  console.info(`x-hub-signature-256: ${signature ? "PRESENT" : "MISSING"}`);

  const rawBody = (request as Request & { rawBody?: Buffer }).rawBody;

  if (!rawBody || !isValidWebhookSignature(rawBody, signature, env.metaAppSecret)) {
    console.info("[WEBHOOK] SIGNATURE INVALID");
    response.sendStatus(401);
    return;
  }

  console.info("[WEBHOOK] SIGNATURE VALID");
  // Immediately return HTTP 200 OK to Meta
  response.sendStatus(200);

  // Process events asynchronously
  setImmediate(async () => {
    try {
      const events = parseWebhookEvents(request.body);

      for (const event of events) {
        console.info(`WHATSAPP EVENT TYPE: ${event.type}`);

        if (event.type === "STATUS") {
          try {
            await analyticsService.recordStatusEvent(event);
          } catch (err) {
            console.error("Failed to record status event", err);
          }
          continue;
        }

        if (!acceptIncomingMessage(event.messageId)) {
          console.info("[WEBHOOK] DUPLICATE MESSAGE IGNORED");
          continue;
        }

        let inboundData: Awaited<ReturnType<typeof analyticsService.recordInboundMessage>> | undefined;
        try {
          const isQrLead =
            event.type === "TEXT" && isQrAutomationMessage(event.text, event.hasReferral);
          inboundData = await analyticsService.recordInboundMessage({
            waId: event.waId,
            from: event.from || event.waId,
            messageId: event.messageId,
            type: event.type,
            text: event.type === "TEXT" ? event.text : undefined,
            buttonId: event.type === "BUTTON_REPLY" ? event.buttonId : undefined,
            rowId: event.type === "LIST_REPLY" ? event.rowId : undefined,
            timestamp: event.timestamp,
            profileName: event.profileName,
            ...(isQrLead ? { leadSource: "inbound_qr" } : {})
          });
        } catch (err) {
          console.error("Failed to record inbound message", err);
        }

        if (inboundData?.isDuplicate) {
          console.info("[WEBHOOK] DUPLICATE MESSAGE IGNORED");
          continue;
        }

        if (event.type === "TEXT") {
          console.info("[WEBHOOK] TEXT EVENT RECEIVED");
          console.info("[FLOW] TEXT ROUTED");

          const trimmedText = event.text.trim().toUpperCase();
          if (trimmedText === "STOP" || trimmedText === "UNSUBSCRIBE" || trimmedText === "OPT OUT") {
            if (inboundData) {
              await analyticsService.recordOptOut(inboundData.contact.id, inboundData.conversation.id);
            }
            continue;
          }

          try {
            if (await enqueueConversationAction(event.waId, () => continueSiteVisitBooking(event.waId, event.text))) {
              continue;
            }
          } catch {
            console.error("Site visit form response failed");
            continue;
          }
          const projectId = projectIdFromTrigger(event.text);
          if (projectId) {
            console.info("[ACTION] PROJECT SELECTED");
            console.info(`[ACTION] PROJECT:${projectId}`);
            if (inboundData) {
              await analyticsService.recordConversationEvent(
                inboundData.conversation.id,
                inboundData.contact.id,
                "PROJECT_SELECTED",
                projectId,
                projectId
              );
            }
            try {
              await enqueueConversationAction(event.waId, () => sendProjectDetails(event.waId, projectId));
            } catch (error: unknown) {
              const message = error instanceof Error ? error.message : "Unknown project flow error.";
              console.error("Project details flow failed", message);
            }
          } else {
            const decision = shouldTriggerWelcomeAutomation({
              text: event.text,
              hasReferral: event.hasReferral,
              isFirstInbound: inboundData?.isFirstInbound,
              hasReceivedWelcome: inboundData?.hasReceivedWelcome,
              hasOutboundAfterInbound: inboundData?.hasOutboundAfterInbound,
              conversationState: getConversationState(event.waId)?.state
            });

            if (decision.trigger) {
              console.info(
                `[FLOW] TRIGGERING WELCOME AUTOMATION (reason=${decision.reason}) for ${event.waId}`
              );
              if (inboundData) {
                await analyticsService.recordConversationEvent(
                  inboundData.conversation.id,
                  inboundData.contact.id,
                  "MAIN_MENU_VIEWED"
                );
              }
              try {
                await enqueueConversationAction(event.waId, () => sendWelcomeFlow(event.waId));
              } catch (flowErr: any) {
                console.error("Welcome flow failed:", flowErr.message);
              }
            } else {
              console.info(
                `[FLOW] BOT SILENT: Message from ${event.waId} ("${event.text.substring(0, 30)}...") preserved for human agent reply.`
              );
            }
          }
          continue;
        }

        if (event.type === "BUTTON_REPLY") {
          console.info("[WEBHOOK] BUTTON_REPLY RECEIVED");
          console.info(`[LIVE] BUTTON ID: ${event.buttonId}`);
          if (inboundData) {
            await analyticsService.recordConversationEvent(
              inboundData.conversation.id,
              inboundData.contact.id,
              "BUTTON_CLICKED",
              event.buttonId,
              inboundData.conversation.project_id || undefined
            );
          }
          try {
            await enqueueConversationAction(event.waId, () => routeButtonAction(event.waId, event.buttonId));
          } catch {
            console.error("Button action failed");
          }
          continue;
        }

        if (event.type === "LIST_REPLY") {
          console.info("[WEBHOOK] LIST_REPLY RECEIVED");
          console.info("[LIVE] PROJECT ACTION RECEIVED");
          const projectId = projectIdFromTrigger(event.rowId);
          if (projectId) {
            console.info("[ACTION] PROJECT SELECTED");
            console.info(`[ACTION] PROJECT:${projectId}`);
            if (inboundData) {
              await analyticsService.recordConversationEvent(
                inboundData.conversation.id,
                inboundData.contact.id,
                "PROJECT_SELECTED",
                projectId,
                projectId
              );
            }
            try {
              await enqueueConversationAction(event.waId, () => sendProjectDetails(event.waId, projectId));
            } catch {
              console.error("Project list action failed");
            }
          } else {
            try {
              await enqueueConversationAction(event.waId, () => routeButtonAction(event.waId, event.rowId));
            } catch {
              console.error("List action failed");
            }
          }
        }
      }
    } catch (err) {
      console.error("[WEBHOOK] Error during async event processing:", err);
    }
  });
});
