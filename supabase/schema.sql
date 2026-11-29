-- Humidor Vault schema (tables prefixed hv_ because this Supabase project is shared with other apps)

create table if not exists public.hv_humidors (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id text not null,
  name text not null default 'Humidor',
  type text,
  target_rh numeric, target_temp numeric,
  min_rh numeric, max_rh numeric, min_temp numeric, max_temp numeric,
  current_rh numeric, current_temp numeric,
  govee_sku text, govee_device_id text,
  last_updated text,
  history jsonb not null default '[]'::jsonb,
  alarms jsonb not null default '[]'::jsonb,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.hv_cigars (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id text not null,
  humidor_id text,
  brand text, name text, manufacturer text, origin text, vitola text,
  length numeric, ring_gauge numeric, strength text,
  wrapper text, binder text, filler text,
  quantity integer not null default 0,
  retail_price numeric, price_paid numeric,
  date_added date,
  rating numeric,
  is_grail boolean not null default false,
  image_url text,
  flavor_tags text[] not null default '{}',
  tasting_notes text,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, id),
  foreign key (user_id, humidor_id) references public.hv_humidors(user_id, id) on delete cascade
);

create table if not exists public.hv_smoke_sessions (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id text not null,
  cigar_id text,
  cigar_label text,
  cigar_source text,       -- humidor | purchased | gifted | shared | other
  cigar_source_from text,  -- shop, lounge or person
  date date,
  location_name text,
  address text,
  lat double precision, lng double precision,
  rating numeric,
  pairing text,
  notes text,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.hv_wishlist (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id text not null,
  brand text, name text, vitola text,
  notes text,
  rating numeric,
  source_session_id text,
  date_added date,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

create index if not exists hv_cigars_humidor_idx on public.hv_cigars (user_id, humidor_id);

-- updated_at trigger
create or replace function public.hv_touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin new.updated_at = now(); return new; end $$;

do $$ declare t text; begin
  foreach t in array array['hv_humidors','hv_cigars','hv_smoke_sessions','hv_wishlist'] loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format('create trigger %I_touch before update on public.%I for each row execute function public.hv_touch_updated_at()', t, t);
  end loop;
end $$;

-- Row level security: each signed-in user sees and edits only their own rows
alter table public.hv_humidors enable row level security;
alter table public.hv_cigars enable row level security;
alter table public.hv_smoke_sessions enable row level security;
alter table public.hv_wishlist enable row level security;

do $$ declare t text; begin
  foreach t in array array['hv_humidors','hv_cigars','hv_smoke_sessions','hv_wishlist'] loop
    execute format('drop policy if exists "own rows select" on public.%I', t);
    execute format('drop policy if exists "own rows insert" on public.%I', t);
    execute format('drop policy if exists "own rows update" on public.%I', t);
    execute format('drop policy if exists "own rows delete" on public.%I', t);
    execute format('create policy "own rows select" on public.%I for select to authenticated using (user_id = (select auth.uid()))', t);
    execute format('create policy "own rows insert" on public.%I for insert to authenticated with check (user_id = (select auth.uid()))', t);
    execute format('create policy "own rows update" on public.%I for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()))', t);
    execute format('create policy "own rows delete" on public.%I for delete to authenticated using (user_id = (select auth.uid()))', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;

-- Photo storage: public bucket for rendering, writes limited to the user's own folder (<user_id>/...)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('cigar-photos', 'cigar-photos', true, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = excluded.public,
  file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "hv photos select own" on storage.objects;
drop policy if exists "hv photos insert own" on storage.objects;
drop policy if exists "hv photos update own" on storage.objects;
drop policy if exists "hv photos delete own" on storage.objects;
create policy "hv photos select own" on storage.objects for select to authenticated
  using (bucket_id = 'cigar-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "hv photos insert own" on storage.objects for insert to authenticated
  with check (bucket_id = 'cigar-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "hv photos update own" on storage.objects for update to authenticated
  using (bucket_id = 'cigar-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "hv photos delete own" on storage.objects for delete to authenticated
  using (bucket_id = 'cigar-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- ---------------------------------------------------------------------------
-- Added Nov 2026 (applied as migrations hv_smoke_atmosphere_flavors, hv_push_alerts)
--   hv_smoke_sessions: atmosphere_rating numeric, atmosphere_notes text, flavor_tags text[]
--   hv_humidors: alert_state text ('ok' | 'drift'), written only by the daily drift check
--   hv_push_subscriptions: one row per phone/browser that turned on alerts (RLS: own rows)
--   hv_private_config: locked table (no grants) holding the scheduler secret hash and the
--     notification private key; read only through security-definer functions
--     hv_cron_snapshot / hv_cron_set_alert_state / hv_cron_drop_subscription / hv_cron_vapid,
--     which all require the HV_CRON_SECRET value set in Netlify.
-- ---------------------------------------------------------------------------
