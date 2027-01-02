import { z } from "zod";
import { defineTool, ToolRefusal } from "./tool.ts";

export const checkGuest = defineTool({
  name: "check_guest",
  description:
    "Check the caller's room number and last name. Needed once per call before creating, checking, changing, or canceling a food order.",
  schema: z.object({
    room_number: z.string().describe("Digits only, such as 1208"),
    last_name: z.string(),
  }),

  async run({ room_number, last_name }, call) {
    const { data: guest } = await call.db
      .from("guests")
      .select("id, room_number, last_name")
      .eq("room_number", room_number.trim())
      .is("checked_out_at", null)
      .maybeSingle()
      .throwOnError();

    // One message for both cases, so callers cannot find out which rooms are occupied.
    if (!guest || guest.last_name.toLowerCase() !== last_name.trim().toLowerCase()) {
      throw new ToolRefusal("No guest matches. Ask for the room number again and have them spell the last name.");
    }

    call.guest = { id: guest.id, room: guest.room_number, lastName: guest.last_name };
    call.pendingOrder = undefined;
    call.pendingOrderUpdate = undefined;
    return { verified: true };
  },
});
