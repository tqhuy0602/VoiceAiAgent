import { todayInHotelTimeZone } from "../tools/room-helpers.ts";
import { type CheckInResult, transitions, type Stage } from "./store.ts";

export function demoBoard() {
  const date = (days: number) => new Date(Date.parse(todayInHotelTimeZone(new Date())) + days * 86400000).toISOString().slice(0, 10);
  const item = (name: string, quantity: number, unit_price_usd: number, note = "") =>
    ({ menu_items: { name }, quantity, unit_price_usd, note });
  function order(id: number, room_number: string, status: string, minutes: number,
    order_items: ReturnType<typeof item>[], allergies: string[] = []) {
    return { id, guests: { room_number }, status, deliver_at: new Date(Date.now() + minutes * 60000),
      order_items, allergies };
  }
  const orders = [
    order(1048, "1208", "received", 25, [item("Grilled Atlantic salmon", 1, 32, "Sauce on the side"), item("Sparkling water", 2, 6)], ["peanuts"]),
    order(1047, "604", "preparing", 12, [item("Club sandwich", 2, 19), item("Fresh orange juice", 2, 8)]),
    order(1046, "915", "received", 40, [item("Wild mushroom risotto", 1, 24)]),
    order(1045, "302", "delivered", -15, [item("Caesar salad", 1, 16)]),
    order(1044, "710", "canceled", -20, [item("Iced latte", 1, 7)]),
  ];
  function booking(id: number, guest_name: string, name: string, status: string, offset: number,
    nights: number, num_guests: number, rate: number, special_requests = "") {
    return { id, guest_name, room_number: null as string | null, room_types: { name }, status, check_in: date(offset), check_out: date(offset + nights),
      nights, num_guests, total_usd: nights * rate, phone_number: "+120255501" + id % 100, special_requests };
  }
  const bookings = [
    booking(2086, "Emma Walsh", "Deluxe City Room", "held", 0, 2, 2, 220),
    booking(2085, "Olivia Bennett", "Premier Sea View Room", "held", 2, 3, 2, 340, "High floor, away from the elevator"),
    booking(2084, "Daniel Park", "Harbor Grand Suite", "confirmed", 4, 2, 3, 580),
    booking(2083, "Sofia Martins", "Deluxe City Room", "held", 7, 1, 1, 220),
    booking(2082, "Alex Chen", "Deluxe City Room", "canceled", 9, 1, 2, 220),
  ];
  return {
    async snapshot() { return { orders, bookings }; },
    async advance(id: number, from: Stage) {
      const row = orders.find(o => o.id === id && o.status === from);
      if (!row) return false;
      row.status = transitions[from];
      return true;
    },
    async checkIn(id: number, roomNumber: string, _lastName: string): Promise<CheckInResult> {
      const row = bookings.find(b => b.id === id);
      if (!row) return "not_found";
      if (!["held", "confirmed"].includes(row.status)) return "wrong_status";
      if (date(0) < row.check_in || date(0) >= row.check_out) return "wrong_date";
      const occupied = [...orders.map(o => o.guests.room_number), ...bookings.filter(b => b.status === "checked_in").map(b => b.room_number)];
      if (occupied.includes(roomNumber)) return "room_occupied";
      row.status = "checked_in";
      row.room_number = roomNumber;
      return "ok";
    },
    async checkOut(id: number) {
      const row = bookings.find(b => b.id === id && b.status === "checked_in");
      if (!row) return false;
      row.status = "checked_out";
      return true;
    },
  };
}
