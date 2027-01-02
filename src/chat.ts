// Talk to the agent by typing, without a phone. Orders are saved in Supabase for real.
import { createInterface } from "node:readline/promises";
import { Agent } from "./agent/agent.ts";
import { connectLlm } from "./agent/llm.ts";
import { connectDatabase } from "./tools/database.ts";

const agent = new Agent({
  db: connectDatabase(),
  askLlm: connectLlm(),
  onTool: (name, input, answer) => {
    console.log(`  -> ${name} ${JSON.stringify(input)}`);
    console.log(`  <- ${JSON.stringify(answer)}`);
  },
});

console.log(
  'You are the caller. Type "bye" to hang up.\n\nAgent: Good day, thank you for calling The Harbor Grand. How may I help you?',
);
const terminal = createInterface({ input: process.stdin, output: process.stdout, prompt: "You: " });
let open = true;
terminal.on("close", () => (open = false));
terminal.prompt();
for await (const line of terminal) {
  const words = line.trim();
  if (words.toLowerCase() === "bye") break;
  if (words) {
    const started = Date.now();
    try {
      const reply = await agent.reply(words);
      console.log(`Agent: ${reply}  (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    } catch (error) {
      console.error("The LLM did not answer:", error instanceof Error ? error.message : error);
    }
  }
  if (open) terminal.prompt();
}
terminal.close();
