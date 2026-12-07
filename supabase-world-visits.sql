-- ============================================================
-- TNT-ZOCKT — Besuche der Virtual World (Statistik für Affiliate-Partner und Supporter-Rangliste)
-- Im Supabase SQL Editor des Website-Projekts ausführen. Mehrfaches Ausführen schadet nicht.
--
-- Eine Zeile pro Besuch (Browser-Tab) der Welt von TNT:
--   * visitor: zufällige Kennung aus dem Browser (keine IP), für "eindeutige Besucher"
--   * country: Land aus dem Netz (Vercel), keine IP
--   * player/name/platform/tier: nur wenn angemeldet (Twitch, Kick, eigenes Konto)
--   * seconds: wie lange der Tab offen war (Meldung jede Minute)
--
-- Schreiben: nur der Server (api/world-ticket.js mit dem geheimen Schlüssel).
-- Lesen:     nur dein Admin-Konto (Admin-Bereich "Besucher" und "Nutzer").
-- ============================================================

begin;

create table if not exists public.world_visits (
  id         bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  last_seen  timestamptz not null default now(),
  seconds    integer     not null default 0,
  visitor    text        not null,
  country    text,
  referrer   text,
  player     text,
  name       text,
  platform   text,
  login      text,
  tier       smallint    not null default 0
);

create index if not exists world_visits_created_idx on public.world_visits (created_at desc);
create index if not exists world_visits_player_idx on public.world_visits (player, created_at desc) where player is not null;

alter table public.world_visits enable row level security;

drop policy if exists "Admin liest world_visits" on public.world_visits;
create policy "Admin liest world_visits" on public.world_visits for select to authenticated
  using (public.is_site_admin());

revoke insert, update, delete on public.world_visits from anon, authenticated;

commit;

-- Kontrolle (nur lesen): Tabelle leer, eine Policy.
select count(*) as besuche from public.world_visits;
select policyname, cmd from pg_policies where schemaname = 'public' and tablename = 'world_visits';
