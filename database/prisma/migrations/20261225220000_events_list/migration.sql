-- CreateIndex
CREATE INDEX "Event_accountId_receivedAt_id_idx" ON "Event"("accountId", "receivedAt", "id");
