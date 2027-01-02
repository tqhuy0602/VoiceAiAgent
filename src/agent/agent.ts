import type { Content, Part } from "@google/genai";
import type { Database } from "../tools/database.ts";
import { callTool, type ToolResult } from "../tools/index.ts";
import type { Call, SmsSender, TransferRequest } from "../tools/tool.ts";
import type { AskLlm, AskLlmStream } from "./llm.ts";
import { systemPrompt } from "./prompt.ts";

/** Stops an LLM that keeps asking for tools without ever answering the caller. */
const MAX_STEPS = 8;
const DEFAULT_FILLER_DELAY_MS = 700;
const FALLBACK_REPLY = "I'm sorry, I didn't get that. Could you say it again?";

export type OnTool = (name: string, input: unknown, answer: ToolResult) => void;

export interface ReplyStreamOptions {
  onToken: (token: string) => void;
  onFiller?: (text: string) => void;
  fillerDelayMs?: number;
  signal?: AbortSignal;
}

type ToolCallRequest = { id?: string; name?: string; args?: Record<string, unknown> };

function fillerForTool(name: string): string {
  switch (name) {
    case "check_rooms":
      return "One moment while I check our rooms for you.";
    case "get_bookings":
      return "One moment while I look up your booking.";
    case "get_menu":
      return "One moment while I check the menu for you.";
    case "check_guest":
    case "get_orders":
      return "One moment while I check your details.";
    case "create_booking":
    case "cancel_booking":
      return "One moment while I update your reservation.";
    case "create_order":
    case "update_order":
    case "cancel_order":
      return "One moment while I update your order.";
    case "transfer_call":
      return "One moment while I connect you to the front desk.";
    default:
      return "One moment while I check that for you.";
  }
}

function isPlainTextPart(part: Part): boolean {
  const keys = Object.keys(part);
  return typeof part.text === "string" && keys.every((k) => k === "text" || k === "thought");
}

function appendPart(parts: Part[], next: Part): void {
  const prev = parts.at(-1);
  if (prev && isPlainTextPart(prev) && isPlainTextPart(next) && Boolean(prev.thought) === Boolean(next.thought)) {
    prev.text = `${prev.text ?? ""}${next.text ?? ""}`;
    return;
  }
  parts.push(next);
}

/** The agent for one phone call. It keeps the conversation and runs the tools that the LLM asks for. */
export class Agent {
  readonly #askLlm: AskLlm;
  readonly #askLlmStream: AskLlmStream | undefined;
  readonly #onTool: OnTool | undefined;
  readonly #call: Call;
  readonly #prompt: string;
  readonly #conversation: Content[] = [];

  constructor(options: {
    db: Database;
    askLlm: AskLlm;
    askLlmStream?: AskLlmStream;
    onTool?: OnTool;
    now?: () => Date;
    callerPhone?: string;
    sendSms?: SmsSender;
  }) {
    this.#askLlm = options.askLlm;
    this.#askLlmStream = options.askLlmStream;
    this.#onTool = options.onTool;
    this.#prompt = systemPrompt(
      options.now?.() ?? new Date(),
      options.callerPhone ? { callerPhone: options.callerPhone } : undefined,
    );
    this.#call = {
      db: options.db,
      turn: 0,
      ...(options.now && { now: options.now }),
      ...(options.callerPhone && { callerPhone: options.callerPhone }),
      ...(options.sendSms && { sendSms: options.sendSms }),
    };
  }

  get callerPhone(): string | undefined {
    return this.#call.callerPhone;
  }

  get verifiedGuest(): { id: number; room: string; lastName: string } | undefined {
    return this.#call.guest ? { ...this.#call.guest } : undefined;
  }

  consumeTransfer(): TransferRequest | undefined {
    const request = this.#call.transferRequest;
    this.#call.transferRequest = undefined;
    return request;
  }

  /** Updates the latest model text turn so the LLM knows where the caller interrupted. */
  recordInterrupt(utteranceUntilInterrupt: string): void {
    const heard = utteranceUntilInterrupt.trim();
    const replacement = heard
      ? `${heard} [caller interrupted here]`
      : "[caller interrupted before hearing the reply]";

    for (let i = this.#conversation.length - 1; i >= 0; i--) {
      const entry = this.#conversation[i];
      if (!entry?.parts?.length) continue;
      if (entry.role === "user" && entry.parts.some((part) => typeof part.text === "string")) return;
      if (entry.role !== "model") continue;
      const hasSpokenText = entry.parts.some((part) => !part.thought && typeof part.text === "string");
      if (!hasSpokenText) continue;

      const kept = entry.parts.filter((part) => part.thought || part.functionCall !== undefined);
      entry.parts = [...kept, { text: replacement }];
      return;
    }
  }

  /** Takes what the caller said and returns what to say back. */
  async reply(callerWords: string): Promise<string> {
    this.#call.turn += 1;
    this.#conversation.push({ role: "user", parts: [{ text: callerWords }] });

    for (let step = 0; step < MAX_STEPS; step++) {
      // 1. The LLM reads the conversation and decides what to do.
      const answer = await this.#askLlm(this.#prompt, this.#conversation);
      const parts = answer?.parts ?? [];
      if (!parts.length) break;
      this.#conversation.push({ role: "model", parts });

      // 2. No tool requested: its words are for the caller.
      const requests = parts.flatMap((part) => part.functionCall ?? []);
      if (!requests.length) {
        const words = parts.filter((part) => !part.thought).map((part) => part.text ?? "").join("").trim();
        if (words) return words;
        break;
      }

      // 3. Run each tool, one at a time, and give the results back to the LLM.
      const results: Part[] = [];
      for (const { id, name = "", args = {} } of requests) {
        const result = await callTool(name, args, this.#call);
        this.#onTool?.(name, args, result);
        results.push({ functionResponse: { ...(id && { id }), name, response: { ...result } } });
      }
      this.#conversation.push({ role: "user", parts: results });
    }
    return FALLBACK_REPLY;
  }

  /** Streams spoken tokens as they arrive, with optional tool-wait filler and abort handling. */
  async replyStream(callerWords: string, options: ReplyStreamOptions): Promise<string> {
    this.#call.turn += 1;
    this.#conversation.push({ role: "user", parts: [{ text: callerWords }] });

    const { onToken, onFiller, signal } = options;
    const fillerDelayMs = options.fillerDelayMs ?? DEFAULT_FILLER_DELAY_MS;
    let fillerSent = false;

    for (let step = 0; step < MAX_STEPS; step++) {
      if (signal?.aborted) return "";

      let parts: Part[] = [];
      let requests: ToolCallRequest[] = [];
      let spokenText = "";

      if (this.#askLlmStream) {
        try {
          const stream = this.#askLlmStream(
            this.#prompt,
            this.#conversation,
            signal ? { signal } : undefined,
          );
          for await (const chunk of stream) {
            if (signal?.aborted) break;

            if (chunk.content?.parts?.length) {
              for (const part of chunk.content.parts) {
                appendPart(parts, structuredClone(part));
              }
            } else {
              if (typeof chunk.text === "string" && chunk.text.length > 0) {
                appendPart(parts, {
                  text: chunk.text,
                  ...(chunk.thought !== undefined && { thought: chunk.thought }),
                });
              }
              if (chunk.functionCalls?.length) {
                for (const fc of chunk.functionCalls) {
                  parts.push({
                    functionCall: {
                      ...(fc.id !== undefined && { id: fc.id }),
                      ...(fc.name !== undefined && { name: fc.name }),
                      ...(fc.args !== undefined && { args: fc.args }),
                    },
                  });
                }
              }
            }

            if (chunk.functionCalls?.length) {
              requests.push(...chunk.functionCalls);
            } else if (chunk.text === undefined && chunk.content?.parts?.length) {
              for (const part of chunk.content.parts) {
                if (part.functionCall) {
                  requests.push({
                    ...(part.functionCall.id !== undefined && { id: part.functionCall.id }),
                    ...(part.functionCall.name !== undefined && { name: part.functionCall.name }),
                    ...(part.functionCall.args !== undefined && { args: part.functionCall.args }),
                  });
                } else if (!part.thought && part.text) {
                  spokenText += part.text;
                  onToken(part.text);
                }
              }
            }

            if (typeof chunk.text === "string" && chunk.text.length > 0 && !chunk.thought) {
              spokenText += chunk.text;
              onToken(chunk.text);
            }
          }
        } catch (err) {
          if (signal?.aborted) {
            if (parts.length > 0) {
              this.#conversation.push({ role: "model", parts });
            }
            return spokenText.trim();
          }
          throw err;
        }

        if (parts.length > 0) {
          this.#conversation.push({ role: "model", parts });
        }
        if (signal?.aborted) return spokenText.trim();
        if (!parts.length) break;

        if (!requests.length) {
          const words = spokenText.trim();
          if (words) return words;
          break;
        }
      } else {
        const answer = await this.#askLlm(this.#prompt, this.#conversation);
        if (signal?.aborted) return "";
        parts = answer?.parts ?? [];
        if (!parts.length) break;
        this.#conversation.push({ role: "model", parts });

        requests = parts.flatMap((part) => part.functionCall ?? []);
        if (!requests.length) {
          const words = parts.filter((part) => !part.thought).map((part) => part.text ?? "").join("").trim();
          if (words) {
            if (!signal?.aborted) onToken(words);
            return words;
          }
          break;
        }
      }

      // Run tool calls, optionally emitting a brief filler if tools take longer than fillerDelayMs.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clearFillerTimer = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      };

      if (!fillerSent && onFiller && !signal?.aborted) {
        const phrase = fillerForTool(requests[0]?.name ?? "");
        timer = setTimeout(() => {
          timer = undefined;
          if (!fillerSent && !signal?.aborted) {
            fillerSent = true;
            onFiller(phrase);
          }
        }, fillerDelayMs);
        signal?.addEventListener("abort", clearFillerTimer, { once: true });
      }

      const results: Part[] = [];
      try {
        for (const { id, name = "", args = {} } of requests) {
          if (signal?.aborted) {
            results.push({
              functionResponse: {
                ...(id && { id }),
                name,
                response: { ok: false, error: "Interrupted by caller." },
              },
            });
            continue;
          }
          const result = await callTool(name, args, this.#call);
          this.#onTool?.(name, args, result);
          results.push({ functionResponse: { ...(id && { id }), name, response: { ...result } } });
        }
      } finally {
        clearFillerTimer();
        signal?.removeEventListener("abort", clearFillerTimer);
      }

      this.#conversation.push({ role: "user", parts: results });
      if (signal?.aborted) return spokenText.trim();
    }

    if (signal?.aborted) return "";
    onToken(FALLBACK_REPLY);
    return FALLBACK_REPLY;
  }
}
