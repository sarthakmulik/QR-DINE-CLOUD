import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  buildWhatsappMeUrl,
  createOwnerNotification,
  runOwnerBillingNotifications,
  type OwnerNotificationRecord,
} from "../owner-notifications";

function createPhase3MockSb(init?: {
  hotels?: any[];
  platformSettings?: any;
}) {
  const notifications: OwnerNotificationRecord[] = [];
  const hotels = [...(init?.hotels || [])];
  const platformSettings = init?.platformSettings ?? {
    id: "00000000-0000-0000-0000-000000000001",
    whatsapp_rate: 1.0,
    auto_suspend_enabled: false,
  };
  let seq = 1;

  const sb = {
    notifications,
    hotels,
    from: (table: string) => {
      const eqFilters: Array<[string, any]> = [];
      const inFilters: Array<[string, any[]]> = [];

      const filterRows = (pool: any[]) =>
        pool.filter(
          (r) =>
            eqFilters.every(([k, v]) => r[k] === v) &&
            inFilters.every(([k, vals]) => vals.includes(r[k]))
        );

      const query: any = {
        select: () => query,
        eq: (k: string, v: any) => {
          eqFilters.push([k, v]);
          return query;
        },
        in: (k: string, vals: any[]) => {
          inFilters.push([k, vals]);
          return query;
        },
        gte: () => query,
        lt: () => query,
        is: () => query,
        maybeSingle: async () => {
          if (table === "platform_settings") return { data: platformSettings, error: null };
          const pool = table === "owner_notifications" ? notifications : hotels;
          return { data: filterRows(pool)[0] ?? null, error: null };
        },
        then: (resolve: any) => {
          const pool = table === "hotels" ? hotels : table === "owner_notifications" ? notifications : [];
          resolve({ data: filterRows(pool), error: null });
        },
        insert: (row: any) => {
          if (table === "owner_notifications") {
            if (notifications.some((n) => n.idempotency_key === row.idempotency_key)) {
              return {
                select: () => ({
                  maybeSingle: async () => ({
                    data: null,
                    error: { code: "23505", message: "duplicate key value violates unique constraint" },
                  }),
                }),
              };
            }
            const created: OwnerNotificationRecord = {
              id: `notif-${seq++}`,
              dashboard_read_at: null,
              email_sent_at: null,
              email_error: null,
              whatsapp_sent_at: null,
              whatsapp_manual_sent_by: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              ...row,
            };
            notifications.push(created);
            return {
              select: () => ({ maybeSingle: async () => ({ data: created, error: null }) }),
            };
          }
          return { select: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) };
        },
        update: (patch: Record<string, any>) => {
          const updFilters: Array<[string, any]> = [];
          const updChain: any = {
            eq: (k: string, v: any) => {
              updFilters.push([k, v]);
              return updChain;
            },
            select: () => ({
              maybeSingle: async () => {
                const pool = table === "owner_notifications" ? notifications : hotels;
                const row = pool.find((r) => updFilters.every(([k, v]) => r[k] === v));
                if (!row) return { data: null, error: null };
                Object.assign(row, patch);
                return { data: { ...row }, error: null };
              },
            }),
          };
          return updChain;
        },
      };
      return query;
    },
  };
  return sb;
}

test("Phase 3: owner notifications deduplicate by idempotency_key and build valid wa.me links", async () => {
  const sb = createPhase3MockSb();
  let emailCalls = 0;

  const first = await createOwnerNotification(
    {
      hotelId: "hotel-1",
      hotelNameSnapshot: "Spice Garden",
      ownerName: "Owner",
      ownerEmail: "owner@spice.test",
      eventType: "signup",
      title: "Welcome",
      body: "Account live",
      idempotencyKey: "signup:hotel-1",
    },
    {
      sb,
      sendEmailFn: async () => {
        emailCalls++;
        return { status: "sent" };
      },
    }
  );
  assert.equal(first.created, true);
  assert.equal(first.notification?.email_status, "sent");
  assert.equal(emailCalls, 1);

  // Duplicate event -> no second row, no second email
  const dup = await createOwnerNotification(
    {
      hotelId: "hotel-1",
      hotelNameSnapshot: "Spice Garden",
      ownerName: "Owner",
      ownerEmail: "owner@spice.test",
      eventType: "signup",
      title: "Welcome",
      body: "Account live",
      idempotencyKey: "signup:hotel-1",
    },
    {
      sb,
      sendEmailFn: async () => {
        emailCalls++;
        return { status: "sent" };
      },
    }
  );
  assert.equal(dup.created, false);
  assert.equal(dup.duplicate, true);
  assert.equal(sb.notifications.length, 1);
  assert.equal(emailCalls, 1);

  // Unconfigured SMTP skips gracefully without throwing
  const skipped = await createOwnerNotification(
    {
      hotelId: "hotel-1",
      hotelNameSnapshot: "Spice Garden",
      ownerEmail: "owner@spice.test",
      eventType: "plan_change",
      title: "Plan Updated",
      body: "Pro active",
      idempotencyKey: "plan:hotel-1:pro",
    },
    {
      sb,
      sendEmailFn: async () => ({ status: "skipped", error: "SMTP not configured" }),
    }
  );
  assert.equal(skipped.created, true);
  assert.equal(skipped.notification?.email_status, "skipped");

  // wa.me links strip leading 0 / formatting and encode body
  const url = buildWhatsappMeUrl("09876543210", "Hi Spice Garden");
  assert.equal(url, "https://wa.me/919876543210?text=Hi%20Spice%20Garden");
  assert.equal(buildWhatsappMeUrl("123", "Bad"), null);
});

test("Phase 3: billing notifications deduplicate per due cycle and keep auto-suspend strictly OFF", async () => {
  const today = new Date("2026-12-31T00:00:00Z");
  const dueMinus5 = new Date("2026-12-26T00:00:00Z").toISOString(); // 5 days overdue -> would trigger auto-suspend if enabled
  const duePlus3 = new Date("2027-01-03T00:00:00Z").toISOString(); // due in 3 days

  const sb = createPhase3MockSb({
    hotels: [
      {
        id: "h-over",
        name: "Overdue Hotel",
        status: "active",
        owner_name: "Over Owner",
        owner_email: "over@test.com",
        owner_phone: "09876540001",
        billing_amount: 1000,
        next_due_date: dueMinus5,
      },
      {
        id: "h-due3",
        name: "Soon Due Hotel",
        status: "active",
        owner_name: "Due Owner",
        owner_email: null,
        owner_phone: "+919876540002",
        billing_amount: 1500,
        next_due_date: duePlus3,
      },
    ],
  });

  const run1 = await runOwnerBillingNotifications(
    { dryRun: false, today },
    { sb, sendEmailFn: async () => ({ status: "sent" }) }
  );
  assert.equal(run1.autoSuspendEnabled, false);
  assert.equal(run1.suspendedCount, 0);
  assert.equal(run1.createdCount, 2);
  assert.equal(sb.hotels[0].status, "active"); // NEVER auto-suspended

  // Second run on same due cycle produces 0 new rows (all deduplicated)
  const run2 = await runOwnerBillingNotifications(
    { dryRun: false, today },
    { sb, sendEmailFn: async () => ({ status: "sent" }) }
  );
  assert.equal(run2.createdCount, 0);
  assert.equal(run2.duplicateCount, 2);
  assert.equal(sb.notifications.length, 2);
});

test("Phase 3 routes enforce requireHotelOwner + hotel_id scoping and requireSuperAdmin", () => {
  const hotelRoute = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/hotel/notifications/route.ts"),
    "utf8"
  );
  assert.equal(hotelRoute.includes("requireHotelOwner()"), true);
  assert.equal(hotelRoute.includes('.eq("hotel_id", hotelId)'), true);

  const adminList = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/admin/owner-notifications/route.ts"),
    "utf8"
  );
  assert.equal(adminList.includes("requireSuperAdmin()"), true);

  const adminPatch = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/admin/owner-notifications/[id]/route.ts"),
    "utf8"
  );
  assert.equal(adminPatch.includes("requireSuperAdmin()"), true);
});
