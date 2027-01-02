-- All tables, sample data and database functions for Hotel Voice Agent.
-- Run the whole file in the Supabase SQL Editor (safe to re-run). Existing tables are upgraded and keep their rows.

create table if not exists guests (
  id bigint generated always as identity primary key,
  room_number text not null,
  last_name text not null
);

create table if not exists menu_items (
  id text primary key,
  name text not null,
  description text not null,
  category text not null check (category in ('main', 'light', 'dessert', 'drink')),
  price_usd numeric(10, 2) not null check (price_usd > 0),
  allergens text[] not null default '{}',
  is_available boolean not null default true
);

create table if not exists orders (
  id bigint generated always as identity (start with 1001) primary key,
  guest_id bigint not null references guests(id),
  status text not null default 'received' check (status in ('received', 'preparing', 'delivered', 'canceled')),
  allergies text[] not null,
  other_allergies text,
  deliver_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table if not exists order_items (
  id bigint generated always as identity primary key,
  order_id bigint not null references orders(id) on delete cascade,
  menu_item_id text not null references menu_items(id),
  quantity integer not null check (quantity > 0),
  unit_price_usd numeric(10, 2) not null,
  note text
);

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
    check (status in ('held', 'confirmed', 'checked_in', 'checked_out', 'canceled'));
end $$;

-- Guests who leave are kept for their orders, so a room number may appear again once its last guest has left.
alter table guests add column if not exists checked_out_at timestamptz;

do $$
declare
  old_index record;
begin
  for old_index in
    select i.indexrelid::regclass as name, c.conname
    from pg_index i
    join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
    left join pg_constraint c on c.conindid = i.indexrelid and c.contype = 'u'
    where i.indrelid = 'public.guests'::regclass and i.indisunique and i.indpred is null
      and i.indnkeyatts = 1 and a.attname = 'room_number'
  loop
    if old_index.conname is not null then
      execute format('alter table guests drop constraint %I', old_index.conname);
    else
      execute format('drop index %s', old_index.name);
    end if;
  end loop;
end $$;

create unique index if not exists idx_guests_current_room on guests (room_number) where checked_out_at is null;

create index if not exists idx_bookings_room_dates
  on bookings (room_type_id, check_in, check_out)
  where status <> 'canceled';

create index if not exists idx_bookings_phone
  on bookings (phone_number);

-- Only our server may read these tables. It uses the secret key, which row level security does not limit.
alter table guests enable row level security;
alter table menu_items enable row level security;
alter table orders enable row level security;
alter table order_items enable row level security;
alter table room_types enable row level security;
alter table bookings enable row level security;

-- Sample data, each only for a table that is still empty.
insert into guests (room_number, last_name)
select * from (values ('1208', 'Carter'), ('1510', 'Nguyen')) as sample
where not exists (select from guests);

insert into menu_items (id, name, description, category, price_usd, allergens, is_available)
select id, name, description, category, price_usd, allergens::text[], is_available from (values
  ('chocolate_cake', 'Warm chocolate cake', 'Almond crumble, vanilla ice cream', 'dessert', 14, '{gluten,dairy,eggs,"tree nuts"}', true),
  ('fruit_plate', 'Tropical fruit plate', 'Seasonal sliced fruit', 'dessert', 13, '{}', true),
  ('club_sandwich', 'Club sandwich', 'Chicken, bacon, egg, fries', 'light', 22, '{gluten,eggs}', true),
  ('garden_salad', 'Garden salad', 'Mixed leaves, avocado, citrus dressing', 'light', 16, '{}', true),
  ('beef_noodle_soup', 'Beef noodle soup', 'Rice noodles, sliced beef, fresh herbs', 'main', 18, '{fish}', true),
  ('chicken_rice', 'Chicken rice', 'Poached chicken, ginger rice, chili sauce', 'main', 19, '{soy,sesame}', true),
  ('grilled_salmon', 'Grilled salmon', 'Asparagus, lemon butter', 'main', 34, '{fish,dairy}', true),
  ('lobster_pasta', 'Lobster pasta', 'Fresh tagliatelle, bisque sauce', 'main', 42, '{shellfish,gluten,dairy,eggs}', false),
  ('pad_thai', 'Pad thai with prawns', 'Rice noodles, prawns, crushed peanuts', 'main', 24, '{peanuts,shellfish,fish,eggs,soy}', true),
  ('wagyu_burger', 'Wagyu burger', 'Aged cheddar, brioche bun, fries', 'main', 29, '{gluten,dairy,eggs,sesame}', true)
) as sample (id, name, description, category, price_usd, allergens, is_available)
where not exists (select from menu_items);

insert into room_types (id, name, description, max_guests, price_per_night_usd, total_rooms, is_available)
select * from (values
  ('deluxe_city', 'Deluxe City Room', 'King bed with skyline views and marble bath', 2, 220, 5, true),
  ('premier_sea_view', 'Premier Sea View Room', 'Private balcony overlooking the harbor', 3, 340, 3, true),
  ('harbor_suite', 'Harbor Grand Suite', 'Separate living room, panoramic harbor view, butler service', 4, 580, 2, true)
) as sample
where not exists (select from room_types);

-- Holds a room and returns the booking number, or null when the room type is sold out for those dates.
-- Locking the room type makes two calls for the last room take turns, so only one of them gets it.
create or replace function hold_room(
  p_room_type_id text, p_guest_id bigint, p_guest_name text, p_phone_number text, p_check_in date,
  p_check_out date, p_num_guests integer, p_total_usd numeric, p_special_requests text
)
returns bigint
language plpgsql
set search_path = public
as $$
declare
  rooms integer;
  busiest_night integer;
  booking_number bigint;
begin
  select total_rooms into rooms from room_types where id = p_room_type_id and is_available for update;
  if not found then return null; end if;

  select max(taken) into busiest_night from (
    select count(b.id) as taken
    from generate_series(0, p_check_out - p_check_in - 1) as n
    left join bookings b on b.room_type_id = p_room_type_id and b.status not in ('canceled', 'checked_out')
      and b.check_in <= p_check_in + n and b.check_out > p_check_in + n
    group by n
  ) as nights;
  if busiest_night >= rooms then return null; end if;

  insert into bookings (room_type_id, guest_id, guest_name, phone_number, check_in, check_out,
                        num_guests, nights, total_usd, special_requests)
  values (p_room_type_id, p_guest_id, p_guest_name, p_phone_number, p_check_in, p_check_out,
          p_num_guests, p_check_out - p_check_in, p_total_usd, p_special_requests)
  returning id into booking_number;
  return booking_number;
end $$;

-- Changes a food order and its dishes together, or not at all. Returns false once the kitchen has started it.
-- Leave p_items null to keep the current dishes.
create or replace function change_order(
  p_order_id bigint, p_guest_id bigint, p_allergies text[], p_other_allergies text, p_deliver_at timestamptz, p_items jsonb
)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  -- This also locks the order, so the kitchen cannot start it until the dishes are saved.
  update orders set allergies = p_allergies, other_allergies = p_other_allergies, deliver_at = p_deliver_at
  where id = p_order_id and guest_id = p_guest_id and status = 'received';
  if not found then return false; end if;

  if jsonb_typeof(p_items) = 'array' then
    delete from order_items where order_id = p_order_id;
    insert into order_items (order_id, menu_item_id, quantity, note, unit_price_usd)
    select p_order_id, menu_item_id, quantity, note, unit_price_usd
    from jsonb_to_recordset(p_items) as item(menu_item_id text, quantity integer, note text, unit_price_usd numeric);
  end if;
  return true;
end $$;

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
  if exists (select from guests where room_number = p_room_number and checked_out_at is null) then return 'room_occupied'; end if;

  insert into guests (room_number, last_name) values (p_room_number, p_last_name) returning id into new_guest_id;
  update bookings set status = 'checked_in', room_number = p_room_number, guest_id = new_guest_id
  where id = p_booking_id;
  return 'ok';
end $$;

-- Ends a stay: the guest can no longer order food by phone, and the room is free for the next guest.
-- Returns false if the booking is not checked in.
create or replace function check_out_booking(p_booking_id bigint)
returns boolean
language plpgsql
set search_path = public
as $$
declare
  leaving_guest_id bigint;
begin
  update bookings set status = 'checked_out' where id = p_booking_id and status = 'checked_in'
  returning guest_id into leaving_guest_id;
  if not found then return false; end if;
  update guests set checked_out_at = now() where id = leaving_guest_id;
  return true;
end $$;

-- Only our server may call these functions, not the public API keys.
revoke execute on function hold_room(text, bigint, text, text, date, date, integer, numeric, text) from public, anon, authenticated;
revoke execute on function change_order(bigint, bigint, text[], text, timestamptz, jsonb) from public, anon, authenticated;
revoke execute on function check_in_booking(bigint, text, text, date) from public, anon, authenticated;
revoke execute on function check_out_booking(bigint) from public, anon, authenticated;
grant execute on function hold_room(text, bigint, text, text, date, date, integer, numeric, text) to service_role;
grant execute on function change_order(bigint, bigint, text[], text, timestamptz, jsonb) to service_role;
grant execute on function check_in_booking(bigint, text, text, date) to service_role;
grant execute on function check_out_booking(bigint) to service_role;
