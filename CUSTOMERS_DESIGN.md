# QR Dine Cloud — Customer Data, Custom Offers & Nearby Offers Network Design

> **Status:** Design Only — No application code, SQL execution, or commits yet.  
> **Builds on:** [`DESIGN.md`](DESIGN.md) (WhatsApp Phases 1–4 already deployed), `supabase/migrations/20261231_whatsapp_phase4_promotions_optin.sql`, `supabase/migrations/20261228_security_rls_grants_hardening.sql`.

---

## 1. Existing Repo Reuse Map

Everything in this module extends existing infrastructure rather than inventing parallel systems:

| Existing Component | Location | How It Is Reused |
|---|---|---|
| **Customers table & consent columns** | `public.customers` (`loyalty_migration.sql`, `20261231_whatsapp_phase4_promotions_optin.sql`) | Keep `id`, `hotel_id`, `name`, `cycle_visits`, `monthly_visits`, `current_month`, `total_visits`, `total_spent`, `last_visit_date`, `whatsapp_opt_in`, `whatsapp_opt_in_at`, `whatsapp_opt_in_source`, `whatsapp_opt_out`, `whatsapp_opt_out_at`. Upgrade phone storage to `phone_enc`, `phone_hash`, `phone_last4`. |
| **Phone normalization & masking** | [`src/lib/phone.ts`](src/lib/phone.ts) | Reuse `normalizePhoneE164()` and `maskPhoneLast4()` (and SQL `public.normalize_phone_e164()`). All imports, UI lookups, opt-ins, and network sends normalize first. |
| **Encryption helpers** | [`src/lib/whatsapp-crypto.ts`](src/lib/whatsapp-crypto.ts) | Reuse AES-256-GCM `enc:v1:<iv>:<tag>:<cipher>` envelope pattern; add `encryptPhone()` / `decryptPhone()` (`PHONE_ENCRYPTION_SECRET`) and deterministic `computePhoneHash()` (`HMAC-SHA256` with `PHONE_HASH_SECRET`). |
| **Unsubscribe tokens & route** | `public.whatsapp_unsubscribe_links`, [`src/app/unsubscribe/[token]/page.tsx`](src/app/unsubscribe/[token]/page.tsx), [`src/app/api/public/whatsapp/unsubscribe/route.ts`](src/app/api/public/whatsapp/unsubscribe/route.ts) | Extend `whatsapp_unsubscribe_links` with `scope` (`'hotel'` \| `'network'`), `phone_hash`, `phone_enc`, `phone_last4`. Same unguessable random-token flow; zero phone numbers in URLs. |
| **WhatsApp outbox & worker** | [`src/lib/whatsapp-outbox.ts`](src/lib/whatsapp-outbox.ts), [`src/app/api/cron/whatsapp-worker/route.ts`](src/app/api/cron/whatsapp-worker/route.ts) | Queue custom hotel offers and Nearby Network sends through `whatsapp_outbox` so Meta `accepted` / `delivered` / `failed`, rate safety, Mode B credit reserve/charge/release, and retry logic all work identically. |
| **Promotions & IST window** | [`src/lib/whatsapp-promotions.ts`](src/lib/whatsapp-promotions.ts), [`src/app/dashboard/promotions/page.tsx`](src/app/dashboard/promotions/page.tsx), [`src/app/api/hotel/whatsapp/promotions/route.ts`](src/app/api/hotel/whatsapp/promotions/route.ts) | Reuse `isWithinIstPromoWindow()`, `clampToNextIstPromoWindow()`, `claim_promotion_weekly_slot`, and `whatsapp_promotions` / `whatsapp_promotion_recipients`. Extend `/dashboard/promotions` with custom offer builder & Nearby Network tabs. |
| **Owner / Admin auth guards** | [`src/lib/auth.ts`](src/lib/auth.ts) | Enforce `requireHotelOwner()` on every `/api/hotel/customers/**` and `/api/hotel/promotions/**` route (staff & kitchen receive `403`). Enforce `requireSuperAdmin()` on `/api/admin/**`. |
| **Audit logging** | [`src/lib/audit.ts`](src/lib/audit.ts), `public.platform_audit_logs` | Reuse `logAudit()` for customer CSV/Excel exports, consent imports, deletion requests, and Superadmin single-phone lookups. |
| **Security hardening standard** | `supabase/migrations/20261228_security_rls_grants_hardening.sql` | RLS enabled on every new table; `REVOKE ALL ... FROM PUBLIC, anon, authenticated`; `GRANT ... TO service_role`; `SET search_path = public, pg_temp` on all `SECURITY DEFINER` RPCs. |

**New npm packages required (when implementing):**
- **Phase 2:** `exceljs` (for `.xlsx` parsing and generation — avoids legacy `xlsx`/SheetJS prototype-pollution/ReDoS CVEs).
- **Phase 4:** `h3-js` (v4, pure JS/WASM H3 hexagonal spatial index: `latLngToCell`, `gridDisk`, `cellToBoundary`, `isValidCell`).

---

## 2. Encryption, Hashing & Safe Live Migration

1. **Custom Offer Wording (Own-WhatsApp Hotels Only):** Only hotels with their own connected WABA (`whatsapp_provider_type = 'custom'`) can create and submit custom offer wording templates to Meta. Hotels on QR Dine's shared platform number (`whatsapp_provider_type = 'platform'`) continue using only the fixed pre-approved `qrdine_promo_offer_v1` template.
2. **Encryption & Hash Secrets (Fail Closed, Checkout Protected):**
   - `src/lib/phone-crypto.ts` **fails closed** (throws `PhoneCryptoConfigError`) if `PHONE_ENCRYPTION_SECRET` or `PHONE_HASH_SECRET` is missing or invalid (< 32 bytes / 64 hex chars). There is no fallback to `SUPABASE_SERVICE_ROLE_KEY`, `QR_SECRET`, or hardcoded keys.
   - Customer CRUD routes (`/api/hotel/customers/**`), privacy erasure endpoints, and the backfill script require both secrets and abort/return `503` if unconfigured.
   - **Checkout Isolation:** Customer order placement and payment confirmation (`calculateLoyaltyDiscount`, `processLoyaltyOnCheckout`, `recordCustomerWhatsappOptIn` in `session-service.ts`) catch `PhoneCryptoConfigError` and log a critical non-PII alert so **checkout, table release, and payment settlement never fail** if a secret is missing during deploy.

### 2.1 Why Separate Encryption and Keyed Hashing Are Required

1. **`phone_enc` (`TEXT`, AES-256-GCM):**
   - Uses a fresh random 12-byte IV per row (`enc:v1:<ivHex>:<tagHex>:<cipherHex>`), keyed by dedicated env var `PHONE_ENCRYPTION_SECRET` (64 hex chars / 32 bytes). Fail closed if missing.
   - Because each ciphertext uses a random IV, the same number produces different ciphertexts across rows, preventing cross-table ciphertext correlation in database dumps and leaking zero prefix equality.
   - Decrypted **only server-side** when:
     1. Rendering the hotel's own `/dashboard/customers` list or logged export for `requireHotelOwner()`.
     2. Dispatching a WhatsApp message inside `whatsapp-outbox.ts` (`processWhatsappOutboxBatch`).
     3. Executing an audit-logged Superadmin single-number lookup.
2. **`phone_hash` (`TEXT`, HMAC-SHA256):**
   - Computed deterministically as `HMAC-SHA256(PHONE_HASH_SECRET, "phone:v1:" + normalizedE164)` encoded as 64-char lowercase hex. Fail closed if `PHONE_HASH_SECRET` is missing.
   - Used for `UNIQUE (hotel_id, phone_hash)`, exact search by phone number, loyalty matching in `session-service.ts`, opt-out checks, `2/week` caps, Nearby Network matching, and "delete everywhere" lookups.
   - Resistant to rainbow-table reversal from leaked DB backups without `PHONE_HASH_SECRET`.
3. **`phone_last4` (`CHAR(4)`):**
   - Stores only the last 4 digits (e.g. `"2711"`) so masked displays (`******2711`) and partial last-4 UI search work without decrypting whole tables.

### 2.2 PII Inventory Across Existing Tables

All tables that currently hold customer phone numbers in plaintext:
1. `public.customers.phone` (`NOT NULL`, `UNIQUE (hotel_id, phone)`)
2. `public.whatsapp_unsubscribe_links.normalized_phone` (`NOT NULL`, `UNIQUE (hotel_id, normalized_phone)`)
3. `public.whatsapp_promotion_recipients.normalized_phone` (`NOT NULL`)
4. `public.table_sessions.customer_phone` (`NULL`able, operational order/WhatsApp receipt)
5. `public.customers_pre_phase4_backup.phone` (locked-down Phase 4 backup snapshot, `service_role` only)

*(Note: `whatsapp_logs` stopped writing `customer_phone` in the WhatsApp security cleanup and `customer_phone` is nullable; we will scrub any legacy non-null `whatsapp_logs.customer_phone` values in the backfill step.)*

### 2.3 Safe Staged Backfill Plan (No Plaintext Columns Dropped in Phase 1)

Because Supabase/Postgres does not have `PHONE_ENCRYPTION_SECRET` or `PHONE_HASH_SECRET` inside SQL functions (and we never embed app secrets in SQL migrations), migrating existing live rows uses a safe multi-stage plan:

1. **Stage 1 — Expand Schema Only (Phase 1 Migration):**
   - Add nullable `phone_enc`, `phone_hash`, `phone_last4`, `source`, `deleted_at` to `public.customers` (keeping `customers.phone` intact and untouched on existing rows).
   - Add `phone_enc`, `phone_hash`, `phone_last4`, `scope` to `public.whatsapp_unsubscribe_links` and `phone_hash` to `public.whatsapp_promotion_recipients` and `public.table_sessions.customer_phone_hash`.
   - `ALTER TABLE ... ALTER COLUMN phone DROP NOT NULL` (and `normalized_phone DROP NOT NULL`) so new dual-write / crypto-first writes can omit plaintext once backfill is complete, **without dropping any legacy column or deleting legacy data in Phase 1**.
   - Create non-unique indexes on `phone_hash` and `phone_last4`.
2. **Stage 2 — Deploy Dual-Write App Code + Run Idempotent Backfill Script:**
   - App code (`session-service.ts`, `whatsapp-promotions.ts`, `unsubscribe/route.ts`, `/api/hotel/customers/**`) searches by `phone_hash` first with automatic fallback to `phone` / `normalized_phone` (for rows not yet backfilled).
   - **Plaintext dual-write kept during Phase 1:** All non-erased inserts and updates on `customers`, `whatsapp_unsubscribe_links`, and `whatsapp_promotion_recipients` **continue writing the legacy `phone` / `normalized_phone` column alongside `phone_enc`, `phone_hash`, and `phone_last4`** until Stage 3 cleanup. That guarantees Phase 1 rollback (which drops `phone_enc` / `phone_hash`) never loses newly created customers' phone numbers.
   - Run `npx tsx scripts/backfill-customer-phone-crypto.ts --dry-run` first to inspect counts, then `--apply` to encrypt/hash existing rows in `500`-row batches:
     - Normalizes phones with `normalizePhoneE164()` and merges any duplicate rows whose raw `phone` strings collide on the same `(hotel_id, phone_hash)` unique index (or `whatsapp_unsubscribe_links` `(hotel_id, phone_hash)`) before updating — keeping the winner row, summing `total_visits` & `total_spent`, repointing `whatsapp_promotion_recipients.customer_id`, and letting `whatsapp_opt_out = true` always win over `whatsapp_opt_in`.
     - Also backfills `whatsapp_unsubscribe_links`, `whatsapp_promotion_recipients`, and `table_sessions.customer_phone_hash`.
     - Prints non-PII verification counts confirming **zero** un-backfilled rows remain.
3. **Stage 3 — Later Cleanup Migration (Separate Future Phase, After Backup + Verification):**
   - **Deferred out of Phase 1.** Only after Stage 2 reports `0` remaining un-hashed rows and a verified database backup is taken will a dedicated future migration enforce unique `phone_hash` constraints and drop legacy plaintext columns (`customers.phone`, `whatsapp_unsubscribe_links.normalized_phone`, `whatsapp_promotion_recipients.normalized_phone`).

### 2.4 Generating & Backing Up Encryption Keys

Both `PHONE_ENCRYPTION_SECRET` and `PHONE_HASH_SECRET` are critical stateful keys:
- Losing `PHONE_HASH_SECRET` breaks exact phone matching, loyalty visit lookup, opt-out tombstone checks, and duplicate prevention.
- Losing `PHONE_ENCRYPTION_SECRET` makes stored `phone_enc` ciphertexts unreadable.

**How to generate & store safely:**
1. Generate two independent 32-byte (64-hex-char) keys via PowerShell or OpenSSL:
   - `[BitConverter]::ToString((1..32 | ForEach-Object { Get-Random -Minimum 0 -Maximum 256 }) -as [byte[]]).Replace('-','').ToLower()` (or `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`, twice).
2. Add both to `.env.local` (never `.env` committed to Git) and Vercel Environment Variables (`Production` and `Preview`).
3. **Backup procedure:** Immediately save both key names, exact hex strings, creation date, and project name (`QR-DINE-CLOUD`) inside two offline-recoverable places:
   - Your primary password manager (e.g., 1Password / Bitwarden secure note, separate from the repo).
   - An encrypted offline backup (e.g., password-protected KeePass/VeraCrypt file or encrypted USB stored away from the codebase).
   - **Never** commit keys to Git, screenshots, chat logs, or store them inside the Supabase database itself.

### 2.5 Usage Audit of `table_sessions.customer_phone` (Why Purge Remains OFF)

Every reference to `table_sessions.customer_phone` across `src/` was audited before considering any automated purge:

| Caller / Screen | File(s) | Read or Write & Purpose |
|---|---|---|
| Dine-in & QS ordering (`phoneRequired`) | `src/app/api/dine/[hotelId]/[tableNumber]/order/route.ts`, `src/app/api/quick-service/[hotelId]/order/route.ts` | Reads `activeSession.customer_phone` so repeat adds on an open table don't re-prompt when a phone was already captured. |
| Session & POS lifecycle | `src/lib/session-service.ts`, `src/app/api/hotel/sessions/standalone/route.ts`, `.../checkout/route.ts`, `.../pay/route.ts` | Writes `customer_phone` when opening/checking out/closing a session; reads it on close to run `processLoyaltyOnCheckout` and enqueue WhatsApp bill. |
| WhatsApp bill outbox & retries | `src/lib/whatsapp-outbox.ts` | Fallback phone lookup (`session.customer_phone`) during `enqueueWhatsappBillJob()` and async retry ticks (`processWhatsappOutboxBatch()`). |
| Payment verification & late webhooks | `src/lib/payment-verification.ts`, `src/app/api/dine/.../initiate-payment`, `src/app/api/hotel/payment-issues/route.ts`, `.../resolve/route.ts` | Displays `customerPhone` in the Owner Payment Issues banner (for underpaid/refund resolution) and triggers late WhatsApp bill send once captured/resolved. |
| Kitchen & Staff confirmation | `src/app/api/hotel/sessions/[id]/confirm-payment/route.ts`, `src/app/api/kitchen/[hotelId]/orders/[sessionId]/confirm-payment/route.ts` | Reads `session.customer_phone` to enqueue the WhatsApp bill when counter/kitchen confirms payment. |
| Dashboard live tables & orders | `src/app/dashboard/page.tsx`, `src/app/dashboard/orders/page.tsx`, `src/app/api/hotel/history/route.ts`, `src/lib/types.ts` (`mapTableSession`) | Pre-fills WhatsApp bill input on active tables and displays `session.customerPhone` in Orders & History payloads. |
| Staff table view | `src/app/staff/page.tsx` | Shows `currentSession.customerPhone` on active table cards/drawers so staff can verify who owns an open table. |
| Public API & bill page | `src/lib/types.ts` (`sanitizePublicTableSession`), `src/app/bill/[sessionId]/page.tsx` | `sanitizePublicTableSession` strips `customer_phone` and exposes only boolean `hasCustomerPhone`; `/bill/[sessionId]` does **not** read or render `customer_phone`. |

**Decision:** Because Dashboard History, Orders, Staff active table cards, Payment Issues recovery banners, and late webhook resolution still depend on `table_sessions.customer_phone`, **automated 7-day purging is NOT enabled**. All retention jobs remain **disabled by default (`RETENTION_CLEANUP_ENABLED` off)** and will ship with a **dry-run inspection mode first** before any automated schedule is activated.

---

## 3. Feature Areas, Screens & Security Rules

### 3.1 Hotel's Own Customers (`/dashboard/customers`)

**Access Control:**
- Protected by `requireHotelOwner()` on every API route and layout guard. Staff (`staff`) and Kitchen (`kitchen`) roles receive `403 Forbidden`.
- Every query filters strictly by `hotel_id = user.hotelId` from the verified session. Request params/body cannot override `hotel_id`.

**Screen Layout & Capabilities (`/dashboard/customers`):**
1. **Summary KPIs:** Total Customers, Organic vs Imported contacts, Marketing Opted-In (`whatsapp_opt_in = true AND whatsapp_opt_out = false`), Opted-Out, Repeat Visitors (`total_visits >= 2`).
2. **Search & Filters:**
   - Search box:
     - If input looks like a full phone number (>= 7 digits), normalize / try `normalizePhoneE164()` -> exact indexed lookup on `phone_hash` (with `+91` default if 10 digits).
     - If input is 4 digits, match `phone_last4 = <digits>`.
     - Otherwise case-insensitive `ILIKE` on `name` (capped `limit 50` per page).
   - Filters: `All`, `Opted In`, `Contacts Only (No Consent)`, `Opted Out`, `Imported`, `QR / Organic`, `Repeat (2+ visits)`, `Inactive 30d+`.
3. **Table Columns:** Name, Masked/Revealed Phone (`show/hide` toggle for privacy on shared POS monitors; decrypted server-side for owner), Source badge (`Dine-In`, `Quick Service`, `Takeaway`, `POS`, `Imported`), Visits (`total_visits` + `monthly_visits`), Total Spend (`INR`), Consent Status (`Opted In` + timestamp, `Contact Only`, `Opted Out`), Last Visit, Actions (`Delete Customer`).
4. **Pagination:** Cursor or keyset/page pagination (`pageSize = 50`, max `100`).
5. **Delete Single Customer:**
   - Owner clicks **Delete** -> confirmation modal.
   - Removes hotel's customer record (or cancels pending hotel promotion recipients for that `(hotel_id, phone_hash)` and creates a deletion audit entry).
   - *Important Opt-Out Guard:* If the customer had `whatsapp_opt_out = true` for that hotel, deletion **also retains a permanent irreversible opt-out tombstone `(hotel_id, phone_hash)`** in `customer_opt_out_tombstones` (no name, no encrypted phone, no expiry) so re-importing or re-ordering does not silently erase a user's `"STOP"` wish.
6. **Logged Export (`GET /api/hotel/customers/export`):**
   - `requireHotelOwner()` + rate-limited (max 5 exports/hour/hotel).
   - Formats: `.csv` or `.xlsx` (matching active filter, hard cap `10,000` rows).
   - **Formula Injection Neutralization:** Every text cell (`name`, `consent_method`, etc.) is passed through `sanitizeSpreadsheetCell(val)`: if trimmed/leading-control value starts with `=`, `+`, `-`, `@`, `\t`, `\r`, prefix with `'`.
   - **Audit Logged BEFORE stream return:** Inserts into `platform_audit_logs`:
     `action = 'customers.exported'`, `hotel_id`, `user_id`, `details = { format, rowCount, filtersApplied }` — **zero phone numbers or names in audit details**.

---

### 3.2 Excel / CSV Customer Import (`/dashboard/customers` -> Import Modal/Drawer)

**Strict Constraints & Safety:**
- **Accepted formats:** `.csv` (UTF-8) and `.xlsx` only (reject `.xls`, `.xlsm`, macros).
- **Hard limits:** Max file size `2 MB`, max `5,000` data rows per upload, `403`/rate-limited to max `10` import commits/hour/hotel.
- **Downloadable Template (`GET /api/hotel/customers/import/template?format=xlsx|csv`):**
  Columns: `name`, `phone`, `consent_date`, `consent_method`. Acceptable `consent_method` values are strictly active opt-in channels (`paper_form`, `website_form`, `verbal_in_store`) or blank for contact-only. A bill or receipt alone (`pos_receipt`) is NOT valid consent.
- **Malicious File & Privacy Protections:** Raw uploaded spreadsheets are NEVER saved to disk/storage and row contents/filenames are NEVER written to logs. Pre-inflation ZIP central-directory inspection rejects `.xlsx` ZIP bombs (> `25 MB` uncompressed, > `100` entries, > `100:1` compression ratio, `vbaProject.bin` macros, external links, or path traversal).
- **2-Step Preview -> Commit Flow:**
  1. **Step 1 — Upload & Parse Preview (`POST /api/hotel/customers/import/preview`):**
     - Parses in memory (`exceljs` after passing pre-inflation ZIP safety check; strict RFC4180 CSV parser).
     - Sanitizes formula injection on every parsed text cell (`sanitizeSpreadsheetCell`).
     - Normalizes each `phone` with `normalizePhoneE164()`.
     - Consent is valid **only when BOTH `consent_date` AND `consent_method` are present and valid**. Providing one without the other rejects that row with an explicit validation error.
     - Categorizes every row:
       - `valid_contact_only`: valid phone, both consent fields blank -> imported with `whatsapp_opt_in = false` (cannot receive promos).
       - `valid_with_consent`: valid phone + valid `consent_date` (<= today, `YYYY-MM-DD`) + allowed `consent_method` -> eligible for hotel promos **only after owner declaration**.
       - `duplicate_in_file`: repeated normalized number within the uploaded file (first or highest-consent row kept, duplicates flagged).
       - `existing_customer`: already in `customers` for this hotel.
       - `skipped_opted_out`: already `whatsapp_opt_out = true` in DB -> **opt-out always wins; consent NEVER re-enabled**.
       - `invalid`: blank/unparseable phone, invalid `consent_date` / future date, invalid `consent_method`, or half-filled consent (`consent_date` without `consent_method` or vice versa).
     - Returns summary counts + preview of first `50` rows + downloadable duplicate/error CSV report + a compressed AES-256-GCM encrypted, hotel- & user-bound `commitToken` (under Vercel payload limits, expires in 30 min).
  2. **Step 2 — Consent Declaration & Idempotent Commit (`POST /api/hotel/customers/import/commit`):**
     - If any rows carry `consent_date` + `consent_method`, the UI requires the owner to check a mandatory versioned declaration naming the restaurant:
       > *"I confirm that every contact with a consent date in this import explicitly agreed to receive promotional WhatsApp offers from [Hotel Name], I hold verifiable consent records, and this list was not purchased or collected solely from billing receipts."*
     - Stores exact `declaration_version` and `declaration_text` in `customer_import_jobs` (retained permanently even on rollback) + `platform_audit_logs` (`action = 'customers.imported'`, counts only, no phone numbers or raw filenames).
     - Idempotent retry key `(hotel_id, idempotency_key)` + batched `500`-row processing makes full `5,000`-row commits safe to retry without duplicates and well within Vercel request size & execution limits.
     - **Opt-outs always win:** Upsert checks both `customers.whatsapp_opt_out` AND `customer_opt_out_tombstones`. If opted out, `whatsapp_opt_in` stays `false` and `whatsapp_opt_out` stays `true`.
     - **Existing loyalty preservation:** Never resets `total_visits`, `monthly_visits`, `cycle_visits`, or `total_spent`. Only fills blank `name` if missing.
     - **Never enters Nearby Network:** Imported rows are strictly ineligible (`network_consents` is never written on import).

---

### 3.3 Custom Offer Templates (`/dashboard/promotions`)

Currently `/dashboard/promotions` sends using a single fixed `qrdine_promo_offer_v1` template. In Phase 3, owners gain a **Custom Offer Builder** where each custom offer wording goes through Meta template approval before it can be sent.

**Form Fields:**
1. **Offer Title** (`title`, e.g. `"Weekend Biryani Fest"`, max `60` chars — used as campaign name and optional Header text, `0` variables).
2. **Offer Message Text** (`message_text`, max `800` chars, owner writes custom body copy; supports optional `{{1}}` Customer Name and `{{2}}` Hotel Name or fixed copy + discount/expiry variables).
3. **Discount** (`discount_text`, max `40` chars, e.g. `"20% OFF"` or `"Flat ₹150 OFF"`, plus optional `coupon_code` up to `24` chars).
4. **Expiry Date** (`valid_until DATE`, must be today or future date in IST).
5. **Audience Selector** (same hotel-only filters: `All hotel-opted-in customers`, `Repeat visitors (2+)`, `Inactive 30+ days`, excluding `imported contact-only` and `whatsapp_opt_out = true`).

**How Custom Wording Becomes a Meta Template:**
- We compose the Meta `BODY` component cleanly by combining the owner's `message_text` with a standard footer/tail or validated variable layout so Meta's formatting rules always pass:
  - Example compiled template structure:
    - `HEADER` (`TEXT`, optional, `0` vars): `{{title}}` (plain static text from `title`, max `60` chars, no emojis/newlines/vars).
    - `BODY` (`TEXT`, max `1024` chars): owner's text (validated) + standard ending sentence with discount/expiry/code e.g. `"\nUse offer: <discount_text>. Valid until <formatted_expiry>. Reply STOP or tap Unsubscribe to opt out."` (or parameterized if owner places `{{1}}` for first name).
    - `FOOTER` (`TEXT`, `0` vars): `"Sent via QR Dine"` (`<= 60` chars).
    - `BUTTONS`: `[{ type: "URL", text: "Unsubscribe", url: "https://<appUrl>/unsubscribe/{{1}}", example: ["https://<appUrl>/unsubscribe/example-token-123"] }]`.
- **Pre-Submission Meta Rules Validator (`validateCustomOfferTemplate()`, runs live in UI + enforced on API before calling Meta):**
  1. Body non-empty (`>= 20` chars) and `<= 1024` chars.
  2. Header `<= 60` chars, single line, zero `{{n}}` placeholders, no Meta-disallowed symbols.
  3. Placeholder syntax: only `{{1}}`, `{{2}}`, ... allowed; must start at `{{1}}` and increment sequentially with no missing indices (`{{1}}` then `{{3}}` rejected).
  4. **Cannot start or end with a placeholder:** reject if trimmed body matches `/^\{\{\d+\}\}/` or `/\{\{\d+\}\}[.!?]*$/`.
  5. **No adjacent placeholders:** reject if body matches `/\{\{\d+\}\}[^A-Za-z0-9\n]*\{\{\d+\}\}/` (must have static words between two variables).
  6. **Minimum static word ratio:** require at least `4 * variableCount + 6` static words in body so Meta's automated variable-density filter does not reject it.
  7. **No disallowed characters/content hints:** reject URLs pasted manually inside `message_text` (URLs go in the unsubscribe button only), reject newlines > `6`, reject excessive caps/punctuation spam.
- **Meta Submission (Own-WhatsApp / Mode A Hotels Only):**
  - Strictly available only to hotels with `whatsapp_provider_type = 'custom'` and an active own Meta WABA (`hotel.whatsapp_waba_id` + decrypted hotel token). Limit: **10 custom template submissions per hotel per month**.
  - On submit or timeout retry, always check Meta `GET https://graph.facebook.com/v26.0/{wabaId}/message_templates?name={meta_template_name}` by name **before** `POST /{wabaId}/message_templates` so network timeouts never create duplicate templates on Meta.
  - **Shared Platform Number (Mode B):** Hotels on QR Dine's platform number (`whatsapp_provider_type = 'platform'`) cannot submit custom template wordings and continue using the fixed platform-approved `qrdine_promo_offer_v1` template.
  - Stores `meta_template_name`, `meta_waba_id`, `meta_template_id`, `meta_status` (`DRAFT` -> `PENDING` -> `APPROVED` / `REJECTED` / `PAUSED` / `DISABLED` / `ERROR`), `meta_rejection_reason`, `submitted_at`, `approved_at`.
- **Status Updates (No Webhook for Custom Templates):**
  - Own-WhatsApp hotels have no custom-template webhook; status is synced via the owner's **"Refresh Status"** button (`GET .../{wabaId}/message_templates?name=...`) and background checks on `PENDING` templates from `whatsapp-worker` (preserving last error if missing).
- **Strict Send, Expiry & WABA Gates:**
  - Sending and worker execution reject/skip without fallback if the custom template is missing/deleted, not `APPROVED`, belongs to a different `meta_waba_id` than the hotel's current one, or if `valid_until` (IST) has passed (including jobs rescheduled across midnight to 10:00 IST next morning). Never falls back to `qrdine_promo_offer_v1`.
  - Reuses `whatsapp_outbox` + `whatsapp_promotions` + `whatsapp_promotion_recipients` + IST `10:00–20:00` schedule clamping + per-hotel `2/week` cap. Promotions stay OFF by default.

---

### 3.4 Nearby Offers Network (Platform-Run, Switched OFF Until Ready)

**1. Customer Opt-In Collection (Phase 4 — Shown ONLY When Platform Number Connected):**
- On Dine-In, Quick Service, and Takeaway checkout, **do NOT render the Nearby Offers Network checkbox** unless `platform_settings.whatsapp_connected === true` (and `network_consent_collection_enabled = true`) AND customer enters/has a phone number:
  - Checkbox 1 (existing, unticked): `"Send me updates & special offers from <Hotel Name> on WhatsApp."` + [Privacy Notice](/privacy) link.
  - Checkbox 2 (new, separate, **always starts unticked**):
    `"Also send me offers from other restaurants near me through QR Dine."` + [Privacy Notice](/privacy) link.
- Stored in `public.network_consents` (keyed globally by `phone_hash`, NEVER copied from `import` sources):
  - `phone_hash`, `phone_enc`, `phone_last4`
  - `origin_hotel_id` (the restaurant where customer opted in)
  - `origin_h3_res8` (copied from `hotels.h3_cell_res8` at consent time — or `NULL` if that hotel wasn't geocoded yet; backfilled when Superadmin sets hotel coordinates)
  - `consent_wording_version` (e.g. `'v1_2026_12'`), `consent_wording_text` (via lookup/constant)
  - `consented_at`, `source_order_type` (`'dine_in' | 'quick_service' | 'takeaway'`)
  - `opt_out` (`BOOLEAN DEFAULT false`), `opt_out_at`
- Checking Checkbox 2 on a later order at another restaurant updates `last_confirmed_at` / fills `origin_h3_res8` if previously null, **unless `opt_out = true`**, in which case **opt-out always wins** until the customer explicitly submits an authenticated/in-flow re-opt-in action (never silently re-enabled).

**2. Spatial Grouping via H3 (`h3-js`, Resolution 8):**
- Superadmin enters `latitude` (`[-90, 90]`) and `longitude` (`[-180, 180]`) per hotel in Admin UI.
- Server validates coordinates (non-zero, valid lat/lng bounds), computes `latLngToCell(lat, lng, 8)` via `h3-js` v4, and stores:
  - `hotels.latitude`, `hotels.longitude`, `hotels.h3_cell_res8` (`VARCHAR(20)`, e.g. `'88608b1433fffff'`, ~`0.74 km²` / ~`461 m` edge — ideal for urban Indian dining neighborhoods).
- **Area Targeting (`gridDisk`):**
  - Advertiser selects radius step (`k = 1` ~1.4 km / 7 hexes, `k = 2` ~2.3 km / 19 hexes, `k = 3` ~3.2 km / 37 hexes, `k = 4` ~4.1 km / 61 hexes) centered on their own `hotel.h3_cell_res8` (or neighboring Superadmin-approved cells).
  - Query computes target H3 cell array `targetCells = gridDisk(hotel.h3_cell_res8, k)` and counts distinct eligible `network_consents` where:
    - `opt_out = false`
    - `origin_h3_res8 = ANY(targetCells)`
    - Not globally erased
    - Fewer than `2` network deliveries in the trailing 7 days (reported separately as `"weekly available"` vs `"total opted-in in area"`).

**3. Privacy & Minimum Audience Guardrails:**
- **Hotels NEVER see, download, or receive any customer name, phone number, masked phone, or individual hotel breakdown.**
- Response to `/api/hotel/network-offers/audience` returns **only**:
  - `h3CenterCell`, `radiusKmApprox`, `hexCount`
  - `totalConsentedCount` (if `< 100`, returns `{ unlocked: false, minimumRequired: 100, eligibleCount: 0, displayLabel: "Less than 100 opted-in diners in this radius — expand radius to unlock." }`)
  - Only when `eligibleCount >= 100` does `unlocked: true` appear along with exact `eligibleCount` and credit cost estimate. This prevents small-bucket inference attacks!

**4. Prepaid Network Credits, Sending & Global Caps (Phase 5 — Switched OFF by Default):**
- **Master Readiness Gate (`isNetworkCampaignsReady()`):** returns `false` unless ALL are true:
  1. `platform_settings.network_campaigns_enabled === true` (default `false`)
  2. `platform_settings.whatsapp_connected === true` and decrypted platform Meta phone number ID + token exist
  3. `platform_settings.network_msg_rate_inr > 0` (set explicitly by Superadmin; covers Meta marketing rate + GST + platform margin)
- **Hotel Purchase & Billing Flow:**
  - Hotel purchases a prepaid Network Campaign package / credits (`hotel_network_credits` balance or `network_credit_transactions` ledger) for N messages (`min 100`) targeted to their approved H3 `gridDisk`.
  - Credits are reserved atomically when the campaign is queued and reconciled per Meta delivery status (`delivered`/`accepted` charged, `failed`/`skipped` refunded) — identical to Mode B billing safety.
  - Campaign sends **from QR Dine's platform WhatsApp number** (`provider_type = 'platform'`, `sender_scope = 'network'`) using a dedicated platform-approved Meta marketing template naming the advertiser:
    - Example template `qrdine_network_offer_v1`:
      `"Nearby dining offer from {{1}} (via QR Dine): {{2}} — {{3}}. Valid until {{4}}. Prefer not to get nearby offers from QR Dine? Tap Unsubscribe below."`
      + URL button `https://<appUrl>/unsubscribe/{{1}}` (where token points to `whatsapp_unsubscribe_links` with `scope = 'network'`).
- **Global Cap Across All Advertisers (`2 per person per week`):**
  - Enforced atomically via Postgres RPC `claim_network_weekly_slot(p_phone_hash TEXT, p_campaign_id UUID)` using `pg_advisory_xact_lock(hashtext('net:' || p_phone_hash))`.
  - Checks `network_delivery_ledger` for `phone_hash` with `sent_at >= NOW() - INTERVAL '7 days'` and `status IN ('reserved', 'sent', 'delivered')`. If `count >= 2`, rejects / skips immediately.
  - Also enforces **10:00–20:00 IST** quiet window (`clampToNextIstPromoWindow`).

---

### 3.5 Admin Console & Security Controls (`/admin`)

Added as dedicated sections/tabs inside the existing Admin Portal (`/admin`):
1. **Hotel Locations & H3 Map/Table:**
   - Set/update hotel `latitude` & `longitude` (auto-computes `h3_cell_res8` server-side + triggers backfill of `network_consents.origin_h3_res8` for that hotel's past consents if previously null).
2. **Aggregated Analytics (Zero Bulk PII):**
   - **Per-Hotel Counts:** Total customers, organic vs imported, hotel opt-ins, opt-outs, network opt-ins, active custom templates.
   - **Per-H3 Hexagon Counts:** `h3_cell_res8`, restaurants in cell, network-consented diners, 7-day remaining capacity.
   - **Network Campaigns Monitor:** Queue status, delivered/failed/skipped counts, revenue, credit holds.
   - **Strict Prohibition:** Zero bulk CSV/JSON download of customer names or phone numbers anywhere in `/api/admin/**`.
3. **Audit-Logged Single-Number Lookup (`POST /api/admin/customers/lookup`):**
   - Inputs: `phone` (normalized to `phone_hash`), `reason` (**mandatory**, `min 10 chars`, e.g. `"Customer deletion request ticket #412"`).
   - Rejects empty/generic reasons (`400`).
   - Writes an immutable entry to `platform_audit_logs` (`action = 'admin.customer_phone_lookup'`, `user_id`, `details: { reason, phoneHashPrefix: phoneHash.slice(0, 12) }`) **before** executing the query.
   - Returns: matching `customers` rows (hotel name, masked phone `******2711`, consent dates, deleted status — NOT full plaintext list unless strictly needed; actually returning masked phone + hotel consent status + erasure button satisfies support without exposing bulk plaintext!).
   - Also provides **"Erase Customer Everywhere"** button for verified data-deletion requests.

---

## 4. Data Retention, Global Deletion & Public Privacy Notice

### 4.1 Retention Schedule (All Automated Jobs OFF Until Verified with Dry Run)

| Data Category | Retention Period | Action After Expiry (Dry-Run First) |
|---|---|---|
| **Unconsented Customer Contact (`customers` where `whatsapp_opt_in = false AND whatsapp_opt_out = false`)** | **12 months** from `last_visit_date` (or `import` date) | Retention job (disabled by default via `RETENTION_CLEANUP_ENABLED=false`) supports `--dry-run` first; once explicitly enabled, anonymizes `name = NULL, phone_enc = NULL, phone_last4 = NULL` and marks `deleted_at = NOW()`. |
| **Consented Marketing Profile (`whatsapp_opt_in = true`)** | While active + **36 months** after last interaction or withdrawal | Dry-run reports inactive expired consents; only marks expired / scrubs PII after `RETENTION_CLEANUP_ENABLED=true`. |
| **Opt-Out Suppression Tombstones (`customer_opt_out_tombstones`)** | **Permanent (never expires)** | Stores ONLY `(scope, hotel_id, phone_hash)` with zero name/phone/ciphertext so `"STOP"` opt-outs and global erasures are never silently undone by later CSV imports or re-orders. |
| **Operational Order Phone (`table_sessions.customer_phone`)** | **Retained / Not auto-purged** (audited in §2.5) | Kept intact until dashboard history, payment-issue recovery, staff table cards, and retry paths no longer rely on raw `table_sessions.customer_phone` (or migrate to decrypted `customer_phone_hash` where needed). **Zero automatic 7-day purge in Phase 1.** |
| **Statutory Accounting & Billing Records** | **8 years (GST)** / permanent ledger integrity | `table_sessions` totals (`subtotal`, `discount_amount`, `tax_amount`, `total`, `payment_method`, `closed_at`, `order_number`), `cash_register_logs`, `payment_attempts`, `whatsapp_credit_transactions`, and `whatsapp_logs` are **never deleted** during customer erasure or retention. |
| **Audit & Compliance Logs (`platform_audit_logs`, `customer_erasure_receipts`)** | **36 months** | Stores actor, timestamp, non-PII counts, and one-way `erasure_ref` (`SHA-256` without raw phone). |

### 4.2 "Delete Everywhere" (Right to Erasure)

A customer can request complete deletion across **all** hotels and the Nearby Offers Network:
1. **Initiation Channels & Rate Limits (Zero Existence Disclosure):**
   - **Rate limits & OTP lockout:** Every public privacy endpoint (`/api/public/privacy/request-otp`, `/verify-otp`, `/request-erasure`) uses atomic Postgres rate limits (`consumeRateLimit`): max `10` requests per `15 min` per IP and max `3` requests per `1 hour` per `phone_hash`. OTP challenges expire in `15 min`, use constant-time hash comparison, and permanently lock after `5` failed verification attempts.
   - **Anti-enumeration:** Public privacy APIs **never reveal whether a phone number exists** in QR Dine. Every valid-format submission returns an identical HTTP `200` confirmation message; failed/expired/locked OTPs return the same generic error (`"Invalid or expired verification code"`).
   - **Self-service via `/privacy`:**
     - **When platform WhatsApp is connected (`platform_settings.whatsapp_connected = true`):** Sends a 6-digit single-use WhatsApp OTP -> once verified, executes `erase_customer_everywhere()`.
     - **Until platform WhatsApp is connected:** `/privacy` creates a tracked **Privacy Support / Erasure Ticket** (`customer_erasure_requests`) for verified Superadmin execution.
   - **From `/unsubscribe/[token]`:** After opting out, links to `/privacy` to request global erasure via the same OTP or support-ticket workflow.
2. **Server-Side Erasure Transaction (`erase_customer_everywhere(p_phone_hash, p_normalized_phone, ...)` + Accounting Preservation):**
   - **Permanent opt-out tombstones:** Inserts `customer_opt_out_tombstones` (no expiry) for every matched `hotel_id` (`scope = 'hotel'`), plus `scope = 'network'` and `scope = 'global_erasure'`, preventing any later CSV import or promotional send from re-adding and messaging the erased diner.
   - **Handles unbackfilled & backup rows:** Matches both backfilled `phone_hash` rows AND legacy unbackfilled rows (`phone_hash IS NULL AND normalize_phone_e164(phone) = p_normalized_phone`), and deletes matching rows from `public.customers_pre_phase4_backup` if present.
   - Anonymizes matching `customers` rows across **all** `hotel_id`s (`name = NULL, phone = NULL, phone_enc = NULL, phone_last4 = NULL, phone_hash = NULL, deleted_at = NOW(), whatsapp_opt_in = false, whatsapp_opt_out = true`).
   - Deletes matching rows in `public.network_consents` (Phase 4+) and `public.whatsapp_unsubscribe_links`.
   - Cancels `'pending'`/`'queued'` promotional rows in `public.whatsapp_promotion_recipients` and `public.whatsapp_outbox` and wipes `recipient_phone_enc`.
   - **Open vs Closed Orders (`table_sessions`):**
     - **Already `closed` or `cancelled` sessions:** Immediately clears `customer_phone = NULL` and `customer_phone_hash = NULL` while **keeping all accounting/GST/payment columns** (`subtotal`, `discount_amount`, `tax_amount`, `total`, `payment_method`, `closed_at`, `order_number`, `cash_register_logs`, `payment_attempts`, `whatsapp_credit_transactions`, `whatsapp_logs`).
     - **Currently `open` or `payment_pending` sessions:** Sets `erase_phone_on_close = true` so active dine-in/payment recovery and live table screens keep working for that meal; a `BEFORE UPDATE` DB trigger automatically clears `customer_phone` and `customer_phone_hash` the instant the order closes or is cancelled, and `markAsPaid` skips recreating any `customers` CRM row.
   - Marks open `customer_erasure_requests` resolved & wipes `phone_enc`, and writes a non-PII `customer_erasure_receipts` row.

### 4.3 Public Privacy Notice Page (`/privacy`)

- Public Next.js App Router page at `src/app/privacy/page.tsx` (`GET /privacy`), linked right beside:
  1. Hotel WhatsApp Offers checkbox (Dine-In, Quick Service, Takeaway)
  2. Nearby Offers Network checkbox (Dine-In, Quick Service, Takeaway)
  3. `/unsubscribe/[token]` page and main login/landing footer
- Plain-language sections covering:
  - What QR Dine collects (name optional, mobile number, order history at the dining venue, consent choices).
  - Order receipts & loyalty vs promotional offers (bill updates do not authorize marketing).
  - Hotel's own offers vs Nearby Offers Network (explicitly stating that Nearby Offers advertisers **never** receive customer names or phone numbers, grouping uses city/neighborhood H3 areas, capped at 2 network offers/week).
  - Encryption at rest, retention periods (12 months unconsented, 7 days on session phone, 36 months audit/tombstone), one-tap unsubscribe, and "Delete everywhere" instructions/action.

---

## 5. Complete Data Model & Migration SQL (By Phase)

> **Rule:** Migration `.sql` files are **not** created yet. Below is the exact reviewed SQL for Phases 1–5 so each phase can be approved, written to `supabase/migrations/`, and executed safely.

### 5.1 Phase 1 SQL — Customer Encryption, Privacy Erasure Requests & Tombstones

**Migration `20261231_customers_phase1_crypto_and_privacy.sql` (Expand Only — Zero Columns Dropped):**
```sql
BEGIN;

-- 1. Expand public.customers (keep legacy phone column untouched for safe backfill; drop NOT NULL)
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS phone_enc TEXT,
  ADD COLUMN IF NOT EXISTS phone_hash TEXT,
  ADD COLUMN IF NOT EXISTS phone_last4 CHAR(4),
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'organic'
    CHECK (source IN ('organic', 'dine_in', 'quick_service', 'takeaway', 'pos', 'import')),
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

ALTER TABLE public.customers
  ALTER COLUMN phone DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customers_hotel_phone_hash
  ON public.customers (hotel_id, phone_hash)
  WHERE deleted_at IS NULL AND phone_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customers_hotel_last4
  ON public.customers (hotel_id, phone_last4)
  WHERE deleted_at IS NULL AND phone_last4 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customers_phone_hash_global
  ON public.customers (phone_hash)
  WHERE deleted_at IS NULL AND phone_hash IS NOT NULL;

-- Partial unique index for encrypted/hashed customer rows (coexists safely during backfill)
CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_unique_active_hotel_hash
  ON public.customers (hotel_id, phone_hash)
  WHERE deleted_at IS NULL AND phone_hash IS NOT NULL;

-- 2. Expand whatsapp_unsubscribe_links (support hotel/network scope + encrypted storage; drop NOT NULL on plaintext)
ALTER TABLE public.whatsapp_unsubscribe_links
  ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'hotel'
    CHECK (scope IN ('hotel', 'network')),
  ADD COLUMN IF NOT EXISTS phone_enc TEXT,
  ADD COLUMN IF NOT EXISTS phone_hash TEXT,
  ADD COLUMN IF NOT EXISTS phone_last4 CHAR(4);

ALTER TABLE public.whatsapp_unsubscribe_links
  ALTER COLUMN hotel_id DROP NOT NULL,
  ALTER COLUMN normalized_phone DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_unsub_unique_hotel_hash
  ON public.whatsapp_unsubscribe_links (hotel_id, phone_hash)
  WHERE scope = 'hotel' AND phone_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_unsub_unique_network_hash
  ON public.whatsapp_unsubscribe_links (phone_hash)
  WHERE scope = 'network' AND phone_hash IS NOT NULL;

-- 3. Expand whatsapp_promotion_recipients & table_sessions with phone_hash
ALTER TABLE public.whatsapp_promotion_recipients
  ADD COLUMN IF NOT EXISTS phone_hash TEXT;

ALTER TABLE public.whatsapp_promotion_recipients
  ALTER COLUMN normalized_phone DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_promo_recipients_hotel_hash_sent
  ON public.whatsapp_promotion_recipients (hotel_id, phone_hash, sent_at DESC)
  WHERE phone_hash IS NOT NULL;

ALTER TABLE public.table_sessions
  ADD COLUMN IF NOT EXISTS customer_phone_hash TEXT,
  ADD COLUMN IF NOT EXISTS erase_phone_on_close BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_table_sessions_phone_hash
  ON public.table_sessions (customer_phone_hash)
  WHERE customer_phone_hash IS NOT NULL;

CREATE OR REPLACE FUNCTION public.table_sessions_erase_phone_on_close_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.erase_phone_on_close = true AND NEW.status IN ('closed', 'cancelled') THEN
    NEW.customer_phone := NULL;
    NEW.customer_phone_hash := NULL;
    NEW.erase_phone_on_close := false;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_table_sessions_erase_phone_on_close ON public.table_sessions;
CREATE TRIGGER trg_table_sessions_erase_phone_on_close
  BEFORE UPDATE ON public.table_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.table_sessions_erase_phone_on_close_fn();

REVOKE ALL ON FUNCTION public.table_sessions_erase_phone_on_close_fn() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.table_sessions_erase_phone_on_close_fn() TO service_role;

-- 4. Permanent opt-out tombstones (never expire; survive customer deletion & global erasure)
CREATE TABLE IF NOT EXISTS public.customer_opt_out_tombstones (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope TEXT NOT NULL CHECK (scope IN ('hotel', 'network', 'global_erasure')),
  hotel_id UUID REFERENCES public.hotels(id) ON DELETE CASCADE,
  phone_hash TEXT NOT NULL,
  opted_out_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_tombstone_scope_hotel CHECK (
    (scope = 'hotel' AND hotel_id IS NOT NULL) OR
    (scope IN ('network', 'global_erasure') AND hotel_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tombstone_hotel_unique
  ON public.customer_opt_out_tombstones (hotel_id, phone_hash)
  WHERE scope = 'hotel';

CREATE UNIQUE INDEX IF NOT EXISTS idx_tombstone_network_unique
  ON public.customer_opt_out_tombstones (phone_hash)
  WHERE scope = 'network';

CREATE UNIQUE INDEX IF NOT EXISTS idx_tombstone_global_erasure_unique
  ON public.customer_opt_out_tombstones (phone_hash)
  WHERE scope = 'global_erasure';

ALTER TABLE public.customer_opt_out_tombstones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_opt_out_tombstones FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customer_opt_out_tombstones TO service_role;

-- 5. Non-PII erasure receipts, OTP challenges, and support-ticket fallback requests
CREATE TABLE IF NOT EXISTS public.customer_erasure_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  erasure_ref TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp_otp', 'support_ticket', 'retention_dry_run_only')),
  reason TEXT,
  requested_by UUID,
  customers_anonymized INTEGER NOT NULL DEFAULT 0,
  network_consents_deleted INTEGER NOT NULL DEFAULT 0,
  sessions_scrubbed INTEGER NOT NULL DEFAULT 0,
  outbox_cancelled INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.customer_erasure_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_erasure_receipts FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customer_erasure_receipts TO service_role;

CREATE TABLE IF NOT EXISTS public.customer_erasure_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_erasure_challenges_hash
  ON public.customer_erasure_challenges (phone_hash, created_at DESC);

ALTER TABLE public.customer_erasure_challenges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_erasure_challenges FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customer_erasure_challenges TO service_role;

CREATE TABLE IF NOT EXISTS public.customer_erasure_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_ref TEXT NOT NULL UNIQUE,
  phone_hash TEXT NOT NULL,
  phone_enc TEXT,
  phone_last4 CHAR(4),
  requester_note TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'verified_erased', 'rejected')),
  resolved_by UUID,
  resolved_at TIMESTAMPTZ,
  resolution_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_erasure_requests_status
  ON public.customer_erasure_requests (status, created_at DESC);

ALTER TABLE public.customer_erasure_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_erasure_requests FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customer_erasure_requests TO service_role;

-- 6. Atomic global erasure RPC (handles unbackfilled rows, backup table, tombstones & accounting preservation)
CREATE OR REPLACE FUNCTION public.erase_customer_everywhere(
  p_phone_hash TEXT,
  p_normalized_phone TEXT,
  p_erasure_ref TEXT,
  p_channel TEXT,
  p_reason TEXT DEFAULT NULL,
  p_requested_by UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_norm_phone TEXT := NULL;
  v_cust_count INTEGER := 0;
  v_backup_count INTEGER := 0;
  v_net_count INTEGER := 0;
  v_sess_closed_count INTEGER := 0;
  v_sess_open_flagged INTEGER := 0;
  v_outbox_count INTEGER := 0;
BEGIN
  IF p_phone_hash IS NULL OR length(p_phone_hash) < 32 THEN
    RAISE EXCEPTION 'Invalid phone hash';
  END IF;

  IF p_normalized_phone IS NOT NULL THEN
    v_norm_phone := public.normalize_phone_e164(p_normalized_phone);
    IF v_norm_phone IS NULL THEN
      RAISE EXCEPTION 'Invalid normalized phone';
    END IF;
  END IF;

  -- Record permanent opt-out tombstones across every affected hotel + network + global erasure
  INSERT INTO public.customer_opt_out_tombstones (scope, hotel_id, phone_hash, opted_out_at)
  SELECT DISTINCT 'hotel', h_id, p_phone_hash, v_now
  FROM (
    SELECT c.hotel_id AS h_id
    FROM public.customers AS c
    WHERE c.hotel_id IS NOT NULL
      AND c.deleted_at IS NULL
      AND (
        c.phone_hash = p_phone_hash
        OR (c.phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(c.phone) = v_norm_phone)
      )
    UNION
    SELECT u.hotel_id AS h_id
    FROM public.whatsapp_unsubscribe_links AS u
    WHERE u.hotel_id IS NOT NULL
      AND (
        u.phone_hash = p_phone_hash
        OR (u.phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(u.normalized_phone) = v_norm_phone)
      )
    UNION
    SELECT s.hotel_id AS h_id
    FROM public.table_sessions AS s
    WHERE s.hotel_id IS NOT NULL
      AND (
        s.customer_phone_hash = p_phone_hash
        OR (s.customer_phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(s.customer_phone) = v_norm_phone)
      )
  ) AS affected_hotels
  WHERE h_id IS NOT NULL
  ON CONFLICT (hotel_id, phone_hash) WHERE scope = 'hotel' DO NOTHING;

  -- Also capture hotel IDs from pre-phase4 backup table if present
  IF to_regclass('public.customers_pre_phase4_backup') IS NOT NULL AND v_norm_phone IS NOT NULL THEN
    EXECUTE $sql$
      INSERT INTO public.customer_opt_out_tombstones (scope, hotel_id, phone_hash, opted_out_at)
      SELECT DISTINCT 'hotel', b.hotel_id, $1, $2
      FROM public.customers_pre_phase4_backup AS b
      WHERE b.hotel_id IS NOT NULL
        AND public.normalize_phone_e164(b.phone) = $3
      ON CONFLICT (hotel_id, phone_hash) WHERE scope = 'hotel' DO NOTHING
    $sql$ USING p_phone_hash, v_now, v_norm_phone;
  END IF;

  INSERT INTO public.customer_opt_out_tombstones (scope, hotel_id, phone_hash, opted_out_at)
  VALUES ('network', NULL, p_phone_hash, v_now)
  ON CONFLICT (phone_hash) WHERE scope = 'network' DO NOTHING;

  INSERT INTO public.customer_opt_out_tombstones (scope, hotel_id, phone_hash, opted_out_at)
  VALUES ('global_erasure', NULL, p_phone_hash, v_now)
  ON CONFLICT (phone_hash) WHERE scope = 'global_erasure' DO NOTHING;

  -- Cancel pending/queued promo recipients (both backfilled & unbackfilled) & clear outbox encrypted phones
  WITH cancelled_rec AS (
    UPDATE public.whatsapp_promotion_recipients
    SET status = 'skipped_opt_out',
        skip_reason = 'erased_by_customer_request',
        customer_name = NULL,
        normalized_phone = NULL,
        updated_at = v_now
    WHERE status IN ('pending', 'queued')
      AND (
        phone_hash = p_phone_hash
        OR (phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(normalized_phone) = v_norm_phone)
      )
    RETURNING outbox_id
  ),
  matched_outbox AS (
    SELECT outbox_id AS id FROM cancelled_rec WHERE outbox_id IS NOT NULL
    UNION
    SELECT o.id
    FROM public.whatsapp_outbox AS o
    JOIN public.table_sessions AS s ON s.id = o.session_id
    WHERE s.status IN ('closed', 'cancelled')
      AND (
        s.customer_phone_hash = p_phone_hash
        OR (s.customer_phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(s.customer_phone) = v_norm_phone)
      )
  )
  UPDATE public.whatsapp_outbox
  SET status = CASE WHEN status = 'pending' THEN 'skipped' ELSE status END,
      last_error = CASE WHEN status = 'pending' THEN 'erased_by_customer_request' ELSE last_error END,
      recipient_phone_enc = NULL,
      updated_at = v_now
  WHERE id IN (SELECT id FROM matched_outbox);
  GET DIAGNOSTICS v_outbox_count = ROW_COUNT;

  -- Scrub plaintext customer_name / phone snapshots on remaining promo recipient rows
  UPDATE public.whatsapp_promotion_recipients
  SET customer_name = NULL,
      normalized_phone = NULL,
      updated_at = v_now
  WHERE (
      phone_hash = p_phone_hash
      OR (phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(normalized_phone) = v_norm_phone)
    )
    AND (customer_name IS NOT NULL OR normalized_phone IS NOT NULL);

  -- Anonymize customers across all hotels (backfilled + unbackfilled)
  UPDATE public.customers
  SET name = NULL,
      phone = NULL,
      phone_enc = NULL,
      phone_last4 = NULL,
      phone_hash = NULL,
      whatsapp_opt_in = false,
      whatsapp_opt_out = true,
      whatsapp_opt_out_at = COALESCE(whatsapp_opt_out_at, v_now),
      deleted_at = v_now
  WHERE deleted_at IS NULL
    AND (
      phone_hash = p_phone_hash
      OR (phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(phone) = v_norm_phone)
    );
  GET DIAGNOSTICS v_cust_count = ROW_COUNT;

  -- Purge matching rows in pre-Phase4 backup table if present
  IF to_regclass('public.customers_pre_phase4_backup') IS NOT NULL AND v_norm_phone IS NOT NULL THEN
    EXECUTE 'DELETE FROM public.customers_pre_phase4_backup WHERE public.normalize_phone_e164(phone) = $1'
      USING v_norm_phone;
    GET DIAGNOSTICS v_backup_count = ROW_COUNT;
  END IF;

  -- Remove unsubscribe links (backfilled + unbackfilled)
  DELETE FROM public.whatsapp_unsubscribe_links
  WHERE phone_hash = p_phone_hash
     OR (phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(normalized_phone) = v_norm_phone);

  -- Closed/cancelled sessions: clear phone immediately while preserving GST / financial / order_number columns
  UPDATE public.table_sessions
  SET customer_phone = NULL,
      customer_phone_hash = NULL,
      erase_phone_on_close = false
  WHERE status IN ('closed', 'cancelled')
    AND (
      customer_phone_hash = p_phone_hash
      OR (customer_phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(customer_phone) = v_norm_phone)
    );
  GET DIAGNOSTICS v_sess_closed_count = ROW_COUNT;

  -- Open/payment_pending sessions: flag for immediate wipe once order closes/cancels
  UPDATE public.table_sessions
  SET erase_phone_on_close = true
  WHERE status NOT IN ('closed', 'cancelled')
    AND (
      customer_phone_hash = p_phone_hash
      OR (customer_phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(customer_phone) = v_norm_phone)
    );
  GET DIAGNOSTICS v_sess_open_flagged = ROW_COUNT;

  -- Mark open erasure support tickets resolved and wipe encrypted phone
  UPDATE public.customer_erasure_requests
  SET status = 'verified_erased',
      phone_enc = NULL,
      phone_last4 = NULL,
      resolved_by = COALESCE(resolved_by, p_requested_by),
      resolved_at = COALESCE(resolved_at, v_now),
      resolution_note = COALESCE(p_reason, resolution_note)
  WHERE phone_hash = p_phone_hash
    AND status = 'open';

  -- Also clear network_consents if table exists (Phase 4+)
  IF to_regclass('public.network_consents') IS NOT NULL THEN
    EXECUTE 'DELETE FROM public.network_consents WHERE phone_hash = $1' USING p_phone_hash;
    GET DIAGNOSTICS v_net_count = ROW_COUNT;
  END IF;

  INSERT INTO public.customer_erasure_receipts (
    erasure_ref, channel, reason, requested_by,
    customers_anonymized, network_consents_deleted, sessions_scrubbed, outbox_cancelled
  )
  VALUES (
    p_erasure_ref, p_channel, p_reason, p_requested_by,
    v_cust_count + v_backup_count, v_net_count, v_sess_closed_count, v_outbox_count
  );

  RETURN jsonb_build_object(
    'customersAnonymized', v_cust_count,
    'backupRowsDeleted', v_backup_count,
    'networkConsentsDeleted', v_net_count,
    'closedSessionsScrubbed', v_sess_closed_count,
    'openSessionsFlagged', v_sess_open_flagged,
    'outboxCancelled', v_outbox_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.erase_customer_everywhere(TEXT, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.erase_customer_everywhere(TEXT, TEXT, TEXT, TEXT, TEXT, UUID) TO service_role;

COMMIT;
```

**Phase 1 Rollback SQL (`20261231_customers_phase1_crypto_and_privacy_rollback.sql`):**
```sql
BEGIN;

DROP TRIGGER IF EXISTS trg_table_sessions_erase_phone_on_close ON public.table_sessions;
DROP FUNCTION IF EXISTS public.table_sessions_erase_phone_on_close_fn();
DROP FUNCTION IF EXISTS public.erase_customer_everywhere(TEXT, TEXT, TEXT, TEXT, TEXT, UUID);

-- Ephemeral OTP challenges only. NEVER drop customer_opt_out_tombstones,
-- customer_erasure_receipts, or customer_erasure_requests in rollback!
DROP TABLE IF EXISTS public.customer_erasure_challenges;

DROP INDEX IF EXISTS public.idx_table_sessions_phone_hash;
ALTER TABLE public.table_sessions
  DROP COLUMN IF EXISTS erase_phone_on_close,
  DROP COLUMN IF EXISTS customer_phone_hash;

DROP INDEX IF EXISTS public.idx_promo_recipients_hotel_hash_sent;
ALTER TABLE public.whatsapp_promotion_recipients DROP COLUMN IF EXISTS phone_hash;

DROP INDEX IF EXISTS public.idx_unsub_unique_network_hash;
DROP INDEX IF EXISTS public.idx_unsub_unique_hotel_hash;
ALTER TABLE public.whatsapp_unsubscribe_links
  DROP COLUMN IF EXISTS phone_last4,
  DROP COLUMN IF EXISTS phone_hash,
  DROP COLUMN IF EXISTS phone_enc,
  DROP COLUMN IF EXISTS scope;

DROP INDEX IF EXISTS public.idx_customers_unique_active_hotel_hash;
DROP INDEX IF EXISTS public.idx_customers_phone_hash_global;
DROP INDEX IF EXISTS public.idx_customers_hotel_last4;
DROP INDEX IF EXISTS public.idx_customers_hotel_phone_hash;
ALTER TABLE public.customers
  DROP COLUMN IF EXISTS deleted_at,
  DROP COLUMN IF EXISTS source,
  DROP COLUMN IF EXISTS phone_last4,
  DROP COLUMN IF EXISTS phone_hash,
  DROP COLUMN IF EXISTS phone_enc;

COMMIT;
```

*(Future Cleanup Phase — **NOT in Phase 1**: After running `scripts/backfill-customer-phone-crypto.ts`, verifying `0` rows have `phone_hash IS NULL`, and exporting a database backup, a later migration will drop `customers.phone`, `whatsapp_unsubscribe_links.normalized_phone`, `whatsapp_promotion_recipients.normalized_phone`, and `customers_pre_phase4_backup`.)*

---

### 5.2 Phase 2 SQL — Excel/CSV Import & Consent Attestation

```sql
BEGIN;

CREATE TABLE IF NOT EXISTS public.customer_import_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
  uploaded_by UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  file_format TEXT NOT NULL CHECK (file_format IN ('csv', 'xlsx')),
  status TEXT NOT NULL DEFAULT 'processing'
    CHECK (status IN ('processing', 'completed', 'failed')),
  total_rows INTEGER NOT NULL,
  inserted_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  consented_count INTEGER NOT NULL DEFAULT 0,
  skipped_opt_out_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  declaration_accepted BOOLEAN NOT NULL DEFAULT false,
  declaration_version TEXT,
  declaration_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  UNIQUE (hotel_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_customer_import_jobs_hotel
  ON public.customer_import_jobs (hotel_id, created_at DESC);

ALTER TABLE public.customer_import_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_import_jobs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customer_import_jobs TO service_role;

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS import_consent_date DATE,
  ADD COLUMN IF NOT EXISTS import_consent_method TEXT
    CHECK (import_consent_method IN ('paper_form', 'website_form', 'verbal_in_store')),
  ADD COLUMN IF NOT EXISTS import_declaration_accepted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS import_declaration_by UUID,
  ADD COLUMN IF NOT EXISTS import_job_id UUID REFERENCES public.customer_import_jobs(id) ON DELETE SET NULL;

COMMIT;
```

---

### 5.3 Phase 3 SQL — Custom Offer Templates & Meta Approval Tracking

```sql
BEGIN;

CREATE TABLE IF NOT EXISTS public.whatsapp_custom_offer_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
  created_by UUID NOT NULL,
  title TEXT NOT NULL,
  message_text TEXT NOT NULL,
  discount_text TEXT NOT NULL,
  coupon_code TEXT,
  valid_until DATE NOT NULL,
  compiled_body TEXT NOT NULL,
  meta_waba_id TEXT,
  meta_template_name TEXT NOT NULL,
  meta_template_id TEXT,
  meta_category TEXT NOT NULL DEFAULT 'MARKETING',
  meta_language TEXT NOT NULL DEFAULT 'en',
  meta_status TEXT NOT NULL DEFAULT 'DRAFT'
    CHECK (meta_status IN ('DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED', 'ERROR')),
  meta_rejection_reason TEXT,
  submitted_at TIMESTAMPTZ,
  status_checked_at TIMESTAMPTZ,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (hotel_id, meta_template_name)
);

CREATE INDEX IF NOT EXISTS idx_custom_offers_hotel_status
  ON public.whatsapp_custom_offer_templates (hotel_id, meta_status, created_at DESC);

ALTER TABLE public.whatsapp_custom_offer_templates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.whatsapp_custom_offer_templates FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_custom_offer_templates TO service_role;

-- Link promotions to the exact approved custom template wording used (Own-WhatsApp / Mode A only)
ALTER TABLE public.whatsapp_promotions
  ADD COLUMN IF NOT EXISTS custom_template_id UUID REFERENCES public.whatsapp_custom_offer_templates(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS meta_template_name TEXT;

COMMIT;
```

---

### 5.4 Phase 4 SQL — Nearby Network Consent & H3 Coordinates

```sql
BEGIN;

-- 1. Hotel coordinates + computed H3 Res 8 index
ALTER TABLE public.hotels
  ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION
    CHECK (latitude IS NULL OR (latitude >= -90 AND latitude <= 90)),
  ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION
    CHECK (longitude IS NULL OR (longitude >= -180 AND longitude <= 180)),
  ADD COLUMN IF NOT EXISTS h3_cell_res8 VARCHAR(20),
  ADD COLUMN IF NOT EXISTS h3_updated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_hotels_h3_res8
  ON public.hotels (h3_cell_res8)
  WHERE h3_cell_res8 IS NOT NULL;

-- 2. Platform toggle for collecting Nearby consent (campaigns remain OFF until Phase 5 flag)
ALTER TABLE public.platform_settings
  ADD COLUMN IF NOT EXISTS network_consent_collection_enabled BOOLEAN NOT NULL DEFAULT true;

-- 3. Global Nearby Offers Network consent table (NEVER populated from CSV/Excel imports)
CREATE TABLE IF NOT EXISTS public.network_consents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_hash TEXT NOT NULL UNIQUE,
  phone_enc TEXT NOT NULL,
  phone_last4 CHAR(4) NOT NULL,
  origin_hotel_id UUID REFERENCES public.hotels(id) ON DELETE SET NULL,
  origin_h3_res8 VARCHAR(20),
  consent_wording_version TEXT NOT NULL,
  source_order_type TEXT NOT NULL CHECK (source_order_type IN ('dine_in', 'quick_service', 'takeaway')),
  consented_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  opt_out BOOLEAN NOT NULL DEFAULT false,
  opt_out_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_network_consents_h3_active
  ON public.network_consents (origin_h3_res8)
  WHERE opt_out = false AND origin_h3_res8 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_network_consents_origin_hotel
  ON public.network_consents (origin_hotel_id);

ALTER TABLE public.network_consents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.network_consents FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.network_consents TO service_role;

COMMIT;
```

---

### 5.5 Phase 5 SQL — Nearby Offers Campaigns, Credits & 2/Week Global Cap (Switched OFF)

```sql
BEGIN;

-- 1. Platform master switch (OFF by default) + explicit rate
ALTER TABLE public.platform_settings
  ADD COLUMN IF NOT EXISTS network_campaigns_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS network_msg_rate_inr NUMERIC(10,2);

-- 2. Prepaid Network Offer Credits per hotel
ALTER TABLE public.hotels
  ADD COLUMN IF NOT EXISTS network_message_credits INTEGER NOT NULL DEFAULT 0
    CHECK (network_message_credits >= 0);

CREATE TABLE IF NOT EXISTS public.network_credit_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id UUID REFERENCES public.hotels(id) ON DELETE SET NULL,
  hotel_name_snapshot TEXT NOT NULL,
  campaign_id UUID,
  delta_credits INTEGER NOT NULL,
  amount_inr NUMERIC(10,2),
  tx_type TEXT NOT NULL CHECK (tx_type IN ('purchase', 'reserve', 'release', 'admin_adjustment')),
  payment_ref TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.network_credit_transactions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.network_credit_transactions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.network_credit_transactions TO service_role;

-- 3. Network campaigns (zero PII returned to advertiser)
CREATE TABLE IF NOT EXISTS public.network_campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  advertiser_hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE RESTRICT,
  advertiser_name_snapshot TEXT NOT NULL,
  created_by UUID NOT NULL,
  title TEXT NOT NULL,
  offer_summary TEXT NOT NULL,
  discount_text TEXT NOT NULL,
  coupon_code TEXT,
  valid_until DATE NOT NULL,
  center_h3_res8 VARCHAR(20) NOT NULL,
  grid_disk_k INTEGER NOT NULL CHECK (grid_disk_k BETWEEN 0 AND 5),
  target_h3_cells TEXT[] NOT NULL,
  audience_eligible_at_launch INTEGER NOT NULL CHECK (audience_eligible_at_launch >= 100),
  requested_message_count INTEGER NOT NULL CHECK (requested_message_count >= 100),
  credits_reserved INTEGER NOT NULL DEFAULT 0,
  credits_consumed INTEGER NOT NULL DEFAULT 0,
  sent_count INTEGER NOT NULL DEFAULT 0,
  delivered_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'completed', 'cancelled', 'paused')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.network_campaigns ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.network_campaigns FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.network_campaigns TO service_role;

-- 4. Global 2/week cap ledger across ALL advertisers
CREATE TABLE IF NOT EXISTS public.network_delivery_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id UUID NOT NULL REFERENCES public.network_campaigns(id) ON DELETE CASCADE,
  phone_hash TEXT NOT NULL,
  outbox_id UUID REFERENCES public.whatsapp_outbox(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved', 'sent', 'delivered', 'failed', 'skipped')),
  reserved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ,
  UNIQUE (campaign_id, phone_hash)
);

CREATE INDEX IF NOT EXISTS idx_network_ledger_hash_window
  ON public.network_delivery_ledger (phone_hash, reserved_at DESC)
  WHERE status IN ('reserved', 'sent', 'delivered');

ALTER TABLE public.network_delivery_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.network_delivery_ledger FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.network_delivery_ledger TO service_role;

-- 5. Atomic 2/week global cap claim RPC
CREATE OR REPLACE FUNCTION public.claim_network_weekly_slot(
  p_phone_hash TEXT,
  p_campaign_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count INTEGER;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('netcap:' || p_phone_hash));

  SELECT COUNT(*) INTO v_count
  FROM public.network_delivery_ledger
  WHERE phone_hash = p_phone_hash
    AND status IN ('reserved', 'sent', 'delivered')
    AND COALESCE(sent_at, reserved_at) >= NOW() - INTERVAL '7 days';

  IF v_count >= 2 THEN
    RETURN false;
  END IF;

  INSERT INTO public.network_delivery_ledger (campaign_id, phone_hash, status)
  VALUES (p_campaign_id, p_phone_hash, 'reserved')
  ON CONFLICT (campaign_id, phone_hash) DO NOTHING;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_network_weekly_slot(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_network_weekly_slot(TEXT, UUID) TO service_role;

COMMIT;
```

---

## 6. 5-Phase Implementation Roadmap & Test Matrix

Per the build schedule, **each phase stops after implementation, tests, and `npm run build`** for review before moving to the next:

| Phase | Scope | Key Routes / Files | Verification Tests |
|---|---|---|---|
| **Phase 1: Owner Customer List, Encryption & Privacy** | `src/lib/phone-crypto.ts` (`PHONE_ENCRYPTION_SECRET`, `PHONE_HASH_SECRET`, fail closed + checkout protection), dual-write plaintext + crypto (`customers`, `whatsapp_unsubscribe_links`, `whatsapp_promotion_recipients`), Phase 1 backfill script (`--dry-run` first + collision merge; zero columns dropped), `/dashboard/customers` (list, search, visits, spend, consent, delete + permanent tombstone, logged formula-safe CSV/XLSX export), `/privacy` page (+ link beside hotel checkbox; rate-limited WhatsApp OTP & anti-enumeration support ticket until connected), retention `--dry-run` inspection script (`RETENTION_CLEANUP_ENABLED=false`). | `src/lib/phone-crypto.ts`, `scripts/backfill-customer-phone-crypto.ts`, `/api/hotel/customers/**`, `/dashboard/customers`, `/api/public/privacy/**`, `/privacy`, `src/lib/session-service.ts`, `/api/public/whatsapp/unsubscribe` | **Hotel A vs B tenant isolation**; staff role returns `403`; fail closed when secrets missing while checkout still succeeds; CSV formula injection (`=CMD()`); export logged with zero phones; dual-write persists plaintext alongside `phone_enc`; rollback SQL keeps tombstones/receipts/requests; erasure adds permanent non-expiring tombstones covering `customers_pre_phase4_backup` & unbackfilled rows; open order keeps phone until close then auto-clears via trigger; privacy rate limits + OTP lockout + anti-enumeration identical responses; backfill merges duplicate collisions cleanly without unique index violations. |
| **Phase 2: Excel/CSV Import** | `.xlsx` + `.csv` template download, strict `2MB`/`5,000` row parser (`exceljs`), formula-injection stripping, normalization + duplicate/error preview report, consent declaration gate, tombstone/opt-out supremacy. | `/api/hotel/customers/import/template`, `/api/hotel/customers/import/preview`, `/api/hotel/customers/import/commit`, import UI modal in `/dashboard/customers` | Contact-only default (`whatsapp_opt_in = false`); rejected declaration returns `400`; existing `whatsapp_opt_out = true` or tombstone NEVER re-opted-in; invalid `.xlsm` rejected; loyalty spend preserved; imported contacts excluded from network. |
| **Phase 3: Custom Offer Templates (Own-WhatsApp Only)** | Custom offer form (`title`, `message_text`, `discount`, `expiry`), 10/month submission cap, local Meta rule validator, Graph API `v26.0` submit (check-by-name before submit/timeout retry) + Refresh Status & worker `PENDING` sync (no webhook), send gate requiring `APPROVED`, matching WABA, non-expired `valid_until` (IST), and zero fallback to default template. Shared platform number stays on `qrdine_promo_offer_v1`. | `src/lib/custom-offer-templates.ts`, `/api/hotel/whatsapp/custom-offers/**`, `src/lib/whatsapp-promotions.ts`, `src/lib/whatsapp-outbox.ts`, `/dashboard/promotions` | Rejects Mode B (`platform`) hotels; enforces 10/month cap; check-by-name before retry prevents duplicate Meta templates; rejects leading/trailing `{{1}}`, adjacent `{{1}} {{2}}`, skipped `{{1}}->{{3}}`, raw URLs, low static-word ratio; skips missing/unapproved/different-WABA/expired-IST templates (including next-morning deferred jobs) without falling back to `qrdine_promo_offer_v1`; Hotel A cannot send Hotel B's template. |
| **Phase 4: Network Consent & H3 Areas** | Second separate unticked checkout checkbox + `/privacy` link (**hidden until `platform_settings.whatsapp_connected = true`**); Admin hotel `lat/lng` -> `h3-js` `res 8` calculation + `/admin` H3 & hotel counts + audit-logged single-phone lookup (no bulk download). | `src/lib/h3-area.ts`, `DineClient.tsx`, `QuickServiceClient.tsx`, `/api/dine/**`, `/api/quick-service/**`, `/api/admin/hotels/[id]/location`, `/api/admin/customers/lookup`, `/admin` Customer/H3 tab | Second checkbox hidden while platform WhatsApp disconnected and unticked when shown; imported customers absent from `network_consents`; admin single-number lookup fails without `reason` >= 10 chars and writes audit log; zero bulk export endpoints. |
| **Phase 5: Network Campaigns (Switched OFF)** | `network_campaigns_enabled = false` master lock + platform WhatsApp readiness gate; H3 `gridDisk` audience preview (>= `100` minimum); prepaid credits reserve/consume/release; platform-sent campaign template + 1-tap network unsubscribe; atomic global `2/person/week` cap + IST `10:00–20:00` window. | `/api/hotel/network-offers/**`, `src/lib/network-campaigns.ts`, `whatsapp-outbox.ts` (`network` scope), `/dashboard/promotions` Network tab | Blocked while `network_campaigns_enabled = false` or platform WhatsApp disconnected; blocked when eligible count `< 100`; Hotel response contains ZERO names/phones/masked phones; 3rd network offer in 7 days across two different hotels is skipped globally by `claim_network_weekly_slot`. |

---

## 7. Approved Decisions Summary

1. **Custom offer templates:** Available strictly to own-WhatsApp (`custom`) hotels; shared platform number (`platform`) uses only the fixed `qrdine_promo_offer_v1` template.
2. **Delete everywhere:** Verified via WhatsApp OTP when platform WhatsApp is connected; until connected, customers submit a support erasure ticket (`customer_erasure_requests`) for verified Superadmin execution. Accounting/GST/payment/WhatsApp ledger records are always preserved.
3. **Phase 4 network consent checkbox:** Hidden until `platform_settings.whatsapp_connected = true`.
4. **`table_sessions.customer_phone` retention:** No automatic 7-day purge; retention jobs remain off by default with a `--dry-run` preview first.
5. **Phase 1 schema discipline:** No plaintext columns are dropped in Phase 1; dropping legacy `phone` / `normalized_phone` happens in a separate follow-up phase only after backfill verification and backup.
