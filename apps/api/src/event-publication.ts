import { BadRequestException } from '@nestjs/common';
import { Event, Prisma } from '@prisma/client';
import { Database } from './database';
import { instant } from './validation';
import { managedEvents, managesEvent } from './event-organizers';
import { notifyInvitations } from './event-invitation-notices';
import { SignupsService } from './signups';

export function publicationTime(value: unknown, startsAt: Date, status: string, now = new Date()): Date | null {
  if (value === undefined || value === null || value === '') return null;
  const time = instant(value, 'Go live time');
  if (status !== 'DRAFT') throw new BadRequestException('Only drafts can have a scheduled go live time.');
  if (time <= now || time >= startsAt) throw new BadRequestException('Go live time must be in the future and before kickoff.');
  return time;
}

// Caller holds the event row lock. Manual and scheduled publication share every
// side effect, so retries cannot publish twice or duplicate player notifications.
async function finishPublication(tx: Prisma.TransactionClient, event: Event, signups: SignupsService, actorId: string, scheduled: boolean) {
  const published = await tx.event.update({ where: { id: event.id }, data: { status: 'PUBLISHED', publishAt: null, publishScheduledById: null } });
  const audit = await tx.auditLog.create({ data: { actorId, eventId: event.id, action: 'EVENT_PUBLISHED', details: { scheduled, scheduledFor: event.publishAt?.toISOString() ?? null } } });
  await signups.promote(tx, published);
  await notifyInvitations(tx, published);
  const bookingAudits = await tx.auditLog.findMany({ where: { eventId: event.id, action: 'ORGANIZER_BOOKED_PLAYER' }, select: { details: true } });
  const organizerBookings = new Set(bookingAudits.map(row => (row.details as { bookingId?: string }).bookingId));
  const hosts = await tx.signup.findMany({ where: { eventId: event.id, guestNumber: 0, status: { in: ['CONFIRMED', 'WAITLISTED'] } }, select: { userId: true, bookingId: true } });
  for (const host of hosts) {
    // A provisional organizer booking stays silent until first publication.
    if (organizerBookings.has(host.bookingId) && !await tx.notification.findUnique({ where: { dedupeKey: `added:${host.bookingId}` } })) {
      await tx.notification.create({ data: { userId: host.userId, kind: 'ORGANIZER_BOOKED_PLAYER', dedupeKey: `added:${host.bookingId}`, payload: { eventId: event.id, title: published.title, draft: false } } });
      continue;
    }
    await tx.notification.create({ data: { userId: host.userId, kind: 'EVENT_PUBLISHED', dedupeKey: `published:${audit.id}:${host.userId}`, payload: { eventId: event.id, title: published.title } } });
  }
  return { id: event.id, status: 'PUBLISHED' as const };
}

export class EventPublicationService {
  constructor(private readonly db: Database, private readonly signups = new SignupsService(db)) {}
  async publish(actorId: string, id: string, administrator = false) {
    return this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${id}::uuid FOR UPDATE`;
      const event = await tx.event.findFirst({ where: { id, deletedAt: null, ...(administrator ? {} : managedEvents(actorId)), status: 'DRAFT', startsAt: { gt: new Date() } } });
      if (!event) throw new BadRequestException('Only your future draft events can be published.');
      return finishPublication(tx, event, this.signups, actorId, false);
    }, { maxWait: 10000, timeout: 30000 });
  }
  async publishDue(now = new Date()) {
    const due = await this.db.event.findMany({ where: { deletedAt: null, status: 'DRAFT', publishAt: { lte: now } }, select: { id: true }, orderBy: [{ publishAt: 'asc' }, { id: 'asc' }], take: 100 });
    const result = { published: 0, skipped: 0, failed: 0 };
    for (const candidate of due) {
      try {
        const published = await this.db.$transaction(async tx => {
          await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${candidate.id}::uuid FOR UPDATE`;
          const event = await tx.event.findUnique({ where: { id: candidate.id } });
          if (!event || event.deletedAt || event.status !== 'DRAFT' || !event.publishAt || event.publishAt > now) return false;
          const actorId = event.publishScheduledById ?? event.organizerId;
          const actor = await tx.user.findUnique({ where: { id: actorId }, select: { role: true } });
          const allowed = actor?.role === 'ADMINISTRATOR' || actor?.role === 'ORGANIZER' && managesEvent(event, actorId);
          if (event.startsAt <= new Date(Math.max(Date.now(), now.getTime())) || !allowed) {
            await tx.event.update({ where: { id: event.id }, data: { publishAt: null, publishScheduledById: null } });
            await tx.auditLog.create({ data: { actorId: event.organizerId, eventId: event.id, action: 'EVENT_PUBLICATION_SKIPPED', details: { reason: !allowed ? 'The user who scheduled publication no longer has event-management permission.' : 'Kickoff has already passed.' } } });
            return false;
          }
          await finishPublication(tx, event, this.signups, actorId, true);
          return true;
        }, { maxWait: 10000, timeout: 30000 });
        if (published) result.published++; else result.skipped++;
      } catch { result.failed++; } // Roll back the entire event; retry on the next run.
    }
    return result;
  }
}
