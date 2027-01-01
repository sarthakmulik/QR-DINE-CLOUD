import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPhoneCryptoConfigError } from "@/lib/phone-crypto";
import { isPlanFeatureError, requirePlanFeature } from "@/lib/plan-enforcement";
import {
  IMPORT_MAX_FILE_BYTES,
  ImportValidationError,
  previewCustomerImport,
} from "@/lib/customer-import";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const { hotelId, user } = await requireHotelOwner();
    const sb = createAdminClient();
    await requirePlanFeature(sb, hotelId, "customer_import");

    const contentLength = Number(req.headers.get("content-length") || "0");
    if (contentLength > IMPORT_MAX_FILE_BYTES + 256 * 1024) {
      return NextResponse.json(
        { error: "Uploaded file exceeds the 2 MB limit." },
        { status: 413 }
      );
    }

    const formData = await req.formData();
    const file = formData.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json(
        { error: "Please select a .csv or .xlsx file to upload." },
        { status: 400 }
      );
    }

    if (file.size === 0) {
      return NextResponse.json({ error: "Uploaded file is empty." }, { status: 400 });
    }
    if (file.size > IMPORT_MAX_FILE_BYTES) {
      return NextResponse.json(
        { error: "File exceeds the 2 MB maximum upload limit." },
        { status: 413 }
      );
    }

    const lowerName = (file.name || "").toLowerCase();
    let fileFormat: "csv" | "xlsx";
    if (lowerName.endsWith(".xlsx")) {
      fileFormat = "xlsx";
    } else if (lowerName.endsWith(".csv")) {
      fileFormat = "csv";
    } else {
      return NextResponse.json(
        { error: "Only .csv and .xlsx files are supported." },
        { status: 400 }
      );
    }

    const arrayBuf = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.length > IMPORT_MAX_FILE_BYTES) {
      return NextResponse.json(
        { error: "File exceeds the 2 MB maximum upload limit." },
        { status: 413 }
      );
    }

    const { data: hotel } = await sb
      .from("hotels")
      .select("name")
      .eq("id", hotelId)
      .maybeSingle();

    const preview = await previewCustomerImport({
      sb,
      hotelId,
      hotelName: hotel?.name || "this restaurant",
      userId: user.id,
      fileFormat,
      buffer,
    });

    return NextResponse.json(preview);
  } catch (err: any) {
    if (isPlanFeatureError(err)) {
      return NextResponse.json({ error: err.message, requiredPlan: err.requiredPlan }, { status: err.status });
    }
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    if (isPhoneCryptoConfigError(err)) {
      return NextResponse.json({ error: err.message }, { status: 503 });
    }
    if (err instanceof ImportValidationError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json(
      { error: "Failed to inspect uploaded customer file." },
      { status: 500 }
    );
  }
}
