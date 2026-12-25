-- Written by hand, in four migrations, so that events are saved all the time while it runs. One that was stopped can run again.
SET statement_timeout = 0;

-- The new column needs the table for itself for a moment, and every save waits behind it. So it gives up at once when the
-- table is not free, and tries again a second later. Each fifth try waits longer, because Postgres stops its own clean-up
-- of the table only for somebody who has waited for 1 second.
CREATE OR REPLACE PROCEDURE "add_delivery_received_at"() LANGUAGE plpgsql AS $$
BEGIN
  FOR attempt IN 1..60 LOOP
    PERFORM set_config('lock_timeout', CASE WHEN attempt % 5 = 0 THEN '1500ms' ELSE '200ms' END, true);
    BEGIN
      ALTER TABLE "Delivery" ADD COLUMN IF NOT EXISTS "receivedAt" TIMESTAMPTZ(3);
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      PERFORM pg_sleep(1);
    END;
  END LOOP;
  RAISE EXCEPTION 'The table "Delivery" was not free for a minute. Nothing has changed.';
END $$;

-- Fills in the time of the event, 1,000 deliveries at a time. It never waits for a delivery that is just being saved, but
-- comes back for it. Run again after a stop, it goes on with the ones that are left.
CREATE OR REPLACE PROCEDURE "fill_delivery_received_at"() LANGUAGE plpgsql AS $$
DECLARE
  newest int := (SELECT max("number") FROM "Delivery");
BEGIN
  WHILE EXISTS (SELECT FROM "Delivery" WHERE "receivedAt" IS NULL AND "number" <= newest) LOOP
    FOR lowest IN 1..newest BY 1000 LOOP
      UPDATE "Delivery" delivery SET "receivedAt" = event."receivedAt"
      FROM "Event" event
      WHERE event."id" = delivery."eventId" AND delivery."id" IN (
        SELECT "id" FROM "Delivery"
        WHERE "number" BETWEEN lowest AND lowest + 999 AND "receivedAt" IS NULL
        FOR NO KEY UPDATE SKIP LOCKED
      );
      COMMIT;
    END LOOP;
  END LOOP;
END $$;

CALL "add_delivery_received_at"();
