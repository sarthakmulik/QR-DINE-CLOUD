import crypto from "crypto";

export interface CanonicalOrderItemHashInput {
  menuItemId: string;
  quantity: number;
}

export function normalizeOrderIdempotencyKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  return trimmed;
}

function normalizeItemsForHash(items: CanonicalOrderItemHashInput[]) {
  const merged = new Map<string, number>();
  for (const item of items) {
    const id = String(item.menuItemId || "").trim();
    const qty = Math.max(1, Math.trunc(Number(item.quantity) || 0));
    merged.set(id, (merged.get(id) ?? 0) + qty);
  }
  return Array.from(merged.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([menuItemId, quantity]) => ({ menuItemId, quantity }));
}

export function computeDineOrderRequestHash(input: {
  hotelId: string;
  tableNumber: number;
  orderType: "dine_in" | "takeaway";
  expectedSessionId?: string | null;
  customerPhone?: string | null;
  customerName?: string | null;
  whatsappOptIn?: boolean;
  items: CanonicalOrderItemHashInput[];
}): string {
  const canonical = {
    scope: "dine",
    hotelId: input.hotelId,
    tableNumber: input.tableNumber,
    orderType: input.orderType,
    expectedSessionId: input.expectedSessionId || null,
    customerPhone: input.customerPhone || null,
    customerName: input.customerName || null,
    whatsappOptIn: Boolean(input.whatsappOptIn),
    items: normalizeItemsForHash(input.items),
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function computeQuickServiceOrderRequestHash(input: {
  hotelId: string;
  orderType: "direct" | "takeaway";
  paymentMethod: string;
  customerPhone?: string | null;
  customerName?: string | null;
  whatsappOptIn?: boolean;
  items: CanonicalOrderItemHashInput[];
}): string {
  const canonical = {
    scope: "quick_service",
    hotelId: input.hotelId,
    orderType: input.orderType,
    paymentMethod: input.paymentMethod,
    customerPhone: input.customerPhone || null,
    customerName: input.customerName || null,
    whatsappOptIn: Boolean(input.whatsappOptIn),
    items: normalizeItemsForHash(input.items),
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function computeStaffOrderRequestHash(input: {
  hotelId: string;
  sessionId: string;
  orderType: string;
  customerPhone?: string | null;
  items: CanonicalOrderItemHashInput[];
}): string {
  const canonical = {
    scope: "staff",
    hotelId: input.hotelId,
    sessionId: input.sessionId,
    orderType: input.orderType || "dine_in",
    customerPhone: input.customerPhone || null,
    items: normalizeItemsForHash(input.items),
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export async function cleanupOldOrderSubmissions(
  sb: any,
  retentionHours: number = 24,
  batchSize: number = 500
): Promise<number> {
  let totalDeleted = 0;
  for (let i = 0; i < 5; i++) {
    const { data, error } = await sb.rpc("cleanup_old_order_submissions", {
      p_retention_hours: retentionHours,
      p_batch_size: batchSize,
    });
    if (error) {
      throw error;
    }
    const deleted = Number(data ?? 0);
    totalDeleted += deleted;
    if (deleted < batchSize) break;
  }
  return totalDeleted;
}
