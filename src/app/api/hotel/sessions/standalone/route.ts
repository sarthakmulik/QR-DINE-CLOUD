import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireHotelAccess } from "@/lib/auth";
import { createStandaloneSession } from "@/lib/session-service";

const standaloneOrderSchema = z.object({
  orderType: z.enum(["takeaway", "delivery", "zomato", "swiggy", "direct"]).default("takeaway"),
  customerName: z.string().trim().max(120).optional().default(""),
  customerPhone: z.string().trim().max(24).optional().default(""),
  customerAddress: z.string().trim().max(500).optional().default(""),
  deliveryPartnerName: z.string().trim().max(120).optional().default(""),
  externalOrderId: z.string().trim().max(120).optional().default(""),
}).superRefine((order, context) => {
  if (order.orderType === "takeaway" && !order.customerName) {
    context.addIssue({ code: "custom", path: ["customerName"], message: "Customer name is required for takeaway orders" });
  }
  if (["zomato", "swiggy"].includes(order.orderType) && !order.externalOrderId) {
    context.addIssue({ code: "custom", path: ["externalOrderId"], message: "External order ID is required for aggregator orders" });
  }
});

export async function POST(req: NextRequest) {
  try {
    const { hotelId } = await requireHotelAccess();
    const parsed = standaloneOrderSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message || "Invalid order" }, { status: 400 });
    }

    const { orderType, ...details } = parsed.data;
    const result = await createStandaloneSession(hotelId, orderType, details);

    if ("error" in result) {
      return NextResponse.json({ error: result.error }, { status: 409 });
    }

    return NextResponse.json(result.session, { status: result.created ? 201 : 200 });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to create session";
    const status = message === "Unauthorized" ? 401 : message === "Forbidden" ? 403 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
