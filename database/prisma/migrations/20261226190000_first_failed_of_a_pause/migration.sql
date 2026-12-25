-- Written by hand: the pauses that were over before they were kept get their rows, so that the bar on Home shows them.
-- Each began with a try that has "pausedRoute". It ended with the first of these: an accepted check, a Resume, its sender
-- turned off, the next pause of the route, or the end of its outage. A pause that has its row already is left as it is.
INSERT INTO "RoutePause" ("id", "routeId", "outageId", "startedAt", "endedAt", "checkingStoppedAt")
SELECT gen_random_uuid(), pause."routeId", pause."outageId", begin."at", finish."at", ARRAY[]::TIMESTAMPTZ(3)[]
FROM (
  SELECT delivery."routeId", failed."outageId", failed."finishedAt" AS "failedAt",
    lead(failed."finishedAt") OVER (PARTITION BY delivery."routeId" ORDER BY failed."finishedAt") AS "nextFailedAt"
  FROM "Try" failed JOIN "Delivery" delivery ON delivery."id" = failed."deliveryId"
  WHERE failed."pausedRoute" AND failed."outageId" IS NOT NULL
) pause
JOIN "Route" route ON route."id" = pause."routeId"
JOIN "Outage" outage ON outage."id" = pause."outageId"
-- The outage has the exact time of the pause that opened it and of the one that started its wait again. They were saved
-- moments after the reply that led to them.
CROSS JOIN LATERAL (
  SELECT coalesce(min(saved."at"), pause."failedAt") AS "at"
  FROM unnest(ARRAY[outage."pausedAt", outage."waitsFrom"]) saved("at")
  WHERE saved."at" >= pause."failedAt" AND NOT EXISTS (
    SELECT FROM "Try" later
    WHERE later."outageId" = outage."id" AND later."pausedRoute"
      AND later."finishedAt" > pause."failedAt" AND later."finishedAt" <= saved."at"
  )
) begin
CROSS JOIN LATERAL (
  SELECT min(ended."at") AS "at" FROM (
    SELECT check_."finishedAt" FROM "Try" check_ JOIN "Delivery" delivery ON delivery."id" = check_."deliveryId"
    WHERE check_."outageId" = outage."id" AND check_."kind" = 'check' AND check_."outcome" = 'success'
      AND delivery."routeId" = route."id"
    UNION ALL
    SELECT "at" FROM "OwnerRestart" WHERE "appId" = route."appId" AND "button" = 'resume'
    UNION ALL
    SELECT unnest(ARRAY[route."turnedOffAt", route."pauseEndedAt", pause."nextFailedAt", outage."endedAt"])
  ) ended("at")
  WHERE ended."at" >= begin."at"
) finish
WHERE finish."at" IS NOT NULL AND NOT EXISTS (
  SELECT FROM "RoutePause" kept
  WHERE kept."routeId" = route."id" AND kept."startedAt" >= pause."failedAt"
    AND kept."startedAt" < coalesce(pause."nextFailedAt", 'infinity')
);
