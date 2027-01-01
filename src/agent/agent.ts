import type { Content, Part } from "@google/genai";
import type { Database } from "../tools/database.ts";
import { callTool, type ToolResult } from "../tools/index.ts";
import type { Call, SmsSender } from "../tools/tool.ts";
import type { AskLlm } from "./llm.ts";
import { systemPrompt } from "./prompt.ts";

/** Stops an LLM that keeps asking for tools without ever answering the caller. */
const MAX_STEPS = 8;

export type OnTool = (name: string, input: unknown, answer: ToolResult) => void;

/** The agent for one phone call. It keeps the conversation and runs the tools that the LLM asks for. */
export class Agent {
  readonly #askLlm: AskLlm;
  readonly #onTool: OnTool | undefined;
  readonly #call: Call;
  readonly #prompt: string;
  readonly #conversation: Content[] = [];

  constructor(options: { db: Database; askLlm: AskLlm; onTool?: OnTool; now?: () => Date; sendSms?: SmsSender }) {
    this.#askLlm = options.askLlm;
    this.#onTool = options.onTool;
    this.#prompt = systemPrompt(options.now?.() ?? new Date());
    this.#call = {
      db: options.db,
      turn: 0,
      ...(options.now && { now: options.now }),
      ...(options.sendSms && { sendSms: options.sendSms }),
    };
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
    return "I'm sorry, I didn't get that. Could you say it again?";
  }
}
