-- ═══════════════════════════════════════════════════════════════
-- Referrals between connected members
--  • Members switch on "Accept referrals" and list services with a fee
--    (percentage of the deal, fixed amount, or by agreement).
--  • A connected member refers a customer; only the two members can see it.
--  • The fee is copied onto the referral when it's made, so later changes
--    to the service never change an existing deal.
--  • Pipeline: referred → contacted → qualified → proposal → won → settled
--    → fee_paid → fee_received (or lost at any point).
--  Safe to run more than once.
-- ═══════════════════════════════════════════════════════════════

alter table public.profiles add column if not exists accepts_referrals boolean not null default false;
alter table public.profiles add column if not exists referral_terms text;

-- ── Services a member accepts referrals for ──
create table if not exists public.referral_offers (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id) on delete cascade,
  title text not null,
  description text,
  ideal_customer text,
  fee_type text not null default 'percent' check (fee_type in ('percent','fixed','agreement')),
  fee_value numeric(12,2),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index if not exists referral_offers_owner_idx on public.referral_offers (owner_id);
alter table public.referral_offers enable row level security;

drop policy if exists "ro_read" on public.referral_offers;
create policy "ro_read" on public.referral_offers for select to authenticated using (active or owner_id = auth.uid());
drop policy if exists "ro_insert" on public.referral_offers;
create policy "ro_insert" on public.referral_offers for insert to authenticated with check (owner_id = auth.uid());
drop policy if exists "ro_update" on public.referral_offers;
create policy "ro_update" on public.referral_offers for update to authenticated using (owner_id = auth.uid()) with check (owner_id = auth.uid());
drop policy if exists "ro_delete" on public.referral_offers;
create policy "ro_delete" on public.referral_offers for delete to authenticated using (owner_id = auth.uid());

-- ── The referrals themselves ──
create table if not exists public.referrals (
  id uuid primary key default gen_random_uuid(),
  referrer_id uuid not null references public.profiles(id) on delete cascade,
  receiver_id uuid not null references public.profiles(id) on delete cascade,
  offer_id uuid references public.referral_offers(id) on delete set null,
  offer_title text,
  fee_type text not null default 'agreement' check (fee_type in ('percent','fixed','agreement')),
  fee_value numeric(12,2),
  customer_name text not null,
  customer_email text,
  customer_phone text,
  customer_company text,
  needs text,
  consent boolean not null default false,
  stage text not null default 'referred'
    check (stage in ('referred','contacted','qualified','proposal','won','settled','fee_paid','fee_received','lost')),
  deal_value numeric(14,2),
  fee_amount numeric(14,2),
  lost_reason text,
  intro_sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (referrer_id <> receiver_id)
);
create index if not exists referrals_referrer_idx on public.referrals (referrer_id, created_at desc);
create index if not exists referrals_receiver_idx on public.referrals (receiver_id, created_at desc);
alter table public.referrals enable row level security;

drop policy if exists "ref_read" on public.referrals;
create policy "ref_read" on public.referrals for select to authenticated
  using (auth.uid() in (referrer_id, receiver_id));

-- Only connected members, only to someone who accepts referrals, only with the customer's consent
drop policy if exists "ref_insert" on public.referrals;
create policy "ref_insert" on public.referrals for insert to authenticated with check (
  referrer_id = auth.uid()
  and consent
  and stage = 'referred'
  and exists (select 1 from profiles p where p.id = receiver_id and p.accepts_referrals)
  and exists (select 1 from match_requests m where m.status = 'accepted'
              and ((m.from_user_id = auth.uid() and m.to_user_id = receiver_id)
                or (m.to_user_id = auth.uid() and m.from_user_id = receiver_id)))
);

drop policy if exists "ref_update" on public.referrals;
create policy "ref_update" on public.referrals for update to authenticated
  using (auth.uid() in (referrer_id, receiver_id))
  with check (auth.uid() in (referrer_id, receiver_id));

-- The person who made a referral can withdraw it while it's still new
drop policy if exists "ref_delete" on public.referrals;
create policy "ref_delete" on public.referrals for delete to authenticated
  using (referrer_id = auth.uid() and stage = 'referred');

-- ── History of every change (shown as a timeline) ──
create table if not exists public.referral_events (
  id uuid primary key default gen_random_uuid(),
  referral_id uuid not null references public.referrals(id) on delete cascade,
  actor_id uuid references public.profiles(id) on delete set null,
  kind text not null check (kind in ('created','stage','note','intro','edit')),
  stage text,
  body text,
  created_at timestamptz not null default now()
);
create index if not exists referral_events_idx on public.referral_events (referral_id, created_at);
alter table public.referral_events enable row level security;

drop policy if exists "rev_read" on public.referral_events;
create policy "rev_read" on public.referral_events for select to authenticated using (
  exists (select 1 from referrals r where r.id = referral_id and auth.uid() in (r.referrer_id, r.receiver_id)));
drop policy if exists "rev_note" on public.referral_events;
create policy "rev_note" on public.referral_events for insert to authenticated with check (
  actor_id = auth.uid() and kind in ('note','intro')
  and exists (select 1 from referrals r where r.id = referral_id and auth.uid() in (r.referrer_id, r.receiver_id)));

-- ── Rules the database enforces on every change ──
create or replace function public.referrals_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); o record;
begin
  if tg_op = 'INSERT' then
    -- Copy the service and fee from the member's own listing (can't be faked)
    if new.offer_id is not null then
      select * into o from referral_offers where id = new.offer_id;
      if o.id is null or o.owner_id <> new.receiver_id or not o.active then
        raise exception 'That service is not available for referrals';
      end if;
      new.offer_title := o.title; new.fee_type := o.fee_type; new.fee_value := o.fee_value;
    else
      new.offer_title := coalesce(nullif(trim(new.offer_title),''), 'General referral');
      new.fee_type := 'agreement'; new.fee_value := null;
    end if;
    new.stage := 'referred'; new.deal_value := null; new.fee_amount := null;
    new.intro_sent_at := null; new.created_at := now(); new.updated_at := now();
    return new;
  end if;

  -- UPDATE: who may change what
  if new.referrer_id <> old.referrer_id or new.receiver_id <> old.receiver_id
     or new.offer_id is distinct from old.offer_id or new.offer_title is distinct from old.offer_title
     or new.fee_type <> old.fee_type or new.fee_value is distinct from old.fee_value
     or new.created_at <> old.created_at or new.consent <> old.consent then
    raise exception 'The referral terms cannot be changed';
  end if;
  if (new.customer_name, new.customer_email, new.customer_phone, new.customer_company, new.needs)
     is distinct from (old.customer_name, old.customer_email, old.customer_phone, old.customer_company, old.needs)
     and me is not null and me <> old.referrer_id then
    raise exception 'Only the person who made the referral can edit the customer details';
  end if;
  if (new.deal_value is distinct from old.deal_value or new.fee_amount is distinct from old.fee_amount)
     and me is not null and me <> old.receiver_id then
    raise exception 'Only the member who received the referral can set the deal value';
  end if;
  if new.stage <> old.stage and me is not null then
    if me = old.referrer_id and new.stage not in ('lost','fee_received') then
      raise exception 'The member who received the referral updates its progress';
    end if;
    if new.stage = 'fee_received' and (me <> old.referrer_id or old.stage <> 'fee_paid') then
      raise exception 'Only the person who made the referral can confirm the fee was received';
    end if;
    if me = old.receiver_id and new.stage = 'fee_received' then
      raise exception 'The person who made the referral confirms receipt';
    end if;
  end if;
  -- Work out the fee from the deal value when the fee is a percentage or fixed amount
  if new.fee_type = 'percent' and new.deal_value is not null and new.fee_value is not null then
    new.fee_amount := round(new.deal_value * new.fee_value / 100, 2);
  elsif new.fee_type = 'fixed' and new.fee_value is not null and new.stage in ('won','settled','fee_paid','fee_received') then
    new.fee_amount := new.fee_value;
  end if;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists referrals_guard_trg on public.referrals;
create trigger referrals_guard_trg before insert or update on public.referrals
  for each row execute function public.referrals_guard();

create or replace function public.referrals_log() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    insert into referral_events (referral_id, actor_id, kind, stage) values (new.id, new.referrer_id, 'created', 'referred');
  elsif new.stage <> old.stage then
    insert into referral_events (referral_id, actor_id, kind, stage, body)
      values (new.id, auth.uid(), 'stage', new.stage, case when new.stage = 'lost' then new.lost_reason end);
  elsif new.deal_value is distinct from old.deal_value then
    insert into referral_events (referral_id, actor_id, kind, body)
      values (new.id, auth.uid(), 'edit', 'Deal value set to $' || coalesce(new.deal_value::text, '—'));
  end if;
  if tg_op = 'UPDATE' and new.intro_sent_at is distinct from old.intro_sent_at and new.intro_sent_at is not null then
    insert into referral_events (referral_id, actor_id, kind, body) values (new.id, auth.uid(), 'intro', 'Intro email sent to the customer');
  end if;
  return null;
end $$;

drop trigger if exists referrals_log_trg on public.referrals;
create trigger referrals_log_trg after insert or update on public.referrals
  for each row execute function public.referrals_log();

-- ── Notification badge: new referrals to act on + fees to confirm ──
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
    'bookings', (select count(*) from bookings where host_id = auth.uid() and status = 'pending'),
    'referrals',(select count(*) from referrals
                 where (receiver_id = auth.uid() and stage = 'referred')
                    or (referrer_id = auth.uid() and stage = 'fee_paid'))
  );
$$;
revoke all on function public.my_badge_counts() from public, anon;
grant execute on function public.my_badge_counts() to authenticated;

-- ── Live updates for the tracker ──
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'referrals') then
    alter publication supabase_realtime add table public.referrals;
  end if;
end $$;
