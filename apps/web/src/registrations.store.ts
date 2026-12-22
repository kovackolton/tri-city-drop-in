import { inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { firstValueFrom } from 'rxjs';
import { message } from './auth.service';
import { EventGuidance, Location } from './models';
import { PaymentReview } from './app/payment-review/payment-review.component';

export interface Seat {
  partyMode?: 'TOGETHER' | 'INDIVIDUAL';
  queuedAt?: string; cancelledAt?: string | null; cancellationSource?: 'PLAYER' | 'ORGANIZER' | 'EVENT' | null; playerCancellationCount?: number; legacyCancellationCount?: number; bookingCount?: number; id: string; eventId: string; bookingId: string; guestNumber: number; guestName: string | null;
  subResponsibilityAcknowledgedAt?: string | null; subName?: string | null; subWillPay?: boolean;
  teamNumber?: number | null; status: 'CONFIRMED' | 'WAITLISTED' | 'CANCELLED'; quotedPriceCents: number; lateCancellation: boolean;
  payment: PaymentReview | null;
  attendance: string; guestPaymentAcknowledgedAt?: string | null; guestPaymentTermsVersion?: string | null;
  strikes: { id: string; reason: string; createdAt: string; revokedAt: string | null; expiresAt: string | null }[];
  event: EventGuidance & { title: string; description?: string | null; capacity?: number; maxGuestsPerUser?: number; priceCents?: number; startsAt: string; endsAt: string; status: string; cancellationCutoffHours: number; location: Location; organizer: { displayName: string; avatarUrl?: string | null; avatarColor?: string } };
}
export const RegistrationsStore = signalStore(
  { providedIn: 'root' },
  withState({ seats: [] as Seat[], loading: false, busy: false, error: '', notice: '' }),
  withMethods((store, http = inject(HttpClient)) => {
    let revision = 0, loadVersion = 0;
    let focusedEventId: string | undefined;
    async function load(includeEventId = focusedEventId) {
      focusedEventId = includeEventId;
      const current = revision, version = ++loadVersion;
      patchState(store, { loading: true, error: '' });
      try {
        const seats = await firstValueFrom(http.get<Seat[]>('/api/me/signups', includeEventId ? { params: { includeEventId } } : {}));
        if (current === revision && version === loadVersion) patchState(store, { seats });
      } catch (error) { if (current === revision && version === loadVersion) patchState(store, { error: message(error) }); }
      finally { if (current === revision && version === loadVersion) patchState(store, { loading: false }); }
    }
    async function mutate(path: string, body: unknown, notice: string) {
      if (store.busy()) return false;
      const current = revision;
      patchState(store, { busy: true, error: '', notice: '' });
      try {
        await firstValueFrom(http.post(path, body));
        if (current !== revision) return false;
        await load();
        if (current === revision) patchState(store, { notice });
        return true;
      } catch (error) { if (current === revision) patchState(store, { error: message(error) }); return false; }
      finally { if (current === revision) patchState(store, { busy: false }); }
    }
    return {
      load,
      reset() { revision++; focusedEventId = undefined; patchState(store, { seats: [], loading: false, busy: false, error: '', notice: '' }); },
      join(eventId: string, guests: string[], expectedPriceCents: number, guestPaymentAcknowledged = false, costAcknowledged = false, privateInviteToken?: string, partyMode?: 'TOGETHER' | 'INDIVIDUAL') { return mutate(`/api/events/${eventId}/signups`, { guests, expectedPriceCents, guestPaymentAcknowledged, costAcknowledged, ...(privateInviteToken ? { privateInviteToken } : {}), ...(partyMode ? { partyMode } : {}) }, 'Booking saved. Check each player’s confirmed or waitlisted status below.'); },
      addGuests(eventId: string, bookingId: string, body: unknown) { return mutate(`/api/events/${eventId}/signups/${bookingId}/guests`, body, 'Guest request saved. Check each player’s confirmed or waitlisted status.'); },
      cancelGuest(signupId: string, lateCancellationAcknowledged: boolean) { return mutate(`/api/signups/${signupId}/cancel-guest`, { lateCancellationAcknowledged }, 'Guest cancellation saved. Your own place is kept. Review any retained sub/payment responsibility.'); },
      cancel(eventId: string, bookingId: string, lateCancellationAcknowledged = false) { return mutate(`/api/events/${eventId}/signups/${bookingId}/cancel`, { lateCancellationAcknowledged }, 'Cancellation saved. Review My games for any reserved sub seats and retained payment responsibility.'); }
    };
  })
);
