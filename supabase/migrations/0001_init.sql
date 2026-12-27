-- DeryCuts booking system — initial schema
-- Target: Supabase (Postgres). Run via the Supabase SQL editor or `supabase db push`.
-- Assumes a single chair/agenda (one barber), per the project plan.

create extension if not exists pgcrypto;   -- gen_random_uuid(), secure random tokens
create extension if not exists btree_gist; -- needed for the EXCLUDE constraint below

-- ---------------------------------------------------------------------------
-- services
-- ---------------------------------------------------------------------------
create table services (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  duration_minutes int not null check (duration_minutes > 0),
  price_cents int not null check (price_cents >= 0),
  price_is_from boolean not null default false,
  active boolean not null default true,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

-- Seed with the real services from the live site (derycuts-soest). Do not invent new ones here.
insert into services (name, duration_minutes, price_cents, price_is_from, sort_order) values
  ('Knippen', 35, 3000, false, 1),
  ('Baard + haar knippen', 40, 3500, true, 2),
  ('Baard in model', 20, 1500, true, 3),
  ('Wax / poeder', 5, 1000, false, 4),
  ('Kinderen t/m 12 jaar', 20, 2300, false, 5),
  ('Kinderen tot 14 jaar', 30, 2500, false, 6);

-- ---------------------------------------------------------------------------
-- opening_hours — one row per weekday (0 = Sunday .. 6 = Saturday, matches Postgres EXTRACT(DOW))
-- ---------------------------------------------------------------------------
create table opening_hours (
  id serial primary key,
  weekday int not null unique check (weekday between 0 and 6),
  opens_at time,
  closes_at time,
  closed boolean not null default false
);

insert into opening_hours (weekday, opens_at, closes_at, closed) values
  (0, '14:00', '18:00', false), -- zondag
  (1, null, null, true),        -- maandag: gesloten
  (2, '11:00', '18:00', false), -- dinsdag
  (3, '11:00', '18:00', false), -- woensdag
  (4, '11:15', '19:00', false), -- donderdag
  (5, '10:15', '18:00', false), -- vrijdag
  (6, '10:00', '20:00', false); -- zaterdag

-- ---------------------------------------------------------------------------
-- blocked_times — pauzes, vakantie, eenmalige afwijkingen
-- ---------------------------------------------------------------------------
create table blocked_times (
  id uuid primary key default gen_random_uuid(),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  reason text,
  created_at timestamptz not null default now(),
  check (ends_at > starts_at)
);

-- ---------------------------------------------------------------------------
-- settings — single row of configurable booking rules
-- ---------------------------------------------------------------------------
create table settings (
  id boolean primary key default true check (id), -- enforces exactly one row
  booking_window_days int not null default 28,     -- [AANTAL WEKEN BEVESTIGEN] -> default 4 weken
  min_notice_minutes int not null default 30,       -- [BEVESTIGEN]
  buffer_minutes int not null default 5,             -- [BEVESTIGEN: 0, 5 of 10 minuten] -> default 5
  slot_interval_minutes int not null default 30,     -- vaste starttijden, elke 30 min (bv. 11:00, 11:30, 12:00)
  cancel_deadline_hours int not null default 3       -- [ANNULEERTERMIJN BEVESTIGEN] -> default 3 uur
);
insert into settings (id) values (true);

-- ---------------------------------------------------------------------------
-- bookings
-- ---------------------------------------------------------------------------
create table bookings (
  id uuid primary key default gen_random_uuid(),
  service_id uuid not null references services(id),
  customer_name text not null,
  customer_phone text not null,
  customer_email text,
  note text,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  status text not null default 'confirmed' check (status in ('confirmed','cancelled','completed','no_show')),
  cancel_token text not null unique default encode(gen_random_bytes(18), 'hex'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at),
  -- The actual double-booking guard: two CONFIRMED bookings may never share any
  -- overlapping instant. Enforced by Postgres itself, not by application code.
  during tstzrange generated always as (tstzrange(starts_at, ends_at, '[)')) stored,
  exclude using gist (during with &&) where (status = 'confirmed')
);

create index bookings_starts_at_idx on bookings (starts_at);
create index bookings_status_idx on bookings (status);

create or replace function set_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

create trigger bookings_set_updated_at
  before update on bookings
  for each row execute function set_updated_at();

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------
-- RLS policies only filter rows; Postgres still requires explicit table-level
-- grants before a role can touch a table at all.
grant usage on schema public to anon, authenticated;
grant select on public.services to anon;
grant select on public.opening_hours to anon;
grant select on public.settings to anon;
grant select, insert, update, delete on public.services to authenticated;
grant select, insert, update, delete on public.opening_hours to authenticated;
grant select, insert, update, delete on public.blocked_times to authenticated;
grant select, insert, update, delete on public.settings to authenticated;
grant select, insert, update, delete on public.bookings to authenticated;

alter table services enable row level security;
alter table opening_hours enable row level security;
alter table blocked_times enable row level security;
alter table settings enable row level security;
alter table bookings enable row level security;

-- Public (anon) may only read active services / hours / settings.
create policy "public read active services" on services
  for select to anon using (active = true);

create policy "public read opening hours" on opening_hours
  for select to anon using (true);

create policy "public read settings" on settings
  for select to anon using (true);

-- blocked_times and bookings are NEVER directly readable by the public.
-- Availability is only exposed through get_available_slots() below.
-- No anon policy is created for them, so RLS denies all anon access by default.

-- The single admin (the barber) gets full access once logged in via Supabase Auth.
-- Single-chair assumption: any authenticated user is the admin. If DeryCuts ever
-- gets a second chair/employee, swap this for a role check instead.
create policy "admin full access services" on services
  for all to authenticated using (true) with check (true);
create policy "admin full access opening_hours" on opening_hours
  for all to authenticated using (true) with check (true);
create policy "admin full access blocked_times" on blocked_times
  for all to authenticated using (true) with check (true);
create policy "admin full access settings" on settings
  for all to authenticated using (true) with check (true);
create policy "admin full access bookings" on bookings
  for all to authenticated using (true) with check (true);

-- ---------------------------------------------------------------------------
-- get_available_slots: the only way the public can learn anything about
-- existing bookings/blocks — it returns free start times, nothing else.
-- ---------------------------------------------------------------------------
create or replace function get_available_slots(p_service_id uuid, p_date date)
returns table (slot_start timestamptz)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_duration int;
  v_weekday int;
  v_opens time;
  v_closes time;
  v_closed boolean;
  v_buffer int;
  v_interval int;
  v_min_notice int;
  v_midnight timestamptz;
  v_day_start timestamptz;
  v_day_end timestamptz;
  v_earliest timestamptz;
  v_align_base timestamptz;
  v_minutes_since_midnight numeric;
  v_cursor timestamptz;
  v_candidate_end timestamptz;
begin
  select duration_minutes into v_duration from services where id = p_service_id and active = true;
  if v_duration is null then
    return; -- unknown or inactive service: no slots
  end if;

  v_weekday := extract(dow from p_date);
  select opens_at, closes_at, closed into v_opens, v_closes, v_closed
    from opening_hours where weekday = v_weekday;
  if v_closed or v_opens is null then
    return; -- closed that day
  end if;

  select buffer_minutes, slot_interval_minutes, min_notice_minutes
    into v_buffer, v_interval, v_min_notice
    from settings limit 1;

  v_midnight  := p_date::timestamp at time zone 'Europe/Amsterdam';
  v_day_start := (p_date::timestamp + v_opens) at time zone 'Europe/Amsterdam';
  v_day_end   := (p_date::timestamp + v_closes) at time zone 'Europe/Amsterdam';
  v_earliest  := greatest(v_day_start, now() + make_interval(mins => v_min_notice));

  -- Snap to the fixed slot grid (e.g. :00/:30 for a 30-minute interval),
  -- measured from local midnight so start times are always round clock
  -- marks, not relative to whatever time the shop happens to open.
  -- Round UP so we never offer a time before opening or before the
  -- minimum notice period.
  v_align_base := greatest(v_day_start, v_earliest);
  v_minutes_since_midnight := extract(epoch from (v_align_base - v_midnight)) / 60.0;
  v_cursor := v_midnight + make_interval(mins => (ceil(v_minutes_since_midnight / v_interval) * v_interval)::int);

  while v_cursor + make_interval(mins => v_duration) <= v_day_end loop
    v_candidate_end := v_cursor + make_interval(mins => v_duration);

    -- must not overlap a confirmed booking (with buffer on both sides)...
    if not exists (
      select 1 from bookings b
      where b.status = 'confirmed'
        and tstzrange(b.starts_at - make_interval(mins => v_buffer),
                      b.ends_at   + make_interval(mins => v_buffer), '[]')
            && tstzrange(v_cursor, v_candidate_end, '[)')
    )
    -- ...and must not overlap a blocked time (pauze/vakantie).
    and not exists (
      select 1 from blocked_times bt
      where tstzrange(bt.starts_at, bt.ends_at, '[)') && tstzrange(v_cursor, v_candidate_end, '[)')
    ) then
      slot_start := v_cursor;
      return next;
    end if;

    v_cursor := v_cursor + make_interval(mins => v_interval);
  end loop;
end;
$$;

grant execute on function get_available_slots(uuid, date) to anon;

-- ---------------------------------------------------------------------------
-- create_booking: the only way the public can write to bookings.
-- Re-checks the slot server-side (never trust the client's idea of "free"),
-- then relies on the EXCLUDE constraint as the final, race-proof guard.
-- ---------------------------------------------------------------------------
create or replace function create_booking(
  p_service_id uuid,
  p_starts_at timestamptz,
  p_customer_name text,
  p_customer_phone text,
  p_customer_email text,
  p_note text
) returns table (id uuid, cancel_token text, starts_at timestamptz, ends_at timestamptz)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_duration int;
  v_ends_at timestamptz;
  v_min_notice int;
  v_booking_window int;
begin
  select duration_minutes into v_duration from services where services.id = p_service_id and active = true;
  if v_duration is null then
    raise exception 'ONBEKENDE_DIENST' using errcode = 'P0001';
  end if;

  select min_notice_minutes, booking_window_days into v_min_notice, v_booking_window from settings limit 1;

  if p_starts_at < now() + make_interval(mins => v_min_notice) then
    raise exception 'TE_LAAT' using errcode = 'P0001';
  end if;
  if p_starts_at > now() + make_interval(days => v_booking_window) then
    raise exception 'TE_VROEG' using errcode = 'P0001';
  end if;
  if length(trim(p_customer_name)) = 0 or length(trim(p_customer_phone)) = 0 then
    raise exception 'GEGEVENS_ONVOLLEDIG' using errcode = 'P0001';
  end if;

  v_ends_at := p_starts_at + make_interval(mins => v_duration);

  -- Final sanity check against the live availability function (closed days,
  -- blocks, existing bookings). The EXCLUDE constraint below is what actually
  -- prevents a race between two simultaneous requests for the same slot.
  if not exists (
    select 1 from get_available_slots(p_service_id, p_starts_at::date) s
    where s.slot_start = p_starts_at
  ) then
    raise exception 'SLOT_NIET_BESCHIKBAAR' using errcode = 'P0001';
  end if;

  begin
    return query
      insert into bookings (service_id, customer_name, customer_phone, customer_email, note, starts_at, ends_at)
      values (p_service_id, trim(p_customer_name), trim(p_customer_phone), nullif(trim(p_customer_email), ''), p_note, p_starts_at, v_ends_at)
      returning bookings.id, bookings.cancel_token, bookings.starts_at, bookings.ends_at;
  exception when exclusion_violation then
    -- Someone else grabbed this exact slot between our check and our insert.
    raise exception 'SLOT_NIET_BESCHIKBAAR' using errcode = 'P0001';
  end;
end;
$$;

grant execute on function create_booking(uuid, timestamptz, text, text, text, text) to anon;

-- ---------------------------------------------------------------------------
-- cancel_booking: customer self-service cancellation via their private token.
-- ---------------------------------------------------------------------------
create or replace function cancel_booking(p_cancel_token text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking bookings%rowtype;
  v_deadline int;
begin
  select * into v_booking from bookings where cancel_token = p_cancel_token and status = 'confirmed';
  if not found then
    raise exception 'NIET_GEVONDEN' using errcode = 'P0001';
  end if;

  select cancel_deadline_hours into v_deadline from settings limit 1;
  if v_booking.starts_at < now() + make_interval(hours => v_deadline) then
    raise exception 'TE_LAAT_OM_TE_ANNULEREN' using errcode = 'P0001';
  end if;

  update bookings set status = 'cancelled' where id = v_booking.id;
  return true;
end;
$$;

grant execute on function cancel_booking(text) to anon;
