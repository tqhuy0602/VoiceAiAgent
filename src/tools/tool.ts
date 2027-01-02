import { z } from "zod";
import type { Database } from "./database.ts";

export interface PendingConfirmation {
  details: string;
  turn: number;
}

export interface SmsDelivery {
  sent: boolean;
  mocked: boolean;
  provider: string;
  preview: string;
}

export type SmsSender = (to: string, body: string) => Promise<SmsDelivery>;

/** What the tools remember during one phone call. */
export interface Call {
  db: Database;
  /** How many times the caller has spoken. The agent adds 1 each time. */
  turn: number;
  /** Set by check_guest. */
  guest?: { id: number; room: string; lastName: string };
  /** The order last read back to the caller, waiting for a yes. */
  pendingOrder?: PendingConfirmation;
  /** The order change last read back to the caller, waiting for a yes. */
  pendingOrderUpdate?: PendingConfirmation;
  /** The room booking last read back to the caller, waiting for a yes. */
  pendingBooking?: PendingConfirmation;
  /** The booking the caller was last asked about canceling, waiting for a yes. */
  pendingCancellation?: PendingConfirmation;
  /** Not used yet. SMS will be added later. */
  sendSms?: SmsSender;
  /** Optional clock override for deterministic date checks in tests. */
  now?: () => Date;
}

export interface Tool {
  name: string;
  /** Tells the LLM what the tool does and when to use it. */
  description: string;
  /** The input the LLM must provide. */
  schema: z.ZodType;
  run(input: unknown, call: Call): Promise<unknown>;
}

/** The request is not allowed. The LLM gets the message and explains it to the caller. */
export class ToolRefusal extends Error {}

/** Creates a tool that checks its input against the schema before it runs. */
export function defineTool<S extends z.ZodType>(tool: {
  name: string;
  description: string;
  schema: S;
  run(input: z.infer<S>, call: Call): Promise<unknown>;
}): Tool {
  return { ...tool, run: async (input, call) => tool.run(tool.schema.parse(input), call) };
}

export function requireGuest(call: Call) {
  if (!call.guest) throw new ToolRefusal("Check the guest first, with check_guest.");
  return call.guest;
}
