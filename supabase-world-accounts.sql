-- Eigene Konten der TNT-Zockt Virtual World (ohne Twitch/Kick): Benutzername oder E-Mail plus Passwort.
-- Im Supabase SQL Editor des Website-Projekts ausführen. Mehrfaches Ausführen schadet nicht.
--
-- Das Login selbst (E-Mail, Passwort) liegt in Supabase Auth. Hier stehen die Angaben aus der Registrierung:
-- Benutzername (in der Welt sichtbar), Name, Wohnland, Geburtsdatum (nur ab 18), bestätigte Regel-Version mit Zeit.
-- Angelegt wird ein Eintrag nur über /api/world-account der Website, nach Prüfung von Alter und Angaben.
-- Nur mit dem Server-Schlüssel lesbar und beschreibbar (RLS an, keine Regeln für Besucher).

create table if not exists public.world_accounts (
  user_id uuid primary key references auth.users (id) on delete cascade,
  username text not null check (username ~ '^[A-Za-z0-9_]{3,20}$'),
  username_lower text generated always as (lower(username)) stored,
  full_name text not null check (char_length(full_name) between 2 and 80),
  country text not null check (country ~ '^[A-Z]{2}$'),
  birthdate date not null,
  rules_version int not null check (rules_version > 0),
  rules_accepted_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  -- Sperre bei Regelverstoss: gesetzt = kein Welt-Ticket mehr (auch nicht beim Erneuern)
  banned_at timestamptz,
  ban_reason text,
  -- Ausweis geprüft (später, Pflicht für die Casino-Räume)
  id_verified_at timestamptz
);

create unique index if not exists world_accounts_username_lower_key on public.world_accounts (username_lower);

alter table public.world_accounts enable row level security;

notify pgrst, 'reload schema';

-- Konto sperren (Beispiel):
--   update public.world_accounts set banned_at = now(), ban_reason = 'Grund' where username_lower = 'benutzername';
-- Sperre aufheben:
--   update public.world_accounts set banned_at = null, ban_reason = null where username_lower = 'benutzername';
