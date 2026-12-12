-- Apply only after the metadata worker and parent publisher writer are ready.
-- Roll back both reader migrations with supabase/sql/rollback-approved-video-metadata.sql
-- while the legacy registry is retained. No data retirement is part of this cutover.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

DO $guard$
BEGIN
  IF (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
      WHERE oid = 'public._parent_content_publisher(text)'::regprocedure)
      IS DISTINCT FROM 'd3ecc40962935ca8e268b47369be5900'
    OR (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
      WHERE oid = 'public.child_get_allowed_videos_v2(uuid)'::regprocedure)
      IS DISTINCT FROM '3cc4cea2c1213f3c0dcf28c0d1c3b15c'
    OR (SELECT md5(replace(prosrc, chr(13), '')) FROM pg_proc
      WHERE oid = 'public.catalog_expire_approved_metadata()'::regprocedure)
      IS DISTINCT FROM 'a9eee066ffb732208bf97f8313002430'
  THEN
    RAISE EXCEPTION 'Review deployed reader drift before compact catalog cutover';
  END IF;
END
$guard$;

-- Fail immediately if a publisher or approval is being written. Reads continue.
LOCK TABLE public.device_video_whitelist, public.whitelisted_videos,
  public.playlist_videos, public.youtube_videos_registry,
  public.parent_content_publishers, public.approved_video_metadata IN SHARE MODE NOWAIT;

-- Catch approvals created during the shadow phase. Only probe the primary key
-- for specific parent decisions. A channel grant never imports its history.
CREATE TEMP TABLE compact_catalog_refs ON COMMIT DROP AS
WITH refs AS (
  SELECT v.youtube_video_id AS id FROM public.device_video_whitelist a
    JOIN public.whitelisted_videos v ON v.id = a.video_id
  UNION SELECT youtube_video_id FROM public.playlist_videos
)
SELECT r.video_id, r.channel_id, r.refreshed_at, r.payload
FROM refs
CROSS JOIN LATERAL (
  SELECT video_id, channel_id, refreshed_at, payload
  FROM public.youtube_videos_registry WHERE video_id = refs.id LIMIT 1
) r;

INSERT INTO public.approved_video_metadata
  (video_id, channel_id, title, duration_seconds, verified_at, source)
SELECT video_id, channel_id, payload #>> '{snippet,title}',
  CASE WHEN payload #>> '{contentDetails,duration}' ~ '^PT([0-9]{1,4}H)?([0-9]{1,3}M)?([0-9]{1,3}S)?$'
          AND payload #>> '{contentDetails,duration}' <> 'PT'
       THEN extract(epoch FROM (payload #>> '{contentDetails,duration}')::interval)::int END,
  refreshed_at, 'legacy_registry'
FROM pg_temp.compact_catalog_refs
WHERE refreshed_at > now() - interval '29 days' AND refreshed_at <= now()
  AND video_id ~ '^[A-Za-z0-9_-]{11}$' AND channel_id ~ '^UC[A-Za-z0-9_-]{22}$'
  AND payload #>> '{snippet,title}' IS NOT NULL
  AND payload #>> '{status,privacyStatus}' = 'public'
  AND payload #>> '{status,embeddable}' = 'true'
  AND coalesce(payload #>> '{snippet,channelId}', channel_id) = channel_id
ON CONFLICT (video_id) DO NOTHING;

-- Never revive a negative or expired observation. Never silently substitute
-- another publisher for a registry-backed approval or pending parent selection.
DO $guard$
BEGIN
  IF EXISTS (
    SELECT FROM pg_temp.compact_catalog_refs r
    LEFT JOIN public.approved_video_metadata m USING (video_id)
    WHERE m.video_id IS NULL OR (NOT m.unavailable AND (
      m.channel_id IS DISTINCT FROM r.channel_id OR
      coalesce(r.payload #>> '{snippet,channelId}', r.channel_id) <> r.channel_id
    ))
  ) OR EXISTS (
    SELECT FROM public.parent_content_publishers p
    CROSS JOIN LATERAL (
      SELECT channel_id FROM public.youtube_videos_registry
      WHERE video_id = p.video_id LIMIT 1
    ) r
    WHERE p.channel_id IS DISTINCT FROM r.channel_id
  ) THEN
    RAISE EXCEPTION 'Compact catalog verification required';
  END IF;
END
$guard$;

CREATE OR REPLACE FUNCTION public._parent_content_publisher(p_video text)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN m.video_id IS NOT NULL THEN
    CASE WHEN NOT m.unavailable AND m.verified_at > now() - interval '29 days' THEN m.channel_id END
  ELSE p.channel_id END
  FROM (VALUES (p_video)) AS input(id)
  LEFT JOIN public.approved_video_metadata m ON m.video_id = input.id
  LEFT JOIN public.parent_content_publishers p ON p.video_id = input.id
$$;

CREATE OR REPLACE FUNCTION public.child_get_allowed_videos_v2(p_access_token uuid)
RETURNS TABLE(device_id uuid, is_blocked boolean, youtube_video_id text, title text,
  thumbnail_url text, youtube_channel_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT d.id, d.is_blocked, v.youtube_video_id, v.title, v.thumbnail_url, info.channel_id
  FROM public.devices d
  JOIN public.device_video_whitelist a ON a.device_id = d.id
  JOIN public.whitelisted_videos v ON v.id = a.video_id
  LEFT JOIN public.approved_video_metadata m ON m.video_id = v.youtube_video_id
  LEFT JOIN public.parent_content_publishers publisher ON publisher.video_id = v.youtube_video_id
  CROSS JOIN LATERAL (
    SELECT coalesce(m.channel_id, publisher.channel_id, v.youtube_channel_id) AS channel_id,
           coalesce(m.duration_seconds, v.duration_seconds) AS seconds
  ) info
  WHERE d.child_access_token = p_access_token AND NOT d.is_blocked
    AND (m.video_id IS NULL OR (NOT m.unavailable AND m.verified_at > now() - interval '29 days'))
    AND d.screen_time_phase NOT IN ('challenge', 'locked')
    AND (d.daily_time_limit_minutes = 0 OR public._device_watch_seconds_today(d.id) < 60 * d.daily_time_limit_minutes)
    AND info.channel_id ~ '^UC[A-Za-z0-9_-]{22}$'
    AND NOT public._device_video_channel_blocked(d.id, info.channel_id, v.youtube_video_id)
    AND NOT EXISTS (SELECT FROM public.device_hidden_videos h
                    WHERE h.device_id = d.id AND h.youtube_video_id = v.youtube_video_id)
    AND (d.allow_shorts OR (info.seconds > 0 AND NOT public._video_is_youtube_short(
      coalesce(m.title, v.title), info.seconds)))
  ORDER BY a.added_at DESC, v.youtube_video_id
$$;

-- Future expiry jobs retain negative markers only for remaining reader
-- fallbacks. This migration never invokes the worker or purges the registry.
CREATE OR REPLACE FUNCTION public.catalog_expire_approved_metadata()
RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  WITH due AS MATERIALIZED (
    SELECT m.video_id FROM public.approved_video_metadata m
    WHERE m.source <> 'expired' AND m.verified_at <= now() - interval '29 days'
    ORDER BY m.verified_at LIMIT 500 FOR UPDATE SKIP LOCKED
  ), referenced AS MATERIALIZED (
    SELECT d.video_id FROM due d
    WHERE EXISTS (SELECT FROM public.whitelisted_videos v WHERE v.youtube_video_id = d.video_id)
       OR EXISTS (SELECT FROM public.playlist_videos v WHERE v.youtube_video_id = d.video_id)
       OR EXISTS (SELECT FROM public.parent_content_publishers p WHERE p.video_id = d.video_id)
  ), expired AS (
    UPDATE public.approved_video_metadata m
    SET channel_id = NULL, title = NULL, duration_seconds = NULL, source = 'expired', unavailable = true
    FROM referenced r WHERE r.video_id = m.video_id RETURNING m.video_id
  ), orphaned AS (
    DELETE FROM public.approved_video_metadata m USING due d
    WHERE m.video_id = d.video_id AND NOT EXISTS (SELECT FROM referenced r WHERE r.video_id = m.video_id)
    RETURNING m.video_id
  )
  SELECT ((SELECT count(*) FROM expired) + (SELECT count(*) FROM orphaned))::integer
$$;
COMMIT;
