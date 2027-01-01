-- Room booking tables and sample data for Hotel Voice Agent.
-- Run this once in the Supabase SQL Editor (safe to re-run).

create table if not exists room_types (
  id text primary key,
  name text not null,
  description text not null,
  max_guests integer not null check (max_guests > 0),
  price_per_night_usd numeric(10, 2) not null check (price_per_night_usd > 0),
  total_rooms integer not null check (total_rooms > 0),
  is_available boolean not null default true
);

create table if not exists bookings (
  id bigint generated always as identity primary key,
  room_type_id text not null references room_types(id),
  guest_id bigint references guests(id),
  guest_name text not null,
  phone_number text not null,
  check_in date not null,
  check_out date not null,
  num_guests integer not null check (num_guests > 0),
  nights integer not null check (nights > 0),
  total_usd numeric(10, 2) not null check (total_usd > 0),
  special_requests text,
  status text not null default 'held' check (status in ('held', 'confirmed', 'canceled')),
  created_at timestamptz not null default now(),
  check (check_out > check_in)
);

create index if not exists idx_bookings_room_dates
  on bookings (room_type_id, check_in, check_out)
  where status <> 'canceled';

create index if not exists idx_bookings_phone
  on bookings (phone_number);

insert into room_types (id, name, description, max_guests, price_per_night_usd, total_rooms, is_available)
values
  ('deluxe_city', 'Deluxe City Room', 'King bed with skyline views and marble bath', 2, 220, 5, true),
  ('premier_sea_view', 'Premier Sea View Room', 'Private balcony overlooking the harbor', 3, 340, 3, true),
  ('harbor_suite', 'Harbor Grand Suite', 'Separate living room, panoramic harbor view, butler service', 4, 580, 2, true)
on conflict (id) do nothing;
