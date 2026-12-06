-- Videos für die Jukebox der Virtual World (nach supabase-jukebox.sql ausführen).
-- Im Supabase SQL Editor des Website-Projekts ausführen. Mehrfaches Ausführen schadet nicht.
--
--   * jukebox_tracks.video_url   MP4/WebM aus dem Speicher "jukebox" (Ordner videos/)
--   * jukebox_tracks.youtube_id  YouTube-Video (11 Zeichen), läuft als eingebetteter Player
--   * Jeder Eintrag hat genau eine Quelle: Musikdatei, Videodatei oder YouTube.
--   * Speicher "jukebox": Videos (video/mp4, video/webm) bis 50 MB erlaubt.

begin;

alter table public.jukebox_tracks add column if not exists video_url text;
alter table public.jukebox_tracks add column if not exists youtube_id text;
alter table public.jukebox_tracks alter column file_url drop not null;
alter table public.jukebox_tracks alter column file_path drop not null;

alter table public.jukebox_tracks drop constraint if exists jukebox_tracks_source_check;
alter table public.jukebox_tracks add constraint jukebox_tracks_source_check check (
  (file_url is not null)::int + (video_url is not null)::int + (youtube_id is not null)::int = 1
  and (youtube_id is null or youtube_id ~ '^[A-Za-z0-9_-]{11}$')
  and (youtube_id is not null or file_path is not null)
);

update storage.buckets
  set file_size_limit = 52428800,
      allowed_mime_types = array['audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/webm', 'video/mp4', 'video/webm']
  where id = 'jukebox';

commit;
