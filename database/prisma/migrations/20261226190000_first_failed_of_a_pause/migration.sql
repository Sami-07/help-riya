-- AlterTable
ALTER TABLE "RoutePause" ADD COLUMN     "firstFailedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Written by hand: the pauses that were over before they were kept get their rows, so that the bar on Home shows them.
-- Each began with a try that has "pausedRoute". It ended with the first of these: an accepted check, a Resume, its sender
-- turned off, the next pause of the route, or the end of its outage. A pause that has its row already is left as it is.
INSERT INTO "RoutePause" ("id", "routeId", "outageId", "startedAt", "endedAt", "checkingStoppedAt")
SELECT gen_random_uuid(), pause."routeId", pause."outageId", pause."startedAt", finish."at", ARRAY[]::TIMESTAMPTZ(3)[]
FROM (
  SELECT delivery."routeId", failed."outageId", failed."finishedAt" AS "startedAt",
    lead(failed."finishedAt") OVER (PARTITION BY delivery."routeId" ORDER BY failed."finishedAt") AS "nextStartedAt"
  FROM "Try" failed JOIN "Delivery" delivery ON delivery."id" = failed."deliveryId"
  WHERE failed."pausedRoute" AND failed."outageId" IS NOT NULL
) pause
JOIN "Route" route ON route."id" = pause."routeId"
JOIN "Outage" outage ON outage."id" = pause."outageId"
CROSS JOIN LATERAL (
  SELECT min(ended."at") AS "at" FROM (
    SELECT accepted."finishedAt" FROM "Try" accepted JOIN "Delivery" delivery ON delivery."id" = accepted."deliveryId"
    WHERE accepted."outageId" = outage."id" AND accepted."kind" = 'check' AND accepted."outcome" = 'success'
      AND delivery."routeId" = route."id"
    UNION ALL
    SELECT "at" FROM "OwnerRestart" WHERE "appId" = route."appId" AND "button" = 'resume'
    UNION ALL
    SELECT unnest(ARRAY[route."turnedOffAt", route."pauseEndedAt", pause."nextStartedAt", outage."endedAt"])
  ) ended("at")
  WHERE ended."at" >= pause."startedAt"
) finish
WHERE finish."at" IS NOT NULL AND NOT EXISTS (
  SELECT FROM "RoutePause" kept
  WHERE kept."routeId" = route."id" AND kept."startedAt" >= pause."startedAt"
    AND kept."startedAt" < coalesce(pause."nextStartedAt", 'infinity')
);

-- Written by hand: the first of the failures in a row that led to each pause. The pause number of a try goes up at every
-- pause, so the tries with the same one as the last of those failures are the ones since the pause before.
UPDATE "RoutePause" pause SET "firstFailedAt" = coalesce((
  SELECT min(failed."startedAt")
  FROM (
    SELECT last."finishedAt", last."pauseNumber"
    FROM "Try" last JOIN "Delivery" delivery ON delivery."id" = last."deliveryId"
    WHERE delivery."routeId" = pause."routeId" AND last."pausedRoute" AND last."finishedAt" <= pause."startedAt"
    ORDER BY last."finishedAt" DESC LIMIT 1
  ) last
  JOIN "Delivery" delivery ON delivery."routeId" = pause."routeId"
  JOIN "Try" failed ON failed."deliveryId" = delivery."id"
  WHERE failed."kind" = 'normal' AND failed."outcome" = 'failure'
    AND failed."pauseNumber" = last."pauseNumber" AND failed."finishedAt" <= last."finishedAt"
    AND NOT EXISTS (
      SELECT FROM "Try" taken JOIN "Delivery" its ON its."id" = taken."deliveryId"
      WHERE its."routeId" = pause."routeId" AND taken."outcome" = 'success' AND taken."kind" = 'normal'
        AND taken."pauseNumber" = last."pauseNumber"
        AND taken."finishedAt" > failed."finishedAt" AND taken."finishedAt" <= last."finishedAt"
    )
), pause."startedAt");
