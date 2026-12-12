-- Read-only preflight. Look up only referenced IDs. Return aggregate counts only.
WITH refs AS MATERIALIZED (
  SELECT youtube_video_id AS id, bool_or(direct) AS direct,
         bool_or(youtube_channel_id ~ '^UC[A-Za-z0-9_-]{22}$') AS stored_channel
  FROM (
    SELECT v.youtube_video_id, v.youtube_channel_id, true AS direct
    FROM public.device_video_whitelist a JOIN public.whitelisted_videos v ON v.id = a.video_id
    UNION ALL
    SELECT youtube_video_id, youtube_channel_id, false FROM public.playlist_videos
  ) entries
  GROUP BY youtube_video_id
), evidence AS (
  SELECT refs.*, p.channel_id AS publisher, r.channel_id AS legacy,
         r.refreshed_at <= now()
         AND r.refreshed_at > now() - interval '29 days'
         AND refs.id ~ '^[A-Za-z0-9_-]{11}$'
         AND r.channel_id ~ '^UC[A-Za-z0-9_-]{22}$'
         AND r.payload #>> '{snippet,title}' IS NOT NULL
         AND r.payload #>> '{status,privacyStatus}' = 'public'
         AND r.payload #>> '{status,embeddable}' = 'true'
         AND coalesce(r.payload #>> '{snippet,channelId}', r.channel_id) = r.channel_id AS eligible
  FROM refs LEFT JOIN public.parent_content_publishers p ON p.video_id = refs.id
  LEFT JOIN LATERAL (
    SELECT channel_id, refreshed_at, payload FROM public.youtube_videos_registry
    WHERE video_id = refs.id LIMIT 1
  ) r ON true
)
SELECT direct, count(*) AS referenced, count(legacy) AS in_registry,
       count(*) FILTER (WHERE eligible) AS seedable,
       count(*) FILTER (WHERE legacy IS NOT NULL AND publisher IS NULL) AS registry_without_publisher,
       count(*) FILTER (WHERE legacy <> publisher) AS conflicts,
       count(*) FILTER (WHERE legacy IS NULL AND publisher IS NULL AND stored_channel IS NOT TRUE) AS missing_all_sources,
       pg_size_pretty(pg_database_size(current_database())) AS current_database_size,
       pg_size_pretty(pg_database_size(current_database()) - pg_total_relation_size('public.youtube_videos_registry')) AS excluding_registry
FROM evidence GROUP BY direct ORDER BY direct;
