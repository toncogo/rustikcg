# Reservation API and archive

## Deployment

The backend image includes Poppler and DejaVu fonts. For local development and tests, install `pdftoppm` (poppler-utils) and fonts on the host. Previews are generated on demand in memory. The archive stores the original files.

For an existing database, apply `src/database/migrations/006_add_reservations.sql` followed by `007_add_reservation_codes.sql` and `008_add_random_reservation_prefix.sql` before updating the backend and then the frontend. Migration 008 assigns a random three-letter prefix once per reservation and preserves the existing counter. Fresh databases use `src/database/init.sql`. Insert the venue's actual rates into `reservation_rates(effective_from, daily_cents)`. Each day uses the latest rate effective on that date. Optional coupons use `reservation_coupons(code, percent_off, active)`, with uppercase codes and integer percentages from 1 to 99. The service rounds the discount once on the full booking, in BRL cents.

Mount persistent private storage at `/data/reservations` on every backend replica, writable by the service user. Use the same named volume or mounted remote filesystem across restarts and deployments. The archive requires POSIX file and directory sync and atomic rename within a directory. A native object storage deployment needs a storage adapter. Back up and restore PostgreSQL and this volume together at a consistent point in time.

Each dossier occupies `/data/reservations/<reservation UUID>/`. File names contain the document category and an immutable document UUID. The folder's `manifest.json` records each current file name, size, SHA-256, timestamp, source and uploader ID when applicable. PostgreSQL retains the reservation history, tenant snapshot and original document IDs and digests for replaced files. Account deletion preserves historical bookings. Profile documents belong to the account and use separate storage in PostgreSQL.

Document metadata and pending bytes commit in the same transaction as the workflow change. Downloads can read pending bytes immediately. A background worker retries outstanding file writes and removals after startup and every five seconds after each pass. It releases the staging bytes after syncing files and the folder index. Completion drains this queue for the booking and verifies the files against their recorded digests. Supplemental attachments also update the index after completion.

## HTTP contract

All paths below are relative to `/api/reservations`. The monthly availability route is public. Use the existing same-origin session for all other routes and send the application origin on state changes. Administrative routes require a current administrator with verified 2FA. File uploads accept a raw PDF, JPEG or PNG body up to 5 MiB, with its matching Content-Type. Downloads use Content-Disposition attachment. Other bodies use JSON.

| Method | Path | Input or result |
| --- | --- | --- |
| GET | `/availability?month=YYYY-MM` | Public monthly calendar. Defaults to the current venue month. Returns `month`, venue-local `today`, and `days` containing only `date` and `status` (DISPONIVEL, INDISPONIVEL, PENDENTE or RESERVADO). Expired holds are ignored immediately. Future open dates require a configured daily rate. |
| POST | `/quote` | `dates` as unique YYYY-MM-DD strings and optional `coupon`. Each date must be tomorrow or later in America/Campo_Grande. Returns daily rates, gross, discount and total in cents. |
| POST | `/` | Quote fields plus `holderType` of PF or PJ. PJ also requires `cnpj` and `companyType` of MEI, EI or OTHER. Returns 201 with the detail. |
| GET | `/`, `/admin` | Paginated own or administrative summaries. Accepts `page`, starting at 1. |
| GET | `/:reference`, `/admin/:reference` | Look up a reservation by UUID or case-insensitive customer code. Returns the snapshot, dates, money, status, stage, outstanding documents, attachment metadata and event history. The tenant's signing link or Pix copy-and-paste code appears during the corresponding step. |
| GET | `/profile/documents` | List the signed-in user's reusable files with category, CNPJ, MIME type, size, content version and `in_use`. |
| GET | `/profile/documents/:kind/thumbnail/:version` | Private JPEG preview of the current profile file. For registration and QSA, supply `?cnpj=...`. |
| PUT, DELETE | `/profile/documents/:kind` | Replace or remove a reusable file. For registration and QSA, supply `?cnpj=...`. Removal returns 409 while a pending or confirmed booking uses that version for the same category and company. DELETE accepts the quoted content version in `If-Match` and returns 412 if it changed. Replacing a profile file preserves existing reservation copies. |
| POST | `/:id/documents/:kind` | Upload or replace a requested tenant document during DOCUMENTS. |
| GET | `/:id/documents/:docId`, `/admin/:id/documents/:docId` | Download a current attachment scoped to the booking. |
| GET | `/:id/documents/:docId/thumbnail`, `/admin/:id/documents/:docId/thumbnail` | Private JPEG preview up to 384 pixels on the longest side, using the first page for PDFs. Uses the same access checks as downloads. |
| POST | `/admin/:id/approve` | Send `{"documentIds":[...]}` with the exact IDs of the required documents the administrator inspected. A concurrent replacement requires another review. |
| POST | `/admin/:id/documents/:kind` | Append a receipt, termination, amendment, refund or other document at any time. |
| POST | `/:id/cancel` | The tenant can cancel a pending or confirmed booking until midnight at the start of its first rental date in America/Campo_Grande. From that instant, this route returns 409. |
| POST | `/admin/:id/cancel` | An administrator can manually cancel a pending or confirmed booking, including on a rental date. For confirmed bookings the deadline is 22:00 on the last rental date. Cancellation releases all reserved dates atomically. |
| POST | `/admin/:id/complete` | Conclude a confirmed booking at or after 22:00 on its last rental date in America/Campo_Grande, using the same dossier check as automatic completion. |

Creation, list and detail responses include the UUID in `id` and a reference such as `NSD-05561` in `code`. The numeric suffix comes from one database sequence shared by all prefixes. It can have gaps after failed transactions and stops at 99999. Support can use `GET /api/reservations/admin/NSD-05561` with the existing administrative session. Lookups also accept lowercase letters, the compact form `NSD05561` and previously issued seven-character codes. Use the returned UUID for attachments, state changes and provider integrations.

The booking calendar should disable today and earlier dates using the venue's time zone. Both quote and creation return 409 for the entire selection if any requested day is today or earlier. Creation rechecks this rule even if the client received a quote before midnight.

PF requires `identity` (CNH or RG) and `residence`. PJ also requires `registration` for the selected CNPJ, plus `qsa` for OTHER. Existing profile files matching the holder are copied into the booking at creation. Remaining files can be uploaded directly. Administrators download and review the copies before approving. Creation holds every requested day until cancellation or fulfillment. A pending booking expires exactly 90 minutes after creation, including time spent on documents, signatures and Pix. Expiry cancels the booking, releases all its dates and records PENDING_EXPIRED. A payment confirmation processed after expiry follows the existing late-payment reconciliation flow.

A confirmed booking is due for automatic completion at 22:00 on its last selected date in America/Campo_Grande. Cancellation of a confirmed booking closes at that instant. The backend processes overdue bookings on startup and polls again five seconds after each pass. A failed dossier check leaves that booking confirmed for retry. Availability and payment processing also enforce expiry between passes.

## Signature and Pix adapters

The trusted adapter interface is in `src/services/reservation-integrations.service.js`. The frontend reads `stage` and `status` from reservation detail. Provider-specific connections and webhook authentication belong to the selected adapters. Before invoking a settlement or signing operation, the adapter must authenticate the provider and check the authoritative charge or signature envelope, its expected parties and its association with this booking.

1. Poll `pendingWork('CONTRACT', after)` for approved bookings and their contract data. Each page contains at most 25 records ordered by ID. Use the last ID for the next page and restart the next sweep from the beginning. Pass the reservation UUID to the external system as an idempotency key.
2. After generation, call `contractReady(id, { contractRef, signingUrl, pdf })` with the actual draft PDF Buffer and HTTPS signing link. SIGNATURES exposes the draft and link. Call `contractSigned(id, { contractRef, landlordSigned, tenantSigned, pdf })` with verified signer states. Both signatures and the final PDF are required to replace the draft and enter PIX.
3. Poll `pendingWork('PIX', after)` and create a charge using the reservation UUID for deduplication. Call `chargeCreated(id, { chargeRef, amountCents, currency, pixPayload })`. Use the returned expires_at when setting the provider charge deadline. PAYMENT exposes the Pix payload. The currency is BRL and the amount must equal the reservation total.
4. On verified settlement, call `paymentSettled(id, { chargeRef, paymentRef, amountCents, currency, receipt })`. The receipt has `mime` and a Buffer in `content`. The payment reference, receipt and CONFIRMADO transition commit together. Replayed notifications reuse the recorded result. A settlement arriving after cancellation records a receipt and a PAYMENT_AFTER_CANCELLATION event for reconciliation. The booking stays CANCELADO and its dates remain available to other clients.

Cancellations preserve the attachments already received. The provider adapter is responsible for voiding open charges or envelopes when supported. Refunds are reconciled separately, and administrators can attach the resulting evidence at any time.
