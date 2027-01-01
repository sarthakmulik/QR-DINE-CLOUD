import { createClient } from "@/lib/supabase/server";
import type { AuthUser } from "@/lib/types";
import { findProfileForUser } from "@/lib/profile";
import { cookies, headers } from "next/headers";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyStaffToken } from "@/lib/staff-tokens";
import { cache } from "react";

export const SUPER_ADMIN_EMAIL = "sarthakmulik16@gmail.com";

export const getAuthUser = cache(async function (): Promise<AuthUser | null> {
  const supabase = await createClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const user = session?.user;

  if (!user?.email) {
    try {
      const cookieStore = await cookies();
      const staffSession = cookieStore.get("staff_session")?.value;
      if (staffSession) {
        const parsed = JSON.parse(staffSession);
        
        const verifiedStaffId = verifyStaffToken(parsed.signedToken);
        if (verifiedStaffId) {
          // Validate against DB to prevent cookie forgery
          const sb = createAdminClient();
          const { data: staff } = await sb
            .from("staff")
            .select("*, hotels(plan)")
            .eq("id", verifiedStaffId)
            .maybeSingle();

          if (staff) {
            return {
              id: staff.id,
              email: staff.email,
              name: staff.name,
              role: "staff",
              hotelId: staff.hotel_id,
              hotelPlan: (staff.hotels as any)?.plan || "basic",
            };
          }
        }
      }
    } catch {
      // Fallthrough
    }
    
    // Stateless Header Fallback (For Android Capacitor WebView which strictly drops cookies)
    try {
      const headersList = await headers();
      const staffIdToken = headersList.get("x-staff-id");
      if (staffIdToken) {
        const verifiedStaffId = verifyStaffToken(staffIdToken);
        if (verifiedStaffId) {
          const sb = createAdminClient();
          const { data: staff } = await sb
            .from("staff")
            .select("*, hotels(plan)")
            .eq("id", verifiedStaffId)
            .maybeSingle();

          if (staff) {
            return {
              id: staff.id,
              email: staff.email,
              name: staff.name,
              role: "staff",
              hotelId: staff.hotel_id,
              hotelPlan: (staff.hotels as any)?.plan || "basic",
            };
          }
        }
      }
    } catch {
      // Fallthrough
    }

    return null;
  }
  const profile = await findProfileForUser(user.id, user.email);

  if (!profile) return null;

  const cookieStore = await cookies();
  const impersonateHotelId = cookieStore.get("impersonate_hotel_id")?.value;

  if (profile.role === "superadmin" && impersonateHotelId) {
    const sb = createAdminClient();
    const { data: hotel } = await sb
      .from("hotels")
      .select("plan")
      .eq("id", impersonateHotelId)
      .maybeSingle();

    if (hotel) {
      return {
        id: user.id,
        email: user.email,
        name: profile.name,
        role: "hotel_owner",
        hotelId: impersonateHotelId,
        hotelPlan: hotel.plan || "basic",
        isImpersonating: true,
        originalAdminId: user.id,
      };
    }
  }

  // Franchise Context Switcher for Hotel Owners
  if (profile.role === "hotel_owner") {
    const activeHotelId = cookieStore.get("active_hotel_id")?.value;
    
    if (activeHotelId && activeHotelId !== profile.hotel_id) {
      try {
        const sb = createAdminClient();
        
        // 1. Get organizations the user belongs to
        const { data: members } = await sb
          .from("organization_members")
          .select("organization_id")
          .eq("user_id", user.id);
          
        if (members && members.length > 0) {
          const orgIds = members.map(m => m.organization_id);
          
          // 2. Validate the requested hotel belongs to one of their organizations
          const { data: requestedHotel } = await sb
            .from("hotels")
            .select("id, plan, organization_id")
            .eq("id", activeHotelId)
            .in("organization_id", orgIds)
            .maybeSingle();
            
          if (requestedHotel) {
            return {
              id: user.id,
              email: user.email,
              name: profile.name,
              role: profile.role,
              hotelId: requestedHotel.id,
              hotelPlan: requestedHotel.plan || "basic",
            };
          }
        }
      } catch (err) {
        console.error("Context switch auth error:", err);
        // Safe fallthrough to default primary hotel
      }
    }
  }

  return {
    id: user.id,
    email: user.email,
    name: profile.name,
    role: profile.role,
    hotelId: profile.hotel_id,
    hotelPlan: (profile as any).hotels?.plan || "basic",
  };
});

export async function requireSuperAdmin() {
  const user = await getAuthUser();
  if (!user || user.role !== "superadmin") {
    throw new Error("Unauthorized");
  }
  return user;
}

export async function requireHotelAccess(hotelId?: string) {
  const user = await getAuthUser();
  if (!user) throw new Error("Unauthorized");

  if (user.role === "superadmin") {
    throw new Error("Super admin cannot access hotel panel");
  }

  if (user.role !== "hotel_owner" && user.role !== "staff") {
    throw new Error("Unauthorized");
  }

  const targetHotelId = hotelId || user.hotelId;
  if (!targetHotelId || user.hotelId !== targetHotelId) {
    throw new Error("Forbidden");
  }

  return { user, hotelId: targetHotelId, hotelPlan: user.hotelPlan || "basic" };
}

export async function requireHotelOwner(hotelId?: string) {
  const user = await getAuthUser();
  if (!user) throw new Error("Unauthorized");

  if (user.role === "superadmin") {
    throw new Error("Super admin cannot access hotel panel");
  }

  if (user.role !== "hotel_owner") {
    throw new Error("Forbidden");
  }

  const targetHotelId = hotelId || user.hotelId;
  if (!targetHotelId || user.hotelId !== targetHotelId) {
    throw new Error("Forbidden");
  }

  return { user, hotelId: targetHotelId, hotelPlan: user.hotelPlan || "basic" };
}

export function isAuthError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.message === "Unauthorized" ||
    err.message === "Forbidden" ||
    err.message === "Super admin cannot access hotel panel"
  );
}

export function getAuthErrorStatus(err: unknown, fallback = 500): number {
  if (err instanceof Error) {
    if (err.message === "Unauthorized") return 401;
    if (err.message === "Forbidden" || err.message === "Super admin cannot access hotel panel") {
      return 403;
    }
  }
  return fallback;
}
