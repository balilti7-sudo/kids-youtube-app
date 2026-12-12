-- Restore legacy readers only after rolling back new server/client traffic.
-- Retain all additive data, approval edges, RPC ACLs and rollback options.
BEGIN;
SET LOCAL lock_timeout='2s';
CREATE OR REPLACE FUNCTION public._parent_content_publisher(p_video text)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT coalesce((SELECT r.channel_id FROM public.youtube_videos_registry r WHERE r.video_id=p_video),
                  (SELECT p.channel_id FROM public.parent_content_publishers p WHERE p.video_id=p_video))
$$;
CREATE OR REPLACE FUNCTION public.child_get_allowed_videos_v2(p_access_token uuid)
RETURNS TABLE(device_id uuid,is_blocked boolean,youtube_video_id text,title text,
  thumbnail_url text,youtube_channel_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT d.id,d.is_blocked,v.youtube_video_id,v.title,v.thumbnail_url,coalesce(r.channel_id,publisher.channel_id,v.youtube_channel_id)
  FROM public.devices d
  JOIN public.device_video_whitelist a ON a.device_id=d.id
  JOIN public.whitelisted_videos v ON v.id=a.video_id
  LEFT JOIN public.youtube_videos_registry r ON r.video_id=v.youtube_video_id
  LEFT JOIN public.parent_content_publishers publisher ON publisher.video_id=v.youtube_video_id
  CROSS JOIN LATERAL (SELECT coalesce(
    CASE WHEN r.payload#>>'{contentDetails,duration}' ~ '^PT([0-9]{1,4}H)?([0-9]{1,3}M)?([0-9]{1,3}S)?$'
           AND r.payload#>>'{contentDetails,duration}' <> 'PT'
         THEN extract(epoch FROM (r.payload#>>'{contentDetails,duration}')::interval)::int END,
    v.duration_seconds) AS seconds) duration
  WHERE d.child_access_token=p_access_token AND NOT d.is_blocked
    AND d.screen_time_phase NOT IN ('challenge','locked')
    AND (d.daily_time_limit_minutes=0 OR public._device_watch_seconds_today(d.id)<60*d.daily_time_limit_minutes)
    AND coalesce(r.channel_id,publisher.channel_id,v.youtube_channel_id) ~ '^UC[A-Za-z0-9_-]{22}$'
    AND NOT public._device_video_channel_blocked(d.id,coalesce(r.channel_id,publisher.channel_id,v.youtube_channel_id),v.youtube_video_id)
    AND NOT EXISTS(SELECT FROM public.device_hidden_videos h
                   WHERE h.device_id=d.id AND h.youtube_video_id=v.youtube_video_id)
    AND (d.allow_shorts OR (duration.seconds>0 AND NOT public._video_is_youtube_short(
      coalesce(r.payload#>>'{snippet,title}',v.title),duration.seconds)))
  ORDER BY a.added_at DESC,v.youtube_video_id
$$;
COMMIT;
