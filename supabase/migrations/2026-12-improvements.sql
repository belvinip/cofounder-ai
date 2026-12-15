-- ═══════════════════════════════════════════════════════════════════════
-- ABAA Community — December 2026 improvements
-- Paste into Supabase → SQL Editor → Run. Safe to run more than once.
-- ═══════════════════════════════════════════════════════════════════════

-- ── 1. New profile settings ─────────────────────────────────────────────
alter table public.profiles add column if not exists lang text default 'en';
alter table public.profiles add column if not exists digest_opt_out boolean default false;
alter table public.profiles add column if not exists list_in_directory boolean default false;

-- ── 2. Faster notification badges: one call instead of six ──────────────
create or replace function public.my_badge_counts()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'partner',  (select count(*) from match_requests
                 where to_user_id = auth.uid() and status = 'pending' and from_user_id <> auth.uid()),
    'project',  (select count(*) from project_requests
                 where owner_id = auth.uid() and status = 'pending' and from_user_id <> auth.uid()),
    'events',   (select count(*) from event_attendees a join events e on e.id = a.event_id
                 where e.creator_id = auth.uid() and a.status = 'pending' and a.user_id <> auth.uid()),
    'messages', (select count(*) from messages m
                 where m.sender_id <> auth.uid() and m.read_at is null
                   and m.match_id in (select id from match_requests
                                      where status = 'accepted' and (from_user_id = auth.uid() or to_user_id = auth.uid()))),
    'bookings', (select count(*) from bookings where host_id = auth.uid() and status = 'pending')
  );
$$;
revoke all on function public.my_badge_counts() from public, anon;
grant execute on function public.my_badge_counts() to authenticated;

-- ── 3. Welcome page numbers + public business directory ─────────────────
create or replace function public.public_stats()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'members',    (select count(*) from profiles where is_approved),
    'events',     (select count(*) from events where coalesce((to_jsonb(events)->>'is_approved')::boolean, true) and event_date > now()),
    'businesses', (select count(*) from profiles where is_approved and list_in_directory)
  );
$$;
grant execute on function public.public_stats() to anon, authenticated;

-- Only members who switch on "List my business" appear. No emails or phone numbers.
create or replace function public.public_directory()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(x order by x->>'name'), '[]'::jsonb) from (
    select jsonb_build_object(
      'id', p.id, 'name', p.name, 'avatar_url', p.avatar_url, 'role', p.role,
      'headline', to_jsonb(p)->>'headline', 'location', p.location,
      'business_name', to_jsonb(p)->>'business_name', 'industry', to_jsonb(p)->>'project_industry',
      'website', to_jsonb(p)->>'website_url', 'businesses', to_jsonb(p)->'businesses',
      'verified', to_jsonb(p)->'verified', 'open_to', to_jsonb(p)->'open_to'
    ) as x
    from profiles p where p.is_approved and p.list_in_directory
  ) t;
$$;
grant execute on function public.public_directory() to anon, authenticated;

-- ── 4. Phone notifications ──────────────────────────────────────────────
create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);
alter table public.push_subscriptions enable row level security;
drop policy if exists "push_own_select" on public.push_subscriptions;
create policy "push_own_select" on public.push_subscriptions for select to authenticated using (user_id = auth.uid());
drop policy if exists "push_own_insert" on public.push_subscriptions;
create policy "push_own_insert" on public.push_subscriptions for insert to authenticated with check (user_id = auth.uid());
drop policy if exists "push_own_update" on public.push_subscriptions;
create policy "push_own_update" on public.push_subscriptions for update to authenticated using (user_id = auth.uid());
drop policy if exists "push_own_delete" on public.push_subscriptions;
create policy "push_own_delete" on public.push_subscriptions for delete to authenticated using (user_id = auth.uid());

-- ── 5. Private server-only tables (no app access at all) ────────────────
create table if not exists public.app_secrets (key text primary key, value text not null);
alter table public.app_secrets enable row level security;

create table if not exists public.google_calendar_links (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  refresh_token text not null,
  connected_at timestamptz not null default now()
);
alter table public.google_calendar_links enable row level security;

create table if not exists public.reminder_log (
  kind text not null, ref_id uuid not null, user_id uuid not null,
  sent_at timestamptz not null default now(),
  primary key (kind, ref_id, user_id)
);
alter table public.reminder_log enable row level security;

create table if not exists public.digest_log (
  user_id uuid not null, week text not null,
  sent_at timestamptz not null default now(),
  primary key (user_id, week)
);
alter table public.digest_log enable row level security;

-- ── 6. Event photo albums ───────────────────────────────────────────────
create table if not exists public.event_photos (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  path text not null,
  created_at timestamptz not null default now()
);
create index if not exists event_photos_event_idx on public.event_photos (event_id, created_at desc);
alter table public.event_photos enable row level security;
drop policy if exists "photos_read" on public.event_photos;
create policy "photos_read" on public.event_photos for select to authenticated using (true);
drop policy if exists "photos_insert" on public.event_photos;
create policy "photos_insert" on public.event_photos for insert to authenticated with check (
  user_id = auth.uid() and (
    exists (select 1 from event_attendees a where a.event_id = event_photos.event_id and a.user_id = auth.uid() and a.status = 'approved')
    or exists (select 1 from events e where e.id = event_photos.event_id and e.creator_id = auth.uid())
  )
);
drop policy if exists "photos_delete" on public.event_photos;
create policy "photos_delete" on public.event_photos for delete to authenticated using (
  user_id = auth.uid()
  or exists (select 1 from events e where e.id = event_photos.event_id and e.creator_id = auth.uid())
  or exists (select 1 from profiles p where p.id = auth.uid() and p.is_admin)
);

insert into storage.buckets (id, name, public) values ('event-photos', 'event-photos', true)
on conflict (id) do nothing;
drop policy if exists "event_photos_upload" on storage.objects;
create policy "event_photos_upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'event-photos' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "event_photos_remove" on storage.objects;
create policy "event_photos_remove" on storage.objects for delete to authenticated
  using (bucket_id = 'event-photos' and (storage.foldername(name))[1] = auth.uid()::text);

-- ── 7. Interest circles (small group chats) ─────────────────────────────
create table if not exists public.circles (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  description text,
  icon text,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
create table if not exists public.circle_members (
  circle_id uuid not null references public.circles(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (circle_id, user_id)
);
create table if not exists public.circle_messages (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  body text not null,
  created_at timestamptz not null default now()
);
create index if not exists circle_messages_idx on public.circle_messages (circle_id, created_at desc);
alter table public.circles enable row level security;
alter table public.circle_members enable row level security;
alter table public.circle_messages enable row level security;

drop policy if exists "circles_read" on public.circles;
create policy "circles_read" on public.circles for select to authenticated using (true);
drop policy if exists "circles_create" on public.circles;
create policy "circles_create" on public.circles for insert to authenticated with check (
  created_by = auth.uid() and exists (select 1 from profiles p where p.id = auth.uid() and p.is_approved));
drop policy if exists "circles_manage" on public.circles;
create policy "circles_manage" on public.circles for delete to authenticated using (
  created_by = auth.uid() or exists (select 1 from profiles p where p.id = auth.uid() and p.is_admin));

drop policy if exists "cm_read" on public.circle_members;
create policy "cm_read" on public.circle_members for select to authenticated using (true);
drop policy if exists "cm_join" on public.circle_members;
create policy "cm_join" on public.circle_members for insert to authenticated with check (
  user_id = auth.uid() and exists (select 1 from profiles p where p.id = auth.uid() and p.is_approved));
drop policy if exists "cm_leave" on public.circle_members;
create policy "cm_leave" on public.circle_members for delete to authenticated using (user_id = auth.uid());

drop policy if exists "cmsg_read" on public.circle_messages;
create policy "cmsg_read" on public.circle_messages for select to authenticated using (
  exists (select 1 from circle_members m where m.circle_id = circle_messages.circle_id and m.user_id = auth.uid()));
drop policy if exists "cmsg_send" on public.circle_messages;
create policy "cmsg_send" on public.circle_messages for insert to authenticated with check (
  user_id = auth.uid() and exists (select 1 from circle_members m where m.circle_id = circle_messages.circle_id and m.user_id = auth.uid()));
drop policy if exists "cmsg_delete" on public.circle_messages;
create policy "cmsg_delete" on public.circle_messages for delete to authenticated using (
  user_id = auth.uid() or exists (select 1 from profiles p where p.id = auth.uid() and p.is_admin));

insert into public.circles (name, description, icon) values
  ('Food & Beverage', 'Cafés, restaurants, food brands and suppliers', 'coffee'),
  ('Property', 'Agents, developers, investors and property services', 'building'),
  ('Export to Asia', 'Selling into Hong Kong, China and Southeast Asia', 'globe'),
  ('Tech & AI', 'Software, AI and startups', 'sparkles'),
  ('Professional Services', 'Accounting, legal, finance and consulting', 'briefcase'),
  ('Retail & E-commerce', 'Shops, online stores and consumer brands', 'bag')
on conflict (name) do nothing;

-- ── 8. Live updates (instant badges and chat, no constant checking) ─────
do $$
declare t text;
begin
  foreach t in array array['messages','match_requests','bookings','event_attendees','project_requests','community_replies','circle_messages','event_messages']
  loop
    if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = t)
       and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- ── 9. Hourly timer: event reminders, meeting reminders, weekly digest ──
create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;
select cron.unschedule('abaa-jobs-hourly') where exists (select 1 from cron.job where jobname = 'abaa-jobs-hourly');
select cron.schedule('abaa-jobs-hourly', '7 * * * *', $cron$
  select net.http_post(
    url := 'https://xvvjruoeggohktflwnak.supabase.co/functions/v1/abaa-jobs',
    headers := '{"Content-Type":"application/json"}'::jsonb,
    body := '{"action":"cron"}'::jsonb
  );
$cron$);
