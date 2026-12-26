-- Written by hand. Prisma sends it as one transaction, so one that was stopped has changed nothing.
-- Pages are read and events are saved while it runs. Only adding or changing an app or a sender waits for it.
SET lock_timeout = '10s';
LOCK TABLE "App", "Sender" IN SHARE ROW EXCLUSIVE MODE;

-- The oldest of a name in an account keeps it. Each later one gets the first number that makes a free name, and is cut
-- to the 80 characters that a form takes.
DO $$
DECLARE
  named text;
  later record;
  number int;
  free_name text;
  is_taken boolean;
BEGIN
  FOREACH named IN ARRAY ARRAY['App', 'Sender'] LOOP
    FOR later IN EXECUTE format(
      'SELECT * FROM (
        SELECT "id", "accountId", btrim("name") AS "name",
          row_number() OVER (PARTITION BY "accountId", lower(btrim("name")) ORDER BY "id") AS place
        FROM %I
      ) placed WHERE place > 1 ORDER BY "id"', named)
    LOOP
      number := 1;
      LOOP
        number := number + 1;
        free_name := rtrim(left(later."name", 79 - length(number::text))) || ' ' || number;
        EXECUTE format(
          'SELECT EXISTS (SELECT FROM %I WHERE "accountId" = $1 AND lower(btrim("name")) = lower($2))', named)
          INTO is_taken USING later."accountId", free_name;
        EXIT WHEN NOT is_taken;
      END LOOP;
      EXECUTE format('UPDATE %I SET "name" = $1 WHERE "id" = $2', named) USING free_name, later."id";
    END LOOP;
  END LOOP;
END $$;

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "App_accountId_name_key" ON "App"("accountId", lower(btrim("name")));

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "Sender_accountId_name_key" ON "Sender"("accountId", lower(btrim("name")));

RESET lock_timeout;
