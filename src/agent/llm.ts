import { type Content, type GenerateContentConfig, GoogleGenAI, type Part, ThinkingLevel } from "@google/genai";
import { toolDescriptions } from "../tools/index.ts";

/** Sends the conversation to the LLM and returns its answer: words, tool requests, or both. */
export type AskLlm = (systemPrompt: string, conversation: Content[]) => Promise<Content | undefined>;

export type LlmStreamChunk = {
  text?: string;
  thought?: boolean;
  functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>;
  content?: Content;
};

export type AskLlmStream = (
  systemPrompt: string,
  conversation: Content[],
  options?: { signal?: AbortSignal },
) => AsyncIterable<LlmStreamChunk>;

function createClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("Set GEMINI_API_KEY in .env (see .env.example).");
  const model = process.env.LLM_MODEL || "gemini-3.5-flash-lite";
  // Retries cover short rate limits. A caller will not wait for more than a few seconds.
  const ai = new GoogleGenAI({ apiKey, httpOptions: { retryOptions: { attempts: 3 } } });
  return { ai, model };
}

function buildConfig(systemPrompt: string, signal?: AbortSignal): GenerateContentConfig {
  return {
    ...(signal && { abortSignal: signal }),
    systemInstruction: systemPrompt,
    tools: [
      {
        functionDeclarations: toolDescriptions.map(({ name, description, input_schema }) => ({
          name,
          description,
          parametersJsonSchema: input_schema,
        })),
      },
    ],
    // Callers are waiting, so think as little as possible.
    thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
  };
}

/** Connects to Gemini, or to a Gemma model, with the settings in .env. */
export function connectLlm(): AskLlm {
  const { ai, model } = createClient();

  return async (systemPrompt, conversation) => {
    const response = await ai.models.generateContent({
      model,
      contents: conversation,
      config: buildConfig(systemPrompt),
    });
    return response.candidates?.[0]?.content;
  };
}

/** Connects to Gemini with streaming tokens for low-latency voice replies. */
export function connectLlmStream(): AskLlmStream {
  const { ai, model } = createClient();

  return async function* (systemPrompt, conversation, options) {
    if (options?.signal?.aborted) return;
    const stream = await ai.models.generateContentStream({
      model,
      contents: conversation,
      config: buildConfig(systemPrompt, options?.signal),
    });

    for await (const response of stream) {
      if (options?.signal?.aborted) return;
      const content = response.candidates?.[0]?.content;
      const role = content?.role ?? "model";
      const parts = content?.parts ?? [];
      const fnParts: Part[] = [];
      const functionCalls: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> = [];
      let yielded = false;

      for (const part of parts) {
        if (part.functionCall) {
          fnParts.push(part);
          functionCalls.push({
            ...(part.functionCall.id !== undefined && { id: part.functionCall.id }),
            ...(part.functionCall.name !== undefined && { name: part.functionCall.name }),
            ...(part.functionCall.args !== undefined && { args: part.functionCall.args }),
          });
        } else if (typeof part.text === "string" && part.text.length > 0) {
          yield {
            text: part.text,
            ...(part.thought !== undefined && { thought: part.thought }),
            content: { role, parts: [part] },
          };
          yielded = true;
        }
      }

      if (functionCalls.length > 0) {
        yield {
          functionCalls,
          content: { role, parts: fnParts },
        };
      } else if (!yielded && content) {
        yield { content };
      }
    }
  };
}
