# Architecture and database draft

Deployment now follows the [GCP and GitHub Actions deployment guide](gcp-deployment-guide.md). This document retains historical milestone proposals; current feature reviews supersede older strike/payment-policy descriptions below.

## Stack

Angular 21 with Tailwind 4 and NgRx Signal Store; RxJS for HTTP streams. NestJS 11 with Prisma 6 and PostgreSQL 16. Node 22 containers. Versions are a baseline, not a claim to use the newest major releases. The lockfile should be generated and committed after installation is verified.

Firebase Authentication will handle identity providers; the API will verify Firebase ID tokens with Firebase Admin and map their UID to a database user. Provider access tokens and passwords do not belong in PostgreSQL. Google and email/password are the supported sign-in methods. Firebase manages password credentials, verification emails and reset links; the API accepts only Firebase ID tokens and never receives passwords. Password sessions require a verified email before API access. Organizer privileges must be granted through a trusted administrative process, never from profile update input. Public event responses expose counts, not attendee personal details.

## Data model

The executable draft is `apps/api/prisma/schema.prisma`.

| Table | Responsibility |
| --- | --- |
| User | Firebase identity, profile, player/organizer role |
| Location | Reusable pitch address and IANA timezone |
| Event | Organizer, pitch, start/end, per-seat USD price, seat limit, guest allowance, cancellation cutoff, lifecycle |
| Signup | One player or guest seat, queue timestamp, attendance and cancellation state |
| Strike | Auditable incident attributed to the booking account, expiry and revocation |
| Notification | Durable outbox with deduplication and retry state |
| AuditLog | Organizer action history associated with an event |

Dates are PostgreSQL `timestamptz`; location timezone governs display and scheduled reminders. Historical signup rows are retained. An account holder has guestNumber 0; their guests have stable positive numbers within a booking UUID. The booking/guest-number constraint prevents duplicate seats, while a partial unique index permits only one active host booking per event/account. A guest has no login and the booking account receives notifications and is accountable for that seat. Guests cancel with their host.

## Signup rules implemented in milestone 3

Capacity is the number of CONFIRMED signup rows, including guests. All capacity-changing operations must lock the event row within a transaction before reading counts or editing signups. This includes organizer overrides, capacity changes, cancellation and queue promotion. A simple count followed by an insert without locking would oversubscribe under concurrency.

Guest bookings explicitly choose `TOGETHER` or `INDIVIDUAL`; existing rows default to `TOGETHER`. Together bookings wait until all active waiting seats fit. Individual bookings promote the account holder first, then each guest in order. All waiting seats (including guests whose host is already confirmed) participate in FIFO promotion; a together-party at the head still blocks later bookings. Queue timestamps are allocated under the event row lock so later additions cannot jump the queue. New guests join at the back; individual additions preserve existing places, while together additions requeue the whole active party and require explicit consent to release confirmed seats. Confirmed seats cannot be requeued inside the cancellation cutoff. Guest-only cancellation retains the host, applies existing late-cancellation sub/payment rules per confirmed seat, and releases waitlisted guests without payment. Whole-booking cancellation cancels waiting guests and retains confirmed seats for subs when late. Rejoining after cancellation resets queue time. Guest additions use a request ID in the transactional audit log to prevent duplicate seats on retries. Payment obligations and promotion notices apply only to seats actually confirmed; promotion notices identify the promoted seat IDs. Organizer changes must obey capacity; to add above the current cap, explicitly increase capacity and audit the change. Reducing capacity below current confirmed occupancy should be rejected.

The pricing/constraints migration adds SQL CHECK constraints for positive capacity, end after start, nonnegative guest numbers and guest limits, nonnegative cutoff hours, and host/guest name consistency. These are not expressed by Prisma's schema syntax. Cross-row capacity and guest-host consistency are enforced by the locked signup transactions. The signup migration adds booking history and per-seat payment obligations. See [milestone review](signup-review.md).

## Cancellation and strikes

Proposed configurable starting policy: cancellations within 12 hours and unexcused absences can create a strike; event cancellation never penalizes players. No automatic suspension threshold is selected yet. Record the incident once, allow organizers to revoke it, and retain its history. Confirm rules and expiry before enabling enforcement. Attendance belongs to each seat so guests and hosts can be marked independently.

## Payment review and missed-payment strikes

Events declare `priceCents` (integer, default 0) and `currency` (USD-only enum). Zero displays as Free; 1250 displays as $12.50 USD per seat. The event API validates nonnegative integer cents, and the follow-up migration adds a `priceCents >= 0` SQL CHECK. The PostgreSQL integer storage ceiling is 2,147,483,647 cents; any lower business maximum remains configurable. Never use floating point for money.

At queue entry, snapshot the accepted event price per seat. On confirmation, copy that quote into its payment obligation. Waitlisted seats do not owe payment until confirmed, and promotion honors their accepted quote. Event price edits must not change existing quotes or obligations. Free seats carry no payment requirement and cannot receive missed-payment strikes. Guests have the same per-seat event price; waiver tools are a future organizer feature.

Players pay physically at the event; no prepayment or online submission is required to join or keep a confirmed spot. An obligation records the agreed amount, not a demand to pay in advance. Payment is due by event end, and reviews open after the event ends. The booking account reviews each guest seat separately.

Each paid seat shows two ticks: player reviewed and organizer reviewed. Each side independently reports paid or unpaid, with timestamps. A tick means the review happened, including a review that says unpaid. Player reports never change the organizer's receipt confirmation; only the event organizer can set PAID/UNPAID settlement status. Disagreement is visible and must be resolved before any missed-payment enforcement. Corrections retain their audit history. Free and cancelled seats do not need reviews. Waivers, dispute-resolution tools and strikes remain future work.

Organizer strike endpoints accept only MISSED_PAYMENT, LATE_CANCELLATION and NO_SHOW. Manual review opens after event end; missed-payment strikes require both paid flags explicitly false, a positive unpaid obligation and a confirmed seat. Missing/disagreeing reviews and cancelled/Free obligations cannot qualify. No automatic grace-period enforcement, suspension threshold or expiry policy has been selected. Incidents deduplicate per signup/reason, retain history and support revocation with notes. A corrected payment review automatically revokes any missed-payment strike whose unpaid agreement no longer holds. All mutations check event ownership and lock the event row.

Payment obligations, independent post-event reviews and manual organizer strikes/revocation are implemented. Review UI appears on each My games event card and the organizer's event player list; other players cannot see private payment details or strikes. Attendance starts at event start, with Absent marking only after event end. Roster removal and manual promotion operate on whole parties and preserve capacity/price invariants. See [organizer review](organizer-review.md). Online collection, card processing, partial payments and refunds require a separate design.

## Notifications and GCP plan

Create notification outbox rows in the same transaction as a promotion or event change. A worker will claim committed rows, send, and retry with backoff. Delivery needs idempotency and must handle provider acceptance followed by a worker crash. Notification types: promotion, event cancellation/change and reminder. Reminder scheduling must use dedupe keys and recheck the event and signup before sending.

Current deployment plan: one public Cloud Run service containing the API, Angular assets and server-rendered event previews; Cloud SQL PostgreSQL; Artifact Registry; Secret Manager; dedicated runtime/migration/deployment identities; and GitHub Actions using Workload Identity Federation. Firebase remains the authentication service. Use Cloud SQL socket integration and managed secrets; run migrations as a separate job with a schema-owning database identity. See the [step-by-step deployment guide](gcp-deployment-guide.md) for provisioning, CI/CD, bootstrap, verification and rollback.

The supplied nginx configuration uses Compose service DNS (`api`) and remains for local Docker only. `Dockerfile.cloudrun` provides same-origin routing directly, so the initial deployment needs neither that nginx configuration nor a load balancer. The combined image has been tested locally; account provisioning and the guide's GitHub workflow remain deployment steps. Current in-app notifications/reminders are refresh-driven. Cloud Tasks/Scheduler and external delivery workers are future options if background delivery is added, not prerequisites for the current app.

## Optional notification email delivery

The Resend email extension is disabled by default. See [Resend email notifications](resend-email-notifications.md) for setup, sender verification, rollout cutoff, local previews and the scheduled Cloud Run Job. NotificationEmail tracks per-notification delivery separately from read status, linked through NotificationEmailBatch to one evening digest or urgent email. Digests combine important unread updates with other relevant unread notices once per user per UTC day; urgent promotions, cancellations and last-minute time/location changes run throughout the day. Administrator-only App Settings stores numeric email tuning in the database, with audited updates and revision conflict protection. Its notification catalog table exposes shared messages/triggers and configurable urgent, important, routine, in-app-only and conditional event-change tiers; workers import environment defaults once and reload saved settings each execution. Configurable evening windows, digest caps and urgent reserves preserve the shared Free quota; recipient queue age and event deadlines prioritize delivery. Cloud Scheduler starts the job even when no browser is open; it refreshes existing reminder rules, queues notifications, and sends through Resend. Ambiguous external sends are held for investigation rather than automatically retried. No SMS is included.

## Private event presets

Organizers and administrators can save a named preset atomically with initial draft/published event creation. `EventPreset` belongs to one database user; list/detail/delete endpoints always scope to that owner, with no administrator bypass. Case-insensitive names are unique per owner. Settings use an explicit field allowlist and retain per-player INVITE/BOOK choices, excluding dates, lifecycle status, event IDs and private invite tokens. Loading a preset hydrates current user/co-organizer details and flags missing references; it creates no bookings or notifications. New event creation repeats all current eligibility, waiver, strike, capacity and price checks. Deploy migration `20261114030000_private_event_presets` before the new app image through the normal pipeline.
