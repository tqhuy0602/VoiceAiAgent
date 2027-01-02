import { ToolRefusal } from "./tool.ts";

export const HOTEL_TIME_ZONE = "America/New_York";
export const MAX_STAY_NIGHTS = 30;

const MS_PER_DAY = 86_400_000;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Returns today's calendar date (YYYY-MM-DD) in the hotel's local timezone. */
export function todayInHotelTimeZone(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: HOTEL_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Writes a saved time as the hotel's clock shows it, so the agent never has to convert from UTC. */
export function formatHotelTime(value: string): string {
  return new Date(value).toLocaleString("en-US", {
    timeZone: HOTEL_TIME_ZONE,
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** Strictly parses a YYYY-MM-DD string into UTC midnight ms, rejecting impossible dates like 2027-02-30. */
function parseIsoDateUtc(value: string, label: string): number {
  const match = ISO_DATE_RE.exec(value.trim());
  if (!match) {
    throw new ToolRefusal(`${label} must be a valid date in YYYY-MM-DD format.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    throw new ToolRefusal(`${label} is not a real calendar date.`);
  }
  return utc;
}

/** Validates check-in/check-out dates against the hotel's local date and stay limits. */
export function parseAndValidateStay(checkInRaw: string, checkOutRaw: string, now: Date) {
  const checkIn = checkInRaw.trim();
  const checkOut = checkOutRaw.trim();
  const checkInMs = parseIsoDateUtc(checkIn, "Check-in date");
  const checkOutMs = parseIsoDateUtc(checkOut, "Check-out date");

  const today = todayInHotelTimeZone(now);
  if (checkIn < today) {
    throw new ToolRefusal(`Check-in date cannot be in the past. Today at the hotel is ${today}.`);
  }

  const nights = Math.round((checkOutMs - checkInMs) / MS_PER_DAY);
  if (nights <= 0) {
    throw new ToolRefusal("Check-out date must be after check-in date.");
  }
  if (nights > MAX_STAY_NIGHTS) {
    throw new ToolRefusal(`Stays longer than ${MAX_STAY_NIGHTS} nights must be arranged with the front desk.`);
  }

  return { checkIn, checkOut, nights };
}

export interface BookingDateSpan {
  check_in: string;
  check_out: string;
  status?: string;
}

/**
 * Computes the highest number of rooms occupied on any single night in [checkIn, checkOut).
 * Using per-night peak occupancy prevents over-counting back-to-back bookings in the same window.
 */
export function countPeakOccupancy(bookings: readonly BookingDateSpan[], checkIn: string, checkOut: string): number {
  const active = bookings.filter((b) => !["canceled", "checked_out"].includes(b.status ?? "") && b.check_in < checkOut && b.check_out > checkIn);
  if (!active.length) return 0;

  const startMs = parseIsoDateUtc(checkIn, "Check-in date");
  const endMs = parseIsoDateUtc(checkOut, "Check-out date");
  let peak = 0;

  for (let ms = startMs; ms < endMs; ms += MS_PER_DAY) {
    const night = new Date(ms).toISOString().slice(0, 10);
    let occupied = 0;
    for (const booking of active) {
      if (booking.check_in <= night && booking.check_out > night) {
        occupied += 1;
      }
    }
    if (occupied > peak) peak = occupied;
  }

  return peak;
}

/**
 * Writes a phone number one way, such as +15550102027, so a booking is found however the caller says it.
 * Ten digits without a country code are taken as a US number, like the hotel's own.
 */
export function normalizePhoneNumber(raw: string): string {
  const cleaned = raw.trim().replace(/[\s().-]+/g, "").replace(/^00/, "+");
  if (/^\+[2-9]\d{7,14}$/.test(cleaned)) return cleaned;
  if (/^(\+?1)?[2-9]\d{9}$/.test(cleaned)) return `+1${cleaned.slice(-10)}`;
  throw new ToolRefusal("This phone number is not complete. Ask for it again, with the country code if it is not a US number.");
}

/** Compares full names, ignoring case, accents and the order of first and last name. */
export function isSameName(a: string, b: string): boolean {
  const words = (name: string) =>
    name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("đ", "d").match(/\p{L}+/gu)?.sort().join(" ");
  const first = words(a);
  return first !== undefined && first === words(b);
}

/** Bookings that no longer take up a room, as a Supabase filter. */
export const ENDED = "(canceled,checked_out)";

/** One message for a wrong number, phone or name, so callers cannot find out what other guests booked. */
export const NO_BOOKING =
  "No booking matches. Ask for the phone number again and have them spell the full name on the booking.";
