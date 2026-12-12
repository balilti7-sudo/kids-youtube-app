BEGIN;
SET LOCAL lock_timeout='2s';
DO $$ BEGIN
 IF (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public._parent_content_publisher(text)'::regprocedure) <> '719310761ce99ad51fd6b17c4f6b9af7'
 OR (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='public.child_get_allowed_videos_v2(uuid)'::regprocedure) <> '6f24c48bde0ab5b4104efd78b39c51fe'
 THEN RAISE EXCEPTION 'Review deployed function drift before migration'; END IF;
END $$;
-- Additive shadow first. Never change child/device/playlist approvals here.
CREATE TABLE public.approved_video_metadata (
  video_id text PRIMARY KEY CHECK(video_id ~ '^[A-Za-z0-9_-]{11}$'),
  channel_id text CHECK(channel_id ~ '^UC[A-Za-z0-9_-]{22}$'),
  title text,
  duration_seconds integer CHECK(duration_seconds >= 0),
  verified_at timestamptz NOT NULL,
  source text NOT NULL CHECK(source IN ('legacy_registry','youtube_videos_list','expired')),
  unavailable boolean NOT NULL DEFAULT false,
  CHECK(unavailable OR (channel_id IS NOT NULL AND title IS NOT NULL))
);
ALTER TABLE public.approved_video_metadata ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.approved_video_metadata FROM PUBLIC, anon, authenticated, service_role;
CREATE INDEX approved_video_metadata_expiry ON public.approved_video_metadata(verified_at) WHERE source<>'expired';

-- Bounded by actual approved video/playlist references, never seed an entire channel.
WITH refs AS MATERIALIZED (
  SELECT v.youtube_video_id id FROM public.device_video_whitelist a
    JOIN public.whitelisted_videos v ON v.id=a.video_id
  UNION SELECT youtube_video_id FROM public.playlist_videos
)
INSERT INTO public.approved_video_metadata(video_id,channel_id,title,duration_seconds,verified_at,source)
SELECT r.video_id,r.channel_id,r.payload#>>'{snippet,title}',
 CASE WHEN r.payload#>>'{contentDetails,duration}' ~ '^PT([0-9]{1,4}H)?([0-9]{1,3}M)?([0-9]{1,3}S)?$'
      AND r.payload#>>'{contentDetails,duration}' <> 'PT'
      THEN extract(epoch FROM (r.payload#>>'{contentDetails,duration}')::interval)::int END,
 r.refreshed_at,'legacy_registry'
FROM refs JOIN public.youtube_videos_registry r ON r.video_id=refs.id
WHERE r.refreshed_at>now()-interval '29 days'
 AND r.channel_id ~ '^UC[A-Za-z0-9_-]{22}$' AND r.payload#>>'{snippet,title}' IS NOT NULL
 AND r.payload#>>'{status,privacyStatus}'='public' AND r.payload#>>'{status,embeddable}'='true';

CREATE FUNCTION public.catalog_observe_approved_metadata(p_items jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE changed integer;
BEGIN
 IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items)>50 OR octet_length(p_items::text)>262144
 THEN RAISE EXCEPTION 'Invalid video details'; END IF;
 IF EXISTS(SELECT FROM jsonb_to_recordset(p_items) x(video_id text,channel_id text,title text,duration_seconds integer)
   WHERE video_id IS NULL OR video_id !~ '^[A-Za-z0-9_-]{11}$' OR channel_id IS NULL OR channel_id !~ '^UC[A-Za-z0-9_-]{22}$'
     OR title IS NULL OR char_length(title)>500 OR duration_seconds<0)
 THEN RAISE EXCEPTION 'Invalid video detail'; END IF;
 INSERT INTO public.approved_video_metadata AS m(video_id,channel_id,title,duration_seconds,verified_at,source,unavailable)
 SELECT x.video_id,x.channel_id,x.title,x.duration_seconds,now(),'youtube_videos_list',false
 FROM jsonb_to_recordset(p_items) x(video_id text,channel_id text,title text,duration_seconds integer)
 WHERE EXISTS(SELECT FROM public.device_video_whitelist a JOIN public.whitelisted_videos v ON v.id=a.video_id WHERE v.youtube_video_id=x.video_id)
    OR EXISTS(SELECT FROM public.playlist_videos p WHERE p.youtube_video_id=x.video_id)
    OR EXISTS(SELECT FROM public.device_whitelist a JOIN public.whitelisted_channels c ON c.id=a.channel_id WHERE c.youtube_channel_id=x.channel_id)
 ORDER BY x.video_id
 ON CONFLICT(video_id) DO UPDATE SET channel_id=excluded.channel_id,title=excluded.title,duration_seconds=excluded.duration_seconds,
   verified_at=excluded.verified_at,source=excluded.source,unavailable=false
 WHERE (m.channel_id,m.title,m.duration_seconds,m.source,m.unavailable) IS DISTINCT FROM
   (excluded.channel_id,excluded.title,excluded.duration_seconds,excluded.source,false)
   OR m.verified_at<now()-interval '1 day';
 GET DIAGNOSTICS changed = ROW_COUNT;
 RETURN changed;
END $$;
CREATE FUNCTION public.catalog_mark_metadata_unavailable(p_ids text[])
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE changed integer;
BEGIN
 IF p_ids IS NULL OR cardinality(p_ids)>50 THEN RAISE EXCEPTION 'Invalid ID batch'; END IF;
 INSERT INTO public.approved_video_metadata AS m(video_id,verified_at,source,unavailable)
 SELECT DISTINCT v,now(),'youtube_videos_list',true FROM unnest(p_ids) v
 WHERE v ~ '^[A-Za-z0-9_-]{11}$' AND (EXISTS(SELECT FROM public.approved_video_metadata m WHERE m.video_id=v)
   OR EXISTS(SELECT FROM public.device_video_whitelist a JOIN public.whitelisted_videos w ON a.video_id=w.id WHERE w.youtube_video_id=v)
   OR EXISTS(SELECT FROM public.playlist_videos p WHERE p.youtube_video_id=v))
 ORDER BY v
 ON CONFLICT(video_id) DO UPDATE SET channel_id=NULL,title=NULL,duration_seconds=NULL,unavailable=true,source=excluded.source,verified_at=now()
 WHERE NOT m.unavailable OR m.verified_at<now()-interval '1 day';
 GET DIAGNOSTICS changed = ROW_COUNT;
 RETURN changed;
END $$;

-- Keep only an approval reference/negative marker where an old reader could fall
-- back to a legacy mapping. Orphaned observations have no reason to persist.
CREATE FUNCTION public.catalog_expire_approved_metadata()
RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 WITH due AS MATERIALIZED (
   SELECT m.video_id FROM public.approved_video_metadata m WHERE m.source<>'expired'
     AND m.verified_at<=now()-interval '29 days' ORDER BY m.verified_at LIMIT 500 FOR UPDATE SKIP LOCKED
 ), referenced AS MATERIALIZED (
   SELECT id.video_id FROM due id WHERE EXISTS(SELECT FROM public.whitelisted_videos v WHERE v.youtube_video_id=id.video_id)
    OR EXISTS(SELECT FROM public.playlist_videos v WHERE v.youtube_video_id=id.video_id)
    OR EXISTS(SELECT FROM public.youtube_videos_registry r WHERE r.video_id=id.video_id)
    OR EXISTS(SELECT FROM public.parent_content_publishers p WHERE p.video_id=id.video_id)
 ), expired AS (
   UPDATE public.approved_video_metadata m SET channel_id=NULL,title=NULL,duration_seconds=NULL,
    source='expired',unavailable=true FROM referenced r WHERE r.video_id=m.video_id RETURNING m.video_id
 ), orphaned AS (
   DELETE FROM public.approved_video_metadata m USING due d WHERE m.video_id=d.video_id
    AND NOT EXISTS(SELECT FROM referenced r WHERE r.video_id=m.video_id) RETURNING m.video_id
 ) SELECT ((SELECT count(*) FROM expired)+(SELECT count(*) FROM orphaned))::integer
$$;
REVOKE ALL ON FUNCTION public.catalog_expire_approved_metadata() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.catalog_expire_approved_metadata() TO service_role;

-- Schedule only explicit parent decisions. The old APK reads its shelf directly
-- from PostgREST, so waiting until it can select an expired item's ID deadlocks.
CREATE TABLE public.approved_video_refresh_due (
  video_id text PRIMARY KEY CHECK(video_id ~ '^[A-Za-z0-9_-]{11}$'),
  due_at timestamptz NOT NULL
);
ALTER TABLE public.approved_video_refresh_due ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.approved_video_refresh_due FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX approved_video_refresh_due_at ON public.approved_video_refresh_due(due_at,video_id);
CREATE FUNCTION public._schedule_new_video_approval() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 INSERT INTO public.approved_video_refresh_due(video_id,due_at)
 SELECT v.youtube_video_id,coalesce(m.verified_at+interval '28 days',now())
 FROM public.whitelisted_videos v LEFT JOIN public.approved_video_metadata m ON m.video_id=v.youtube_video_id AND NOT m.unavailable
 WHERE v.id=NEW.video_id AND v.youtube_video_id ~ '^[A-Za-z0-9_-]{11}$'
 ON CONFLICT(video_id) DO NOTHING;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public._schedule_new_video_approval() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER approved_video_schedule_refresh AFTER INSERT OR UPDATE OF video_id ON public.device_video_whitelist
FOR EACH ROW EXECUTE FUNCTION public._schedule_new_video_approval();

INSERT INTO public.approved_video_refresh_due(video_id,due_at)
 SELECT DISTINCT v.youtube_video_id,coalesce(m.verified_at+interval '28 days',now())
 FROM public.device_video_whitelist a JOIN public.whitelisted_videos v ON v.id=a.video_id
 LEFT JOIN public.approved_video_metadata m ON m.video_id=v.youtube_video_id AND NOT m.unavailable
 WHERE v.youtube_video_id ~ '^[A-Za-z0-9_-]{11}$' ON CONFLICT DO NOTHING;

-- One indexed page, no catalog walk. A concurrent worker skips claimed rows.
-- Revoked items are removed without fetching. Transient failures retry after
-- the lease; unavailable answers retry after one day. Fresh items are deferred.
CREATE FUNCTION public.catalog_claim_due_approved_metadata()
RETURNS TABLE(video_id text) LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 WITH due AS MATERIALIZED (
  SELECT q.video_id FROM public.approved_video_refresh_due q
  WHERE q.due_at<=now() ORDER BY q.due_at,q.video_id LIMIT 50 FOR UPDATE SKIP LOCKED
 ), active AS MATERIALIZED (
  SELECT d.video_id,CASE WHEN m.video_id IS NULL OR m.source='expired' THEN now()
   WHEN m.unavailable THEN m.verified_at+interval '1 day' ELSE m.verified_at+interval '28 days' END AS refresh_at
  FROM due d LEFT JOIN public.approved_video_metadata m ON m.video_id=d.video_id
  WHERE EXISTS(SELECT FROM public.device_video_whitelist a JOIN public.whitelisted_videos v ON v.id=a.video_id
   WHERE v.youtube_video_id=d.video_id)
 ), revoked AS (
  DELETE FROM public.approved_video_refresh_due q USING due d WHERE q.video_id=d.video_id
   AND NOT EXISTS(SELECT FROM active a WHERE a.video_id=d.video_id)
 ), claimed AS (
  UPDATE public.approved_video_refresh_due q SET due_at=greatest(now()+interval '1 hour',a.refresh_at)
  FROM active a WHERE q.video_id=a.video_id RETURNING q.video_id,a.refresh_at
 ) SELECT c.video_id FROM claimed c WHERE c.refresh_at<=now()
$$;
REVOKE ALL ON FUNCTION public.catalog_claim_due_approved_metadata() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.catalog_claim_due_approved_metadata() TO service_role;

-- Standalone legacy approval mapping remains available during the rollout. A fresh
-- API response takes precedence. Expired/negative lean evidence requires a new
-- official read, including when a legacy mapping exists.
CREATE OR REPLACE FUNCTION public._parent_content_publisher(p_video text)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT CASE WHEN m.video_id IS NOT NULL THEN
   CASE WHEN NOT m.unavailable AND m.verified_at>now()-interval '29 days' THEN m.channel_id END
 ELSE coalesce((SELECT r.channel_id FROM public.youtube_videos_registry r WHERE r.video_id=p_video AND r.refreshed_at>now()-interval '29 days'),
  (SELECT p.channel_id FROM public.parent_content_publishers p WHERE p.video_id=p_video)) END
 FROM (VALUES(p_video)) input(id) LEFT JOIN public.approved_video_metadata m ON m.video_id=input.id
$$;
CREATE FUNCTION public._device_metadata_playable(d public.devices,p_video text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT EXISTS(SELECT FROM public.approved_video_metadata m
 WHERE m.video_id=p_video AND NOT m.unavailable AND m.verified_at>now()-interval '29 days'
 AND NOT public._device_playback_blocked(d)
 AND (d.daily_time_limit_minutes=0 OR public._device_watch_seconds_today(d.id)<60*d.daily_time_limit_minutes)
 AND (d.allow_shorts OR (m.duration_seconds>0 AND NOT public._video_is_youtube_short(m.title,m.duration_seconds)))
 AND NOT public._device_video_channel_blocked(d.id,m.channel_id,p_video)
 AND NOT EXISTS(SELECT FROM public.device_hidden_videos h WHERE h.device_id=d.id AND h.youtube_video_id=p_video)
 AND (EXISTS(SELECT FROM public.device_video_whitelist a JOIN public.whitelisted_videos v ON v.id=a.video_id WHERE a.device_id=d.id AND v.youtube_video_id=p_video)
 OR EXISTS(SELECT FROM public.device_whitelist a JOIN public.whitelisted_channels c ON c.id=a.channel_id WHERE a.device_id=d.id AND c.youtube_channel_id=m.channel_id)))
$$;
CREATE FUNCTION public.child_video_is_allowed(p_access_token uuid,p_video text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT EXISTS(SELECT FROM public.devices d WHERE d.child_access_token=p_access_token AND public._device_metadata_playable(d,p_video))
$$;
CREATE FUNCTION public.device_video_is_allowed(p_device_id uuid,p_video text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT EXISTS(SELECT FROM public.devices d WHERE d.id=p_device_id AND d.user_id=auth.uid() AND public._device_metadata_playable(d,p_video))
$$;
CREATE FUNCTION public.catalog_child_allowed_ids(p_access_token uuid,p_ids text[])
RETURNS TABLE(video_id text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT DISTINCT v FROM public.devices d CROSS JOIN unnest(CASE WHEN cardinality(p_ids)<=50 THEN p_ids END) v
 WHERE d.child_access_token=p_access_token AND public._device_metadata_playable(d,v)
$$;
CREATE FUNCTION public.catalog_child_candidate_ids(p_access_token uuid,p_ids text[])
RETURNS TABLE(video_id text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT DISTINCT ids.id FROM public.devices d CROSS JOIN unnest(CASE WHEN cardinality(p_ids)<=50 THEN p_ids END) ids(id)
 WHERE d.child_access_token=p_access_token AND NOT public._device_playback_blocked(d)
 AND (d.daily_time_limit_minutes=0 OR public._device_watch_seconds_today(d.id)<60*d.daily_time_limit_minutes)
 AND NOT EXISTS(SELECT FROM public.device_hidden_videos h WHERE h.device_id=d.id AND h.youtube_video_id=ids.id)
 AND (EXISTS(SELECT FROM public.device_video_whitelist a JOIN public.whitelisted_videos v ON v.id=a.video_id WHERE a.device_id=d.id AND v.youtube_video_id=ids.id)
 OR EXISTS(SELECT FROM public.device_whitelist a JOIN public.whitelisted_channels c ON c.id=a.channel_id
 WHERE a.device_id=d.id AND (EXISTS(SELECT FROM public.approved_video_metadata m WHERE m.video_id=ids.id AND m.channel_id=c.youtube_channel_id)
 OR EXISTS(SELECT FROM public.playlists p JOIN public.playlist_videos v ON v.playlist_id=p.id
 WHERE p.user_id=d.user_id AND (p.device_id IS NULL OR p.device_id=d.id) AND v.youtube_video_id=ids.id AND v.youtube_channel_id=c.youtube_channel_id))))
$$;
REVOKE ALL ON FUNCTION public._device_metadata_playable(public.devices,text), public.child_video_is_allowed(uuid,text),
 public.device_video_is_allowed(uuid,text), public.catalog_child_allowed_ids(uuid,text[]),public.catalog_child_candidate_ids(uuid,text[]),
 public.catalog_mark_metadata_unavailable(text[]), public.catalog_observe_approved_metadata(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.child_video_is_allowed(uuid,text) TO anon,authenticated;
GRANT EXECUTE ON FUNCTION public.device_video_is_allowed(uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.catalog_child_allowed_ids(uuid,text[]),public.catalog_child_candidate_ids(uuid,text[]),
 public.catalog_mark_metadata_unavailable(text[]),public.catalog_observe_approved_metadata(jsonb) TO service_role;
CREATE OR REPLACE FUNCTION public.child_get_allowed_videos_v2(p_access_token uuid)
RETURNS TABLE(device_id uuid,is_blocked boolean,youtube_video_id text,title text,
  thumbnail_url text,youtube_channel_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT d.id,d.is_blocked,v.youtube_video_id,v.title,v.thumbnail_url,coalesce(m.channel_id,r.channel_id,publisher.channel_id,v.youtube_channel_id)
  FROM public.devices d
  JOIN public.device_video_whitelist a ON a.device_id=d.id
  JOIN public.whitelisted_videos v ON v.id=a.video_id
  LEFT JOIN public.approved_video_metadata m ON m.video_id=v.youtube_video_id
  LEFT JOIN public.youtube_videos_registry r ON m.video_id IS NULL AND r.video_id=v.youtube_video_id
  LEFT JOIN public.parent_content_publishers publisher ON publisher.video_id=v.youtube_video_id
  CROSS JOIN LATERAL (SELECT coalesce(m.duration_seconds,
    CASE WHEN r.payload#>>'{contentDetails,duration}' ~ '^PT([0-9]{1,4}H)?([0-9]{1,3}M)?([0-9]{1,3}S)?$'
           AND r.payload#>>'{contentDetails,duration}' <> 'PT'
         THEN extract(epoch FROM (r.payload#>>'{contentDetails,duration}')::interval)::int END,
    v.duration_seconds) AS seconds) duration
  WHERE d.child_access_token=p_access_token AND NOT d.is_blocked
    AND (m.video_id IS NULL OR (NOT m.unavailable AND m.verified_at>now()-interval '29 days'))
    AND d.screen_time_phase NOT IN ('challenge','locked')
    AND (d.daily_time_limit_minutes=0 OR public._device_watch_seconds_today(d.id)<60*d.daily_time_limit_minutes)
    AND coalesce(m.channel_id,r.channel_id,publisher.channel_id,v.youtube_channel_id) ~ '^UC[A-Za-z0-9_-]{22}$'
    AND NOT public._device_video_channel_blocked(d.id,coalesce(m.channel_id,r.channel_id,publisher.channel_id,v.youtube_channel_id),v.youtube_video_id)
    AND NOT EXISTS(SELECT FROM public.device_hidden_videos h
                   WHERE h.device_id=d.id AND h.youtube_video_id=v.youtube_video_id)
    AND (d.allow_shorts OR (duration.seconds>0 AND NOT public._video_is_youtube_short(
      coalesce(m.title,r.payload#>>'{snippet,title}',v.title),duration.seconds)))
  ORDER BY a.added_at DESC,v.youtube_video_id
$$;
COMMIT;