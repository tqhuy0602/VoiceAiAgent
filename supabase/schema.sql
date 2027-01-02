-- Room booking tables and sample data for Hotel Voice Agent.
-- Run this once in the Supabase SQL Editor (safe to re-run).
-- The guests table must already exist. Older room_types and bookings tables are upgraded and keep their rows.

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
  room_number text,
  guest_name text not null,
  phone_number text not null,
  check_in date not null,
  check_out date not null,
  num_guests integer not null check (num_guests > 0),
  nights integer not null check (nights > 0),
  total_usd numeric(10, 2) not null check (total_usd > 0),
  special_requests text,
  status text not null default 'held',
  created_at timestamptz not null default now(),
  check (check_out > check_in)
);

-- Upgrade tables made by an earlier version, which used other column names.
alter table room_types add column if not exists is_available boolean not null default true;

do $$
declare
  old_check text;
begin
  if exists (select from information_schema.columns
             where table_schema = 'public' and table_name = 'bookings' and column_name = 'phone') then
    alter table bookings rename column phone to phone_number;
  end if;
  if exists (select from information_schema.columns
             where table_schema = 'public' and table_name = 'bookings' and column_name = 'guest_count') then
    alter table bookings rename column guest_count to num_guests;
  end if;

  alter table bookings
    add column if not exists guest_id bigint references guests(id),
    add column if not exists room_number text,
    add column if not exists nights integer,
    add column if not exists total_usd numeric(10, 2),
    add column if not exists special_requests text;

  if exists (select from information_schema.columns
             where table_schema = 'public' and table_name = 'bookings' and column_name = 'price_per_night_usd') then
    update bookings set nights = check_out - check_in where nights is null;
    update bookings set total_usd = nights * price_per_night_usd where total_usd is null;
    -- The price is now saved as total_usd, so new bookings leave this old column empty.
    alter table bookings alter column price_per_night_usd drop not null;
  end if;
  alter table bookings alter column nights set not null, alter column total_usd set not null;

  -- Replace the list of allowed statuses, whatever its constraint was called.
  for old_check in
    select conname from pg_constraint
    where conrelid = 'public.bookings'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%status%'
  loop
    execute format('alter table bookings drop constraint %I', old_check);
  end loop;
  alter table bookings add constraint bookings_status_check
    check (status in ('held', 'confirmed', 'checked_in', 'canceled'));
end $$;

create index if not exists idx_bookings_room_dates
  on bookings (room_type_id, check_in, check_out)
  where status <> 'canceled';

create index if not exists idx_bookings_phone
  on bookings (phone_number);

-- Sample data, only for a hotel that has no room types yet.
insert into room_types (id, name, description, max_guests, price_per_night_usd, total_rooms, is_available)
select * from (values
  ('deluxe_city', 'Deluxe City Room', 'King bed with skyline views and marble bath', 2, 220, 5, true),
  ('premier_sea_view', 'Premier Sea View Room', 'Private balcony overlooking the harbor', 3, 340, 3, true),
  ('harbor_suite', 'Harbor Grand Suite', 'Separate living room, panoramic harbor view, butler service', 4, 580, 2, true)
) as sample
where not exists (select from room_types);

-- Checks a guest in: gives the booking a room number and adds the guest, so they can order food by phone.
-- Everything happens in one transaction. Returns 'ok', or the reason it was refused.
create or replace function check_in_booking(p_booking_id bigint, p_room_number text, p_last_name text, p_today date)
returns text
language plpgsql
set search_path = public
as $$
declare
  booking bookings%rowtype;
  new_guest_id guests.id%type;
begin
  select * into booking from bookings where id = p_booking_id for update;
  if not found then return 'not_found'; end if;
  if booking.status not in ('held', 'confirmed') then return 'wrong_status'; end if;
  if p_today < booking.check_in or p_today >= booking.check_out then return 'wrong_date'; end if;

  -- Two desks cannot give out the same room at the same time.
  perform pg_advisory_xact_lock(hashtext('check_in_room:' || p_room_number));
  if exists (select from guests where room_number = p_room_number) then return 'room_occupied'; end if;

  insert into guests (room_number, last_name) values (p_room_number, p_last_name) returning id into new_guest_id;
  update bookings set status = 'checked_in', room_number = p_room_number, guest_id = new_guest_id
  where id = p_booking_id;
  return 'ok';
end $$;

-- Only our server may check guests in, not the public API keys.
revoke execute on function check_in_booking(bigint, text, text, date) from public, anon, authenticated;
grant execute on function check_in_booking(bigint, text, text, date) to service_role;
