import { z } from "zod";
import { type BookingDateSpan, countPeakOccupancy, ENDED, parseAndValidateStay } from "./room-helpers.ts";
import { defineTool, ToolRefusal } from "./tool.ts";

export const checkRooms = defineTool({
  name: "check_rooms",
  description:
    "Check available hotel room types, nightly rates, and total price for a stay. Does not require check_guest.",
  schema: z.object({
    check_in: z.string().describe("Check-in date in YYYY-MM-DD format"),
    check_out: z.string().describe("Check-out date in YYYY-MM-DD format"),
    num_guests: z.number().int().min(1).max(10),
    room_type_id: z.string().optional().describe("Optional room type ID to check one specific room type"),
  }),

  async run({ check_in, check_out, num_guests, room_type_id }, call) {
    const { checkIn, checkOut, nights } = parseAndValidateStay(check_in, check_out, call.now?.() ?? new Date());

    let roomQuery = call.db
      .from("room_types")
      .select("id, name, description, max_guests, price_per_night_usd, total_rooms")
      .eq("is_available", true);
    if (room_type_id) roomQuery = roomQuery.eq("id", room_type_id);

    const { data: roomTypes } = await roomQuery.throwOnError();
    if (room_type_id && roomTypes.length === 0) {
      throw new ToolRefusal(`${room_type_id} is not an available room type.`);
    }

    const fittingRooms = roomTypes.filter((room) => Number(room.max_guests) >= num_guests);
    if (fittingRooms.length === 0) {
      const maxCapacity = roomTypes.reduce((max, room) => Math.max(max, Number(room.max_guests)), 0);
      return {
        check_in: checkIn,
        check_out: checkOut,
        nights,
        num_guests,
        rooms: [],
        note:
          maxCapacity > 0
            ? `No single room fits ${num_guests} guests. The largest room fits ${maxCapacity} guests.`
            : "No rooms are available right now.",
      };
    }

    let bookingQuery = call.db
      .from("bookings")
      .select("room_type_id, check_in, check_out, status")
      .not("status", "in", ENDED)
      .lt("check_in", checkOut)
      .gt("check_out", checkIn);
    if (room_type_id) bookingQuery = bookingQuery.eq("room_type_id", room_type_id);

    const { data: overlappingBookings } = await bookingQuery.throwOnError();

    const available = fittingRooms
      .map((room) => {
        const roomBookings = overlappingBookings.filter(
          (booking) => booking.room_type_id === room.id,
        ) as BookingDateSpan[];
        const peak = countPeakOccupancy(roomBookings, checkIn, checkOut);
        const availableRooms = Math.max(0, Number(room.total_rooms) - peak);
        const nightlyRate = Number(room.price_per_night_usd);
        return {
          id: room.id as string,
          name: room.name as string,
          description: room.description as string,
          max_guests: Number(room.max_guests),
          price_per_night_usd: nightlyRate,
          nights,
          total_usd: nightlyRate * nights,
          available_rooms: availableRooms,
        };
      })
      .filter((room) => room.available_rooms > 0);

    return {
      check_in: checkIn,
      check_out: checkOut,
      nights,
      num_guests,
      rooms: available,
      ...(available.length === 0 ? { note: "No rooms are available for those dates." } : {}),
    };
  },
});
