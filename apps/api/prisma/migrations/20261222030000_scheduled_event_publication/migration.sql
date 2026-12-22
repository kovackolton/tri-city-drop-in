ALTER TABLE "Event" ADD COLUMN "publishAt" TIMESTAMPTZ(3), ADD COLUMN "publishScheduledById" UUID;
CREATE INDEX "Event_status_publishAt_idx" ON "Event"("status", "publishAt");
