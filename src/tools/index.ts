import { z } from "zod";
import { cancelBooking } from "./cancel-booking.ts";
import { cancelOrder } from "./cancel-order.ts";
import { checkGuest } from "./check-guest.ts";
import { checkRooms } from "./check-rooms.ts";
import { createBooking } from "./create-booking.ts";
import { createOrder } from "./create-order.ts";
import { getBookings } from "./get-bookings.ts";
import { getMenu } from "./get-menu.ts";
import { getOrders } from "./get-orders.ts";
import { type Call, ToolRefusal } from "./tool.ts";
import { transferCall } from "./transfer-call.ts";
import { updateOrder } from "./update-order.ts";

export const tools = [
  getMenu,
  checkGuest,
  createOrder,
  getOrders,
  updateOrder,
  cancelOrder,
  checkRooms,
  createBooking,
  getBookings,
  cancelBooking,
  transferCall,
];

/** The list of tools to send to the LLM, so that it knows what it can ask for. */
export const toolDescriptions = tools.map(({ name, description, schema }) => ({
  name,
  description,
  input_schema: z.toJSONSchema(schema, { io: "input" }),
}));

export type ToolResult = { ok: true; result: unknown } | { ok: false; error: string };

/** Runs the tool that the LLM asked for. Problems are returned, not thrown, so the call can go on. */
export async function callTool(name: string, input: unknown, call: Call): Promise<ToolResult> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return { ok: false, error: `There is no tool named ${name}.` };

  try {
    return { ok: true, result: await tool.run(input, call) };
  } catch (error) {
    if (error instanceof ToolRefusal) return { ok: false, error: error.message };
    if (error instanceof z.ZodError) return { ok: false, error: `Invalid input. ${z.prettifyError(error)}` };
    console.error(`${name} failed:`, error);
    return { ok: false, error: "The hotel system has a problem. Apologize to the caller." };
  }
}
