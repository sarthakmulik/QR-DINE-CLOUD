export type PlanTier = "basic" | "pro" | "elite";
export type NormalizedPlan = PlanTier | "unknown";

export type PlanFeature =
  | "kds_access"
  | "staff_management"
  | "discount_coupons"
  | "customer_feedback"
  | "csv_export"
  | "welcome_animation"
  | "advanced_analytics"
  | "elite_whitelabel"
  | "whatsapp_offers"
  | "customer_import";

const FEATURE_META: Record<
  PlanFeature,
  { label: string; requiredPlan: "Pro" | "Elite"; allowed: readonly PlanTier[] }
> = {
  kds_access: {
    label: "Kitchen Display System (KDS)",
    requiredPlan: "Pro",
    allowed: ["pro", "elite"],
  },
  staff_management: {
    label: "Staff Management",
    requiredPlan: "Pro",
    allowed: ["pro", "elite"],
  },
  discount_coupons: {
    label: "Discount Coupons",
    requiredPlan: "Pro",
    allowed: ["pro", "elite"],
  },
  customer_feedback: {
    label: "Customer Feedback & Waiter Calls",
    requiredPlan: "Pro",
    allowed: ["pro", "elite"],
  },
  csv_export: {
    label: "Order History CSV Export",
    requiredPlan: "Pro",
    allowed: ["pro", "elite"],
  },
  welcome_animation: {
    label: "Welcome Experience Animation",
    requiredPlan: "Pro",
    allowed: ["pro", "elite"],
  },
  advanced_analytics: {
    label: "Advanced Analytics",
    requiredPlan: "Elite",
    allowed: ["elite"],
  },
  elite_whitelabel: {
    label: "Custom Branding & Whitelabel",
    requiredPlan: "Elite",
    allowed: ["elite"],
  },
  whatsapp_offers: {
    label: "WhatsApp Offers & Custom Offer Templates",
    requiredPlan: "Elite",
    allowed: ["elite"],
  },
  customer_import: {
    label: "Customer Excel / CSV Import",
    requiredPlan: "Elite",
    allowed: ["elite"],
  },
};

export function normalizeHotelPlan(rawPlan: unknown): NormalizedPlan {
  if (typeof rawPlan !== "string") return "unknown";
  const lower = rawPlan.trim().toLowerCase();
  if (lower === "basic" || lower === "pro" || lower === "elite") {
    return lower;
  }
  return "unknown";
}

export function isPlanFeatureEnabled(rawPlan: unknown, feature: PlanFeature): boolean {
  const normalized = normalizeHotelPlan(rawPlan);
  if (normalized === "unknown") return false;
  return FEATURE_META[feature].allowed.includes(normalized);
}

export function getPlanLimitValue(
  rawPlan: unknown,
  limit: "max_tables" | "max_menu_items" | "max_staff" | "csv_export_limit"
): number | "unlimited" {
  const normalized = normalizeHotelPlan(rawPlan);
  if (normalized === "unknown") return 0;

  switch (limit) {
    case "max_tables":
      if (normalized === "basic") return 5;
      if (normalized === "pro") return 20;
      return "unlimited";
    case "max_menu_items":
      if (normalized === "basic") return 20;
      if (normalized === "pro") return 50;
      return "unlimited";
    case "max_staff":
      if (normalized === "basic") return 0;
      if (normalized === "pro") return 5;
      return "unlimited";
    case "csv_export_limit":
      if (normalized === "basic") return 0;
      if (normalized === "pro") return 30;
      return "unlimited";
  }
}

export class PlanFeatureError extends Error {
  readonly status: number;
  readonly feature: PlanFeature;
  readonly requiredPlan: "Pro" | "Elite";

  constructor(feature: PlanFeature, message?: string) {
    const meta = FEATURE_META[feature];
    super(message || `${meta.label} is only available on the ${meta.requiredPlan} plan.`);
    this.name = "PlanFeatureError";
    this.status = 403;
    this.feature = feature;
    this.requiredPlan = meta.requiredPlan;
  }
}

export function isPlanFeatureError(err: unknown): err is PlanFeatureError {
  return err instanceof PlanFeatureError || (err instanceof Error && err.name === "PlanFeatureError");
}

/**
 * Authoritative server-side plan guard.
 * Reads fresh `hotels.plan` (or reuses an already-fetched row) and fails closed
 * when the plan is missing, unknown, or DB lookup errors.
 */
export async function requirePlanFeature(
  sb: any,
  hotelId: string,
  feature: PlanFeature,
  opts?: { hotel?: { plan?: unknown } | null }
): Promise<{ plan: PlanTier }> {
  let rawPlan: unknown = opts?.hotel?.plan;

  if (!opts?.hotel) {
    try {
      const { data, error } = await sb
        .from("hotels")
        .select("plan")
        .eq("id", hotelId)
        .maybeSingle();

      if (error || !data) {
        throw new PlanFeatureError(
          feature,
          `${FEATURE_META[feature].label} requires an active ${FEATURE_META[feature].requiredPlan} plan.`
        );
      }
      rawPlan = data.plan;
    } catch (err) {
      if (err instanceof PlanFeatureError) throw err;
      throw new PlanFeatureError(
        feature,
        `${FEATURE_META[feature].label} requires an active ${FEATURE_META[feature].requiredPlan} plan.`
      );
    }
  }

  const normalized = normalizeHotelPlan(rawPlan);
  if (normalized === "unknown" || !FEATURE_META[feature].allowed.includes(normalized)) {
    throw new PlanFeatureError(feature);
  }

  return { plan: normalized };
}

export const ELITE_PLAN_BENEFITS: string[] = [
  "WhatsApp Offers & Custom Message Approval",
  "Smart Customer Segments (Regulars & 30-day Inactive)",
  "Bulk Customer Excel / CSV Import with Consent Proof",
  "Unlimited Tables, Menu Items & Staff Accounts",
  "Advanced Analytics, Heatmaps & AI Insights",
  "Unlimited Order History CSV Export",
  "Custom Menu Themes, Fonts & Lounge/Storyboard Layouts",
];

const DOWNGRADE_SKIP_REASON = "Cancelled: plan downgraded from Elite";

/**
 * Updates a hotel's subscription plan and, when leaving Elite, cancels scheduled/pending
 * promotional campaigns and queued promotion sends while preserving all customer data,
 * consent records, opt-outs, and template history. Cancelled campaigns never auto-restart
 * on a later upgrade.
 */
export async function updateHotelPlanWithDowngrade(input: {
  sb: any;
  hotelId: string;
  newPlan: string;
}): Promise<{ hotel: any; plan: PlanTier; cancelledCampaigns: number }> {
  const normalized = normalizeHotelPlan(input.newPlan);
  if (normalized === "unknown") {
    throw new Error("Invalid plan type");
  }

  const { data: hotel, error } = await input.sb
    .from("hotels")
    .update({ plan: normalized })
    .eq("id", input.hotelId)
    .select("*")
    .single();

  if (error || !hotel) {
    throw error || new Error("Hotel not found");
  }

  let cancelledCampaigns = 0;

  if (normalized !== "elite") {
    const nowIso = new Date().toISOString();

    const { data: cancelledRows } = await input.sb
      .from("whatsapp_promotions")
      .update({ status: "cancelled", updated_at: nowIso })
      .eq("hotel_id", input.hotelId)
      .in("status", ["draft", "scheduled", "processing"])
      .select("id");

    cancelledCampaigns = Array.isArray(cancelledRows) ? cancelledRows.length : 0;

    await input.sb
      .from("whatsapp_outbox")
      .update({
        status: "skipped",
        locked_at: null,
        last_error: DOWNGRADE_SKIP_REASON,
        updated_at: nowIso,
      })
      .eq("hotel_id", input.hotelId)
      .eq("job_type", "promotion")
      .eq("status", "pending");

    await input.sb
      .from("whatsapp_promotion_recipients")
      .update({
        status: "failed",
        skip_reason: DOWNGRADE_SKIP_REASON,
        updated_at: nowIso,
      })
      .eq("hotel_id", input.hotelId)
      .eq("status", "pending");
  }

  return { hotel, plan: normalized, cancelledCampaigns };
}
