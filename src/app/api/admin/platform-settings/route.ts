import { NextResponse } from "next/server";
import { requireSuperAdmin, isAuthError, getAuthErrorStatus } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { sanitizePlatformSettings } from "@/lib/types";
import { logAudit } from "@/lib/audit";
import {
  encodeMetaWhatsappConfig,
  encodeMetaWhatsappEnvelope,
  parseStoredMetaWhatsappConfig,
} from "@/lib/whatsapp-crypto";
import { unstable_cache, revalidateTag } from "next/cache";

export const dynamic = "force-dynamic";

const PLATFORM_SETTINGS_ID = "00000000-0000-0000-0000-000000000001";

const getPlatformSettings = unstable_cache(
  async () => {
    const sb = createAdminClient();
    const { data: settings } = await sb
      .from("platform_settings")
      .select("id, whatsapp_api_key, whatsapp_rate, whatsapp_promotions_feature_enabled, updated_at")
      .eq("id", PLATFORM_SETTINGS_ID)
      .single();
    return sanitizePlatformSettings(settings);
  },
  ["platform-settings-cache"],
  { revalidate: 3600, tags: ["platform-settings-cache"] }
);

export async function GET() {
  try {
    await requireSuperAdmin();
    const settings = await getPlatformSettings();
    return NextResponse.json(settings);
  } catch (err: any) {
    console.error("Platform Settings GET Error:", err);
    return NextResponse.json(
      { error: isAuthError(err) ? err.message : "Unauthorized" },
      { status: getAuthErrorStatus(err, 401) }
    );
  }
}

export async function POST(req: Request) {
  try {
    const user = await requireSuperAdmin();
    const body = await req.json();
    const {
      whatsapp_phone_number_id,
      whatsapp_access_token,
      whatsapp_api_key,
      clear_whatsapp_api_key,
      password,
      whatsapp_rate,
      whatsapp_promotions_feature_enabled,
    } = body;

    if (!password) {
      return NextResponse.json(
        { error: "Password required to verify changes." },
        { status: 403 }
      );
    }

    // Verify Super Admin password
    const supabase = await createClient();
    const { error: signInError } = await supabase.auth.signInWithPassword({
      email: user.email!,
      password: password,
    });

    if (signInError) {
      return NextResponse.json({ error: "Invalid password" }, { status: 403 });
    }

    const sb = createAdminClient();
    const updates: Record<string, any> = {
      updated_at: new Date().toISOString(),
    };

    if (clear_whatsapp_api_key === true) {
      updates.whatsapp_api_key = null;
    } else {
      const incomingToken = String(whatsapp_access_token ?? whatsapp_api_key ?? "").trim();
      const incomingPhoneId =
        whatsapp_phone_number_id !== undefined
          ? String(whatsapp_phone_number_id || "").trim()
          : undefined;

      if (incomingToken.length > 0 || (incomingPhoneId !== undefined && incomingPhoneId.length > 0)) {
        const { data: current } = await sb
          .from("platform_settings")
          .select("whatsapp_api_key")
          .eq("id", PLATFORM_SETTINGS_ID)
          .maybeSingle();

        const existingMeta = parseStoredMetaWhatsappConfig(current?.whatsapp_api_key);
        const resolvedPhoneId =
          incomingPhoneId !== undefined ? incomingPhoneId : existingMeta?.phoneNumberId || "";

        if (!resolvedPhoneId) {
          return NextResponse.json(
            { error: "Meta Phone Number ID is required when saving WhatsApp credentials." },
            { status: 400 }
          );
        }

        if (incomingToken.length > 0) {
          try {
            updates.whatsapp_api_key = encodeMetaWhatsappConfig(resolvedPhoneId, incomingToken);
          } catch (encErr) {
            console.error("Failed to encrypt Meta WhatsApp token:", encErr);
            return NextResponse.json(
              { error: "WHATSAPP_KEY_ENCRYPTION_SECRET is not configured on the server." },
              { status: 500 }
            );
          }
        } else if (existingMeta?.encryptedAccessToken) {
          updates.whatsapp_api_key = encodeMetaWhatsappEnvelope(
            resolvedPhoneId,
            existingMeta.encryptedAccessToken
          );
        } else {
          return NextResponse.json(
            { error: "Meta Access Token is required to complete configuration." },
            { status: 400 }
          );
        }
      } else if (incomingPhoneId === "") {
        // Explicit empty phone number ID clears config
        updates.whatsapp_api_key = null;
      }
    }

    if (whatsapp_rate !== undefined && whatsapp_rate !== null && !Number.isNaN(Number(whatsapp_rate))) {
      updates.whatsapp_rate = Number(whatsapp_rate);
    }

    const promoSwitchChanged = typeof whatsapp_promotions_feature_enabled === "boolean";
    if (promoSwitchChanged) {
      updates.whatsapp_promotions_feature_enabled = whatsapp_promotions_feature_enabled;
    }

    const { data: updated, error } = await sb
      .from("platform_settings")
      .update(updates)
      .eq("id", PLATFORM_SETTINGS_ID)
      .select("id, whatsapp_api_key, whatsapp_rate, whatsapp_promotions_feature_enabled, updated_at")
      .single();

    if (error) throw error;

    await logAudit({
      hotelId: null,
      userId: user.id,
      action: promoSwitchChanged
        ? "admin.platform_promotions_toggled"
        : "admin.platform_settings_updated",
      entityType: "platform_settings",
      entityId: PLATFORM_SETTINGS_ID,
      details: {
        ...(promoSwitchChanged
          ? { whatsapp_promotions_feature_enabled }
          : {}),
        ...(updates.whatsapp_rate !== undefined
          ? { whatsapp_rate: updates.whatsapp_rate }
          : {}),
        updatedWhatsappCredentials: Boolean(updates.whatsapp_api_key !== undefined),
      },
    });

    revalidateTag("platform-settings-cache");

    return NextResponse.json(sanitizePlatformSettings(updated));
  } catch (err: any) {
    console.error("Platform Settings POST Error:", err);
    return NextResponse.json(
      { error: err?.message || "Failed to save platform settings" },
      { status: isAuthError(err) ? getAuthErrorStatus(err) : 500 }
    );
  }
}
