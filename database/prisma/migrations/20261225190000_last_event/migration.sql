-- CreateIndex
CREATE INDEX "Event_senderId_receivedAt_idx" ON "Event"("senderId", "receivedAt" DESC);

