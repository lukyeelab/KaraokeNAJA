-- ============================================================================
-- BandBox Web Karaoke — Supabase PostgreSQL Schema
-- Designed for Supabase Free Tier (5GB Egress, 200 Concurrent, 2M Messages)
-- Host connects via Realtime; 50-100+ Guests read Edge-cached queue API.
-- ============================================================================

create extension if not exists pgcrypto;

-- 1. Permanent Song Cache (deduplicated by canonical_key, files on Google Drive 5TB)
create table if not exists public.songs_cache (
  id uuid primary key default gen_random_uuid(),
  canonical_key text unique not null,
  source_url text,
  source_type text not null default 'youtube' check (source_type in ('youtube', 'upload', 'demo')),
  title text not null,
  artist text not null default '',
  duration_sec double precision,
  thumbnail_url text,
  is_karaoke_direct boolean not null default false,
  audio_format text not null default 'flac' check (audio_format in ('flac', 'opus', 'wav')),
  drive_files jsonb not null default '{}'::jsonb,
  lyrics_synced jsonb not null default '[]'::jsonb,
  lyrics_source text not null default 'none' check (lyrics_source in ('lrclib', 'web_whisper', 'captions', 'demo', 'none')),
  status text not null default 'pending' check (status in ('pending', 'processing_lane1', 'processing_lane2', 'ready', 'failed')),
  processing_tier text check (processing_tier in ('tablet', 'home_pc', 'modal', 'direct', 'demo')),
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_songs_canonical on public.songs_cache (canonical_key);
create index if not exists idx_songs_status on public.songs_cache (status);

-- 2. Karaoke Rooms
create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  code text unique not null,
  name text not null default 'BandBox Stage',
  host_secret_hash text not null,
  settings jsonb not null default '{
    "audioFormat": "flac",
    "replaceExistingFormat": false,
    "allowGuestReorder": false,
    "allowTabletWebGpu": true,
    "maxGuestQueuePerUser": 10,
    "defaultSyncOffsetMs": 0,
    "indexedDbQuotaMb": 5120
  }'::jsonb,
  playback_state jsonb not null default '{
    "currentQueueItemId": null,
    "isPlaying": false,
    "positionSec": 0,
    "pitchSemitones": 0,
    "tempoRate": 1.0
  }'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_rooms_code on public.rooms (code);

-- 3. Room Queue Items (supports Play Next fractional positioning & soft-delete to Lane 2)
create table if not exists public.queue_items (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  song_id uuid not null references public.songs_cache(id) on delete cascade,
  position double precision not null,
  requested_by text not null default 'Guest',
  requested_device_id text,
  mode text not null default 'stem_ai' check (mode in ('stem_ai', 'karaoke_direct')),
  status text not null default 'queued' check (status in ('queued', 'playing', 'played', 'removed_to_wishlist')),
  created_at timestamptz not null default now()
);

create index if not exists idx_queue_room_status_pos
  on public.queue_items (room_id, status, position);

-- 4. 2-Lane Background Processing Jobs
-- Lane 1 = Urgent (Top 3-5 queue items / Play Next) -> Tablet -> Home PC -> Modal Cloud GPU
-- Lane 2 = Background Wishlist (Queue 6+ & soft-deleted songs) -> Home PC ONLY (NEVER Modal!)
create table if not exists public.background_jobs (
  id uuid primary key default gen_random_uuid(),
  song_id uuid unique not null references public.songs_cache(id) on delete cascade,
  lane smallint not null default 1 check (lane in (1, 2)),
  priority int not null default 100,
  audio_format text not null default 'flac' check (audio_format in ('flac', 'opus', 'wav')),
  replace_existing boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'claimed', 'done', 'failed')),
  worker_id text,
  attempts int not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_jobs_lane_status_prio
  on public.background_jobs (lane, status, priority, created_at);

-- Updated-at trigger helper
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_songs_cache_updated on public.songs_cache;
create trigger trg_songs_cache_updated
  before update on public.songs_cache
  for each row execute function public.set_updated_at();

drop trigger if exists trg_rooms_updated on public.rooms;
create trigger trg_rooms_updated
  before update on public.rooms
  for each row execute function public.set_updated_at();

drop trigger if exists trg_background_jobs_updated on public.background_jobs;
create trigger trg_background_jobs_updated
  before update on public.background_jobs
  for each row execute function public.set_updated_at();

-- Atomic job claim RPC using FOR UPDATE SKIP LOCKED
-- Always prioritizes Lane 1 over Lane 2. Modal Cloud GPU MUST pass p_allow_lane2 = false.
create or replace function public.claim_next_job(
  p_worker_id text,
  p_allow_lane2 boolean default false
)
returns table (
  job_id uuid,
  song_id uuid,
  lane smallint,
  audio_format text,
  replace_existing boolean,
  canonical_key text,
  source_url text,
  title text,
  artist text
)
language plpgsql
security definer
as $$
declare
  v_job_id uuid;
begin
  select bj.id
  into v_job_id
  from public.background_jobs bj
  where bj.status = 'pending'
    and (bj.lane = 1 or (p_allow_lane2 and bj.lane = 2))
  order by bj.lane asc, bj.priority asc, bj.created_at asc
  for update skip locked
  limit 1;

  if v_job_id is null then
    return;
  end if;

  update public.background_jobs bj
  set status = 'claimed',
      worker_id = p_worker_id,
      attempts = bj.attempts + 1,
      updated_at = now()
  where bj.id = v_job_id;

  return query
  select
    bj.id as job_id,
    s.id as song_id,
    bj.lane,
    bj.audio_format,
    bj.replace_existing,
    s.canonical_key,
    s.source_url,
    s.title,
    s.artist
  from public.background_jobs bj
  join public.songs_cache s on s.id = bj.song_id
  where bj.id = v_job_id;
end;
$$;

-- Row Level Security (mutations go through Next.js API routes using service_role)
alter table public.songs_cache enable row level security;
alter table public.rooms enable row level security;
alter table public.queue_items enable row level security;
alter table public.background_jobs enable row level security;

-- Read-only policies for Host Realtime subscription (anon key never mutates directly)
drop policy if exists "songs_cache_read" on public.songs_cache;
create policy "songs_cache_read" on public.songs_cache for select using (true);

drop policy if exists "rooms_read" on public.rooms;
create policy "rooms_read" on public.rooms for select using (true);

drop policy if exists "queue_items_read" on public.queue_items;
create policy "queue_items_read" on public.queue_items for select using (true);

-- Explicit grants required on newer Supabase Postgres projects for service_role & anon
grant usage on schema public to anon, authenticated, service_role;
grant all privileges on all tables in schema public to service_role;
grant all privileges on all sequences in schema public to service_role;
grant execute on function public.claim_next_job(text, boolean) to service_role;
grant select on public.songs_cache, public.rooms, public.queue_items to anon, authenticated;

-- Enable Realtime ONLY on queue_items and songs_cache (idempotent so re-running schema.sql never throws 42710)
do $$
begin
  alter publication supabase_realtime add table public.queue_items;
exception
  when duplicate_object then null;
end $$;

do $$
begin
  alter publication supabase_realtime add table public.songs_cache;
exception
  when duplicate_object then null;
end $$;
