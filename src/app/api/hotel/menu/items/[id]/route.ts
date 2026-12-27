import { NextRequest, NextResponse } from "next/server";
import { requireHotelOwner, getAuthErrorStatus, isAuthError } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { logAudit } from "@/lib/audit";
import { mapMenuItem } from "@/lib/types";
import type { MenuItem } from "@/lib/types";

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { hotelId, user } = await requireHotelOwner();
    const { id } = await params;
    const body = await req.json();
    const sb = createAdminClient();

    const { data: existing } = await sb
      .from("menu_items")
      .select("*")
      .eq("id", id)
      .eq("hotel_id", hotelId)
      .maybeSingle();

    if (!existing) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const updates: Record<string, unknown> = {};
    if (body.name !== undefined) updates.name = String(body.name).trim();
    if (body.description !== undefined) updates.description = body.description;
    if (body.price !== undefined) {
      const price = parseFloat(body.price);
      if (isNaN(price) || price < 0) {
        return NextResponse.json({ error: "Price must be a positive number" }, { status: 400 });
      }
      updates.price = price;
    }
    if (body.imageUrl !== undefined) updates.image_url = body.imageUrl || null;
    if (body.isAvailable !== undefined) updates.is_available = body.isAvailable;
    if (body.categoryId !== undefined) updates.category_id = body.categoryId;
    if (body.spicyLevel !== undefined) updates.spicy_level = body.spicyLevel !== null ? (parseInt(body.spicyLevel) ?? 0) : null;
    if (body.prepTime !== undefined) updates.prep_time = parseInt(body.prepTime) || 15;
    if (body.isVegetarian !== undefined) updates.is_vegetarian = Boolean(body.isVegetarian);
    if (body.containsNuts !== undefined) updates.contains_nuts = Boolean(body.containsNuts);
    if (body.isGlutenFree !== undefined) updates.is_gluten_free = Boolean(body.isGlutenFree);
    if (body.isRecommended !== undefined) updates.is_recommended = Boolean(body.isRecommended);
    if (body.parentItemId !== undefined) updates.parent_item_id = body.parentItemId || null;


    const { data: item, error } = await sb
      .from("menu_items")
      .update(updates)
      .eq("id", id)
      .eq("hotel_id", hotelId)
      .select("*")
      .single<MenuItem>();

    if (error) throw error;

    await logAudit({
      hotelId,
      userId: user.id,
      action: "UPDATE_MENU_ITEM",
      entityType: "menu_item",
      entityId: id,
      details: updates,
    });

    return NextResponse.json(mapMenuItem(item!));
  } catch (err) {
    return NextResponse.json(
      { error: isAuthError(err) ? (err as Error).message : "Unauthorized" },
      { status: getAuthErrorStatus(err, 401) }
    );
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { hotelId, user } = await requireHotelOwner();
    const { id } = await params;
    const sb = createAdminClient();

    const { data: existing } = await sb
      .from("menu_items")
      .select("id")
      .eq("id", id)
      .eq("hotel_id", hotelId)
      .maybeSingle();

    if (!existing) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    await sb.from("menu_items").delete().eq("id", id).eq("hotel_id", hotelId);

    await logAudit({
      hotelId,
      userId: user.id,
      action: "DELETE_MENU_ITEM",
      entityType: "menu_item",
      entityId: id,
      details: { itemId: id },
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    return NextResponse.json(
      { error: isAuthError(err) ? (err as Error).message : "Unauthorized" },
      { status: getAuthErrorStatus(err, 401) }
    );
  }
}
