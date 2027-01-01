import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireHotelOwner } from "@/lib/auth";
import {
  generateImportTemplateCsv,
  generateImportTemplateXlsx,
} from "@/lib/customer-import";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    await requireHotelOwner();
    const format = (new URL(req.url).searchParams.get("format") || "xlsx").toLowerCase();

    if (format === "csv") {
      const csv = generateImportTemplateCsv();
      return new NextResponse(csv, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="qrdine-customers-template.csv"',
          "Cache-Control": "no-store",
        },
      });
    }

    const buf = await generateImportTemplateXlsx();
    return new NextResponse(new Uint8Array(buf), {
      status: 200,
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": 'attachment; filename="qrdine-customers-template.xlsx"',
        "Cache-Control": "no-store",
      },
    });
  } catch (err: any) {
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json(
      { error: "Failed to generate import template" },
      { status: 500 }
    );
  }
}
