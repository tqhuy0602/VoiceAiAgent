import { type Content, GoogleGenAI, ThinkingLevel } from "@google/genai";
import { toolDescriptions } from "../tools/index.ts";

/** Sends the conversation to the LLM and returns its answer: words, tool requests, or both. */
export type AskLlm = (systemPrompt: string, conversation: Content[]) => Promise<Content | undefined>;

/** Connects to Gemini, or to a Gemma model, with the settings in .env. */
export function connectLlm(): AskLlm {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("Set GEMINI_API_KEY in .env (see .env.example).");
  const model = process.env.LLM_MODEL || "gemini-3.5-flash-lite";
  // Retries cover short rate limits. A caller will not wait for more than a few seconds.
  const ai = new GoogleGenAI({ apiKey, httpOptions: { retryOptions: { attempts: 3 } } });

  return async (systemPrompt, conversation) => {
    const response = await ai.models.generateContent({
      model,
      contents: conversation,
      config: {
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
      },
    });
    return response.candidates?.[0]?.content;
  };
}
