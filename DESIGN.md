# QR Dine Cloud — Automated WhatsApp System Design

**Status:** Approved with revisions incorporated (ready for Phase 1 SQL review — no application code or SQL applied yet)  
**Target Stack:** Next.js 15 App Router, React 19, TypeScript, Supabase (PostgreSQL + RLS + `pg_cron` + `pg_net`), Nodemailer SMTP, Meta WhatsApp Cloud API (`v26.0`)

---

## 1. Design Principles & Non-Technical UX Rules

1. **Plain words, minimal fields:** Restaurant owners never see terms like "Webhook", "HMAC", "App Secret", "Graph API", or "System User" inside the Settings UI unless inside an optional guided visual helper.
2. **Hard tenant isolation & single mode column (`whatsapp_provider_type`):**
   - `hotels.whatsapp_provider_type` (`'custom' | 'platform'`) is the **single source of truth** for mode selection (no duplicate mode column).
   - **Mode A (`custom` — "My own WhatsApp"):** Sends *only* through that hotel's encrypted Meta credentials. If Mode A fails or isn't connected, it **never** falls back to QR Dine's platform number or another hotel's credentials.
   - **Mode B (`platform` — "QR Dine WhatsApp"):** Shows **"Coming soon"** until Superadmin connects the platform number **and** sets explicit Utility + Promotion prices in `/admin` (no default promo price). Sends *only* through the platform number using prepaid credit reservations (charged on delivery, released on failure).
3. **Database-enforced idempotency:** Outbox jobs, owner notifications, credit reservations/captures/releases, and webhook delivery updates use unique keys and row locking (`FOR UPDATE SKIP LOCKED`) so retries can never send duplicate messages or double-charge credits.
4. **Strict phone normalization & consent:** All phone numbers are normalized into **one canonical E.164 format (`+<country><digits>`, e.g. `+919876543210`)** across all tables so opt-outs cannot be bypassed by spacing or missing country codes. Existing `customers` records are **never** messaged with promotions without fresh per-restaurant opt-in. Unsubscribe links use opaque **random IDs** — phone numbers never appear in URLs or tokens.
5. **Immutable audit & billing records:** `whatsapp_credit_ledger`, `owner_notifications`, and `whatsapp_logs` retain records using `ON DELETE SET NULL` (and `hotel_name_snapshot`) — deleting a hotel never deletes financial ledgers or notification history.
6. **No AI required:** Deterministic templates, queue workers, and rules only.

---

## 2. Two WhatsApp Modes (Per Hotel)

| Aspect | Mode A: **"My own WhatsApp"** (`custom`) | Mode B: **"QR Dine WhatsApp"** (`platform`) |
| :--- | :--- | :--- |
| **Who pays Meta?** | Hotel pays Meta directly from their own Meta Business Account | QR Dine Cloud pays Meta; hotel pays QR Dine via prepaid credits |
| **Setup required by owner** | Paste 3 values + click **Connect WhatsApp** (plus 6-digit PIN **only if** number already has one) | Zero Meta setup; gated as **"Coming soon"** until platform number AND explicit Utility + Promo rates are configured in `/admin` |
| **Webhook / App Secret** | **None.** No hotel `META_APP_SECRET` or per-hotel webhook | **Signed Platform Webhook** (`/api/webhooks/meta/whatsapp`, verified with `META_APP_SECRET`) |
| **Status shown for messages** | `"accepted"` (Meta API accepted; never shown as `"delivered"`) | `"accepted"` → **`"delivered"`** or **`"failed"`** |
| **Credits & Billing** | ₹0 on QR Dine (`billable = false`) | **Reserve** max fee *before* send → **Charge** on `"delivered"` → **Release** on API/webhook failure or expiry |
| **Promotions allowed?** | **Yes** (uses hotel's Marketing template & Meta balance) | **Off by default** (`whatsapp_mode_b_promo_enabled = false`); only if Superadmin enables it for that hotel |
| **Fallback on error** | None | None |

---

## 3. Existing Code & Infrastructure Reused

| Existing Module / Table | How This Design Builds On It |
| :--- | :--- |
| `src/lib/whatsapp-crypto.ts` | AES-256-GCM encryption (`WHATSAPP_KEY_ENCRYPTION_SECRET`) for hotel Mode A tokens, stored two-step PINs, and platform tokens. |
| `src/lib/whatsapp-service.ts` | Extended for per-mode Meta credentials (strict zero-fallback), CTA URL bill buttons, marketing promo buttons, and non-billable test sends. |
| `src/lib/meta-webhook.ts` & `/api/webhooks/meta/whatsapp` | Signed webhook (`X-Hub-Signature-256`) + `whatsapp_webhook_events` updated to trigger `capture` on `"delivered"` and `release` on `"failed"` for Mode B reservations. |
| `src/lib/email.ts` | Reused `nodemailer` SMTP transport (gated on `SMTP_USER` / `SMTP_PASS`) for platform-to-owner emails. |
| `src/lib/session-service.ts` | Updated at checkout to enqueue idempotent `whatsapp_outbox` bill jobs and update normalized `customers.phone` opt-in safely. |
| `customers` table | Normalized to canonical E.164 (`+91...`) + extended with `whatsapp_opt_in`, `whatsapp_opt_out`, and timestamps. |

---

## 4. Screens & User Flows

### 4.1 Hotel Settings → WhatsApp (`/dashboard/settings`)
1. **Mode Switcher (2 clear cards):**
   - **Card A — "My own WhatsApp"**: Plain-language description (*"Use your own WhatsApp Business number. You pay Meta directly — ₹0 QR Dine fees."*).
   - **Card B — "QR Dine WhatsApp"**:
     - Shows **`Coming soon`** badge and disabled state until Platform Meta credentials **and** both Utility & Promo rates (`> 0`) are saved in `/admin`.
     - Once live: displays available prepaid credits (`₹`), reserved in-flight amount (`₹`), and whether Promotions are enabled by Admin.
2. **Mode A Setup Box ("Connect in 1 click"):**
   - **3 Inputs:**
     1. **Access Token** (`password` input; never returned from API; shows `"Saved — leave blank to keep current"`)
     2. **Phone Number ID**
     3. **WhatsApp Business Account ID (WABA ID)**
   - **Existing Two-Step PIN Prompt (conditional, Change #7):**
     - If the number isn't registered yet **and** Meta reports an existing PIN (`133005`), **do not generate a new PIN** or overwrite it. Show a clear inline field:
       **"6-digit Two-Step Verification PIN"** with plain text: *"This WhatsApp number already has a Two-Step Verification PIN in Meta. Enter your existing 6-digit PIN and click Connect again (or turn off/reset the PIN in WhatsApp Manager if forgotten)."*
     - Also allow typing an optional 6-digit PIN up front if the owner already knows their existing PIN.
   - **Picture Guide Accordion ("Where do I find these 3 numbers?"):**
     - Visual step cards showing Meta Portfolio → System User Permanent Token (`whatsapp_business_messaging`, `whatsapp_business_management`), Phone Number ID, and WABA ID.
   - **Primary Button: `Connect WhatsApp`**
     - 4-step live checklist: Verify 3 credentials → Check/Register phone number → Create Bill & Offer templates in Meta → Save encrypted config & show template approval status.
   - **Status Strip + Send Test Message:**
     - Displays connected phone (`+91 ...`, verified name, quality rating), Template badges (`Approved` / `Pending Approval` / `Rejected`) + **Refresh Status** button, **Pause Automated Bills** toggle, and a **Send Test Message** box (explicitly labels Mode A test sends as `"Accepted by Meta"`).

### 4.2 Customer Screens — Opt-In & Webhook-Free Unsubscribe (Phase 4)
1. **Phone Normalization & Dine-In / Quick Service Opt-In:**
   - Every customer phone entered at Dine-In, Quick Service, or Staff checkout goes through one shared helper `normalizePhoneE164()` (always stored as `+<country><digits>`, e.g., `+919876543210`).
   - Below the Phone Number field (when hotel promotions are active and the phone isn't already permanently opted out):
     `[ ] Yes, send me offers & updates on WhatsApp from <Restaurant Name>. (Unsubscribe anytime)`
   - Always unchecked by default. Pre-existing `customers` stay `whatsapp_opt_in = false`.
2. **Public Random-ID Unsubscribe Page (`/unsubscribe/[randomId]`):**
   - Promo messages link to `https://<APP_DOMAIN>/unsubscribe/<random_id>` (a 24-byte `crypto.randomBytes` base64url ID in `whatsapp_unsubscribe_links` — **no phone number or base64 PII in URL**).
   - `GET` displays `"<Restaurant Name> — Stop promotional WhatsApp messages for ••••••1234?"` with a **"Confirm Unsubscribe"** button (`POST /api/public/whatsapp/unsubscribe`) so chat preview bots never trigger false opt-outs.
   - `POST` sets `whatsapp_opt_out = true`, `whatsapp_opt_out_at = NOW()`, `whatsapp_opt_in = false` for `(hotel_id, normalized_phone)`. Opted-out numbers are permanently blocked from future promotions.

### 4.3 Hotel Dashboard → Notifications & Promotions
1. **Owner Notification Inbox (`/dashboard` banner + `/dashboard/notifications`):**
   - Shows all platform events for this hotel (`signup`, `plan_change`, `payment_received`, `due_7d`, `due_3d`, `due_1d`, `overdue`, `announcement`) sorted newest first with read state.
2. **Promotions Page (`/dashboard/promotions` — Phase 4):**
   - Disabled for Mode B unless Superadmin enabled `whatsapp_mode_b_promo_enabled = true` on that hotel.
   - Simple fields: Offer title, Discount / Coupon code, Valid-until date, Audience (`All opted-in` / `Repeat 2+ visits` / `Inactive 30+ days`), Send now or Schedule.
   - Live message preview, transparent eligible audience count (excluding unconsented, opted-out, and `>= 2` weekly capped numbers), **"Send Test to My Number"**, and **"Send / Schedule"**.
   - Quiet hours: **10:00–20:00 IST** (`Asia/Kolkata`). Scheduled or queued promos outside those hours automatically defer to the next **10:00 IST**.

### 4.4 Superadmin WhatsApp Operations (`/admin`)
1. **Platform Mode B Configuration & Explicit Rates (Change #3):**
   - Superadmin enters Platform **Access Token** (encrypted), **Phone Number ID**, **WABA ID**, **Utility Rate (₹)**, and **Promo Rate (₹)** (for reference, Meta ₹0.8631 + 18% GST ≈ ₹1.02; **no default rate** is populated automatically).
   - **"Enable QR Dine WhatsApp (Mode B)"** stays blocked unless Platform Meta config is connected **AND** both `whatsapp_rate > 0` and `whatsapp_promo_rate > 0` are explicitly set by Superadmin.
2. **Hotels WhatsApp Control Table:**
   - Shows per-hotel: Mode (`My own` / `QR Dine`), Connection status, Template status, Accepted / Delivered / Failed counts, Prepaid Credits (`Available` + `Reserved`), Mode B Promos toggle, **Assist Connect** modal (enter/update Mode A 3 values + optional PIN on a hotel's behalf), **Add Credits**, and **Pause / Resume WhatsApp** button.
3. **Owner Alerts & `wa.me` Desk:**
   - Lists `owner_notifications`, showing Dashboard/Email status and, while Platform WhatsApp isn't live, a one-click **`Send on WhatsApp`** (`wa.me` prefilled) + **`Mark Sent`** button. `auto_suspend_enabled` stays `false` until explicitly turned on.

---

## 5. Meta Cloud API Flows & Automated Worker Architecture

**Graph API Version:** `v26.0` (configured via `META_WHATSAPP_API_VERSION`).

### 5.1 One-Click Connect (`POST /api/hotel/whatsapp/connect`)
1. **Verify Ownership (`GET` checks):**
   - Fetch `GET /{phoneNumberId}?fields=id,verified_name,display_phone_number,code_verification_status,quality_rating,name_status,status`
   - Fetch `GET /{wabaId}/phone_numbers?fields=id,display_phone_number,verified_name`
   - Require `phoneNumberId` to belong to `wabaId` and `name_status !== 'DECLINED'`.
2. **Number Registration (existing PIN protected — Change #7):**
   - If `status === "CONNECTED"` (or already registered & verified): **skip `/register` completely**.
   - Otherwise, if registration is needed:
     - Use owner-supplied `twoStepPin` if provided; if none supplied, do a single `/register` check/call with a newly generated 6-digit PIN **only if no PIN exists**.
     - If Meta returns **`133005`** (two-step PIN already exists) or **`133008`** (lockout): **STOP immediately**, save encrypted `accessToken` + IDs with `whatsapp_connection_status = 'needs_pin'`, **do not generate or retry random PINs**, and return `requiresPin: true` asking the owner for their existing 6-digit PIN. Guard `133016` (>10 attempts in 72h).
3. **Auto-Create Approved Templates (`POST /{wabaId}/message_templates`):**
   - Check `GET /{wabaId}/message_templates?fields=name,status,category,language&limit=100` first so existing templates aren't duplicated.
   - **Bill Receipt (`qrdine_bill_receipt_v1`, `UTILITY`, `en`):**
     - `BODY`: `"Thank you for dining at {{1}}! Your bill for order {{2}} is {{3}}."`
     - `BUTTONS`: `[{ type: "URL", text: "View bill", url: "https://<APP_DOMAIN>/bill/{{1}}", example: ["https://<APP_DOMAIN>/bill/00000000-0000-0000-0000-000000000001"] }]`
   - **Promotion Offer (`qrdine_promo_offer_v1`, `MARKETING`, `en`):**
     - `BODY`: `"Hi {{1}}, special offer from {{2}}: {{3}}! Use code {{4}} (valid until {{5}})."`
     - `BUTTONS`: `[{ type: "URL", text: "Unsubscribe", url: "https://<APP_DOMAIN>/unsubscribe/{{1}}", example: ["https://<APP_DOMAIN>/unsubscribe/sample-random-id"] }]`

### 5.2 Database Queue Worker, Every-Minute Schedule & Crash Recovery (Change #1)
Vercel's Hobby/daily cron (`30 4 * * *` in `vercel.json`) handles daily due-date checks, which is **not enough** for second-scale bills, scheduled promotions, or owner notifications.

1. **Every-Minute Trigger (`Supabase pg_cron` + `pg_net` + Vault):**
   - Supabase `pg_cron` runs `* * * * *` using `net.http_post` to `POST https://<APP_DOMAIN>/api/cron/whatsapp-worker` every minute, authenticating with `Authorization: Bearer <CRON_SECRET>` read securely from `vault.decrypted_secrets`.
   - Event producers (checkout bills, owner signup/plan/payment events, immediate promotions) also fire a non-blocking HTTP/server kick to the worker so bills deliver within ~1–2 seconds, while `pg_cron` guarantees 60-second recovery for retries, scheduled promotions, and IST quiet-hour releases.
2. **Processing & Unknown-Outcome Safety (Never Auto-Resend Ambiguous Sends):**
   - `claim_whatsapp_outbox(p_limit)` selects `status = 'pending' AND next_run_at <= NOW()` with `FOR UPDATE SKIP LOCKED`, flipping `status = 'processing'`, `locked_at = NOW()`.
   - Worker checks Mode, pause state, and Mode B **credit reservation** *before* marking dispatch:
     - Right **before** calling `fetch(graph.facebook.com/...)`, sets `dispatch_started_at = NOW()` on the outbox row.
     - If Meta returns `200 OK` + `wamid`: writes `whatsapp_logs` (`provider_message_id = wamid`, linking `outbox_id`), marks outbox `completed`.
     - If Meta returns a **clear pre-send rejection** (network DNS/connect failure before request or HTTP 4xx validation error): marks `failed` or schedules exponential backoff (`next_run_at`), and **releases any Mode B credit reservation**.
   - **Stuck `"processing"` recovery (`recover_stale_whatsapp_outbox()` run each minute before `claim`):**
     - If `status = 'processing' AND locked_at < NOW() - INTERVAL '3 minutes'`:
       - **`dispatch_started_at IS NULL`** (crashed *before* calling Meta API): safely reset `status = 'pending'`, `locked_at = NULL`, `next_run_at = NOW() + INTERVAL '30 seconds'` (up to `max_attempts`).
       - **`dispatch_started_at IS NOT NULL` AND no `provider_message_id` recorded** (timed out/crashed *during* HTTP request — **send result is UNKNOWN**): move to **`status = 'unknown_needs_review'`** (`last_error = 'Send timed out mid-request; not retried automatically to avoid duplicate customer messages'`). **NEVER auto-resend!** Keep Mode B reservation held for review (or allow admin to inspect Meta logs & manually resolve/release).

### 5.3 Mode B Credit Reservation Lifecycle (Change #2)
`hotels` tracks **two** non-negative integer columns:
- `whatsapp_credits_paise` (available spendable balance)
- `whatsapp_reserved_credits_paise` (held for in-flight Mode B messages)

1. **Top-Up:** Admin adds `₹X` → `whatsapp_credits_paise += X*100`, ledger entry `'topup'`.
2. **Reserve (atomic BEFORE Meta API call):**
   - `reserve_whatsapp_credits(hotel_id, fee_paise, outbox_id)`:
   - Checks `whatsapp_credits_paise >= fee_paise`; decrements `whatsapp_credits_paise -= fee_paise` and increments `whatsapp_reserved_credits_paise += fee_paise`. Idempotent on `outbox_id`. If insufficient funds → skips send cleanly (`status = 'skipped'`).
3. **Charge on Delivery (when signed webhook gets `delivered`):**
   - `capture_whatsapp_credit_reservation(hotel_id, outbox_id, log_id)`:
   - Decrements `whatsapp_reserved_credits_paise -= fee_paise` and writes immutable `'capture'` row keyed by unique `whatsapp_log_id`. (Duplicate webhooks are no-ops.)
4. **Release on Failure / Timeout Expiry:**
   - When Meta API rejects on send, OR webhook gets `failed`, OR an unconfirmed `'accepted'` Mode B message exceeds Meta's delivery window (e.g., 72h expiry sweep):
   - `release_whatsapp_credit_reservation(hotel_id, outbox_id, reason)`:
   - Decrements `whatsapp_reserved_credits_paise -= fee_paise` and credits back `whatsapp_credits_paise += fee_paise`, writing unique `'release'` ledger row.

---

## 6. Master Target Migration Blueprint (Incremental Across Phases)

*(Phase 1 SQL is isolated in Section 8 below for immediate approval. Phases 2–5 add only their respective tables/RPCs incrementally.)*

- **Phase 1 (`hotels`, `whatsapp_logs`):** Mode A columns on `hotels` (reusing `whatsapp_provider_type`, **zero** duplicate `whatsapp_mode`, unique index on `whatsapp_phone_number_id WHERE NOT NULL`, connection status `'disconnected' | 'connected' | 'needs_pin' | 'error'`), `whatsapp_paused`, `message_category` + `hotel_name_snapshot` backfill on `whatsapp_logs`, nullable `whatsapp_logs.hotel_id` with `ON DELETE SET NULL`.
- **Phase 2 (`whatsapp_outbox`):** Queue table with `dispatch_started_at`, `'unknown_needs_review'` state, `claim_whatsapp_outbox()`, `recover_stale_whatsapp_outbox()`, and Supabase `pg_cron` + `pg_net` every-minute schedule setup.
- **Phase 3 (`owner_notifications`):** Table with `hotel_id UUID NULL REFERENCES public.hotels(id) ON DELETE SET NULL`, `hotel_name_snapshot`, unique `idempotency_key`, email & `wa.me` tracking.
- **Phase 4 (`customers`, `whatsapp_promotions`, `whatsapp_promotion_recipients`, `whatsapp_unsubscribe_links`):** Canonical E.164 normalization migration on `customers`, random-ID `whatsapp_unsubscribe_links` (zero PII in URL), campaign & weekly cap tracking.
- **Phase 5 (`platform_settings`, `hotels`, `whatsapp_credit_ledger`):** Mode B explicit pricing (`NULL` defaults), `whatsapp_reserved_credits_paise`, `whatsapp_credit_ledger` (`hotel_id ON DELETE SET NULL`, `hotel_name_snapshot`), and `reserve / capture / release` atomic RPCs.

---

## 7. Failure Cases & Edge-Case Handling

| Failure Case | Expected System Behavior |
| :--- | :--- |
| **Owner enters wrong Phone ID, mismatched WABA ID, or expired token** | Connect aborts before saving `"connected"` and shows plain English fix guidance (without deleting previously working credentials). |
| **Phone number already has a 2FA PIN (`133005`) or lockout (`133008` / `133016`)** | Connect never generates/guesses a second random PIN; sets status `'needs_pin'` (saving encrypted token + IDs cleanly) and prompts owner for their existing 6-digit PIN. Rate limit `133016` shows clear cooldown warning. |
| **Worker crashes mid-HTTP send (`status = 'processing'`, `dispatch_started_at IS NOT NULL`)** | Recovery job moves it to `'unknown_needs_review'` — **never auto-resends**, preventing duplicate customer WhatsApp messages. |
| **50 queued Mode B messages fire simultaneously with balance for only 2** | Atomic `reserve_whatsapp_credits` grants reservations to 2 and fails the remaining 48 cleanly before calling Meta — balance never goes negative. |
| **Mode B message fails delivery via webhook** | Reservation is automatically released back to `whatsapp_credits_paise` via `release_whatsapp_credit_reservation` (never lost, never double-released). |
| **Admin turns on Mode B without setting Promo / Utility rates** | Server rejects enabling Mode B until both rates (`> 0`) are explicitly saved in `/admin`. |
| **Customer clicks Unsubscribe link or preview bot crawls link** | Random URL token (`whatsapp_unsubscribe_links`) hides phone number; `GET` renders confirm button and `POST` sets permanent `whatsapp_opt_out = true` for that normalized E.164 phone + hotel. |
| **Hotel deleted after billing or owner notifications** | `whatsapp_credit_ledger`, `owner_notifications`, and `whatsapp_logs` retain `hotel_name_snapshot` with `hotel_id = NULL` (`ON DELETE SET NULL`). |
| **Hotel A tries to inspect/connect/send/pause Hotel B's data** | Blocked (`401`/`403`/`404`) via `requireHotelOwner()` + strict `eq("hotel_id", hotelId)` scoping on every query. |

---

## 8. Phase 1 Migration SQL (Review & Approve Before Implementation)

Phase 1 implements: **Mode choice (`whatsapp_provider_type`), One-Click Connect (3 fields + existing PIN handling), automatic template creation/status sync, test message, Settings visual picture guide, Superadmin assist & hotel pause toggle.**

```sql
-- Migration: 20261231_whatsapp_phase1_connect.sql
BEGIN;

-- 1. Single authoritative mode column + Mode A Connect fields + template cache + pause switch on hotels
ALTER TABLE public.hotels
  ADD COLUMN IF NOT EXISTS whatsapp_provider_type TEXT NOT NULL DEFAULT 'platform',
  ADD COLUMN IF NOT EXISTS whatsapp_waba_id TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_phone_number_id TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_access_token_enc TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_registration_pin_enc TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_connection_status TEXT NOT NULL DEFAULT 'disconnected',
  ADD COLUMN IF NOT EXISTS whatsapp_connection_error TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_display_phone TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_verified_name TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_quality_rating TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_templates_status JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS whatsapp_paused BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS whatsapp_last_registered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS whatsapp_connected_at TIMESTAMPTZ;

-- Ensure valid check constraints on whatsapp_provider_type and whatsapp_connection_status
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.hotels'::regclass
      AND conname = 'hotels_whatsapp_provider_type_check'
  ) THEN
    ALTER TABLE public.hotels
      ADD CONSTRAINT hotels_whatsapp_provider_type_check
      CHECK (whatsapp_provider_type IN ('platform', 'custom'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.hotels'::regclass
      AND conname = 'hotels_whatsapp_connection_status_check'
  ) THEN
    ALTER TABLE public.hotels
      ADD CONSTRAINT hotels_whatsapp_connection_status_check
      CHECK (whatsapp_connection_status IN ('disconnected', 'connected', 'needs_pin', 'error'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_hotels_whatsapp_phone_number_id_unique
  ON public.hotels (whatsapp_phone_number_id)
  WHERE whatsapp_phone_number_id IS NOT NULL;

-- 2. Platform Mode B availability flag + explicit pricing requirement (no auto-default promo rate)
ALTER TABLE public.platform_settings
  ADD COLUMN IF NOT EXISTS whatsapp_connected BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS whatsapp_promo_rate NUMERIC(10,2);

-- 3. Preserve whatsapp_logs on hotel deletion (nullable hotel_id + ON DELETE SET NULL + snapshot)
ALTER TABLE public.whatsapp_logs
  ADD COLUMN IF NOT EXISTS hotel_name_snapshot TEXT,
  ADD COLUMN IF NOT EXISTS message_category TEXT NOT NULL DEFAULT 'bill';

ALTER TABLE public.whatsapp_logs
  ALTER COLUMN hotel_id DROP NOT NULL;

UPDATE public.whatsapp_logs wl
SET hotel_name_snapshot = h.name
FROM public.hotels h
WHERE wl.hotel_id = h.id
  AND wl.hotel_name_snapshot IS NULL;

DO $$
DECLARE
  con RECORD;
BEGIN
  -- Change hotel_id FK from ON DELETE CASCADE to ON DELETE SET NULL so financial/test logs survive hotel deletion
  FOR con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'whatsapp_logs'
      AND c.contype = 'f'
      AND c.confrelid = 'public.hotels'::regclass
  LOOP
    EXECUTE format('ALTER TABLE public.whatsapp_logs DROP CONSTRAINT IF EXISTS %I;', con.conname);
  END LOOP;

  -- Update status CHECK to also permit 'skipped' if needed cleanly
  FOR con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'whatsapp_logs'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.whatsapp_logs DROP CONSTRAINT IF EXISTS %I;', con.conname);
  END LOOP;
END $$;

ALTER TABLE public.whatsapp_logs
  ADD CONSTRAINT whatsapp_logs_hotel_id_fkey
  FOREIGN KEY (hotel_id) REFERENCES public.hotels(id) ON DELETE SET NULL;

ALTER TABLE public.whatsapp_logs
  ADD CONSTRAINT whatsapp_logs_status_check
  CHECK (status IN ('accepted', 'sent', 'delivered', 'failed', 'skipped'));

ALTER TABLE public.whatsapp_logs
  DROP CONSTRAINT IF EXISTS whatsapp_logs_message_category_check;

ALTER TABLE public.whatsapp_logs
  ADD CONSTRAINT whatsapp_logs_message_category_check
  CHECK (message_category IN ('bill', 'promotion', 'owner_event', 'test'));

COMMIT;
```

### Phase 1 Rollback SQL (`20261231_whatsapp_phase1_connect.rollback.sql`)
Normalized `'skipped'` log rows back to `'failed'`, restores previous `whatsapp_logs_status_check`, preserves `whatsapp_logs` deletion protection (nullable `hotel_id`, `ON DELETE SET NULL`, `hotel_name_snapshot`), drops `idx_hotels_whatsapp_phone_number_id_unique`, and drops the Phase 1 columns cleanly. See [20261231_whatsapp_phase1_connect.rollback.sql](file:///c:/QR-DINE-CLOUD/supabase/migrations/20261231_whatsapp_phase1_connect.rollback.sql).
