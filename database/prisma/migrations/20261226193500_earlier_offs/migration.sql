-- Written by hand: the last time that each route was off. When it was turned on again was not saved, so that time ends at
-- the first event that its app got again. It has a migration of its own, because the one before it keeps the receiver
-- from reading "Route" until it ends.
INSERT INTO "RouteOff" ("id", "routeId", "startedAt", "endedAt")
SELECT gen_random_uuid(), route."id", route."turnedOffAt", coalesce((
    SELECT min(event."receivedAt") FROM "Delivery" delivery JOIN "Event" event ON event."id" = delivery."eventId"
    WHERE delivery."routeId" = route."id" AND event."receivedAt" >= route."turnedOffAt"
  ), CURRENT_TIMESTAMP)
FROM "Route" route WHERE route."isOn" AND route."turnedOffAt" IS NOT NULL;
