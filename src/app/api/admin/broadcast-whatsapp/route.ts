import { NextResponse } from "next/server";
import { requireSuperAdmin, isAuthError, getAuthErrorStatus } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  getWhatsappTemplateNames,
  sendWhatsappTemplateMessage,
} from "@/lib/whatsapp-service";

export async function POST(req: Request) {
  try {
    await requireSuperAdmin();
    const { message } = await req.json();

    if (!message || !String(message).trim()) {
      return NextResponse.json({ error: "Message is required." }, { status: 400 });
    }

    const sb = createAdminClient();

    const { data: hotels, error } = await sb
      .from("hotels")
      .select("id, name, owner_phone")
      .eq("status", "active");

    if (error) throw error;

    const templateName = getWhatsappTemplateNames().broadcast;
    const cleanMessage = String(message).trim();
    let sentCount = 0;
    let failCount = 0;

    for (const hotel of hotels || []) {
      if (!hotel.owner_phone) {
        failCount++;
        continue;
      }

      const result = await sendWhatsappTemplateMessage({
        phoneNumber: hotel.owner_phone,
        templateName,
        bodyValues: [hotel.name, cleanMessage],
        hotelId: hotel.id,
        isBill: false,
        twilioContentSid: process.env.TWILIO_BROADCAST_CONTENT_SID,
        twilioFallbackText: `QR Dine Cloud Broadcast for ${hotel.name}: ${cleanMessage}`,
      });

      if (result.ok) sentCount++;
      else failCount++;
    }

    return NextResponse.json({ success: true, sentCount, failCount });
  } catch (err: any) {
    console.error("Broadcast Error:", err);
    return NextResponse.json(
      { error: err?.message || "Failed to send broadcast" },
      { status: isAuthError(err) ? getAuthErrorStatus(err) : 500 }
    );
  }
}
