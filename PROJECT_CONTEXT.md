# QR Dine Cloud — Project Context

> Generated from direct codebase inspection (`C:\QR-DINE-CLOUD`). No existing code or config files were modified. Secret values are omitted; only env var / file names are referenced.

---

## Verified Tech Stack

- **Framework:** Next.js `^15.3.3` (App Router), React `^19.0.0`, TypeScript `^5.7.2`, Tailwind CSS `^3.4.17` (`package.json`)
- **PWA / Offline Storage:** `@ducanh2912/next-pwa` `^10.2.9`, `swr` `^2.4.2`, `idb-keyval` `^6.3.0`
- **Backend / Database:** Supabase (`@supabase/supabase-js` `^2.49.8`, `@supabase/ssr` `^0.6.1`, PostgreSQL, Auth, RLS, Realtime) + `pg` `^8.23.1` for migration scripts (`prisma/schema.prisma` is an unused SQLite legacy schema)
- **Hosting / Cron:** Vercel (`vercel.json` schedules `/api/cron/billing-reminders` at `30 4 * * *` UTC)
- **Payments:** Razorpay (`razorpay` `^2.9.6`) and PhonePe (direct REST + HMAC/SHA-256 `X-VERIFY` signing)
- **Notifications & Email:** `web-push` `^3.6.7` (VAPID), `firebase-admin` `^14.1.0` (FCM for Android), `nodemailer` `^8.0.11`, WhatsApp via Interakt / Twilio (`src/lib/whatsapp-service.ts`)
- **Desktop POS:** `desktop-app/` — Electron `^34.0.0`, `serialport` `^13.0.0`, `electron-builder`
- **Android Staff App:** `android-app/` — Capacitor `^8.4.1` (`@capacitor/push-notifications`, `@capacitor/camera`, `@capacitor-mlkit/barcode-scanning`, `@capacitor-community/bluetooth-le`, `@ascentio-it/capacitor-bluetooth-serial`)
- **Plans & Billing:** `basic`, `pro`, `elite` (normalized in `supabase/migrations/20260612_plan_system.sql`) with GST CGST/SGST split (`tax_rate / 2` each)

---

## 1. Folder Map

| Path | Purpose |
|---|---|
| `src/middleware.ts` | Global Next.js middleware (excludes `/api/`, `/_next/`, static assets, `sw.js`, `manifest*.json`). Calls `updateSession()` and attaches security headers (`X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, `Content-Security-Policy`). |
| `src/app/` | App Router pages, layouts, and API route handlers (`90` `src/app/api/**/route.ts` files + `src/app/takeaway/[hotelId]/route.ts` + `src/app/auth/callback/route.ts`). |
| `src/app/admin/` | Superadmin console UI (`/admin`). |
| `src/app/dashboard/` | Hotel Owner POS & management UI (`/dashboard`, `/menu`, `/inventory`, `/tables`, `/orders`, `/register`, `/history`, `/analytics`, `/staff`, `/staff/[id]`, `/coupons`, `/feedback`, `/settings`). |
| `src/app/franchise/` | Multi-branch Franchise HQ analytics (`/franchise`) & master menu sync (`/franchise/menu`) using Server Actions. |
| `src/app/kitchen/` | Kitchen Display System (`/kitchen` redirector and `/kitchen/[hotelId]` PIN-gated live KDS). |
| `src/app/staff/` | Waiter/Staff portal (`/staff` and `/staff/login`) for web and Capacitor Android. |
| `src/app/dine/` | Customer QR menus: `/dine/[hotelId]/[tableNumber]` (Dine-in & virtual-table Takeaway), `/dine/[hotelId]` (Quick-Service Pay-First), `/dine/[hotelId]/tv` (Token display board). |
| `src/app/takeaway/[hotelId]/` | Public `GET` redirector that assigns/reuses a signed virtual table (`>= 900000`) and redirects to `/dine/[hotelId]/[virtualTableNumber]?sign=...`. |
| `src/app/bill/[sessionId]/` | Printable GST tax invoice + static UPI QR view (`?view=1` requires owner/superadmin auth). |
| `src/app/login/`, `forgot-password/`, `update-password/`, `auth/callback/` | Owner/Superadmin login, Google OAuth callback, and password recovery flows. |
| `src/components/` | UI components grouped by domain (`admin/`, `bill/`, `dashboard/`, `franchise/`, `providers/`, `staff/`, `ui/`). |
| `src/hooks/` | `use-realtime-refresh.ts` (Supabase Realtime `postgres_changes`) and `use-offline-mode.ts` (online/offline status stub). |
| `src/lib/` | Server & client services: `auth.ts`, `profile.ts`, `crypto.ts`, `rate-limit.ts`, `audit.ts`, `session-service.ts`, `inventory-service.ts`, `ai-engine.ts`, `bill-generator.ts`, `esc-pos-encoder.ts`, `printer-service.ts`, `offline-sync.ts`, `push.ts`, `firebase.ts`, `whatsapp-service.ts`, `email.ts`, `types.ts`, `utils.ts`, `theme.ts`, `qs-themes.ts`, `image.ts`, `contexts/plan-context.tsx`, and `supabase/{admin,client,middleware,server}.ts`. |
| `supabase/` | `schema.sql`, `rls.sql`, and `migrations/` (20 timestamped SQL migration files). |
| `desktop-app/` | Electron v2.0.0 desktop wrapper loading `https://qr-dine-cloud.vercel.app` with `persist:qrdine` disk cache and IPC handlers for silent HTML & raw COM-port ESC/POS printing. |
| `android-app/` | Capacitor v8 Android project (`com.qrdinecloud.android`) wrapping `https://qr-dine-cloud.vercel.app` with native FCM push, MLKit QR scanner, and BLE/Classic Bluetooth ESC/POS printing. |
| `patches/` | `patch-package` patch (`@ascentio-it+capacitor-bluetooth-serial+8.0.1.patch`) fixing binary ESC/POS Base64 decoding on Android. |
| `public/` | PWA manifests (`manifest.json`, `manifest-dashboard.json`, `manifest-staff.json`), icons, and Workbox-generated `sw.js` / `workbox-0e0b0eb2.js`. |
| `scripts/` | CLI scripts via `tsx`: `apply-schema.ts`, `seed-supabase.ts`, `apply-migration.ts`, `add_coupon_cols.ts`, `test_qr.ts`. |
| `prisma/` | Legacy unused SQLite `schema.prisma`. |
| `scratch/`, `.agents/`, `.qodo/`, `graphify-out/` | Local tooling/scratch directories (`graphify-out/` is gitignored). |
| Root `*.sql`, `*.js`, `*.ts`, `*.tsx` | Ad-hoc SQL (`loyalty_migration.sql`, `platform_migration.sql`), debug/patch scripts (`check_*.js`, `fix_*.js`, `scratch*.js`, `test*.js`), `firebase-adminsdk.json`, `backup.tsx`, `clean_page.tsx`. |

---

## 2. Roles & Exact Authentication

### `superadmin`
- **Where defined:** `profiles.role = 'superadmin'` (seeded via `scripts/seed-supabase.ts` with `SUPER_ADMIN_EMAIL = "sarthakmulik16@gmail.com"` in `src/lib/auth.ts`).
- **How authenticated:**
  1. Logs in via `/login` (`POST /api/auth/login` -> `supabase.auth.signInWithPassword`, rate-limited 5 attempts / 15 min per IP and email in `rate_limits`) or Google OAuth (`/auth/callback`).
  2. `src/middleware.ts` (`updateSession`) verifies the Supabase Auth session via `supabase.auth.getUser()`, resolves `profiles` via `findProfileForUser(user.id, user.email)`, redirects `/dashboard` -> `/admin` and blocks non-superadmins from `/admin`.
  3. APIs call `requireSuperAdmin()` (`src/lib/auth.ts`), which reads `supabase.auth.getSession()` and requires `profile.role === "superadmin"`.
  4. **Impersonation:** `POST /api/admin/impersonate` sets `httpOnly` cookie `impersonate_hotel_id`. When set, `getAuthUser()` returns `role: "hotel_owner"`, `hotelId: impersonateHotelId`, `isImpersonating: true` (so `requireSuperAdmin()` will reject while impersonating until `POST /api/admin/impersonate/stop` clears the cookie).

### `hotel_owner`
- **Where defined:** `profiles.role = 'hotel_owner'`, linked to a primary `hotels` row via `profiles.hotel_id` (and multi-branch access via `organization_members`).
- **How authenticated:**
  1. Logs in via `/login` (`POST /api/auth/login`) or Google OAuth (`/auth/callback`).
  2. `updateSession()` in `src/middleware.ts` redirects unauthenticated requests on protected paths (`/dashboard`, `/franchise`, `/admin`, `/`) to `/login`.
  3. Server Components & APIs call `getAuthUser()` / `requireHotelAccess(hotelId?)`.
  4. **Franchise branch switching:** If cookie `active_hotel_id` is set and differs from `profile.hotel_id`, `getAuthUser()` verifies via `organization_members` that the requested hotel belongs to an organization the user is a member of, then overrides `hotelId` and `hotelPlan`.

### `staff`
- **Where defined:** `staff` table (`role IN ('admin', 'kds', 'waiter')`) and `profiles` table (`role = 'staff'`, `hotel_id`).
- **How authenticated (dual mechanism):**
  1. On `/staff/login`, the client runs **both** `supabase.auth.signInWithPassword({ email, password })` (to authorize Supabase Realtime subscriptions) **and** `POST /api/auth/staff-login`.
  2. `POST /api/auth/staff-login` rate-limits (`rate_limits`), checks the hotel is not on `basic` plan (`403`), and verifies `password` against `staff.password_hash` (`bcryptjs` or legacy unsalted SHA-256 auto-upgraded to bcrypt cost 12).
  3. It creates an HMAC-SHA256 token `${staff.id}|${timestamp}|${hmac}` using `process.env.SUPABASE_SERVICE_ROLE_KEY || "fallback_salt"`, sets an `httpOnly` cookie `staff_session` (30 days), and returns `token` in JSON (stored in `localStorage` as `staff_token`).
  4. In `getAuthUser()`: if no Supabase `session.user` email exists, it checks cookie `staff_session` (`parsed.signedToken`) OR header `x-staff-id` (intended for Android Capacitor WebView), verifies the HMAC signature via `verifyStaffToken()` (no timestamp expiry check), and queries `staff` + `hotels(plan)`.
  5. **Important bug:** `src/app/staff/login/page.tsx` saves `localStorage.setItem("staff_token", data.token)`, whereas `src/app/staff/page.tsx` reads `localStorage.getItem("waiter_token")` for the `x-staff-id` header. On web, the `staff_session` cookie still authenticates requests; on Capacitor Android (if cookies are dropped), `x-staff-id` is missing.
  6. `requireHotelAccess()` accepts **both** `hotel_owner` and `staff` indiscriminately—only `/api/hotel/staff/[id]/clock-out` explicitly rejects `staff`.

### `kitchen` (KDS Display)
- **Where defined:** `hotels.kitchen_pin` (4-digit plaintext string). `/kitchen` is protected/redirected via `getAuthUser()` -> `/kitchen/${user.hotelId}`; `/kitchen/[hotelId]` is in `PUBLIC_PATHS` in `src/lib/supabase/middleware.ts`.
- **How authenticated:**
  1. Client posts `{ pin }` to `POST /api/kitchen/[hotelId]/auth`.
  2. Server checks `hotel.kitchen_pin === pin` and returns a deterministic static token `SHA256("${hotel.kitchen_pin}-${hotelId}-${SUPABASE_SERVICE_ROLE_KEY || 'fallback_salt'}")`.
  3. Client saves token in `sessionStorage` (`kitchen_token_${hotelId}`) and sends it in the `x-kitchen-token` header on all `/api/kitchen/[hotelId]/orders*` calls.

### `customer` (Dine-in, Takeaway, Quick-Service)
- **Where defined:** Anonymous / unauthenticated (`table_sessions.customer_name`, `customer_phone`, loyalty `customers` table). `/dine`, `/takeaway`, and `/bill` are in `PUBLIC_PATHS`.
- **How authorized:**
  - **Dine-in (`/dine/[hotelId]/[tableNumber]`):** If `hotels.secure_qr` is `true`, API routes (`GET /api/dine/[hotelId]/[tableNumber]`, `POST .../order`, `POST .../apply-coupon`, `POST /api/dine/[hotelId]/call-waiter`) validate query/body `sign` against `getTableSignature(hotelId, tableNumber)` (`HMAC-SHA256(QR_SECRET || hotelId || fallback, "${hotelId}:${tableNumber}").slice(0, 16)`). Payment & feedback routes currently skip `verifyTableSignature`.
  - **Takeaway (`/takeaway/[hotelId]`):** Sets `httpOnly` cookie `takeaway_table_${hotelId}` (6h) holding a random virtual table number `>= 900000` and redirects to `/dine/[hotelId]/[virtualTableNumber]?sign=...`.
  - **Quick Service (`/dine/[hotelId]`):** If `hotels.secure_qr` is `true`, `GET /api/quick-service/[hotelId]` requires `?t=${hotels.quick_service_token}` (note: order/payment routes under `/api/quick-service/[hotelId]/order*` currently omit the `t` check).

---

## 3. Complete API Route Inventory

> **Client usage note:** Virtually every API route uses `createAdminClient()` (service-role, bypassing RLS). Only `/api/auth/login`, `/api/admin/platform-settings` (`POST` password check), and `/auth/callback` use the SSR anon client (`createClient()`).

### A. `/api/admin/*` (15 routes)

| Route | Method(s) | Who May Call | Checks Actually Performed | Returns / Side Effects |
|---|---|---|---|---|
| `/api/admin/audit-logs` | `GET` | `superadmin` | `requireSuperAdmin()` (catches errors as `500`) | Latest 100 `platform_audit_logs` joined with `hotels(name)` |
| `/api/admin/broadcast-whatsapp` | `POST` | `superadmin` | `requireSuperAdmin()`, `!message` -> `400` | Queries active `hotels` (bug: selects `ownerPhone` instead of `owner_phone`), calls `sendWhatsappMessage`, returns `{ success, sentCount, failCount }` |
| `/api/admin/broadcasts` | `GET`, `POST` | `superadmin` | `requireSuperAdmin()`, `POST` checks `!message` -> `400` | `GET`: all `system_broadcasts`; `POST`: creates broadcast row |
| `/api/admin/broadcasts/[id]` | `PATCH`, `DELETE` | `superadmin` | `requireSuperAdmin()` (catches as `500`) | `PATCH`: passes raw `body` to `system_broadcasts.update`; `DELETE`: deletes row; returns `{ success: true }` |
| `/api/admin/hotels` | `GET`, `POST` | `superadmin` | `requireSuperAdmin()`; `POST` checks required hotel/owner/plan/serviceType fields | `GET`: `mapHotel[]`; `POST`: creates optional `organizations`, `hotels`, Auth user, `profiles`, `organization_members`, emails creds, `logAudit`, returns `{ hotel, credentials }` |
| `/api/admin/hotels/[id]` | `PATCH`, `DELETE` | `superadmin` | `requireSuperAdmin()`; `PATCH` requires `body.status` (no enum validation) | `PATCH`: updates `hotels.status`, `logAudit`, returns `mapHotel`; `DELETE`: deletes Auth users & `hotels` row, `logAudit` |
| `/api/admin/hotels/[id]/payments` | `GET`, `POST` | `superadmin` | `requireSuperAdmin()` (no body validation on `POST`) | `GET`: `hotel_payments[]`; `POST`: inserts payment, extends `hotels.next_due_date` +30d, updates `last_payment_date` |
| `/api/admin/hotels/[id]/plan` | `PATCH` | `superadmin` | `requireSuperAdmin()`, `plan` in `["basic","pro","elite"]` | Updates `hotels.plan`, returns `mapHotel` |
| `/api/admin/impersonate` | `POST` | `superadmin` (even while impersonating) | `getAuthUser()`, checks `role === "superadmin" \|\| isImpersonating`, `hotelId` required (no DB check) | Sets `impersonate_hotel_id` `httpOnly` cookie (24h), returns `{ success: true }` |
| `/api/admin/impersonate/stop` | `POST` | **Unauthenticated** (anyone) | None | Deletes `impersonate_hotel_id` cookie, returns `{ success: true }` |
| `/api/admin/organizations` | `GET` | `superadmin` | `requireSuperAdmin()` | `organizations` (`id, name`) |
| `/api/admin/platform-settings` | `GET`, `POST` | `superadmin` | `GET`: `requireSuperAdmin()`; `POST`: `requireSuperAdmin()` + verifies `body.password` via `signInWithPassword` | `GET`: cached `platform_settings` row; `POST`: updates `whatsapp_api_key`, `whatsapp_rate`, invalidates cache |
| `/api/admin/stats` | `GET` | `superadmin` | `requireSuperAdmin()` | Aggregated counts, MRR, GMV, and `atRiskHotelsList` across `hotels` & `table_sessions` |
| `/api/admin/temp-migrate` | `GET` | **Unauthenticated (CRITICAL BUG)** | None | Calls `rpc("execute_sql")` to `ALTER TABLE platform_settings`, then returns `platform_settings` row (`{ error, cols }`) including `whatsapp_api_key`! |
| `/api/admin/whatsapp-usage` | `GET` | `superadmin` | `requireSuperAdmin()` | Per-hotel `{ platform, custom }` count of sent `whatsapp_logs` since `last_payment_date` (60d window) |

### B. `/api/auth/*`, `/api/cron/*`, and Non-API Route Handlers (6 routes)

| Route | Method(s) | Who May Call | Checks Actually Performed | Returns / Side Effects |
|---|---|---|---|---|
| `/api/auth/login` | `POST` | Public | Validates `email` & `password` (6–72 chars), rate-limits IP + email (`5/15m`), `signInWithPassword`, `findProfileForUser` | Sets Supabase auth cookies, returns `{ redirectTo }` (`/admin`, `/staff`, or `/dashboard`) |
| `/api/auth/staff-login` | `POST` | Public | Validates `email` & `password` (4–72 chars), rate-limits IP + email, checks `staff`, blocks `basic` plan (`403`), verifies bcrypt / upgrades legacy SHA-256 | Sets `staff_session` cookie (30d), returns `{ success, name, role, hotelId, token }` |
| `/api/auth/staff-logout` | `POST` | Public | None | Clears `staff_session` cookie, returns `{ success: true }` |
| `/api/cron/billing-reminders` | `GET` | Vercel Cron (or **anyone if `CRON_SECRET` unset**) | Checks `Bearer ${CRON_SECRET}` **only if `CRON_SECRET` is truthy** | Computes WA usage + due dates (bug: selects camelCase `ownerPhone`, `billingAmount`, `nextDueDate`), auto-suspends `<= -2` days overdue, sends WhatsApp |
| `/takeaway/[hotelId]` | `GET` | Public customer | Reads `takeaway_table_${hotelId}` cookie; checks latest `table_sessions` isn't `closed`/`cancelled` | Sets cookie & `307` redirects to `/dine/${hotelId}/${virtualTableNumber}?sign=...` |
| `/auth/callback` | `GET` | Public (OAuth) | Exchanges `code` via Supabase Auth, resolves `findProfileForUser`, sanitizes `redirect` | Redirects to `/admin`, `/dashboard`, or `/login?error=...` |

### C. `/api/kitchen/[hotelId]/*` (5 routes)

| Route | Method(s) | Who May Call | Checks Actually Performed | Returns / Side Effects |
|---|---|---|---|---|
| `/api/kitchen/[hotelId]` | `GET` | Public | `hotelId` present | `{ name, hasPin, plan }` |
| `/api/kitchen/[hotelId]/auth` | `POST` | Public (PIN) | 4-char `pin` matches `hotels.kitchen_pin` (plaintext; **no rate limit, no plan check**) | `{ success: true, token }` (static SHA-256 token) |
| `/api/kitchen/[hotelId]/orders` | `GET` | Kitchen (`x-kitchen-token`) | Verifies `x-kitchen-token` matches SHA-256 of `kitchen_pin-hotelId-salt` | Active `open`/`payment_pending` sessions + recently cancelled (15m) with items |
| `/api/kitchen/[hotelId]/order-items/[itemId]/status` | `PATCH` | Kitchen (`x-kitchen-token`) | Verifies `x-kitchen-token`, `status` in `["preparing","ready","served"]`, item's session belongs to `hotelId` | Updates `session_items.status`; if all items ready/served on standalone `open` (`table_number IS NULL`), marks session `ready_for_pickup`; on `ready` with `table_number`, fires `sendStaffPushSequential`; revalidates caches |
| `/api/kitchen/[hotelId]/orders/[sessionId]/confirm-payment` | `POST` | Kitchen (`x-kitchen-token`) | Verifies `x-kitchen-token`, session belongs to `hotelId`, `status === "payment_pending"` | Updates `table_sessions.status = "open"` (does not call `assignOrderNumber`); revalidates caches |

### D. `/api/staff/*` (7 routes)

| Route | Method(s) | Who May Call | Checks Actually Performed | Returns / Side Effects |
|---|---|---|---|---|
| `/api/staff/attendance` | `GET`, `POST` | `staff` only | `requireHotelAccess()`, `user.role === "staff"`, hotel not `paused`/`suspended`; `POST` validates `clock_in` `qr_token === hotel.attendance_qr_token` or open shift for `clock_out` | `GET`: `{ activeShift, isOnShift }`; `POST`: creates/closes `staff_attendance` row |
| `/api/staff/overview` | `GET` | `hotel_owner` or `staff` | `requireHotelAccess()`, hotel not `paused`/`suspended`, plan not `basic` (`unstable_cache` 3600s tagged `staff-overview-${hotelId}`) | `{ hotelName, plan, tables, waiterRequests }` with `checkoutTimerState` (`safe`/`attention`/`danger`) |
| `/api/staff/menu` | `GET` | `hotel_owner` or `staff` | `requireHotelAccess()` | `{ categories, items }` (`is_available = true`) |
| `/api/staff/order` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, non-empty `items`, session belongs to `hotelId` & `status !== "closed"`, authoritative `menu_items` prices | Inserts `session_items`, resets `payment_pending` -> `open`, calls `recalculateSessionTotals`, revalidates tags |
| `/api/staff/items/[itemId]/serve` | `PATCH` | `hotel_owner` or `staff` | `requireHotelAccess()`, item's session belongs to `hotelId` | Updates `session_items.status = "served"` (`served_by = user.id` for staff), revalidates tags |
| `/api/staff/requests/[id]` | `PATCH` | `hotel_owner` or `staff` | `requireHotelAccess()`, `waiter_requests.hotel_id === hotelId`, `status` in `["pending","completed"]` | Updates `waiter_requests` (`resolved_by` when completed by staff), revalidates tags |
| `/api/staff/push-subscribe` | `POST`, `DELETE` | `hotel_owner` or `staff` | `requireHotelAccess()`; `POST` requires `fcmToken` or `{ endpoint, keys }`; `DELETE` requires `endpoint` (no `hotel_id` filter on delete!) | Upserts/deletes `push_subscriptions` |

### E. `/api/dine/*` (8 routes — Public Customer Dine-In & Virtual Takeaway)

| Route | Method(s) | Who May Call | Checks Actually Performed | Returns / Side Effects |
|---|---|---|---|---|
| `/api/dine/[hotelId]/[tableNumber]` | `GET` | Public | `secure_qr` -> `verifyTableSignature` | `{ hotel, session, categories }` (auto-creates `restaurant_tables` row if `< 900000` & `!sessionOnly`); returns `403` if paused/invalid QR |
| `/api/dine/[hotelId]/[tableNumber]/order` | `POST` | Public | `secure_qr` -> `verifyTableSignature`, `tableNumber >= 1`, 1–50 items, qty 1–99, 5s SHA-256 dedup, refill `parent_item_id` check, `is_available` | Opens/reuses session (`getOrCreateOpenSession` + loyalty discount), adds/merges `session_items`, recalculates totals, pushes staff on drinks, revalidates tags |
| `/api/dine/[hotelId]/[tableNumber]/apply-coupon` | `POST` | Public | `secure_qr` -> `verifyTableSignature`, `status !== "closed"`, non-`basic` plan (when applying), `is_active`, `subtotal >= min_bill` | Applies/clears coupon & recalculates totals; returns mapped `TableSession` |
| `/api/dine/[hotelId]/[tableNumber]/initiate-payment` | `POST` | Public (**no `verifyTableSignature`**) | `sessionId` matches `hotelId`, status in `["checkout_initiated","bill_printed"]` | Creates Razorpay order or PhonePe `UPI_QR` (`payment_reference = T${Date.now()}`) |
| `/api/dine/[hotelId]/[tableNumber]/verify-payment` | `POST` | Public (**no `verifyTableSignature`**) | Razorpay HMAC (`key_secret`) or PhonePe `/pg/v1/status`; **missing `.eq("hotel_id", hotelId)` & order-to-session/amount match** | Calls `markAsPaid()` -> closes session, deducts inventory, loyalty, WhatsApp bill, cash log |
| `/api/dine/[hotelId]/call-waiter` | `POST` | Public | `secure_qr` -> `verifyTableSignature`, `tableNumber >= 1`, 30s cooldown, non-`basic` plan | Inserts `waiter_requests`, calls `sendStaffPushSequential`, sets 3m/5m escalation `setTimeout`s |
| `/api/dine/[hotelId]/feedback` | `POST` | Public | `sessionId` in `hotelId`, `rating` 1..5, non-`basic` plan | Inserts `feedback` row |
| `/api/dine/[hotelId]/validate-coupon` | `POST` | Public | Non-`basic` plan, active coupon, `subtotal >= min_bill` | `{ valid: true, discountPercent, minBill }` |

### F. `/api/quick-service/*` (8 routes — Public Customer Pay-First & TV)

| Route | Method(s) | Who May Call | Checks Actually Performed | Returns / Side Effects |
|---|---|---|---|---|
| `/api/quick-service/[hotelId]` | `GET` | Public | `service_type === "quick_service"`, active status, `secure_qr` -> `?t=quick_service_token` | `{ hotel, categories }` |
| `/api/quick-service/[hotelId]/tv` | `GET` | Public (**no `t` token check**) | None | `{ sessions }` (`table_id IS NULL`, `status IN ('open','ready_for_pickup')`) |
| `/api/quick-service/[hotelId]/order` | `POST` | Public (**no `t` token or `service_type` check**) | IP rate limit (10/min), `paymentMethod` enum, qty 1–20, `is_available` prices | Creates `draft` -> inserts items -> `recalculateSessionTotals` -> `confirmQuickServiceOrder` (`payment_pending`) |
| `/api/quick-service/[hotelId]/order/[sessionId]` | `GET` | Public | `id` & `hotel_id` match | Full `table_sessions` row |
| `/api/quick-service/[hotelId]/order/[sessionId]/status` | `GET` | Public | `id` & `hotel_id` match | `{ id, status, payment_reference, order_number }` |
| `/api/quick-service/[hotelId]/order/[sessionId]/initiate-payment` | `POST` | Public | `id` & `hotel_id` match, `status === "payment_pending"` | Creates Razorpay order or PhonePe `UPI_QR` |
| `/api/quick-service/[hotelId]/order/[sessionId]/verify-payment` | `POST` | Public | Razorpay HMAC or PhonePe `/pg/v1/status`; **missing `hotel_id`, `status === "payment_pending"`, and Razorpay amount/order check** | Calls `assignOrderNumber(sessionId)`, sets `status = "open"`, returns `{ success: true, order_number }` |
| `/api/quick-service/[hotelId]/order/[sessionId]/mark-paid` | `POST` | Public | `id`, `hotel_id`, `status === "payment_pending"` | No-op returning `{ success: true, message: "Awaiting admin verification" }` |

### G. `/api/hotel/*` (40 routes — Owner & Staff Dashboard/POS)

| Route | Method(s) | Who May Call | Checks Actually Performed | Returns / Side Effects |
|---|---|---|---|---|
| `/api/hotel/analytics` | `GET` | `hotel_owner` or `staff` | `requireHotelAccess()`, `plan === "elite"` | Revenue, AOV, top items, IST daily/hourly/heatmap, table performance, `generateAdvancedInsights()` |
| `/api/hotel/broadcasts` | `GET` | **Unauthenticated** | None | Latest active `system_broadcasts` row or `null` |
| `/api/hotel/bulk-sync` | `POST` | `hotel_owner` or `staff` | Forwards `req.headers` to sub-handlers (`requireHotelAccess()` inside each) | Replays `sessions`, `items`, `checkout`, `pay`, `print`, `apply-coupon`; returns `{ processedIds, remappedIds, errors }` |
| `/api/hotel/coupons` | `GET`, `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, plan not `basic` | Lists/creates `coupons` |
| `/api/hotel/coupons/[id]` | `PATCH`, `DELETE` | `hotel_owner` or `staff` | `requireHotelAccess()`, scoped by `hotel_id` (**missing plan check**) | Updates/deletes coupon |
| `/api/hotel/feedback` | `GET` | `hotel_owner` or `staff` | `requireHotelAccess()`, plan not `basic` | `feedback[]` joined with `table_sessions(table_number)` |
| `/api/hotel/history` | `GET` | `hotel_owner` or `staff` | `requireHotelAccess()` | Closed sessions + items up to `?limit=` (default 50) + `totalRevenue` |
| `/api/hotel/history/export` | `GET` | `hotel_owner` or `staff` | `requireHotelAccess()`, plan (`basic` blocked, `pro` 30d, `elite` all / 5000 rows) | `text/csv` download |
| `/api/hotel/menu/categories` | `GET`, `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, duplicate name check on `POST` | `GET`: categories + items; `POST`: created category |
| `/api/hotel/menu/categories/[id]` | `PATCH`, `DELETE` | `hotel_owner` or `staff` | `requireHotelAccess()`, verifies ownership before write | Updates/deletes category |
| `/api/hotel/menu/items` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, item cap (`basic` 20, `pro` 50, `elite` inf); no `categoryId` ownership check | Creates `menu_items` + `logAudit` |
| `/api/hotel/menu/items/[id]` | `PATCH`, `DELETE` | `hotel_owner` or `staff` | `requireHotelAccess()`, scoped by `hotel_id` | Updates/deletes `menu_items` + `logAudit` |
| `/api/hotel/menu/upsells` | `GET` | **Unauthenticated** | `?hotelId=` required | `{ upsellsMap, trendingItems }` from last 30d closed sessions |
| `/api/hotel/overview-stats` | `GET` | `hotel_owner` or `staff` | `requireHotelAccess()` | `{ activeSessions, todayRevenue, todayOrders, avgRating, hourlyDistribution }` |
| `/api/hotel/payment-settings` | `GET`, `PATCH` | `hotel_owner` or `staff` **(HIGH RISK)** | `requireHotelAccess()` only | `GET`: raw `payment_settings` (incl. secrets!); `PATCH`: merges `active_pg`, `razorpay`, `phonepe` |
| `/api/hotel/profile` | `GET`, `PATCH` | `hotel_owner` or `staff` **(HIGH RISK)** | `requireHotelAccess()`; `PATCH` blocks `suspended`, validates `taxRate` (0–50), `kitchenPin` (4 digits), `layout` by plan | `GET`: `mapHotel` + `whatsappCustomApiKey`; `PATCH`: updates `hotels`, `profiles`, Auth email/password, pauses/auto-clocks-out staff |
| `/api/hotel/quick-service/regenerate-qr` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()` | Rotates `quick_service_token`, returns `{ qrCodeUrl, dineUrl, token }` |
| `/api/hotel/sessions` | `GET`, `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`; `POST` requires `tableNumber >= 1` | `GET`: runs `autoCleanupSessions` & returns active sessions; `POST`: `getOrCreateOpenSession` |
| `/api/hotel/sessions/standalone` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, Zod schema (`takeaway`/`delivery`/`zomato`/`swiggy`/`direct`) | Idempotent `createStandaloneSession` (`order_number` via RPC) |
| `/api/hotel/sessions/stuck` | `GET` | `hotel_owner` or `staff` | `requireHotelAccess()` | Open/checkout sessions older than 12h with `ageHours` |
| `/api/hotel/sessions/[id]` | `GET` | `hotel_owner` or `staff` | `requireHotelAccess()`, scoped by `hotel_id` | Mapped `TableSession` |
| `/api/hotel/sessions/[id]/apply-coupon` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, `status !== "closed"` (**missing plan check**) | Applies/clears coupon & recalculates totals |
| `/api/hotel/sessions/[id]/bill-data` | `GET` | `hotel_owner` or `staff` | `requireHotelAccess()`, `status !== "closed"` | Grouped items + CGST/SGST + printer config |
| `/api/hotel/sessions/[id]/cancel` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, blocks `closed`/`cancelled` & paid orders | Sets `cancelled`, clears table `current_session_id`, revalidates tags |
| `/api/hotel/sessions/[id]/checkout` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()` | `initiateCheckout()` (`open` -> `checkout_initiated`), revalidates tags |
| `/api/hotel/sessions/[id]/confirm-payment` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, `status === "payment_pending"` | Calls `assignOrderNumber`, sets `status = "open"` |
| `/api/hotel/sessions/[id]/force-close` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, blocks `closed`/`payment_pending`, requires `paymentMethod` for unpaid standalone `total > 0` | Calls `markAsPaid` (if paying) or closes & clears table; inserts `session_audit` |
| `/api/hotel/sessions/[id]/items` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, session in `hotelId` (**accepts raw `body.price`/`quantity` without menu lookup!**) | `addItemToSession()` + totals recalc |
| `/api/hotel/sessions/[id]/items/[itemId]` | `DELETE` | `hotel_owner` or `staff` | `requireHotelAccess()`, `status !== "closed"` | `removeItemFromSession()` + totals recalc |
| `/api/hotel/sessions/[id]/pay` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, `paymentMethod` in `Cash|UPI|Card` | `markAsPaid()` -> closes, deducts inventory, loyalty, WhatsApp, cash log, revalidates tags |
| `/api/hotel/sessions/[id]/print` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()` | `printBill()` (`checkout_initiated` -> `bill_printed`) |
| `/api/hotel/sessions/[id]/ready` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, `table_id IS NULL`, `status === "open"` | Sets `status = "ready_for_pickup"` |
| `/api/hotel/staff` | `GET`, `POST` | `hotel_owner` or `staff` **(HIGH RISK)** | `requireHotelAccess()`, non-`basic` plan, `pro` cap of 5 | `GET`: staff + metrics; `POST`: creates Auth user, `profiles`, `staff` (`bcrypt`), `logAudit` |
| `/api/hotel/staff/[id]` | `PATCH`, `DELETE` | `hotel_owner` or `staff` **(CRITICAL IDOR)** | `requireHotelAccess()`; **updates/deletes Auth & `profiles` by `id` WITHOUT verifying `staff.hotel_id === hotelId` first!** | `PATCH`: updates Auth/profile/staff + `logAudit`; `DELETE`: deletes staff/profile/Auth + `logAudit` |
| `/api/hotel/staff/[id]/clock-out` | `POST` | `hotel_owner` ONLY | `requireHotelAccess()`, `user.role === "hotel_owner"`, staff belongs to `hotelId` | Closes open `staff_attendance` (`clock_out = now`) |
| `/api/hotel/staff/[id]/history` | `GET` | `hotel_owner` or `staff` | `requireHotelAccess()`, `hotelPlan === "basic"` (case-sensitive!) | Staff details, monthly `staff_attendance`, `waiter_requests` & `session_items` metrics |
| `/api/hotel/tables` | `GET`, `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, `POST` enforces cap (`basic` 5, `pro` 20) | `GET`: tables + active sessions (+ `?includeStandalone=true`); `POST`: creates table + signed QR |
| `/api/hotel/tables/[tableId]` | `PATCH`, `DELETE` | `hotel_owner` or `staff` | `requireHotelAccess()`, verifies ownership, unique `tableNumber > 0` | Updates table & QR / deletes table |
| `/api/hotel/tables/[tableId]/regenerate-qr` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, verifies ownership | Regenerates signed `dineUrl` & `qr_code_url` |
| `/api/hotel/verify-password` | `POST` | `hotel_owner` or `staff` | `requireHotelAccess()`, verifies `password` via `signInWithPassword` (no rate limit) | `{ success: true }` |

### H. `/api/webhooks/*` (3 routes)

| Route | Method(s) | Who May Call | Checks Actually Performed | Returns / Side Effects |
|---|---|---|---|---|
| `/api/webhooks/razorpay` | `POST` | Razorpay S2S | `x-razorpay-signature` HMAC-SHA256 (`RAZORPAY_WEBHOOK_SECRET \|\| key_secret`) + `instance.orders.fetch(orderId)` (`order.status === "paid"`); **missing `session.hotel_id === hotelId` & amount match** | Dine-in (`checkout_initiated`/`bill_printed`): `markAsPaid`; QS: `assignOrderNumber` + sets `status = "open"` |
| `/api/webhooks/phonepe/callback` | `POST` | PhonePe S2S | `x-verify` == `SHA256(base64 + salt_key) + "###" + salt_index` + `PAYMENT_SUCCESS`; **missing `session.hotel_id === hotelId`, amount & txId checks** | Dine-in: `markAsPaid`; QS: `assignOrderNumber` + sets `status = "open"` |
| `/api/webhooks/phonepe/redirect` | `POST` | PhonePe Browser POST | Reads `sessionId`/`hotelId` query params; **uses `req.headers.get("host")` for internal `fetch` POST** to `/verify-payment` | `303` redirect to `/dine/${hotelId}[/${tableNumber}]?payment=success\|failed&session=...` |

### I. Next.js Server Actions (Bypassing `/api/*`)
- `src/app/dashboard/inventory/actions.ts`: `addRawMaterial`, `restockMaterial`, `updateRecipe` — call `requireHotelAccess()` and `createAdminClient()` (`updateRecipe` deletes/inserts `recipes` by `menuItemId` without verifying `menuItemId` belongs to `hotelId`).
- `src/app/dashboard/register/actions.ts`: `openShift`, `closeShift`, `logPettyCash` — call `getAuthUser()` and `createAdminClient()` (`closeShift` & `logPettyCash` do not verify `registerId` belongs to `user.hotelId`).
- `src/app/franchise/menu/actions.ts`: `syncFranchiseMenu(sourceHotelId)` — checks `user.role === "hotel_owner"` & `organization_members`, clones categories/items from master branch to sibling branches via `createAdminClient()`.

---

## 4. Database Tables, Relations, RLS & Service-Role Usage

> **Service-Role RLS Bypass:** `createAdminClient()` (`src/lib/supabase/admin.ts` using `SUPABASE_SERVICE_ROLE_KEY`) **bypasses all RLS policies** and is used across all API routes, Server Actions, SSR loaders, `session-service.ts`, `inventory-service.ts`, `push.ts`, `rate-limit.ts`, and `audit.ts`. Because the app relies on `createAdminClient()`, tenant isolation depends completely on `.eq("hotel_id", hotelId)` filters in application code.

### Tables Defined in `supabase/schema.sql`, `supabase/migrations/*`, and Root `*.sql`

| Table | Key Columns & Relations | RLS Enabled & Policies |
|---|---|---|
| `hotels` | PK `id`; `login_email` unique; `plan` (`basic\|pro\|elite`); `status` (`active\|paused\|suspended`); `service_type` (`dine_in\|quick_service`); `daily_order_sequence`, `last_sequence_reset`; `tax_rate`, `gst_number`, `kitchen_pin`, `upi_id`, `secure_qr`, `quick_service_token`, `attendance_qr_token`, `customizations` (JSONB), `whatsapp_bill_enabled`, `is_repeating_customer_discount_enabled`, `welcome_animation_*`. *(See unmigrated columns below.)* | Yes (`schema.sql`, `20260613_hotels_rls.sql`). `SELECT` & `UPDATE` for `authenticated` where `id = (SELECT hotel_id FROM profiles WHERE id = auth.uid())`. |
| `profiles` | PK `id` -> `auth.users(id)` (cascade); `email` unique; `role` (`superadmin\|hotel_owner\|staff`); `hotel_id` -> `hotels(id)` (cascade). | Yes (`schema.sql`, `rls.sql`). `"Users read own profile"` (`SELECT TO authenticated USING (auth.uid() = id)`). |
| `restaurant_tables` | PK `id`; `hotel_id` -> `hotels(id)`; `table_number` (`UNIQUE(hotel_id, table_number)`); `current_session_id` -> `table_sessions(id)` (`ON DELETE SET NULL`). | Yes (`schema.sql`). **No policies defined** -> anon/authenticated direct access blocked; service-role only. |
| `table_sessions` | PK `id`; `hotel_id` -> `hotels(id)`; `table_id` (nullable) -> `restaurant_tables(id)`; `table_number` (nullable, `>= 900000` for QR takeaway); `order_number`; `status` (`draft\|payment_pending\|open\|checkout_initiated\|bill_printed\|closed\|ready_for_pickup\|cancelled`); `order_type` (`dine_in\|takeaway\|delivery\|zomato\|swiggy\|direct`); `subtotal`, `discount_amount`, `discount_percent`, `tax_amount`, `total`, `coupon_code`, `payment_method` (`Cash\|UPI\|Card`), `checkout_initiated_at`, `customer_*`, `delivery_partner_*`, `external_order_id`. Indexes: `idx_one_open_session` `(hotel_id, table_number) WHERE status='open'`; `idx_table_sessions_external_order_unique` `(hotel_id, order_type, external_order_id)`. | Yes (`schema.sql`). **No policies defined** -> service-role only (Note: client-side `useRealtimeRefresh` subscribes to `table_sessions`; if RLS has no SELECT policy for `authenticated`, Realtime postgres_changes will not emit events to browser clients unless Realtime or policies were added in Supabase Dashboard). |
| `session_items` | PK `id`; `session_id` -> `table_sessions(id)` (cascade); `menu_item_id`; `name`, `price`, `quantity`, `added_at`; `status` (`preparing\|ready\|served`). *(Also `served_by` used in code.)* | Yes (`schema.sql`). **No policies defined** -> service-role only. |
| `menu_categories` | PK `id`; `hotel_id` -> `hotels(id)` (cascade); `name`, `sort_order`. | Yes (`20260612_plan_system.sql`). `SELECT TO public (true)`; `ALL TO authenticated` for `hotel_owner` of same `hotel_id`. |
| `menu_items` | PK `id`; `hotel_id` -> `hotels(id)`; `category_id` -> `menu_categories(id)`; `parent_item_id` -> `menu_items(id)` (refills); dietary/attribute flags (`spicy_level`, `prep_time`, `is_vegetarian`, `contains_nuts`, `is_gluten_free`, `is_recommended`). | Yes (`20260612_plan_system.sql`). `SELECT TO public (true)`; `ALL TO authenticated` for `hotel_owner` of same `hotel_id`. |
| `staff` | PK `id`; `hotel_id` -> `hotels(id)`; `role` (`admin\|kds\|waiter`); `email` (`UNIQUE(hotel_id, email)`); `password_hash`. *(Code also reads/writes `salary_type`, `salary_amount`, and inserts `id = authUser.id`.)* | Yes (`20260612_plan_system.sql`). `ALL` for `hotel_owner` of `hotel_id`; `SELECT` for `staff` of `hotel_id`. |
| `coupons` | PK `id`; `hotel_id` -> `hotels(id)`; `code` (`UNIQUE(hotel_id, code)`); `discount_percent` (0..100); `min_bill`; `is_active`. | Yes (`20260612_plan_system.sql`). `SELECT TO public (is_active = true)`; `ALL` for `hotel_owner` of `hotel_id`. |
| `feedback` | PK `id`; `hotel_id` -> `hotels(id)`; `session_id` -> `table_sessions(id)`; `rating` (1..5), `comment`. | Yes (`20260612_plan_system.sql`). `INSERT TO public (true)`; `SELECT` for `hotel_owner` of `hotel_id`. |
| `waiter_requests` | PK `id`; `hotel_id` -> `hotels(id)`; `table_number`; `status` (`pending\|completed`); `reason` (`assistance\|cash_collection`); `session_id` -> `table_sessions(id)`. *(Code also uses `assigned_staff_id`, `resolved_by`, `updated_at`.)* | Yes (`20260612_plan_system.sql`). `INSERT TO public (true)`; `ALL TO authenticated` for `hotel_owner` or `staff` of `hotel_id`. |
| `push_subscriptions` | PK `id`; `hotel_id` -> `hotels(id)`; `endpoint` unique; `p256dh` (`"fcm"` for Android), `auth`. *(Code also uses `staff_id`.)* | Yes (`20260618_push_subscriptions.sql`). **No policies defined** -> service-role only. |
| `rate_limits` | PK `key` (text); `attempts`, `lock_until`. | Yes (`20260708_rate_limits.sql`). `"Service role only"` (`auth.role() = 'service_role'`). |
| `session_audit` | PK `id`; `session_id` -> `table_sessions(id)`; `hotel_id` -> `hotels(id)`; `action`, `reason`, `performed_at`. | **RLS not enabled in migration.** |
| `system_broadcasts` | PK `id`; `message`, `type` (`info\|warning\|success\|error`), `is_active`. | **RLS not enabled in `schema.sql`.** |
| `hotel_payments` | PK `id`; `hotel_id` -> `hotels(id)`; `amount`, `payment_date`, `method`, `notes`. | **RLS not enabled in `schema.sql`.** |
| `platform_audit_logs` | PK `id`; `hotel_id` -> `hotels(id)`; `user_id`, `action`, `entity_type`, `entity_id`, `details` (JSONB). | **RLS not enabled in `schema.sql`.** |
| `customers` | (`loyalty_migration.sql`) PK `id`; `hotel_id` -> `hotels(id)`; `phone` (`UNIQUE(hotel_id, phone)`); `cycle_visits`, `monthly_visits`, `current_month`, `total_visits`, `total_spent`. | Yes. `SELECT` for `auth.role() = 'authenticated'` (note: not tenant-scoped!). |
| `platform_settings` | (`platform_migration.sql`) Singleton PK `id` (`00000000-...-0001`); `whatsapp_api_key` (+ `whatsapp_rate` added in `temp-migrate`). | Yes. `ALL` for `superadmin` in `profiles`. |
| `raw_materials` | (`20260930_enterprise_upgrade.sql`) PK `id`; `hotel_id` -> `hotels(id)`; `name`, `unit`, `current_stock`, `min_stock_alert`. | Yes. `SELECT` for hotel staff; `ALL` for `hotel_owner\|manager\|cashier`. |
| `recipes` | PK `id`; `menu_item_id` -> `menu_items(id)`; `raw_material_id` -> `raw_materials(id)`; `quantity_used` (`UNIQUE(menu_item_id, raw_material_id)`). | Yes. `SELECT` for hotel staff via `menu_items`; `ALL` for `hotel_owner\|manager`. |
| `inventory_logs` | PK `id`; `raw_material_id` -> `raw_materials(id)`; `hotel_id` -> `hotels(id)`; `type` (`restock\|deduction\|adjustment\|waste`), `amount`, `notes`. | Yes. `SELECT` for hotel staff; `ALL` for `hotel_owner\|manager\|cashier`. |
| `cash_registers` | PK `id`; `hotel_id` -> `hotels(id)`; `opened_by` -> `auth.users(id)`; `opening_balance`, `closing_balance`, `expected_closing_balance`, `status` (`open\|closed`). | Yes. `SELECT` for hotel staff; `ALL` for `hotel_owner\|manager\|cashier`. |
| `cash_register_logs` | PK `id`; `register_id` -> `cash_registers(id)`; `type` (`cash_in\|cash_out\|sale\|refund`), `amount`, `reason`. | Yes. `SELECT` for hotel staff via `cash_registers`; `ALL` for `hotel_owner\|manager\|cashier`. |

### Views, Triggers & Functions in `supabase/migrations/`
- View `hotel_daily_revenue` (`20260612_production_hardening.sql`): IST-grouped daily closed session totals.
- `recalculate_all_session_totals(p_hotel_id)` (`20260612_production_hardening.sql`).
- `generate_daily_order_number(p_hotel_id)` (`20260623_quick_service_mode.sql`): `SECURITY DEFINER` row-locked daily counter reset/increment.
- Trigger `trigger_resolve_waiter_requests` -> `resolve_waiter_requests_on_session_close()` (`20260714_auto_resolve_waiter_calls.sql`): auto-completes pending `waiter_requests` when a session becomes `closed` or `cancelled`.

### Tables, Columns & RPCs Used in Code Outside `supabase/migrations/`
- **Tables:** `organizations` (`id, name`), `organization_members` (`organization_id, user_id, role`), `staff_attendance` (`id, hotel_id, staff_id, clock_in, clock_out`), `whatsapp_logs` (`hotel_id, session_id, provider_type, customer_phone, status, created_at`).
- **Columns:** `hotels.payment_settings`, `hotels.whatsapp_provider_type`, `hotels.whatsapp_custom_api_key`; `table_sessions.assigned_staff_id`, `customer_name`, `customer_phone`, `payment_reference`, `updated_at`; `session_items.served_by`; `waiter_requests.assigned_staff_id`, `resolved_by`, `updated_at`; `staff.salary_type`, `staff.salary_amount`; `push_subscriptions.staff_id`; `platform_settings.whatsapp_rate`.
- **RPCs:** `atomic_decrement_inventory(p_material_id, p_amount)` (`src/lib/inventory-service.ts`), `execute_sql(query)` (`src/app/api/admin/temp-migrate/route.ts`).

---

## 5. Order & Session Lifecycle

### A. Dine-In (`table_id` set, `table_number < 900000`, `order_type = 'dine_in'`)
1. **Create/Open (`open`):** Customer scans QR (`POST /api/dine/[hotelId]/[tableNumber]/order`) or staff/owner opens table (`POST /api/hotel/sessions`). `getOrCreateOpenSession` creates `table_sessions` (`status = 'open'`) and sets `restaurant_tables.current_session_id`. Note: `idx_one_open_session` allows only 1 `'open'` row per `(hotel_id, table_number)`.
2. **Item Kitchen States (`session_items.status`):** `'preparing'` -> `'ready'` (KDS `PATCH .../status`, triggers waiter push) -> `'served'` (Waiter `PATCH /api/staff/items/[itemId]/serve` or KDS).
3. **Checkout (`open` -> `checkout_initiated`):** Staff/owner calls `POST /api/hotel/sessions/[id]/checkout` -> `initiateCheckout()`. Customer ordering is now blocked (`423` / checkout view).
4. **Bill Printed (`checkout_initiated` -> `bill_printed`, optional):** Owner/POS calls `POST /api/hotel/sessions/[id]/print` -> `printBill()`. (In `dashboard/page.tsx`, entering `checkout_initiated` auto-triggers `silentBillPrint()`.)
5. **Payment & Close (`open` / `checkout_initiated` / `bill_printed` -> `closed`):**
   - Cash/UPI/Card by staff/owner: `POST /api/hotel/sessions/[id]/pay` -> `markAsPaid()`.
   - Online by customer: `POST /api/dine/.../verify-payment` or Razorpay/PhonePe S2S webhook -> `markAsPaid()`.
   - Manual rescue: `POST /api/hotel/sessions/[id]/force-close`.
   - `markAsPaid()` sets `status = 'closed'`, `closed_at`, `end_time`, `payment_method`, clears `restaurant_tables.current_session_id = null`, deducts inventory (`deductInventoryForSession`), updates loyalty (`processLoyaltyOnCheckout`), fires async WhatsApp bill (`sendWhatsappBill`), logs Cash sale into open `cash_registers`, and DB trigger closes pending `waiter_requests`.
6. **Cancellation (`open` / `checkout_initiated` / `bill_printed` -> `cancelled`):** `POST /api/hotel/sessions/[id]/cancel` (only if unpaid) sets `status = 'cancelled'` and clears `restaurant_tables.current_session_id`.

### B. Quick Service — Pay-First (`table_id = NULL`, `table_number = NULL`, `order_type = 'direct' | 'takeaway'`)
1. **Draft (`draft`):** `getOrCreateQuickServiceSession` creates `draft` (or `POST /api/quick-service/[hotelId]/order` creates `draft`, adds items, calculates totals, and immediately transitions it).
2. **Awaiting Payment (`draft` -> `payment_pending`):** `confirmQuickServiceOrder()` sets `status = 'payment_pending'` and resets `start_time = now` (no `order_number` yet to avoid gaps).
   - **Auto-cleanup:** `autoCleanupSessions` cancels `draft` after **2 hours** and `payment_pending` after **10 minutes**.
3. **Paid & Sent to Kitchen (`payment_pending` -> `open`):**
   - Online (Razorpay/PhonePe verify endpoint or webhook) or Cash/UPI manual confirmation (`POST /api/hotel/sessions/[id]/confirm-payment` or `/api/kitchen/[hotelId]/orders/[sessionId]/confirm-payment`) calls `assignOrderNumber(sessionId)` (except kitchen confirm-payment!) and moves `status` to `'open'`.
4. **Ready for Pickup (`open` -> `ready_for_pickup`):**
   - Either KDS marks the last item `'ready'`/`'served'` (auto-transitions `table_number === null && status === 'open'` to `'ready_for_pickup'`), or POS calls `POST /api/hotel/sessions/[id]/ready`. Displayed on `/dine/[hotelId]/tv`.
5. **Collected / Closed (`ready_for_pickup` -> `closed`):**
   - POS clicks Collected (`POST /api/hotel/sessions/[id]/force-close`), OR `autoCleanupSessions` auto-closes `order_type = 'direct'` + `table_number IS NULL` after **5 minutes** in `ready_for_pickup`.
   - **Note:** Auto-closed or webhook-paid Quick Service orders do **not** run `markAsPaid()`, so inventory deduction, loyalty updates, WhatsApp bills, and cash register sale logs are skipped unless closed via `force-close` with a new `paymentMethod`.

### C. Takeaway & Aggregator Orders (Two Distinct Flows)
1. **Customer QR Takeaway (`table_id = NULL`, `table_number >= 900000`, `order_type = 'takeaway'`):**
   - `/takeaway/[hotelId]` assigns a virtual `tableNumber >= 900000` and routes to `/dine/[hotelId]/[tableNumber]`.
   - `getOrCreateOpenSession` creates `status = 'open'` immediately with `order_number` assigned via `generate_daily_order_number`.
   - Follows Dine-In checkout/payment (`open` -> `checkout_initiated` -> `bill_printed` -> `closed`), OR `autoCleanupSessions` cancels empty `subtotal = 0` virtual takeaways after **2 hours** and auto-closes **paid** `ready_for_pickup` virtual takeaways after **6 hours**.
2. **POS Standalone Takeaway / Delivery / Zomato / Swiggy (`table_id = NULL`, `table_number = NULL`):**
   - Created by staff/owner via `POST /api/hotel/sessions/standalone` (`createStandaloneSession`), creating `status = 'open'` with `order_number` and `external_order_id` idempotency.
   - Moves `open` -> `ready_for_pickup` (`POST .../ready` or KDS all-items-ready) -> `closed` (`POST .../force-close`, requiring `paymentMethod` if `total > 0` and unpaid; never auto-closed by `autoCleanupSessions`).

---

## 6. Payment Flows & Webhooks

Hotel gateway credentials live in `hotels.payment_settings` (`active_pg`: `'none' | 'razorpay' | 'phonepe'`).

### 1. Razorpay Flow
- **Dine-In (Pay After Meal):**
  1. Waiter/owner moves session to `checkout_initiated` / `bill_printed`.
  2. Customer calls `POST /api/dine/[hotelId]/[tableNumber]/initiate-payment` `{ sessionId }`. Server creates Razorpay order (`amount: Math.round(total * 100)`, `receipt: sessionId.slice(0,36)`, `notes: { hotelId, sessionId }`) and returns `{ gateway: "razorpay", order_id, amount, key_id, hotel_name, currency }`.
  3. Customer completes Razorpay Checkout modal -> client calls `POST /api/dine/[hotelId]/[tableNumber]/verify-payment` with `{ gateway: "razorpay", sessionId, razorpay_payment_id, razorpay_order_id, razorpay_signature }`. Server verifies `HMAC-SHA256(order_id + "|" + payment_id, key_secret)` and calls `markAsPaid()`, closing the session.
- **Quick-Service (Pay-First):**
  1. Order created as `payment_pending` via `POST /api/quick-service/[hotelId]/order`.
  2. Client calls `POST /api/quick-service/[hotelId]/order/[sessionId]/initiate-payment` -> creates Razorpay order.
  3. Client calls `POST .../verify-payment` -> verifies HMAC, calls `assignOrderNumber(sessionId)`, sets `status = "open"`, `payment_reference = razorpay_payment_id`.
- **Razorpay S2S Webhook (`POST /api/webhooks/razorpay`):**
  - Verifies `x-razorpay-signature` against `HMAC-SHA256(rawBody, process.env.RAZORPAY_WEBHOOK_SECRET || hotel.payment_settings.razorpay.key_secret)`.
  - Processes only `order.paid` and `payment.captured`, reads `entity.notes.{hotelId, sessionId}`, double-checks `instance.orders.fetch(orderId).status === "paid"`.
  - If `checkout_initiated`/`bill_printed` -> calls `markAsPaid()`. Otherwise (QS) -> calls `assignOrderNumber` and atomically updates `status = "open"` (`.neq("status", "open")`).

### 2. PhonePe Flow
- **Initiation (both Dine-In & Quick-Service):**
  - Server generates `transactionId = "T" + Date.now()`, saves it to `table_sessions.payment_reference`, builds payload (`paymentInstrument: { type: "UPI_QR" }`, `redirectMode: "POST"`, `redirectUrl` & `callbackUrl` using `req.headers.get("host")`), signs `Base64(payload) + "/pg/v1/pay" + salt_key` (`X-VERIFY`), calls PhonePe `/pg/v1/pay` (`PROD` or sandbox), and returns `{ gateway: "phonepe", native_upi: true, qr_data }`.
- **Client Verification (Polling):**
  - Client renders `qr_data` as a UPI QR and polls `POST .../verify-payment` (`{ gateway: "phonepe", sessionId }`) every 3s. Server queries PhonePe `/pg/v1/status/{merchantId}/{transactionId}` with `X-VERIFY` and on `PAYMENT_SUCCESS` completes Dine-In (`markAsPaid`) or QS (`assignOrderNumber` + `status = "open"`).
- **PhonePe S2S Callback (`POST /api/webhooks/phonepe/callback?hotelId=...&sessionId=...`):**
  - Verifies `x-verify === SHA256(rawBody.response + salt_key) + "###" + salt_index`, decodes Base64 payload, checks `success && code === "PAYMENT_SUCCESS"`, then closes Dine-In (`markAsPaid`) or opens QS (`assignOrderNumber` + `status = "open"`).
- **PhonePe Browser Redirect (`POST /api/webhooks/phonepe/redirect?hotelId=...&sessionId=...`):**
  - Looks up session to decide Dine-In vs QS, performs a server-side `POST` to `${baseUrl}/api/.../verify-payment`, and returns a `303` redirect (preventing Vercel `POST`->`GET` 502s) to `/dine/${hotelId}[/${tableNumber}]?payment=success|failed&session=${sessionId}`.

---

## 7. Client-to-API Mapping & Offline Sync

| Client | Routes / Transport Used |
|---|---|
| **Web Customer (Dine-In & Takeaway)** (`DineClient.tsx`, `/takeaway/[hotelId]`) | `GET /takeaway/[hotelId]`; `GET/POST /api/dine/[hotelId]/[tableNumber]` + `/order`, `/apply-coupon`, `/initiate-payment`, `/verify-payment`; `POST /api/dine/[hotelId]/call-waiter`, `/feedback`; `GET /api/hotel/menu/upsells`; `GET /api/dine/[hotelId]/customer` *(missing route)*; polls `?sessionOnly=true` every 15s. |
| **Web Customer (Quick Service)** (`QuickServiceClient.tsx`) | `GET /api/quick-service/[hotelId]`; `POST /api/quick-service/[hotelId]/order`; `GET .../order/[id]`, `.../status` (5s poll); `POST .../initiate-payment`, `.../verify-payment`, `.../mark-paid`. |
| **TV Display** (`TvClient.tsx`) | `GET /api/quick-service/[hotelId]/tv` (5s poll). |
| **Owner Web Dashboard** (`/dashboard/*`) | Supabase Auth cookies + `active_hotel_id` / `impersonate_hotel_id`; SWR + Supabase Realtime (`hotels`, `table_sessions`, unfiltered `session_items`); calls `/api/hotel/*` (`tables`, `menu/*`, `sessions/*`, `overview-stats`, `history/*`, `analytics`, `staff/*`, `coupons/*`, `feedback`, `profile`, `payment-settings`, `broadcasts`, `quick-service/regenerate-qr`, `verify-password`) and Server Actions (`inventory/actions.ts`, `register/actions.ts`). |
| **Franchise HQ** (`/franchise/*`) | SSR Supabase admin queries + `syncFranchiseMenu` Server Action (`franchise/menu/actions.ts`). |
| **Superadmin** (`/admin`) | `/api/admin/*` (`hotels`, `hotels/[id]/*`, `stats`, `broadcasts/*`, `broadcast-whatsapp`, `whatsapp-usage`, `platform-settings`, `organizations`, `audit-logs`, `impersonate/*`). |
| **Kitchen Display** (`/kitchen/[hotelId]`) | `x-kitchen-token` header + Supabase Realtime (`table_sessions`, unfiltered `session_items`) + 60s poll; calls `GET /api/kitchen/[hotelId]`, `POST .../auth`, `GET .../orders`, `PATCH .../order-items/[itemId]/status`, `POST .../orders/[sessionId]/confirm-payment`. |
| **Staff Web & Android Capacitor** (`/staff`, `android-app/`) | Loads `https://qr-dine-cloud.vercel.app`; authenticates via Supabase Auth + `staff_session` cookie (and broken `waiter_token` -> `x-staff-id` lookup); polls `GET /api/staff/overview` every 6s; calls `/api/staff/*` (`attendance`, `menu`, `order`, `requests/[id]`, `items/[itemId]/serve`, `push-subscribe`) and `/api/hotel/sessions*`; Android adds native FCM push (`p256dh: "fcm"`), MLKit barcode scan, and BLE/SPP ESC/POS printing (`printer-service.ts`). |
| **Electron Desktop POS** (`desktop-app/`) | Loads `https://qr-dine-cloud.vercel.app` (`persist:qrdine` disk cache); uses same Owner Dashboard APIs + `window.electronAPI` IPC (`printHtml`, `printRaw` over 9600-baud `serialport`, `getPrinters`, `getSerialPorts`). |
| **Offline Sync** (`src/lib/offline-sync.ts`, `src/hooks/use-offline-mode.ts`, `public/sw.js`) | **Currently disabled/reverted in client code:** `fetchOrQueue()` falls back directly to native `fetch()` and throws offline; `useOfflineMode()` returns `{ queueLength: 0, isSyncing: false }`. The server endpoint `POST /api/hotel/bulk-sync` and `syncOfflineQueue()` (`idb-keyval`) remain implemented but unused at runtime. Workbox `sw.js` caches pages (`NetworkFirst`) and marks `/api/.*` as `NetworkOnly` (its `BackgroundSyncPlugin` is attached without `method: 'POST'`, so it only applies to `GET`). |

---

## 8. Risks, Bugs & Unclear Areas

### Critical Security Issues
1. **Unauthenticated DDL & Secret Leak (`src/app/api/admin/temp-migrate/route.ts`):** `GET /api/admin/temp-migrate` has zero auth, invokes `rpc("execute_sql")`, and returns the full `platform_settings` row (including `whatsapp_api_key`).
2. **Cross-Tenant IDOR Account Takeover/Deletion (`src/app/api/hotel/staff/[id]/route.ts`):** `PATCH` updates `sb.auth.admin.updateUserById(id)` and `profiles` before checking `hotel_id` on `staff`; `DELETE` runs `profiles.delete().eq("id", id)` and `auth.admin.deleteUser(id)` even if the `staff` delete matched 0 rows.
3. **Staff Privilege Escalation (`requireHotelAccess`):** Almost every `/api/hotel/*` route allows `role === "staff"`. A waiter can read Razorpay `key_secret` / PhonePe `salt_key` (`GET /api/hotel/payment-settings`), hijack payment settings (`PATCH`), change `owner_email` / `upi_id` / `tax_rate` (`PATCH /api/hotel/profile`), create/edit/delete staff (`POST/PATCH/DELETE /api/hotel/staff*`), or inject negative/zero item prices (`POST /api/hotel/sessions/[id]/items`).
4. **Payment Verification & Webhook Cross-Tenant / Amount Gaps:**
   - `POST /api/dine/.../verify-payment` and `POST /api/quick-service/.../verify-payment` query `table_sessions` by `id` without `.eq("hotel_id", hotelId)`, do not verify `razorpay_order_id` matches `sessionId` or `session.total`, and QS `verify-payment` does not check `status === "payment_pending"`.
   - `/api/webhooks/razorpay` and `/api/webhooks/phonepe/callback` do not verify `session.hotel_id === hotelId` or paid amount against `session.total`.
   - `/api/webhooks/phonepe/redirect` and `/api/dine|quick-service/.../initiate-payment` trust `req.headers.get("host")` when constructing callback/verify URLs (Host header injection / SSRF).
5. **Unauthenticated `/api/hotel/*` & Weak Fallbacks:**
   - `GET /api/hotel/broadcasts` and `GET /api/hotel/menu/upsells` have no auth.
   - `GET /api/cron/billing-reminders` skips auth entirely if `CRON_SECRET` is unset.
   - `POST /api/kitchen/[hotelId]/auth` has no rate limit on 4-digit PINs; `POST /api/hotel/verify-password` has no rate limit.
   - `src/lib/auth.ts` falls back to `"fallback_salt"` if `SUPABASE_SERVICE_ROLE_KEY` is unset and never checks `staff_session` token expiry; `src/lib/crypto.ts` falls back to `hotelId` (which is public) if `QR_SECRET` is unset.
   - `firebase-adminsdk.json` is stored in the repository root (verify `.gitignore` / git history if sensitive).

### Functional Bugs & Broken Flows
6. **Android Staff `x-staff-id` Key Mismatch:** `src/app/staff/login/page.tsx` stores `"staff_token"`, while `src/app/staff/page.tsx` reads `"waiter_token"`.
7. **Cron & WhatsApp Broadcast Column Name Bugs:** `src/app/api/cron/billing-reminders/route.ts` and `src/app/api/admin/broadcast-whatsapp/route.ts` query camelCase `ownerPhone` / `billingAmount` / `nextDueDate` from `hotels`, which uses snake_case (`owner_phone`, `billing_amount`, `next_due_date`).
8. **Missing Route `/api/dine/[hotelId]/customer`:** Called by `DineClient.tsx` for loyalty lookup, but no handler file exists.
9. **Web Camera & Web Push Broken by Config:** `src/middleware.ts` sends `Permissions-Policy: camera=()` (blocking `html5-qrcode` in `QrScanner.tsx` on web browsers), and `public/sw.js` has no `push` event listener for `web-push`.
10. **QS / Webhook Inventory & Cash Register Gap:** Paid Quick-Service orders (and auto-closed `ready_for_pickup` orders) do not call `markAsPaid()`, skipping `deductInventoryForSession`, loyalty updates, WhatsApp bills, and `cash_register_logs`.
11. **Uncommitted Production Change Observed:** `src/app/kitchen/[hotelId]/page.tsx` currently has uncommitted local modifications in the working tree (`git status -sb` -> voice announcement UI logic).

### Unclear / Guesses (Marked as Guesses)
- **Guess — Unmigrated Schema Elements:** `organizations`, `organization_members`, `staff_attendance`, `whatsapp_logs`, `hotels.payment_settings`, `atomic_decrement_inventory`, and `execute_sql` are queried in code but have no migration in `supabase/migrations/`. *Guess:* They were created directly in the Supabase SQL Editor (and/or `supabase_realtime` publication & Realtime RLS policies were configured directly in the Supabase Dashboard).
- **Guess — Offline Queue Reversion:** `fetchOrQueue()` and `useOfflineMode()` are explicitly commented as reverted (`"OFFLINE POS UPDATE REVERTED"`), while `dashboard/page.tsx` and `orders/page.tsx` still display offline-queue banners. *Guess:* The UI banners were left behind when offline queueing was turned off to fix POS latency.
- **Guess — `prisma/schema.prisma` & Root Scripts:** *Guess:* `prisma/schema.prisma` and root `check_*.js` / `scratch*.js` / `clean_page.tsx` / `backup.tsx` are leftover development artifacts from earlier iterations and are not used in production runtime.
