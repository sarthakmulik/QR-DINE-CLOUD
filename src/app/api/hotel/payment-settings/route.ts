import { NextRequest, NextResponse } from "next/server";
import { requireHotelOwner, getAuthErrorStatus, isAuthError } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Hotel } from "@/lib/types";

type StoredPaymentSettings = NonNullable<Hotel["payment_settings"]>;

function redactPaymentSettings(ps?: Hotel["payment_settings"] | null) {
  if (!ps) return {};
  return {
    active_pg: ps.active_pg || "none",
    ...(ps.razorpay
      ? {
          razorpay: {
            key_id: ps.razorpay.key_id || "",
            key_secret_set: Boolean(ps.razorpay.key_secret && ps.razorpay.key_secret.trim().length > 0),
          },
        }
      : {}),
    ...(ps.phonepe
      ? {
          phonepe: {
            merchant_id: ps.phonepe.merchant_id || "",
            salt_index: ps.phonepe.salt_index || "",
            env: ps.phonepe.env === "PROD" ? "PROD" : "TEST",
            salt_key_set: Boolean(ps.phonepe.salt_key && ps.phonepe.salt_key.trim().length > 0),
          },
        }
      : {}),
  };
}

export async function GET() {
  try {
    const { hotelId } = await requireHotelOwner();
    const sb = createAdminClient();

    const { data: hotel, error } = await sb
      .from("hotels")
      .select("payment_settings")
      .eq("id", hotelId)
      .single<Hotel>();

    if (error || !hotel) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    return NextResponse.json(redactPaymentSettings(hotel.payment_settings));
  } catch (err) {
    return NextResponse.json(
      { error: isAuthError(err) ? (err as Error).message : "Unauthorized" },
      { status: getAuthErrorStatus(err, 401) }
    );
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const { hotelId } = await requireHotelOwner();
    const body = await req.json();
    const sb = createAdminClient();

    const { data: currentHotel, error: getError } = await sb
      .from("hotels")
      .select("payment_settings")
      .eq("id", hotelId)
      .single<Hotel>();

    if (getError || !currentHotel) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const currentSettings: StoredPaymentSettings = currentHotel.payment_settings || {};
    const newSettings: StoredPaymentSettings = { ...currentSettings };

    if (body.active_pg !== undefined) {
      if (!["none", "razorpay", "phonepe"].includes(body.active_pg)) {
        return NextResponse.json({ error: "Invalid payment gateway" }, { status: 400 });
      }
      newSettings.active_pg = body.active_pg;
    }

    if (body.razorpay !== undefined && typeof body.razorpay === "object" && body.razorpay !== null) {
      const existingRzp = currentSettings.razorpay || { key_id: "", key_secret: "" };
      const nextKeyId =
        typeof body.razorpay.key_id === "string"
          ? body.razorpay.key_id.trim()
          : existingRzp.key_id;
      const incomingSecret =
        typeof body.razorpay.key_secret === "string" ? body.razorpay.key_secret.trim() : "";
      const nextKeySecret = incomingSecret.length > 0 ? incomingSecret : existingRzp.key_secret;

      newSettings.razorpay = {
        key_id: nextKeyId,
        key_secret: nextKeySecret,
      };
    }

    if (body.phonepe !== undefined && typeof body.phonepe === "object" && body.phonepe !== null) {
      const existingPp = currentSettings.phonepe || {
        merchant_id: "",
        salt_key: "",
        salt_index: "",
        env: "TEST" as const,
      };
      const nextMerchantId =
        typeof body.phonepe.merchant_id === "string"
          ? body.phonepe.merchant_id.trim()
          : existingPp.merchant_id;
      const nextSaltIndex =
        typeof body.phonepe.salt_index === "string"
          ? body.phonepe.salt_index.trim()
          : existingPp.salt_index;
      const nextEnv =
        body.phonepe.env === "PROD" || body.phonepe.env === "TEST"
          ? body.phonepe.env
          : existingPp.env;
      const incomingSaltKey =
        typeof body.phonepe.salt_key === "string" ? body.phonepe.salt_key.trim() : "";
      const nextSaltKey = incomingSaltKey.length > 0 ? incomingSaltKey : existingPp.salt_key;

      newSettings.phonepe = {
        merchant_id: nextMerchantId,
        salt_key: nextSaltKey,
        salt_index: nextSaltIndex,
        env: nextEnv,
      };
    }

    const { error: updateError } = await sb
      .from("hotels")
      .update({ payment_settings: newSettings })
      .eq("id", hotelId);

    if (updateError) {
      return NextResponse.json({ error: updateError.message }, { status: 400 });
    }

    return NextResponse.json({
      success: true,
      payment_settings: redactPaymentSettings(newSettings),
    });
  } catch (err: any) {
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json({ error: err?.message || "Failed to update payment settings" }, { status: 500 });
  }
}
