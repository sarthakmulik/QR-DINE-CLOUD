import { createAdminClient } from "@/lib/supabase/admin";
import QuickServiceClient from "./QuickServiceClient";
import { mapPublicHotel } from "@/lib/types";
import { isPromotionsFeatureEnabled } from "@/lib/whatsapp-promotions";
import type { Hotel } from "@/lib/types";

export const dynamic = "force-dynamic";

export default async function QuickServicePageServer({
  params,
  searchParams,
}: {
  params: Promise<{ hotelId: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { hotelId } = await params;
  const resolvedSearchParams = await searchParams;
  const token = typeof resolvedSearchParams.t === 'string' ? resolvedSearchParams.t : undefined;
  const mode = typeof resolvedSearchParams.mode === 'string' ? resolvedSearchParams.mode : undefined;

  // Fetch hotel profile for Welcome Animation and Payment Settings
  const sb = createAdminClient();
  const [res, promotionsFeatureEnabled] = await Promise.all([
    sb
      .from("hotels")
      .select(
        "id, name, logo, plan, welcome_animation_enabled, welcome_animation_preset, status, service_type, customizations, payment_settings, upi_id, whatsapp_promotions_enabled, whatsapp_connection_status, whatsapp_bill_enabled, whatsapp_provider_type, whatsapp_paused, is_repeating_customer_discount_enabled"
      )
      .eq("id", hotelId)
      .maybeSingle(),
    isPromotionsFeatureEnabled(sb),
  ]);

  const rawHotel = res.data as Hotel | null;
  const hotel = rawHotel ? mapPublicHotel(rawHotel, { promotionsFeatureEnabled }) : null;

  return (
    <QuickServiceClient
      params={params}
      initialHotel={hotel}
      token={token}
      mode={mode}
    />
  );
}
