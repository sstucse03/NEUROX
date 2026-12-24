-- ============================================================
-- Neurox · Supabase setup
-- Run this whole file in the Supabase SQL editor.
-- This file grows as each page is built. Re-running it is safe
-- for the parts that use "if not exists" / "or replace".
-- ============================================================

-- ---------- roles ----------
-- One row per rep, admin or root. A user with no row is a viewer.
-- 'root' is you. You are inserted by hand (see the bottom of this file).
create table if not exists roles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('root', 'admin', 'rep'))
);
alter table roles enable row level security;

-- Returns the signed-in user's role, or null. Security definer so the
-- policies below can use it without recursing into the roles table.
create or replace function public.my_role() returns text
language sql stable security definer set search_path = public as $$
  select role from public.roles where user_id = auth.uid();
$$;

-- Everyone signed in can read their own role; root can read all of them.
drop policy if exists "read own role" on roles;
create policy "read own role" on roles for select
  using (user_id = auth.uid() or public.my_role() = 'root');

-- Only root can add, change or remove roles.
drop policy if exists "root manages roles" on roles;
create policy "root manages roles" on roles for all
  using (public.my_role() = 'root')
  with check (public.my_role() = 'root');

-- ---------- notices ----------
create table if not exists notices (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  body text,
  tag text not null default 'general' check (tag in ('urgent', 'exam', 'general')),
  file_url text,
  file_path text,
  file_name text,
  file_type text check (file_type in ('image', 'pdf')),
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
alter table notices enable row level security;

-- Anyone, signed in or not, can read notices.
drop policy if exists "anyone can read notices" on notices;
create policy "anyone can read notices" on notices for select
  using (true);

-- Reps, admins and root can add, change and delete notices.
drop policy if exists "staff write notices" on notices;
create policy "staff write notices" on notices for all
  using (public.my_role() in ('root', 'admin', 'rep'))
  with check (public.my_role() in ('root', 'admin', 'rep'));

-- ---------- notice attachments (Storage) ----------
-- Create the bucket in the dashboard first (Storage → New bucket):
--   name: notices
--   public: ON (so previews load from a plain URL)
--   file size limit: 10 MB
--   allowed MIME types: image/png, image/jpeg, application/pdf
-- Then these rules decide who may upload or delete files:
drop policy if exists "staff upload notice files" on storage.objects;
create policy "staff upload notice files" on storage.objects for insert to authenticated
  with check (bucket_id = 'notices' and public.my_role() in ('root', 'admin', 'rep'));

drop policy if exists "staff delete notice files" on storage.objects;
create policy "staff delete notice files" on storage.objects for delete to authenticated
  using (bucket_id = 'notices' and public.my_role() in ('root', 'admin', 'rep'));

-- ---------- first root admin (run once, after you create your account) ----------
-- 1. Dashboard → Authentication → Users → Add user (email + password).
--    Turn off public signup under Authentication → Providers → Email.
-- 2. Replace the email below with yours and run this line:
-- insert into roles (user_id, role)
--   select id, 'root' from auth.users where email = 'your-email@example.com'
--   on conflict (user_id) do update set role = 'root';

-- ---------- class routine (routine.html) ----------
-- One row per weekly class. day_of_week: 0 = Sunday … 6 = Saturday.
create table if not exists routine_slots (
  id uuid primary key default gen_random_uuid(),
  day_of_week int not null check (day_of_week between 0 and 6),
  start_time time not null,
  end_time time not null check (end_time > start_time),
  subject text not null,
  teacher text,
  room text,
  is_major boolean not null default false,
  created_at timestamptz not null default now()
);
alter table routine_slots enable row level security;

drop policy if exists "anyone can read routine" on routine_slots;
create policy "anyone can read routine" on routine_slots for select
  using (true);

drop policy if exists "staff write routine" on routine_slots;
create policy "staff write routine" on routine_slots for all
  using (public.my_role() in ('root', 'admin', 'rep'))
  with check (public.my_role() in ('root', 'admin', 'rep'));

-- ---------- exam routine (exam-routine.html) ----------
create table if not exists exams (
  id uuid primary key default gen_random_uuid(),
  subject text not null,
  exam_date date not null,
  start_time time,
  room text,
  notes text,
  created_at timestamptz not null default now()
);
alter table exams enable row level security;

drop policy if exists "anyone can read exams" on exams;
create policy "anyone can read exams" on exams for select
  using (true);

drop policy if exists "staff write exams" on exams;
create policy "staff write exams" on exams for all
  using (public.my_role() in ('root', 'admin', 'rep'))
  with check (public.my_role() in ('root', 'admin', 'rep'));

-- ---------- pinned notices (added with the notice board update) ----------
alter table notices add column if not exists pinned boolean not null default false;

-- ---------- live alerts (homepage bell) ----------
-- realtime sends changes to the homepage; the three tables must be in the publication
do $$ begin
  alter publication supabase_realtime add table notices, routine_slots, exams;
exception when duplicate_object then null;
end $$;
alter table notices replica identity full;
alter table routine_slots replica identity full;
alter table exams replica identity full;

-- ---------- background push alerts (homepage bell) ----------
-- set xpkxqpsqqfkkyrmchkau (the part before .supabase.co) and sb_publishable_HGrwg3wdFuiIKUcF4F3jow_3iBh0lJt (the public anon key) before running
create extension if not exists pg_net;
create extension if not exists pg_cron;

create table if not exists push_subscriptions (
  endpoint text primary key,
  p256dh text not null,
  auth text not null,
  alert_types jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
alter table push_subscriptions enable row level security;

drop policy if exists "visitors subscribe" on push_subscriptions;
create policy "visitors subscribe" on push_subscriptions for insert
  with check (true);

drop policy if exists "visitors update own prefs" on push_subscriptions;
create policy "visitors update own prefs" on push_subscriptions for update
  using (true) with check (true);
-- no select policy: browsers cannot read other people's subscriptions; only the edge function (service role) can

create table if not exists sent_alerts (
  key text primary key,
  sent_at timestamptz not null default now()
);
alter table sent_alerts enable row level security;   -- no policies: only the edge function touches it

create or replace function public.push_change() returns trigger
language plpgsql as $$
begin
  perform net.http_post(
    url := 'https://xpkxqpsqqfkkyrmchkau.supabase.co/functions/v1/send-alerts',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer sb_publishable_HGrwg3wdFuiIKUcF4F3jow_3iBh0lJt'),
    body := jsonb_build_object('type', TG_ARGV[0], 'record', to_jsonb(NEW))
  );
  return NEW;
end $$;

drop trigger if exists notices_push on notices;
create trigger notices_push after insert or update on notices
  for each row execute function public.push_change('notice');

drop trigger if exists routine_push on routine_slots;
create trigger routine_push after insert or update on routine_slots
  for each row execute function public.push_change('routine');

drop trigger if exists exams_push on exams;
create trigger exams_push after insert or update on exams
  for each row execute function public.push_change('exam');

-- every minute: reminders for classes and exams
select cron.schedule('neurox-alerts-minute', '* * * * *', $$
  select net.http_post(
    url := 'https://xpkxqpsqqfkkyrmchkau.supabase.co/functions/v1/send-alerts',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer sb_publishable_HGrwg3wdFuiIKUcF4F3jow_3iBh0lJt'),
    body := '{"type":"tick"}'::jsonb
  );
$$);

-- ===== info page: students, teachers and class rep (only admin/root can change) =====
create table if not exists public.students (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  student_id text not null unique,
  created_at timestamptz default now()
);
create table if not exists public.teachers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  subject text,
  phone text,
  email text,
  created_at timestamptz default now()
);
create table if not exists public.class_rep (
  id int primary key default 1 check (id in (1, 2)),
  name text,
  student_id text,
  phone text,
  email text,
  updated_at timestamptz default now()
);

alter table public.students enable row level security;
alter table public.teachers enable row level security;
alter table public.class_rep enable row level security;

drop policy if exists "info read students" on public.students;
create policy "info read students" on public.students for select using (true);
drop policy if exists "admin writes students" on public.students;
create policy "admin writes students" on public.students for all
  using (public.my_role() in ('admin', 'root')) with check (public.my_role() in ('admin', 'root'));

drop policy if exists "info read teachers" on public.teachers;
create policy "info read teachers" on public.teachers for select using (true);
drop policy if exists "admin writes teachers" on public.teachers;
create policy "admin writes teachers" on public.teachers for all
  using (public.my_role() in ('admin', 'root')) with check (public.my_role() in ('admin', 'root'));

drop policy if exists "info read class rep" on public.class_rep;
create policy "info read class rep" on public.class_rep for select using (true);
drop policy if exists "admin writes class rep" on public.class_rep;
create policy "admin writes class rep" on public.class_rep for all
  using (public.my_role() in ('admin', 'root')) with check (public.my_role() in ('admin', 'root'));

-- ---------- notice tags: announcements are a tag too ----------
alter table notices drop constraint if exists notices_tag_check;
alter table notices add constraint notices_tag_check check (tag in ('urgent', 'exam', 'general', 'announcement'));
-- Account changes (listing accounts, giving or removing the CR role) go through the
-- manage-accounts edge function, because only the server can read account emails.
