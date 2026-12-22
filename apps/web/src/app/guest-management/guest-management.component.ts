import { Component, Input, Output, EventEmitter, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CurrencyPipe } from '@angular/common';
import { RegistrationsStore, Seat } from '../../registrations.store';
import { StrikesStore } from '../../strikes.store';
import { WaiverStore } from '../../waiver.store';
import { DialogComponent } from '../dialog/dialog.component';
import { ActionErrorDirective, FormFeedbackDirective } from '../form-feedback/form-feedback.directive';

@Component({
  selector: 'app-guest-management',
  imports: [FormsModule, CurrencyPipe, DialogComponent, ActionErrorDirective, FormFeedbackDirective],
  template: `@if (available()) {
    <button type="button" class="secondary mt-3" (click)="open()">Add / manage guests</button>
  }
  <app-dialog [open]="opened()" title="Manage your guests" [busy]="store.busy()" (closed)="opened.set(false)">
    <p class="text-sm">Your own seat: <strong>{{ host.status === 'CONFIRMED' ? 'Confirmed' : 'Waitlisted' }}</strong>. Removing a guest keeps your own place. Cancelling your whole booking also cancels your guests.</p>
    @for (guest of currentGuests(); track guest.id) {
      <div class="border border-default rounded-xl p-3 mt-3"><p class="font-semibold">{{ guest.guestName }} — {{ guest.subResponsibilityAcknowledgedAt ? 'Reserved for sub / payment' : guest.status === 'CONFIRMED' ? 'Confirmed' : 'Waitlisted' }}</p>
        @if (!guest.subResponsibilityAcknowledgedAt) { <button type="button" class="secondary mt-2" [disabled]="store.busy()" (click)="removing.set(guest); removalAcknowledged = false">Cancel guest seat</button> }
      </div>
    }
    @if (removing(); as guest) {
      <section class="notice error mt-4"><p class="font-bold">Cancel {{ guest.guestName }}?</p>
        @if (late(guest)) { <p class="mt-2">Inside the cancellation cutoff, this guest seat stays reserved for a sub. You remain responsible for payment and any unpaid-seat strike. Manage the sub in My games.</p><label class="flex gap-3 mt-3"><input class="!w-auto" type="checkbox" [(ngModel)]="removalAcknowledged"><span>I acknowledge this retained seat and payment responsibility.</span></label> }
        @else { <p class="mt-2">Only this guest's seat will be released. Your own place is kept.</p> }
        <div class="flex flex-wrap gap-3 mt-3"><button type="button" class="danger-action" [disabled]="store.busy() || late(guest) && !removalAcknowledged" (click)="removeGuest()" [appActionError]="store.error()">Confirm guest cancellation</button><button type="button" class="secondary" (click)="removing.set(null)">Keep guest</button></div>
      </section>
    }
    @if (remaining() > 0 && !removing()) {
      <form appFormFeedback class="border-t border-divider mt-5 pt-4" (ngSubmit)="save()">
        <h3 class="font-bold">Add guests</h3>
        @for (name of names; track $index; let i = $index) { <div class="flex gap-2 items-end mt-3"><label class="flex-1">Guest name<input [name]="'new-guest-' + i" [(ngModel)]="names[i]" required maxlength="80"></label><button type="button" class="secondary" (click)="names.splice(i, 1); invalidate()" [disabled]="store.busy()">Remove</button></div> }
        @if (names.length < remaining()) { <button type="button" class="secondary mt-3" (click)="names.push(''); invalidate()" [disabled]="store.busy()">Add another guest</button> }
        <label class="mt-4">How should your party join?<select name="partyMode" [(ngModel)]="mode" (ngModelChange)="giveUp = false; invalidate()" required><option value="" disabled>Choose an option</option><option value="INDIVIDUAL">Join individually — keep existing places</option><option value="TOGETHER">Stay together — requeue the whole party</option></select></label>
        @if (mode === 'INDIVIDUAL') { <p class="text-sm mt-2">Your existing places are kept. New guests join at the back of the waitlist, behind everyone already waiting, and are confirmed individually as space opens. A waitlisted account holder goes before their guests.</p> }
        @if (mode === 'TOGETHER') { <p class="notice error mt-3">Your whole active party joins the back of the queue together. This can give up confirmed seats and your existing waitlist position. You wait until everyone fits; earlier waitlisted players have priority. Inside the cancellation cutoff, confirmed seats cannot be released this way.</p>
          @if (hasConfirmed()) { <label class="flex gap-3 mt-3"><input class="!w-auto" type="checkbox" name="giveUp" [(ngModel)]="giveUp" required><span>I agree to release my party's confirmed seats and requeue everyone at the back to stay together.</span></label> }
        }
        <p class="font-semibold mt-4">{{ price() / 100 | currency:'USD':'USD ' }} per new guest · {{ names.length * price() / 100 | currency:'USD':'USD ' }} if all new guests are confirmed.</p>
        <label class="flex gap-3 mt-3"><input class="!w-auto" type="checkbox" name="payment" [(ngModel)]="payment" required><span>I acknowledge this cost and remain responsible for my guests' payments and any unpaid-seat strikes. Nothing is due for a waitlisted seat until confirmed.</span></label>
        @if (error()) { <p role="alert" class="notice error mt-3">{{ error() }}</p> }
        <button class="primary mt-4" [disabled]="store.busy() || !names.length || !mode || !payment || mode === 'TOGETHER' && hasConfirmed() && !giveUp || strikes.blocked() || !waiver.accepted()" [appActionError]="store.error()">Confirm &amp; add guests</button>
        @if (strikes.blocked() || !waiver.accepted()) { <p class="notice error mt-3">Adding guests requires the current waiver and fewer than 3 current strikes. Existing seats are kept.</p> }
      </form>
    }
    @if (store.error()) { <p role="alert" class="notice error mt-3">{{ store.error() }}</p> }
  </app-dialog>`
})
export class GuestManagementComponent {
  @Input({ required: true }) host!: Seat;
  @Output() changed = new EventEmitter<void>();
  readonly store = inject(RegistrationsStore); readonly strikes = inject(StrikesStore); readonly waiver = inject(WaiverStore);
  readonly opened = signal(false); readonly removing = signal<Seat | null>(null); readonly error = signal('');
  names: string[] = []; mode: '' | 'TOGETHER' | 'INDIVIDUAL' = ''; payment = false; giveUp = false; removalAcknowledged = false;
  private requestId = '';
  private requestBody = '';
  private openedPrice = 0;
  available() { return this.host.status !== 'CANCELLED' && !this.host.subResponsibilityAcknowledgedAt && this.host.event.status === 'PUBLISHED' && Date.parse(this.host.event.startsAt) > Date.now() && (this.remaining() > 0 || this.currentGuests().length > 0); }
  currentGuests() { return this.store.seats().filter(seat => seat.bookingId === this.host.bookingId && seat.guestNumber > 0 && seat.status !== 'CANCELLED'); }
  remaining() { return Math.max(0, Math.min(this.host.event.maxGuestsPerUser ?? 0, (this.host.event.capacity ?? 1) - 1) - this.currentGuests().length); }
  hasConfirmed() { return [this.host, ...this.currentGuests()].some(seat => seat.status === 'CONFIRMED'); }
  price() { return this.host.event.priceCents ?? this.host.quotedPriceCents; }
  late(seat: Seat) { return seat.status === 'CONFIRMED' && Date.now() >= Date.parse(this.host.event.startsAt) - this.host.event.cancellationCutoffHours * 3600000; }
  invalidate() { this.requestId = ''; this.requestBody = ''; this.error.set(''); }
  open() { this.names = this.remaining() ? [''] : []; this.mode = ''; this.payment = false; this.giveUp = false; this.openedPrice = this.price(); this.removing.set(null); this.invalidate(); this.opened.set(true); }
  async save() {
    if (this.store.busy() || !this.mode || !this.payment || this.strikes.blocked() || !this.waiver.accepted() || this.mode === 'TOGETHER' && this.hasConfirmed() && !this.giveUp) return;
    if (this.price() !== this.openedPrice) { this.payment = false; this.error.set('The event price changed. Close and reopen Manage guests to review the new cost.'); return; }
    if (!this.names.length || this.names.some(name => !name.trim() || name.trim().length > 80)) { this.error.set('Enter a name for each new guest.'); return; }
    const body = { guests: this.names.map(name => name.trim()), partyMode: this.mode, expectedPriceCents: this.price(), costAcknowledged: this.payment, guestPaymentAcknowledged: this.payment, giveUpSeatAcknowledged: this.giveUp };
    const serialized = JSON.stringify(body);
    if (serialized !== this.requestBody) { this.requestId = crypto.randomUUID(); this.requestBody = serialized; }
    if (await this.store.addGuests(this.host.eventId, this.host.bookingId, { ...body, requestId: this.requestId })) { this.opened.set(false); this.changed.emit(); }
  }
  async removeGuest() {
    const guest = this.removing(); if (!guest || this.store.busy() || this.late(guest) && !this.removalAcknowledged) return;
    if (await this.store.cancelGuest(guest.id, this.removalAcknowledged)) { this.removing.set(null); this.changed.emit(); }
  }
}
