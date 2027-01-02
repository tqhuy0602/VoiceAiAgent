import { z } from "zod";
import { defineTool } from "./tool.ts";

export const transferCall = defineTool({
  name: "transfer_call",
  description:
    "Transfer the caller to the hotel front desk when they ask to speak with a person or have a request outside room service food orders and room bookings.",
  schema: z.object({
    reason: z.string().trim().min(2).describe("Short reason for transferring the call"),
    summary: z.string().trim().min(5).describe("Concise one-sentence summary of what the caller needs for the front desk"),
    guest_name: z.string().trim().optional().describe("Guest name if known"),
  }),

  async run({ reason, summary, guest_name }, call) {
    const guestName = guest_name || call.guest?.lastName;
    const roomNumber = call.guest?.room;
    call.transferRequest = {
      reason,
      summary,
      ...(guestName && { guestName }),
      ...(roomNumber && { roomNumber }),
    };

    return {
      transferring: true,
      reason,
      summary,
      next: "Tell the caller briefly that you are connecting them to the front desk now.",
    };
  },
});
