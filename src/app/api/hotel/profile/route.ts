import { NextRequest, NextResponse } from "next/server";
import { validatePassword } from "@/lib/utils";
import { requireHotelOwner, getAuthErrorStatus, isAuthError } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { mapHotel } from "@/lib/types";
import { clearKitchenLockoutForHotel } from "@/lib/rate-limit";
import {
  isPlanFeatureEnabled,
  isPlanFeatureError,
  normalizeHotelPlan,
  requirePlanFeature,
} from "@/lib/plan-enforcement";
import type { Hotel } from "@/lib/types";

export async function GET() {
  try {
    const { hotelId } = await requireHotelOwner();
    const { data: hotel, error } = await createAdminClient()
      .from("hotels")
      .select("*")
      .eq("id", hotelId)
      .single<Hotel>();

    if (error || !hotel) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    return NextResponse.json(mapHotel(hotel));
  } catch (err) {
    return NextResponse.json(
      { error: isAuthError(err) ? (err as Error).message : "Unauthorized" },
      { status: getAuthErrorStatus(err, 401) }
    );
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const { user, hotelId } = await requireHotelOwner();
    const userId = user.id;
    const body = await req.json();
    const sb = createAdminClient();

    // Fetch current hotel details first
    const { data: currentHotel, error: getError } = await sb
      .from("hotels")
      .select("status, plan, kitchen_pin, customizations")
      .eq("id", hotelId)
      .single<Hotel>();

    if (getError || !currentHotel) {
      return NextResponse.json({ error: "Hotel not found" }, { status: 404 });
    }

    if (currentHotel.status === "suspended") {
      return NextResponse.json({ error: "Hotel is suspended. Please contact support." }, { status: 403 });
    }

    // Check if updating email
    if (body.email !== undefined) {
      const newEmail = String(body.email).trim().toLowerCase();
      if (!newEmail.includes("@") || newEmail.length < 5) {
        return NextResponse.json({ error: "Invalid email address" }, { status: 400 });
      }

      if (newEmail !== user.email?.toLowerCase()) {
        const { error: authUpdateError } = await sb.auth.admin.updateUserById(userId, {
          email: newEmail,
          email_confirm: true,
        });

        if (authUpdateError) {
          console.error("Auth email update error:", authUpdateError);
          return NextResponse.json(
            { error: authUpdateError.message || "Failed to update email in authentication. It may already be in use." },
            { status: 400 }
          );
        }

        const { error: profileError } = await sb
          .from("profiles")
          .update({ email: newEmail })
          .eq("id", userId);

        if (profileError) {
          console.error("Profile email update error:", profileError);
        }

        const { error: hotelEmailError } = await sb
          .from("hotels")
          .update({ owner_email: newEmail, login_email: newEmail })
          .eq("id", hotelId);

        if (hotelEmailError) {
          console.error("Hotel email update error:", hotelEmailError);
        }
      }
    }

    // Check if updating password
    if (body.password) {
      const newPassword = String(body.password);
      const { isValid, error: passError } = validatePassword(newPassword);
      if (!isValid) {
        return NextResponse.json({ error: passError }, { status: 400 });
      }

      const { error: authPassError } = await sb.auth.admin.updateUserById(userId, {
        password: newPassword,
      });

      if (authPassError) {
        console.error("Auth password update error:", authPassError);
        return NextResponse.json(
          { error: authPassError.message || "Failed to update password." },
          { status: 400 }
        );
      }
    }

    const updates: any = {};

    if (body.name !== undefined) {
      updates.name = String(body.name || "").trim();
      if (!updates.name) {
        return NextResponse.json({ error: "Restaurant name is required" }, { status: 400 });
      }
    }

    if (body.address !== undefined) {
      updates.address = String(body.address || "").trim() || null;
    }

    if (body.gstNumber !== undefined) {
      updates.gst_number = String(body.gstNumber || "").trim() || null;
    }

    if (body.logo !== undefined) {
      updates.logo = String(body.logo || "").trim() || null;
    }

    if (body.taxRate !== undefined) {
      const taxRate = Number(body.taxRate);
      if (isNaN(taxRate) || taxRate < 0 || taxRate > 50) {
        return NextResponse.json({ error: "Tax rate must be between 0 and 50%" }, { status: 400 });
      }
      updates.tax_rate = taxRate;
    }

    if (body.kitchenPin !== undefined) {
      const pin = String(body.kitchenPin || "").replace(/\D/g, "");
      if (pin && pin !== currentHotel.kitchen_pin && pin.length !== 6) {
        return NextResponse.json({ error: "New Kitchen PIN must be exactly 6 digits" }, { status: 400 });
      }
      updates.kitchen_pin = pin || null;
    }

    if (body.upiId !== undefined) {
      updates.upi_id = String(body.upiId || "").trim() || null;
    }

    if (body.status !== undefined) {
      const status = String(body.status);
      if (status !== "active" && status !== "paused") {
        return NextResponse.json({ error: "Invalid status value" }, { status: 400 });
      }
      updates.status = status;

      if (status === "active" && currentHotel.status === "paused") {
        // Regenerate token on resume
        updates.attendance_qr_token = crypto.randomUUID();
      } else if (status === "paused") {
        // Invalidate token on pause
        updates.attendance_qr_token = null;
      }
    }

    if (body.secureQr !== undefined) {
      updates.secure_qr = Boolean(body.secureQr);
    }

    if (body.whatsappBillEnabled !== undefined) {
      updates.whatsapp_bill_enabled = Boolean(body.whatsappBillEnabled);
    }

    // Custom hotel WhatsApp accounts are hidden/disabled while platform uses a single Meta App + META_APP_SECRET.

    if (body.customizations !== undefined) {
      const plan = normalizeHotelPlan(currentHotel?.plan);
      let layout = body.customizations?.layout || "default";
      if (plan === "basic" || plan === "unknown") {
        layout = "default";
      } else if (plan === "pro") {
        if (layout !== "default" && layout !== "compact" && layout !== "masonry") {
          layout = "default";
        }
      }

      if (isPlanFeatureEnabled(plan, "elite_whitelabel")) {
        updates.customizations = {
          ...body.customizations,
          layout,
        };
      } else {
        // Non-Elite hotels cannot write new Elite whitelabel branding (keep saved values untouched on downgrade)
        const existingCust = (currentHotel?.customizations || {}) as Record<string, any>;
        updates.customizations = {
          ...body.customizations,
          layout,
          theme: existingCust.theme ?? "default",
          primaryColor: existingCust.primaryColor,
          secondaryColor: existingCust.secondaryColor,
          textColor: existingCust.textColor,
          fontFamily: existingCust.fontFamily,
          announcementText: existingCust.announcementText,
          welcomeMessage: existingCust.welcomeMessage,
        };
      }
    }

    if (body.welcomeAnimationEnabled !== undefined) {
      if (Boolean(body.welcomeAnimationEnabled)) {
        await requirePlanFeature(sb, hotelId, "welcome_animation", { hotel: currentHotel });
      }
      updates.welcome_animation_enabled = Boolean(body.welcomeAnimationEnabled);
    }

    if (body.isRepeatingCustomerDiscountEnabled !== undefined) {
      updates.is_repeating_customer_discount_enabled = Boolean(body.isRepeatingCustomerDiscountEnabled);
    }

    if (body.welcomeAnimationPreset !== undefined) {
      await requirePlanFeature(sb, hotelId, "welcome_animation", { hotel: currentHotel });
      const preset = String(body.welcomeAnimationPreset);
      if (['elegant', 'vibrant', 'minimal'].includes(preset)) {
        updates.welcome_animation_preset = preset;
      }
    }

    // Only apply update if updates object is not empty
    if (Object.keys(updates).length > 0) {
      const { data: hotel, error } = await sb
        .from("hotels")
        .update(updates)
        .eq("id", hotelId)
        .select("*")
        .single<Hotel>();

      if (error) {
        console.error("Profile update DB error:", error);
        if (error.message?.includes("customizations") || error.message?.includes("secure_qr") || error.code === "42703") {
          return NextResponse.json({
            error: "Failed to update settings. Please make sure you have executed the database migration scripts (specifically adding customizations and secure_qr columns) in your Supabase SQL Editor."
          }, { status: 400 });
        }
        throw error;
      }

      // Clear any kitchen PIN lockouts if the PIN was changed
      if (updates.kitchen_pin !== undefined && updates.kitchen_pin !== currentHotel.kitchen_pin) {
        await clearKitchenLockoutForHotel(hotelId);
      }

      // Auto-Clock-Out Waiters if the hotel is paused/suspended
      if (updates.status === "paused" || updates.status === "suspended") {
        await sb
          .from("staff_attendance")
          .update({ clock_out: new Date().toISOString() })
          .eq("hotel_id", hotelId)
          .is("clock_out", null);
      }

      return NextResponse.json(mapHotel(hotel));
    }

    // If no database updates, fetch fresh hotel to return
    const { data: hotel, error } = await sb
      .from("hotels")
      .select("*")
      .eq("id", hotelId)
      .single<Hotel>();

    if (error || !hotel) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    return NextResponse.json(mapHotel(hotel));
  } catch (err: any) {
    if (isPlanFeatureError(err)) {
      return NextResponse.json(
        { error: err.message, requiredPlan: err.requiredPlan },
        { status: err.status }
      );
    }
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    console.error("Hotel profile patch error:", err);
    return NextResponse.json({ error: err.message || "Unauthorized" }, { status: 401 });
  }
}
