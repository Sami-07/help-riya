-- Alone in its file: Prisma sends several statements as one transaction, and Postgres refuses "concurrently" in one.
CREATE INDEX CONCURRENTLY "Event_text_not_filed" ON "Event"("id") WHERE NOT "isTextFiled";
