-- CreateIndex
CREATE INDEX "Event_accountId_receivedAt_id_senderId_idx" ON "Event"("accountId", "receivedAt", "id", "senderId");

-- CreateIndex
CREATE INDEX "Delivery_appId_state_eventId_idx" ON "Delivery"("appId", "state", "eventId");
