-- Alone in its file. A normal index refuses to save an ID of more than 2,704 bytes, and a sender may send one.
CREATE INDEX CONCURRENTLY "Event_senderEventId_idx" ON "Event" USING HASH ("senderEventId");
