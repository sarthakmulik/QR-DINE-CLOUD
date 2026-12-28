/**
 * Shared WhatsApp billing & usage calculation.
 * Used identically by both `/api/cron/billing-reminders` and `/api/admin/whatsapp-usage`.
 *
 * Meta Cloud API sends start with `status: "accepted"` and `billable: false`.
 * A message becomes billable ONLY when the signed Meta delivery webhook transitions
 * a platform bill row to `status: "delivered"` (`billable: true`).
 * Historical pre-webhook `"sent"` rows with `billable: true` remain included.
 */
export const BILLABLE_WHATSAPP_STATUSES = ["delivered", "sent"] as const;

export interface HotelCycleInput {
  id: string;
  last_payment_date?: string | null;
}

export interface HotelWhatsappUsage {
  platform: number;
  custom: number;
}

export function getHotelBillingCycleStart(
  hotel: { last_payment_date?: string | null },
  now = new Date()
): Date {
  if (hotel.last_payment_date) {
    const parsed = new Date(hotel.last_payment_date);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

export function calculateWhatsappCost(platformCount: number, rate: number): number {
  const safeCount = Math.max(0, Number(platformCount) || 0);
  const safeRate = Math.max(0, Number(rate) || 0);
  return Math.round(safeCount * safeRate * 100) / 100;
}

export async function getBillableWhatsappUsage(
  sb: any,
  hotels: HotelCycleInput[],
  now = new Date()
): Promise<Record<string, HotelWhatsappUsage>> {
  const usage: Record<string, HotelWhatsappUsage> = {};
  if (!hotels || hotels.length === 0) return usage;

  const cycleStartByHotelId = new Map<string, Date>();
  let minCycleStart: Date | null = null;

  for (const h of hotels) {
    const start = getHotelBillingCycleStart(h, now);
    cycleStartByHotelId.set(h.id, start);
    if (!minCycleStart || start.getTime() < minCycleStart.getTime()) {
      minCycleStart = start;
    }
  }

  const hotelIds = hotels.map((h) => h.id);
  const { data: logs, error } = await sb
    .from("whatsapp_logs")
    .select("hotel_id, provider_type, status, billable, created_at")
    .in("hotel_id", hotelIds)
    .eq("billable", true)
    .in("status", [...BILLABLE_WHATSAPP_STATUSES])
    .gte("created_at", minCycleStart!.toISOString());

  if (error) {
    throw new Error(`Failed to fetch billable WhatsApp usage: ${error.message}`);
  }

  for (const log of logs || []) {
    if (!log.hotel_id || !log.billable) continue;
    const cycleStart = cycleStartByHotelId.get(log.hotel_id);
    if (!cycleStart) continue;

    if (new Date(log.created_at).getTime() < cycleStart.getTime()) continue;

    if (!usage[log.hotel_id]) {
      usage[log.hotel_id] = { platform: 0, custom: 0 };
    }
    if (log.provider_type === "platform") {
      usage[log.hotel_id].platform += 1;
    } else if (log.provider_type === "custom") {
      usage[log.hotel_id].custom += 1;
    }
  }

  return usage;
}
