import { WebSocket, type RawData } from "ws";
import { Agent, type OnTool } from "../agent/agent.ts";
import type { AskLlm, AskLlmStream } from "../agent/llm.ts";
import type { Database } from "../tools/database.ts";
import type { SmsSender } from "../tools/tool.ts";

export interface SessionLogger {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

export interface ConversationSessionOptions {
  db: Database;
  askLlm: AskLlm;
  askLlmStream?: AskLlmStream;
  onTool?: OnTool;
  now?: () => Date;
  sendSms?: SmsSender;
  fillerDelayMs?: number;
  logger?: SessionLogger;
}

interface SetupMessage {
  type: "setup";
  callSid?: string;
  from?: string;
  to?: string;
  sessionId?: string;
}

interface PromptMessage {
  type: "prompt";
  voicePrompt?: string;
  lang?: string;
  last?: boolean;
}

interface InterruptMessage {
  type: "interrupt";
  utteranceUntilInterrupt?: string;
  durationUntilInterruptMs?: number;
}

interface DtmfMessage {
  type: "dtmf";
  digit?: string;
}

interface ErrorMessage {
  type: "error";
  description?: string;
}

type IncomingRelayMessage =
  | SetupMessage
  | PromptMessage
  | InterruptMessage
  | DtmfMessage
  | ErrorMessage
  | { type: string };

function sendJson(ws: WebSocket, payload: Record<string, unknown>, logger?: SessionLogger): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch (error) {
    logger?.error?.("[voice:ws] failed to send message", error);
  }
}

function rawDataToString(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

/**
 * Attaches Twilio ConversationRelay protocol handling to a single WebSocket connection.
 * Each connection gets its own dedicated Agent instance initialized from `setup`.
 */
export function attachConversationSession(ws: WebSocket, options: ConversationSessionOptions): void {
  const logger: SessionLogger = options.logger ?? {
    info: (...args) => console.log(...args),
    warn: (...args) => console.warn(...args),
    error: (...args) => console.error(...args),
  };

  let callSid: string | undefined;
  let agent: Agent | undefined;
  let activeController: AbortController | undefined;
  let activeTurn: Promise<void> | undefined;
  let activeTurnSeq = 0;
  let pendingInterrupt: { agent: Agent; heard: string } | undefined;
  let pendingPrompt = "";

  const createAgent = (callerPhone?: string): Agent =>
    new Agent({
      db: options.db,
      askLlm: options.askLlm,
      ...(options.askLlmStream && { askLlmStream: options.askLlmStream }),
      ...(options.onTool && { onTool: options.onTool }),
      ...(options.now && { now: options.now }),
      ...(callerPhone && { callerPhone }),
      ...(options.sendSms && { sendSms: options.sendSms }),
    });

  const ensureAgent = (): Agent => {
    if (!agent) agent = createAgent();
    return agent;
  };

  const abortActiveTurn = (): void => {
    if (activeController) {
      activeController.abort();
      activeController = undefined;
    }
  };

  const handlePrompt = (callerWords: string): void => {
    const trimmed = callerWords.trim();
    if (!trimmed) return;

    const previousTurn = activeTurn;
    abortActiveTurn();

    const controller = new AbortController();
    const myTurnSeq = ++activeTurnSeq;
    activeController = controller;
    const currentAgent = ensureAgent();

    activeTurn = (async () => {
      if (previousTurn) {
        try {
          await previousTurn;
        } catch {
          // Previous turn errors are already logged in its own catch block.
        }
      }

      if (controller.signal.aborted || ws.readyState !== WebSocket.OPEN) return;

      let emittedSpokenToken = false;
      try {
        await currentAgent.replyStream(trimmed, {
          onToken: (token) => {
            if (controller.signal.aborted) return;
            emittedSpokenToken = true;
            sendJson(ws, { type: "text", token, last: false }, logger);
          },
          onFiller: (text) => {
            if (controller.signal.aborted) return;
            const padded = text.endsWith(" ") ? text : `${text} `;
            sendJson(ws, { type: "text", token: padded, last: false }, logger);
          },
          ...(options.fillerDelayMs !== undefined && { fillerDelayMs: options.fillerDelayMs }),
          signal: controller.signal,
        });

        if (controller.signal.aborted || ws.readyState !== WebSocket.OPEN) return;

        sendJson(ws, { type: "text", token: "", last: true }, logger);

        const transfer = currentAgent.consumeTransfer();
        if (transfer) {
          sendJson(ws, { type: "end", handoffData: JSON.stringify(transfer) }, logger);
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        logger.error?.("[voice:session] turn failed", { callSid, error });
        sendJson(
          ws,
          { type: "text", token: "I'm sorry, I'm having trouble right now. Could you say that again?", last: true },
          logger,
        );
      } finally {
        if (pendingInterrupt && pendingInterrupt.agent === currentAgent) {
          const { heard } = pendingInterrupt;
          pendingInterrupt = undefined;
          if (emittedSpokenToken) {
            currentAgent.recordInterrupt(heard);
          }
        }
        if (activeTurnSeq === myTurnSeq) {
          activeController = undefined;
          activeTurn = undefined;
        }
      }
    })();
  };

  ws.on("message", (raw) => {
    let message: IncomingRelayMessage;
    try {
      const parsed: unknown = JSON.parse(rawDataToString(raw));
      if (!parsed || typeof parsed !== "object" || typeof (parsed as { type?: unknown }).type !== "string") {
        logger.warn?.("[voice:session] ignoring malformed message", { callSid });
        return;
      }
      message = parsed as IncomingRelayMessage;
    } catch {
      logger.warn?.("[voice:session] ignoring invalid JSON message", { callSid });
      return;
    }

    switch (message.type) {
      case "setup": {
        const setup = message as SetupMessage;
        pendingInterrupt = undefined;
        abortActiveTurn();
        pendingPrompt = "";
        callSid = setup.callSid;
        const callerPhone = typeof setup.from === "string" && setup.from.trim() ? setup.from.trim() : undefined;
        agent = createAgent(callerPhone);
        logger.info?.("[voice:session] call connected", { callSid, hasCallerId: Boolean(callerPhone) });
        break;
      }

      case "prompt": {
        const prompt = message as PromptMessage;
        const text = typeof prompt.voicePrompt === "string" ? prompt.voicePrompt : "";
        if (prompt.last === false) {
          pendingPrompt += (pendingPrompt && text ? " " : "") + text;
          break;
        }
        const combined = pendingPrompt ? `${pendingPrompt} ${text}`.trim() : text;
        pendingPrompt = "";
        handlePrompt(combined);
        break;
      }

      case "interrupt": {
        const interrupt = message as InterruptMessage;
        pendingPrompt = "";
        const heard = typeof interrupt.utteranceUntilInterrupt === "string" ? interrupt.utteranceUntilInterrupt : "";
        const currentAgent = ensureAgent();
        if (activeTurn) {
          pendingInterrupt = { agent: currentAgent, heard };
          abortActiveTurn();
        } else {
          abortActiveTurn();
          currentAgent.recordInterrupt(heard);
        }
        break;
      }

      case "dtmf": {
        const dtmf = message as DtmfMessage;
        if (dtmf.digit === "0") {
          pendingInterrupt = undefined;
          abortActiveTurn();
          pendingPrompt = "";
          const currentAgent = ensureAgent();
          sendJson(
            ws,
            { type: "text", token: "Certainly, I am connecting you to the front desk now.", last: true },
            logger,
          );
          sendJson(
            ws,
            {
              type: "end",
              handoffData: JSON.stringify({
                reason: "Caller pressed 0 for front desk",
                summary: "Caller requested immediate transfer via keypad.",
                roomNumber: currentAgent.verifiedGuest?.room,
                guestName: currentAgent.verifiedGuest?.lastName,
                callerPhone: currentAgent.callerPhone,
              }),
            },
            logger,
          );
        }
        break;
      }

      case "error": {
        const errMsg = message as ErrorMessage;
        logger.error?.("[voice:session] ConversationRelay error", { callSid, description: errMsg.description });
        break;
      }

      default:
        break;
    }
  });

  ws.on("error", (error) => {
    logger.error?.("[voice:ws] socket error", { callSid, error });
    pendingInterrupt = undefined;
    abortActiveTurn();
  });

  ws.on("close", () => {
    pendingInterrupt = undefined;
    abortActiveTurn();
    logger.info?.("[voice:session] call disconnected", { callSid });
  });
}
