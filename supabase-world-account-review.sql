-- Aufhebung der IP-Sperre auf Antrag (eigene Konten der TNT-Zockt Virtual World).
-- Im Supabase SQL Editor des Website-Projekts ausführen (nach supabase-world-accounts.sql). Mehrfaches Ausführen schadet nicht.
--
-- Wer wegen einer gesperrten IP (oder gleichem Namen/Geburtsdatum wie ein gesperrtes Konto) nicht hinein kommt, kann in der
-- Welt «Aufhebung beantragen». Das Konto wartet dann mit review_status = 'pending' auf Freigabe (kein Zutritt bis dahin).
-- Verifizierte Konten (id_verified_at gesetzt) betrifft die IP-Sperre nicht mehr.

alter table public.world_accounts add column if not exists review_status text check (review_status in ('pending', 'rejected'));
alter table public.world_accounts add column if not exists review_message text check (char_length(review_message) <= 500);
alter table public.world_accounts add column if not exists review_requested_at timestamptz;

notify pgrst, 'reload schema';

-- Offene Anträge anzeigen (mit E-Mail für die Rückfrage, z. B. Ausweis):
--   select a.username, a.full_name, a.country, a.birthdate, a.review_message, a.review_requested_at, u.email
--   from public.world_accounts a join auth.users u on u.id = a.user_id
--   where a.review_status = 'pending' order by a.review_requested_at;
--
-- Freigeben (nach Ausweis-Prüfung; gilt dann auch für die Casino-Räume):
--   update public.world_accounts set id_verified_at = now(), review_status = null where username_lower = 'benutzername';
--
-- Ablehnen:
--   update public.world_accounts set review_status = 'rejected' where username_lower = 'benutzername';
