-- Sperre über die IP-Adresse für eigene Konten der TNT-Zockt Virtual World.
-- Im Supabase SQL Editor des Website-Projekts ausführen (nach supabase-world-accounts.sql). Mehrfaches Ausführen schadet nicht.
--
-- Pro Konto die IP-Fingerabdrücke (HMAC, die Adresse selbst wird nie gespeichert) aus Registrierung und Anmeldung.
-- Ist ein Konto gesperrt (world_accounts.banned_at), gibt es von diesen IPs keine Registrierung und keine Anmeldung
-- mehr, ohne Zeitlimit. Wird ein Konto gelöscht, verschwinden seine Einträge mit.
-- Nur mit dem Server-Schlüssel lesbar und beschreibbar (RLS an, keine Regeln für Besucher).

create table if not exists public.world_account_ips (
  user_id uuid not null references public.world_accounts (user_id) on delete cascade,
  ip_hash text not null check (char_length(ip_hash) between 20 and 64),
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  primary key (user_id, ip_hash)
);

create index if not exists world_account_ips_hash_idx on public.world_account_ips (ip_hash);

alter table public.world_account_ips enable row level security;

notify pgrst, 'reload schema';

-- Eine IP-Sperre aufheben, ohne das Konto zu entsperren (z. B. geteilter Anschluss), geht nur über den Eintrag:
--   delete from public.world_account_ips
--   where user_id = (select user_id from public.world_accounts where username_lower = 'gesperrter_name');
