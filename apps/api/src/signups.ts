import { lateCancellationApplies, cancellationInput, substituteInput, subTermsVersion } from './late-cancellation';
import { assertEventEligibility } from './event-eligibility';
import { managesEvent, managedEvents, organizerDirectory } from './event-organizers';
import { BadRequestException, Body, ConflictException, Controller, Get, Inject, Injectable, NotFoundException, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Event, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AuthRequest, FirebaseGuard, OrganizerGuard } from './auth';
import { appearance, appearanceSelect } from './profile-fields';
import { Database } from './database';
import { waiverVersion, waiverHash } from './waiver';
import { currentStrikes, refreshPaymentStrikes, strikeLimit } from './strike-policy';
import { integer, object, text, uuid } from './validation';

export function costAcknowledgment(value: unknown, price: number) {
  if (value !== undefined && typeof value !== 'boolean') throw new BadRequestException('Cost acknowledgment must be a boolean.');
  if (price > 0 && value !== true) throw new BadRequestException('Acknowledge the event cost before joining.');
}
export function signupInput(value: unknown) {
  const b = object(value, ['guests', 'expectedPriceCents', 'guestPaymentAcknowledged', 'costAcknowledged', 'privateInviteToken', 'partyMode']);
  if (b.partyMode !== undefined && b.partyMode !== 'TOGETHER' && b.partyMode !== 'INDIVIDUAL') throw new BadRequestException('Choose stay together or join individually.');
  if (!Array.isArray(b.guests) || b.guests.length > 20) throw new BadRequestException('Provide up to 20 guest names.');
  if (b.guests.length && b.guestPaymentAcknowledged !== true) throw new BadRequestException('Acknowledge responsibility for guest payments before booking guests.');
  if (b.guestPaymentAcknowledged !== undefined && typeof b.guestPaymentAcknowledged !== 'boolean') throw new BadRequestException('Guest payment acknowledgment must be a boolean.');
  const price = integer(b.expectedPriceCents, 'Expected price', 0, 2147483647);
  costAcknowledgment(b.costAcknowledged, price);
  if (b.privateInviteToken !== undefined && (typeof b.privateInviteToken !== 'string' || !/^[a-f0-9]{64}$/.test(b.privateInviteToken))) throw new BadRequestException('Use the complete private invitation link.');
  return { ...(b.partyMode ? { partyMode: b.partyMode as 'TOGETHER' | 'INDIVIDUAL' } : {}), ...(typeof b.privateInviteToken === 'string' ? { privateInviteToken: b.privateInviteToken } : {}), guests: b.guests.map(name => text(name, 'Guest name', 80)), price };
}

@Injectable()
export class SignupsService {
  constructor(@Inject(Database) private readonly db: Database) {}
  private async lockedEvent(tx: Prisma.TransactionClient, eventId: string, allowDraft = false) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Event" WHERE "id" = ${eventId}::uuid FOR UPDATE`;
    if (!rows.length) throw new NotFoundException('Event not found.');
    const event = await tx.event.findUniqueOrThrow({ where: { id: eventId } });
    if (event.deletedAt || !(event.status === 'PUBLISHED' || allowDraft && event.status === 'DRAFT') || event.startsAt <= new Date()) throw new ConflictException('Registration changes are available only for future published events.');
    return event;
  }
  private async charge(tx: Prisma.TransactionClient, event: Event, seats: { id: string; quotedPriceCents: number }[]) {
    for (const seat of seats) {
      const existing = await tx.paymentObligation.findUnique({ where: { signupId: seat.id } });
      const status = seat.quotedPriceCents === 0 ? 'NOT_REQUIRED' : existing?.organizerPaid ? 'PAID' : 'UNPAID';
      await tx.paymentObligation.upsert({ where: { signupId: seat.id }, create: { signupId: seat.id, amountCents: seat.quotedPriceCents, currency: event.currency, status, dueAt: event.endsAt }, update: { status, dueAt: event.endsAt } });
    }
  }
  private async queueTime(tx: Prisma.TransactionClient, eventId: string) {
    const last = await tx.signup.findFirst({ where: { eventId }, orderBy: { queuedAt: 'desc' }, select: { queuedAt: true } });
    return new Date(Math.max(Date.now(), (last?.queuedAt.getTime() ?? 0) + 1));
  }
  async join(userId: string, eventId: string, value: unknown) {
    uuid(eventId);
    const { guests, price, privateInviteToken, partyMode = 'TOGETHER' } = signupInput(value);
    await refreshPaymentStrikes(this.db, [userId]);
    return this.db.$transaction(async tx => {
      const event = await this.lockedEvent(tx, eventId);
      const seats = await this.bookParty(tx, event, userId, guests, price, 'PLAYER_JOIN', privateInviteToken, partyMode);
      if (event.isPrivate) {
        await tx.eventInvitation.updateMany({ where: { eventId, userId, status: 'PENDING' }, data: { status: 'ACCEPTED', bookingId: seats[0].bookingId } });
        await tx.notification.updateMany({ where: { userId, kind: 'EVENT_INVITATION', payload: { path: ['eventId'], equals: eventId }, readAt: null }, data: { readAt: new Date() } });
      }
      return seats;

    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10000, timeout: 15000 });
  }
  // Caller holds the event lock (or has just created the event in this transaction).
  async bookParty(tx: Prisma.TransactionClient, event: Event, userId: string, guests: string[], price: number, costSource?: 'PLAYER_JOIN' | 'PLAYER_INVITATION', privateInviteToken?: string, partyMode: 'TOGETHER' | 'INDIVIDUAL' = 'TOGETHER') {
    if (event.isPrivate && (!privateInviteToken || privateInviteToken !== event.privateInviteToken)) throw new NotFoundException('Use the private game invitation link to join.');
    const eventId = event.id;
      const existing = await tx.signup.findMany({ where: { eventId, userId, status: { in: ['CONFIRMED', 'WAITLISTED'] } }, orderBy: { guestNumber: 'asc' } });
      if (existing.length) {
        if (existing[0].quotedPriceCents === price && existing[0].partyMode === partyMode && JSON.stringify(existing.slice(1).map(s => s.guestName)) === JSON.stringify(guests)) return existing;
        throw new ConflictException('You already have a booking. Cancel it before changing your party.');
      }
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      assertEventEligibility(event, await tx.user.findUnique({ where: { id: userId }, select: { skillLevel: true, adminSkillLevel: true } }));
      const waiver = await tx.waiverAcceptance.findUnique({ where: { userId_version: { userId, version: waiverVersion } } });
      if (!waiver || waiver.contentHash !== waiverHash) throw new ConflictException({ code: 'WAIVER_REQUIRED', message: 'Before joining a game, review and electronically sign the participation and strike rules waiver in My profile. Existing bookings are kept.' });
      const strikeCount = await tx.strike.count({ where: { ...currentStrikes(), userId } });
      if (strikeCount >= strikeLimit) throw new ConflictException({ code: 'JOIN_BLOCKED_STRIKES', strikeCount, message: 'Joining is blocked because you have 3 or more current strikes, including payment discrepancies, attendance incidents or administrator strikes. Open My profile to review the reasons and contact the organizer about payments. Existing bookings are kept.' });
      if (guests.length > event.maxGuestsPerUser || guests.length + 1 > event.capacity) throw new BadRequestException('Your party exceeds the guest allowance or event capacity.');
      if (price !== event.priceCents) throw new ConflictException('The event price changed. Refresh and review the price before joining.');
      const bookingId = randomUUID(), queuedAt = await this.queueTime(tx, eventId);
      const confirmed = await tx.signup.count({ where: { eventId, status: 'CONFIRMED' } });
      const queued = await tx.signup.count({ where: { eventId, status: 'WAITLISTED' } });
      // Draft organizer bookings do not use the published-event promotion loop.
      const status = event.status === 'DRAFT' && !queued && confirmed + guests.length + 1 <= event.capacity ? 'CONFIRMED' as const : 'WAITLISTED' as const;
      await tx.signup.createMany({ data: [null, ...guests].map((guestName, guestNumber) => ({
        eventId, userId, bookingId, guestNumber, guestName, status, partyMode, quotedPriceCents: price, queuedAt,
        guestPaymentAcknowledgedAt: guests.length ? queuedAt : null, guestPaymentTermsVersion: guests.length ? 'guest-payment-v1' : null,
        confirmedAt: status === 'CONFIRMED' ? queuedAt : null
      })) });
      await this.promote(tx, event, bookingId);
      const seats = await tx.signup.findMany({ where: { bookingId }, orderBy: { guestNumber: 'asc' } });
      if (status === 'CONFIRMED') await this.charge(tx, event, seats);
      if (price > 0 && costSource) await tx.auditLog.create({ data: { actorId: userId, eventId, action: 'PLAYER_EVENT_COST_ACKNOWLEDGED', details: { bookingId, priceCents: price, currency: event.currency, partySize: seats.length, totalCents: price * seats.length, source: costSource, termsVersion: 'event-cost-v1' } } });
      return seats;
  }
  async cancel(userId: string, eventId: string, bookingId: string, organizerReason?: string, administrator = false, value: unknown = {}) {
    uuid(eventId); uuid(bookingId);
    const acknowledged = organizerReason === undefined ? cancellationInput(value) : false;
    return this.db.$transaction(async tx => {
      const event = await this.lockedEvent(tx, eventId, true);
      if (organizerReason !== undefined && !administrator && !managesEvent(event, userId)) throw new NotFoundException('Booking not found.');
      const seats = await tx.signup.findMany({ where: { eventId, ...(organizerReason === undefined ? { userId } : {}), bookingId }, orderBy: { guestNumber: 'asc' } });
      if (!seats.length) throw new NotFoundException('Booking not found.');
      if (seats.every(s => s.status === 'CANCELLED')) return { status: 'CANCELLED', lateCancellation: seats[0].lateCancellation };
      if (organizerReason === undefined && seats.find(seat => seat.guestNumber === 0)?.subResponsibilityAcknowledgedAt) return { status: 'SUB_REQUIRED', lateCancellation: true };
      const now = new Date();
      const lateCancellation = organizerReason === undefined && lateCancellationApplies(event, seats[0].status, now);
      if (lateCancellation) {
        if (!acknowledged) throw new ConflictException({ code: 'LATE_CANCELLATION_ACK_REQUIRED', message: 'This cancellation is inside the cutoff. Acknowledge that the seats stay reserved and you remain responsible for payment and finding subs.' });
        await tx.signup.updateMany({ where: { eventId, bookingId, status: 'CONFIRMED' }, data: { lateCancellation: true, cancellationSource: 'PLAYER', cancelledAt: now, subResponsibilityAcknowledgedAt: now, subResponsibilityTermsVersion: subTermsVersion } });
        await tx.signup.updateMany({ where: { eventId, bookingId, status: 'WAITLISTED' }, data: { status: 'CANCELLED', cancellationSource: 'PLAYER', cancelledAt: now } });
        await this.promote(tx, event);
        await tx.auditLog.create({ data: { actorId: userId, eventId, action: 'PLAYER_CANCELLED_PARTY', createdAt: now, details: { bookingId, seatCount: seats.length, previousStatus: 'CONFIRMED', cancelledAt: now.toISOString(), lateCancellation: true, seatReservedForSub: true, termsVersion: subTermsVersion } } });
        return { status: 'SUB_REQUIRED', lateCancellation: true };
      }
      await tx.signup.updateMany({ where: { eventId, bookingId, status: { in: ['CONFIRMED', 'WAITLISTED'] } }, data: { status: 'CANCELLED', cancellationSource: organizerReason === undefined ? 'PLAYER' : 'ORGANIZER', teamNumber: null, cancelledAt: now, ...(seats.some(seat => seat.subResponsibilityAcknowledgedAt) ? {} : { lateCancellation }) } });
      await tx.paymentObligation.updateMany({ where: { signupId: { in: seats.map(s => s.id) } }, data: { status: 'VOID' } });
      if (organizerReason !== undefined) {
        await tx.auditLog.create({ data: { actorId: userId, eventId, action: 'ORGANIZER_REMOVED_PARTY', details: { bookingId, reason: organizerReason } } });
        if (event.status === 'PUBLISHED') await tx.notification.create({ data: { userId: seats[0].userId, kind: 'BOOKING_REMOVED', dedupeKey: `removed:${bookingId}`, payload: { eventId, bookingId } } });
      }
      else {
        await tx.auditLog.create({ data: { actorId: userId, eventId, action: 'PLAYER_CANCELLED_PARTY', createdAt: now, details: { bookingId, seatCount: seats.filter(seat => seat.status !== 'CANCELLED').length, previousStatus: seats.find(seat => seat.guestNumber === 0)?.status ?? seats[0].status, cancelledAt: now.toISOString(), lateCancellation } } });
      }
      await this.promote(tx, event);
      return { status: 'CANCELLED', lateCancellation };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10000, timeout: 15000 });
  }
  async cancellationInfo(userId: string, eventId: string, bookingId: string) {
    uuid(eventId); uuid(bookingId);
    const seats = await this.db.signup.findMany({ where: { eventId, bookingId, userId, status: { in: ['CONFIRMED', 'WAITLISTED'] } }, include: { event: true, payment: true }, orderBy: { guestNumber: 'asc' } });
    if (!seats.length) throw new NotFoundException('Booking not found.');
    const event = seats[0].event;
    if (event.deletedAt || !['DRAFT', 'PUBLISHED'].includes(event.status) || event.startsAt <= new Date()) throw new ConflictException('Cancellation is available only before kickoff.');
    const late = !!seats[0].subResponsibilityAcknowledgedAt || lateCancellationApplies(event, seats[0].status);
    const reserved = late ? seats.filter(seat => seat.status === 'CONFIRMED') : seats;
    return { late, alreadyCancelledForSub: !!seats[0].subResponsibilityAcknowledgedAt, seatCount: reserved.length, waitingCancelled: late ? seats.length - reserved.length : 0, amountCents: reserved.reduce((sum, seat) => sum + (seat.status === 'WAITLISTED' || seat.payment?.status === 'VOID' ? 0 : seat.payment?.amountCents ?? seat.quotedPriceCents), 0), cutoffHours: event.cancellationCutoffHours };
  }
  async updateSub(actorId: string, signupId: string, value: unknown, organizer = false, administrator = false) {
    uuid(signupId); const input = substituteInput(value);
    return this.db.$transaction(async tx => {
      const row = await tx.signup.findUnique({ where: { id: signupId }, select: { eventId: true } });
      if (!row) throw new NotFoundException('Sub seat not found.');
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${row.eventId}::uuid FOR UPDATE`;
      const seat = await tx.signup.findUniqueOrThrow({ where: { id: signupId }, include: { event: true } });
      if (organizer ? !administrator && !managesEvent(seat.event, actorId) : seat.userId !== actorId) throw new NotFoundException('Sub seat not found.');
      if (seat.event.deletedAt || !['PUBLISHED', 'COMPLETED'].includes(seat.event.status) || seat.status !== 'CONFIRMED' || !seat.subResponsibilityAcknowledgedAt) throw new ConflictException('This seat is not an active late-cancellation sub reservation.');
      if (!organizer && seat.event.startsAt <= new Date()) throw new ConflictException('Players can update their sub only before kickoff. Ask the organizer to correct it after kickoff.');
      if (seat.subName === input.subName && seat.subWillPay === input.subWillPay) return seat;
      const updated = await tx.signup.update({ where: { id: signupId }, data: input });
      await tx.auditLog.create({ data: { actorId, eventId: seat.eventId, action: 'SUB_DETAILS_UPDATED', details: { signupId, bookingId: seat.bookingId, originalPlayerId: seat.userId, previousName: seat.subName, previousSubWillPay: seat.subWillPay, ...input, paymentResponsibilityUnchanged: true } } });
      return updated;
    });
  }
  async waitlistContacts(userId: string, eventId: string, bookingId: string) {
    uuid(eventId); uuid(bookingId);
    return this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId}::uuid FOR UPDATE`;
      const eligible = await tx.signup.findFirst({ where: { eventId, bookingId, userId, guestNumber: 0, status: 'CONFIRMED', subResponsibilityAcknowledgedAt: { not: null }, event: { deletedAt: null, status: 'PUBLISHED', startsAt: { gt: new Date() } } } });
      if (!eligible) throw new NotFoundException('Waitlist contacts are available only for your reserved late-cancellation seats before kickoff.');
      const waiting = await tx.signup.findMany({ where: { eventId, guestNumber: 0, status: 'WAITLISTED', user: { shareWaitlistContact: true } }, select: { user: { select: { ...appearanceSelect, email: true, contactEmail: true, phone: true } } }, orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }] });
      return waiting.map(({ user }) => ({ name: appearance(user).displayName, email: user.contactEmail ?? user.email, phone: user.phone }));
    });
  }
  async overridePromotion(actorId: string, eventId: string, bookingId: string, reason: string, administrator = false) {
    uuid(eventId); uuid(bookingId);
    return this.db.$transaction(async tx => {
      const event = await this.lockedEvent(tx, eventId);
      if (!administrator && !managesEvent(event, actorId)) throw new NotFoundException('Event not found.');
      const seats = await tx.signup.findMany({ where: { eventId, bookingId }, orderBy: { guestNumber: 'asc' } });
      const active = seats.filter(seat => seat.status !== 'CANCELLED');
      if (!active.length) throw new NotFoundException('Active booking not found.');
      const waiting = active.filter(seat => seat.status === 'WAITLISTED');
      if (!waiting.length) return active;
      const count = await tx.signup.count({ where: { eventId, status: 'CONFIRMED' } });
      if (count + waiting.length > event.capacity) throw new ConflictException('The remaining party must fit within the event capacity.');
      await tx.signup.updateMany({ where: { eventId, bookingId, status: 'WAITLISTED' }, data: { status: 'CONFIRMED', confirmedAt: new Date() } });
      await this.charge(tx, event, waiting);
      await tx.auditLog.create({ data: { actorId, eventId, action: 'ORGANIZER_PROMOTED_PARTY', details: { bookingId, reason } } });
      await tx.notification.create({ data: { userId: seats[0].userId, kind: 'WAITLIST_PROMOTED', dedupeKey: `promotion-override:${bookingId}:${waiting.map(seat => seat.id).sort().join(':')}:${waiting[0].queuedAt.getTime()}`, payload: { eventId, bookingId, signupIds: waiting.map(seat => seat.id), seats: waiting.length } } });
      return seats;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10000, timeout: 15000 });
  }
  // Caller must hold this event's row lock throughout the transaction.
  async promote(tx: Prisma.TransactionClient, event: Event, silentBookingId?: string) {
    if (event.status !== 'PUBLISHED') return;
    let available = event.capacity - await tx.signup.count({ where: { eventId: event.id, status: 'CONFIRMED' } });
    const waiting = await tx.signup.findMany({ where: { eventId: event.id, status: 'WAITLISTED' }, orderBy: [{ queuedAt: 'asc' }, { guestNumber: 'asc' }, { id: 'asc' }] });
    const handled = new Set<string>();
    for (const host of waiting) {
      if (handled.has(host.id)) continue;
      const seats = host.partyMode === 'INDIVIDUAL' ? [host] : waiting.filter(seat => seat.bookingId === host.bookingId);
      if (seats.length > available) break; // FIFO across units: a together-party is never bypassed.
      const ids = seats.map(seat => seat.id); ids.forEach(id => handled.add(id));
      await tx.signup.updateMany({ where: { id: { in: ids }, status: 'WAITLISTED' }, data: { status: 'CONFIRMED', confirmedAt: new Date() } });
      await this.charge(tx, event, seats);
      const dedupeKey = `promotion:${host.bookingId}:${ids.sort().join(':')}:${host.queuedAt.getTime()}`;
      if (host.bookingId !== silentBookingId) await tx.notification.upsert({ where: { dedupeKey }, update: {}, create: { userId: host.userId, kind: 'WAITLIST_PROMOTED', dedupeKey, payload: { eventId: event.id, bookingId: host.bookingId, signupIds: ids, seats: seats.length } } });
      available -= seats.length;
    }
  }

  async addGuests(userId: string, eventId: string, bookingId: string, value: unknown) {
    uuid(eventId); uuid(bookingId);
    const body = object(value, ['guests', 'expectedPriceCents', 'guestPaymentAcknowledged', 'costAcknowledged', 'partyMode', 'giveUpSeatAcknowledged', 'requestId']);
    if (typeof body.requestId !== 'string') throw new BadRequestException('A guest request ID is required.');
    const requestId = uuid(body.requestId);
    if (typeof body.giveUpSeatAcknowledged !== 'boolean') throw new BadRequestException('Confirm whether you agree to release your confirmed seats.');
    const { guests, price, partyMode } = signupInput({ guests: body.guests, expectedPriceCents: body.expectedPriceCents, guestPaymentAcknowledged: body.guestPaymentAcknowledged, costAcknowledged: body.costAcknowledged, partyMode: body.partyMode });
    if (!guests.length || !partyMode) throw new BadRequestException('Add a guest and select how your party should join.');
    await refreshPaymentStrikes(this.db, [userId]);
    return this.db.$transaction(async tx => {
      const event = await this.lockedEvent(tx, eventId);
      const seats = await tx.signup.findMany({ where: { eventId, bookingId, userId }, orderBy: { guestNumber: 'asc' } });
      const host = seats.find(seat => seat.guestNumber === 0);
      if (!host || host.status === 'CANCELLED' || host.subResponsibilityAcknowledgedAt) throw new ConflictException('An active booking is required to add guests.');
      const replay = await tx.auditLog.findFirst({ where: { actorId: userId, eventId, action: 'PLAYER_ADDED_GUESTS', details: { path: ['requestId'], equals: requestId } } });
      if (replay) {
        const details = replay.details as { bookingId?: string; guests?: string[]; partyMode?: string };
        if (details.bookingId !== bookingId || JSON.stringify(details.guests) !== JSON.stringify(guests) || details.partyMode !== partyMode) throw new ConflictException('This guest request was already used. Refresh your booking.');
        return seats;
      }
      const active = seats.filter(seat => seat.status !== 'CANCELLED');
      if (active.length + guests.length > event.capacity || active.length - 1 + guests.length > event.maxGuestsPerUser) throw new BadRequestException('Your party exceeds the guest allowance or event capacity.');
      if (price !== event.priceCents) throw new ConflictException('The event price changed. Refresh and acknowledge the new price.');
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      assertEventEligibility(event, await tx.user.findUnique({ where: { id: userId }, select: { skillLevel: true, adminSkillLevel: true } }));
      const waiver = await tx.waiverAcceptance.findUnique({ where: { userId_version: { userId, version: waiverVersion } } });
      if (!waiver || waiver.contentHash !== waiverHash) throw new ConflictException('Accept the current waiver before adding guests.');
      if (await tx.strike.count({ where: { ...currentStrikes(), userId } }) >= strikeLimit) throw new ConflictException('Current strikes block adding new guest seats. Existing seats are kept.');
      const queuedAt = await this.queueTime(tx, eventId);
      // A later addition never inherits the host's old place in the queue.
      if (partyMode === 'TOGETHER') {
        if (active.some(seat => seat.subResponsibilityAcknowledgedAt)) throw new ConflictException('Reserved sub seats cannot move back to the waitlist. Choose join individually.');
        const confirmed = active.filter(seat => seat.status === 'CONFIRMED');
        if (confirmed.length && !body.giveUpSeatAcknowledged) throw new ConflictException({ code: 'GIVE_UP_SEAT_ACK_REQUIRED', message: 'Stay together requeues your whole booking at the back of the waitlist and may give up confirmed seats. Confirm this explicitly, or choose join individually to keep your place.' });
        if (confirmed.length && lateCancellationApplies(event, 'CONFIRMED')) throw new ConflictException('Inside the cancellation cutoff, confirmed seats cannot be released to wait with a guest. Choose join individually to keep them.');
        await tx.signup.updateMany({ where: { bookingId, status: { in: ['CONFIRMED', 'WAITLISTED'] } }, data: { status: 'WAITLISTED', confirmedAt: null, teamNumber: null, partyMode, queuedAt } });
        await tx.paymentObligation.updateMany({ where: { signupId: { in: confirmed.map(seat => seat.id) } }, data: { status: 'VOID' } });
      } else await tx.signup.updateMany({ where: { bookingId, status: { in: ['CONFIRMED', 'WAITLISTED'] } }, data: { partyMode } });
      const nextGuest = Math.max(...seats.map(seat => seat.guestNumber)) + 1;
      await tx.signup.createMany({ data: guests.map((guestName, index) => ({ eventId, userId, bookingId, guestNumber: nextGuest + index, guestName, partyMode, status: 'WAITLISTED', quotedPriceCents: price, queuedAt, guestPaymentAcknowledgedAt: new Date(), guestPaymentTermsVersion: 'guest-payment-v1' })) });
      await tx.auditLog.create({ data: { actorId: userId, eventId, action: 'PLAYER_ADDED_GUESTS', details: { bookingId, requestId, guests, partyMode, priceCents: price, costAcknowledged: body.costAcknowledged === true, giveUpSeatAcknowledged: body.giveUpSeatAcknowledged === true } } });
      await this.promote(tx, event);
      return tx.signup.findMany({ where: { bookingId }, orderBy: { guestNumber: 'asc' } });
    }, { maxWait: 10000, timeout: 15000 });
  }

  async cancelGuest(userId: string, signupId: string, value: unknown) {
    uuid(signupId); const acknowledged = cancellationInput(value);
    return this.db.$transaction(async tx => {
      const row = await tx.signup.findFirst({ where: { id: signupId, userId, guestNumber: { gt: 0 } }, select: { eventId: true } });
      if (!row) throw new NotFoundException('Guest not found.');
      const event = await this.lockedEvent(tx, row.eventId, true);
      const seat = await tx.signup.findUniqueOrThrow({ where: { id: signupId } });
      if (seat.status === 'CANCELLED' || seat.subResponsibilityAcknowledgedAt) return seat;
      const late = lateCancellationApplies(event, seat.status);
      if (late && !acknowledged) throw new ConflictException('Inside the cutoff, acknowledge that the guest seat stays reserved for a sub and payment remains your responsibility.');
      const now = new Date();
      const updated = await tx.signup.update({ where: { id: signupId }, data: late ? { lateCancellation: true, cancellationSource: 'PLAYER', cancelledAt: now, subResponsibilityAcknowledgedAt: now, subResponsibilityTermsVersion: subTermsVersion } : { status: 'CANCELLED', cancellationSource: 'PLAYER', cancelledAt: now, teamNumber: null } });
      if (!late) await tx.paymentObligation.updateMany({ where: { signupId }, data: { status: 'VOID' } });
      await tx.auditLog.create({ data: { actorId: userId, eventId: event.id, action: 'PLAYER_CANCELLED_GUEST', details: { bookingId: seat.bookingId, signupId, lateCancellation: late, cancelledAt: now.toISOString() } } });
      await this.promote(tx, event);
      return updated;
    }, { maxWait: 10000, timeout: 15000 });
  }
  async mine(userId: string, includeEventId?: string) {
    if (includeEventId !== undefined) uuid(includeEventId);
    // Select distinct recent events, then retain every complete booking attempt for those events.
    const events = await this.db.signup.groupBy({ by: ['eventId'], where: { userId, guestNumber: 0 }, _max: { queuedAt: true }, orderBy: [{ _max: { queuedAt: 'desc' } }, { eventId: 'asc' }], take: 100 });
    const eventIds = [...new Set([...events.map(event => event.eventId), ...(includeEventId ? [includeEventId] : [])])];
    const history = await this.db.signup.groupBy({ by: ['eventId', 'status', 'cancellationSource'], where: { userId, guestNumber: 0, eventId: { in: eventIds } }, _count: true });
    const seats = await this.db.signup.findMany({ where: { userId, eventId: { in: eventIds } }, include: { strikes: { select: { id: true, reason: true, createdAt: true, revokedAt: true, expiresAt: true } }, payment: true, event: { select: { id: true, coOrganizerIds: true, isPrivate: true, title: true, description: true, capacity: true, maxGuestsPerUser: true, priceCents: true, teamCount: true, teamBalancingEnabled: true, organizerContactEmail: true, organizerContactPhone: true, organizerVenmoUrl: true, organizerCashAppUrl: true, organizerPaypalUrl: true, organizerZelleContact: true, contactCallAllowed: true, contactTextAllowed: true, bibsProvided: true, bibCount: true, shirtColors: true, shirtColorCount: true, minPlayers: true, _count: { select: { signups: { where: { status: 'CONFIRMED' } } } }, startsAt: true, endsAt: true, status: true, cancellationCutoffHours: true, location: true, organizer: { select: appearanceSelect } } } }, orderBy: [{ queuedAt: 'desc' }, { bookingId: 'asc' }, { guestNumber: 'asc' }] });
    const additionalOrganizers = await organizerDirectory(this.db, seats.flatMap(seat => seat.event.coOrganizerIds));
    return seats.map(seat => { const { _count, coOrganizerIds, ...event } = seat.event; const records = history.filter(record => record.eventId === seat.eventId); return { ...seat, bookingCount: records.reduce((sum, record) => sum + record._count, 0), playerCancellationCount: records.filter(record => record.cancellationSource === 'PLAYER').reduce((sum, record) => sum + record._count, 0), legacyCancellationCount: records.filter(record => record.status === 'CANCELLED' && record.cancellationSource === null).reduce((sum, record) => sum + record._count, 0), event: { ...event, coOrganizers: additionalOrganizers.filter(user => coOrganizerIds.includes(user.id)).map(user => ({ id: user.id, displayName: user.displayName, avatarUrl: user.avatarUrl, avatarColor: user.avatarColor })), confirmed: _count.signups, organizer: appearance(event.organizer) } }; });
  }
  async participants(userId: string, eventId: string) {
    uuid(eventId);
    const membership = await this.db.signup.findFirst({ where: { eventId, userId, guestNumber: 0, status: { in: ['CONFIRMED', 'WAITLISTED'] }, event: { deletedAt: null, status: { in: ['PUBLISHED', 'COMPLETED'] } } }, select: { id: true } });
    if (!membership) throw new NotFoundException('Join this game to view its players.');
    const seats = await this.db.signup.findMany({
      where: { eventId, status: { in: ['CONFIRMED', 'WAITLISTED'] } },
      select: { id: true, subName: true, subResponsibilityAcknowledgedAt: true, teamNumber: true, guestNumber: true, guestName: true, status: true, user: { select: appearanceSelect } },
      orderBy: [{ queuedAt: 'asc' }, { bookingId: 'asc' }, { guestNumber: 'asc' }]
    });
    return seats.map(s => ({ id: s.id, name: s.subResponsibilityAcknowledgedAt ? (s.subName || 'Sub needed') + ' (for ' + (s.guestNumber ? s.guestName : appearance(s.user).displayName) + ')' : s.guestNumber === 0 ? appearance(s.user).displayName : s.guestName, isGuest: s.guestNumber > 0, status: s.status, teamNumber: s.teamNumber, avatarUrl: s.guestNumber === 0 && !s.subResponsibilityAcknowledgedAt ? appearance(s.user).avatarUrl : null, avatarColor: s.user.avatarColor, guestOf: s.guestNumber > 0 ? appearance(s.user).displayName : null }));
  }
  async roster(userId: string, eventId: string, administrator = false) {
    uuid(eventId);
    if (!await this.db.event.findFirst({ where: { id: eventId, ...(administrator ? {} : managedEvents(userId)) } })) throw new NotFoundException('Event not found.');
    const accounts = await this.db.signup.findMany({ where: { eventId }, select: { userId: true }, distinct: ['userId'] });
    const userIds = accounts.map(seat => seat.userId);
    await refreshPaymentStrikes(this.db, userIds);
    const counts = await this.db.strike.groupBy({ by: ['userId'], where: { ...currentStrikes(), userId: { in: userIds } }, _count: true });
    const seats = await this.db.signup.findMany({ where: { eventId }, select: { userId: true, cancellationSource: true, cancelledAt: true, subResponsibilityAcknowledgedAt: true, subName: true, subWillPay: true, teamNumber: true, guestPaymentAcknowledgedAt: true, guestPaymentTermsVersion: true, attendance: true, lateCancellation: true, strikes: { select: { id: true, reason: true, revokedAt: true, expiresAt: true } }, id: true, bookingId: true, guestNumber: true, guestName: true, status: true, queuedAt: true, event: { select: { startsAt: true, endsAt: true, status: true } }, user: { select: { ...appearanceSelect, adminSkillLevel: true, skillLevel: true, preferredPositions: true, email: true, contactEmail: true, phone: true } }, payment: { select: { amountCents: true, status: true, playerPaid: true, playerReviewedAt: true, organizerPaid: true, organizerReviewedAt: true } } }, orderBy: [{ queuedAt: 'asc' }, { bookingId: 'asc' }, { guestNumber: 'asc' }] });
    const cancellations = await this.db.signup.groupBy({ by: ['userId'], where: { eventId, guestNumber: 0, cancellationSource: 'PLAYER', OR: [{ status: 'CANCELLED' }, { subResponsibilityAcknowledgedAt: { not: null } }] }, _count: true });
    return seats.map(seat => ({ ...seat, user: { ...appearance(seat.user), strikeCount: counts.find(record => record.userId === seat.userId)?._count ?? 0, eventCancellationCount: cancellations.find(record => record.userId === seat.userId)?._count ?? 0, accountName: seat.user.displayName, nickname: seat.user.nickname, skillLevel: seat.user.skillLevel, adminSkillLevel: seat.user.adminSkillLevel, preferredPositions: seat.user.preferredPositions, contactEmail: seat.user.contactEmail ?? seat.user.email, phone: seat.user.phone } }));
  }
}

@Controller('api') @UseGuards(FirebaseGuard)
export class SignupsController {
  constructor(@Inject(SignupsService) private readonly signups: SignupsService) {}
  @Get('me/signups') mine(@Req() req: AuthRequest, @Query('includeEventId') includeEventId?: string) { return this.signups.mine(req.user.id, includeEventId); }
  @Get('events/:id/players') players(@Req() req: AuthRequest, @Param('id') id: string) { return this.signups.participants(req.user.id, id); }
  @Post('events/:id/signups') join(@Req() req: AuthRequest, @Param('id') id: string, @Body() value: unknown) { return this.signups.join(req.user.id, id, value); }
  @Post('events/:id/signups/:bookingId/guests') addGuests(@Req() req: AuthRequest, @Param('id') id: string, @Param('bookingId') bookingId: string, @Body() value: unknown) { return this.signups.addGuests(req.user.id, id, bookingId, value); }
  @Post('signups/:id/cancel-guest') cancelGuest(@Req() req: AuthRequest, @Param('id') id: string, @Body() value: unknown) { return this.signups.cancelGuest(req.user.id, id, value ?? {}); }
  @Post('events/:id/signups/:bookingId/cancel') cancel(@Req() req: AuthRequest, @Param('id') id: string, @Param('bookingId') bookingId: string, @Body() value: unknown) { return this.signups.cancel(req.user.id, id, bookingId, undefined, false, value ?? {}); }
  @Get('events/:id/signups/:bookingId/cancellation') cancellationInfo(@Req() req: AuthRequest, @Param('id') id: string, @Param('bookingId') bookingId: string) { return this.signups.cancellationInfo(req.user.id, id, bookingId); }
  @Get('events/:id/signups/:bookingId/waitlist-contacts') waitlistContacts(@Req() req: AuthRequest, @Param('id') id: string, @Param('bookingId') bookingId: string) { return this.signups.waitlistContacts(req.user.id, id, bookingId); }
  @Post('signups/:id/substitute') substitute(@Req() req: AuthRequest, @Param('id') id: string, @Body() value: unknown) { return this.signups.updateSub(req.user.id, id, value); }
  @Post('organizer/signups/:id/substitute') @UseGuards(OrganizerGuard) organizerSubstitute(@Req() req: AuthRequest, @Param('id') id: string, @Body() value: unknown) { return this.signups.updateSub(req.user.id, id, value, true, req.user.role === 'ADMINISTRATOR'); }
  @Get('organizer/events/:id/roster') @UseGuards(OrganizerGuard)
  roster(@Req() req: AuthRequest, @Param('id') id: string) { return this.signups.roster(req.user.id, id, req.user.role === 'ADMINISTRATOR'); }
  @Post('organizer/events/:id/bookings/:bookingId/remove') @UseGuards(OrganizerGuard)
  remove(@Req() req: AuthRequest, @Param('id') id: string, @Param('bookingId') bookingId: string, @Body() value: unknown) { return this.signups.cancel(req.user.id, id, bookingId, text(object(value, ['reason']).reason, 'Override reason', 1000), req.user.role === 'ADMINISTRATOR'); }
  @Post('organizer/events/:id/bookings/:bookingId/promote') @UseGuards(OrganizerGuard)
  promote(@Req() req: AuthRequest, @Param('id') id: string, @Param('bookingId') bookingId: string, @Body() value: unknown) { return this.signups.overridePromotion(req.user.id, id, bookingId, text(object(value, ['reason']).reason, 'Override reason', 1000), req.user.role === 'ADMINISTRATOR'); }
}
