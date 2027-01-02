import type { Database } from "../tools/database.ts";

const DEFAULT_HINT = "The Harbor Grand";
const DEFAULT_WELCOME_GREETING = "Good day, thank you for calling The Harbor Grand. How may I help you?";

export interface HandoffData {
  reason?: string;
  summary?: string;
  roomNumber?: string;
  guestName?: string;
  callerPhone?: string;
}

/** Escapes XML text and attribute special characters. */
export function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * Loads available menu item and room type names as speech-recognition hints for ConversationRelay.
 * Fails soft to "The Harbor Grand" on any database error so incoming calls still connect.
 */
export async function loadSpeechHints(db: Database): Promise<string> {
  const hints = new Set<string>([DEFAULT_HINT]);
  try {
    const [menuRes, roomRes] = await Promise.all([
      db.from("menu_items").select("name").eq("is_available", true),
      db.from("room_types").select("name").eq("is_available", true),
    ]);
    if (!menuRes.error && Array.isArray(menuRes.data)) {
      for (const row of menuRes.data) {
        const name = typeof row.name === "string" ? row.name.trim() : "";
        if (name) hints.add(name);
      }
    }
    if (!roomRes.error && Array.isArray(roomRes.data)) {
      for (const row of roomRes.data) {
        const name = typeof row.name === "string" ? row.name.trim() : "";
        if (name) hints.add(name);
      }
    }
  } catch {
    return DEFAULT_HINT;
  }
  return [...hints].join(", ");
}

/** Builds the TwiML response that connects an incoming call to Twilio ConversationRelay. */
export function conversationRelayTwiml(options: {
  wsUrl: string;
  actionUrl: string;
  hints?: string;
  welcomeGreeting?: string;
}): string {
  const welcomeGreeting = options.welcomeGreeting ?? DEFAULT_WELCOME_GREETING;
  const hints = options.hints?.trim() || DEFAULT_HINT;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Response>` +
    `<Connect action="${escapeXml(options.actionUrl)}">` +
    `<ConversationRelay` +
    ` url="${escapeXml(options.wsUrl)}"` +
    ` welcomeGreeting="${escapeXml(welcomeGreeting)}"` +
    ` dtmfDetection="true"` +
    ` interruptible="true"` +
    ` hints="${escapeXml(hints)}" />` +
    `</Connect>` +
    `</Response>`
  );
}

/** Safely parses JSON HandoffData sent by Twilio to the Connect action webhook. */
export function parseHandoffData(raw?: string): HandoffData | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const data: HandoffData = {};
    if (typeof record.reason === "string") data.reason = record.reason;
    if (typeof record.summary === "string") data.summary = record.summary;
    if (typeof record.roomNumber === "string") data.roomNumber = record.roomNumber;
    if (typeof record.guestName === "string") data.guestName = record.guestName;
    if (typeof record.callerPhone === "string") data.callerPhone = record.callerPhone;
    return data;
  } catch {
    return undefined;
  }
}

/**
 * Builds the TwiML response for POST /voice/handoff after ConversationRelay ends.
 * Logs any parsed handoff summary for front desk staff and dials FRONT_DESK_PHONE when configured.
 */
export function handoffTwiml(options: {
  handoffDataRaw?: string;
  frontDeskPhone?: string;
  onLog?: (data: HandoffData) => void;
}): string {
  const handoff = parseHandoffData(options.handoffDataRaw);
  if (handoff) {
    if (options.onLog) {
      options.onLog(handoff);
    } else {
      console.log("[voice:handoff]", JSON.stringify(handoff));
    }
  }

  const frontDeskPhone = options.frontDeskPhone?.trim();
  if (frontDeskPhone) {
    return (
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<Response>` +
      `<Say>Connecting you to the front desk now.</Say>` +
      `<Dial><Number>${escapeXml(frontDeskPhone)}</Number></Dial>` +
      `</Response>`
    );
  }

  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Response>` +
    `<Say>I have noted your request for the front desk. Please call back or speak with reception on arrival.</Say>` +
    `<Hangup/>` +
    `</Response>`
  );
}
