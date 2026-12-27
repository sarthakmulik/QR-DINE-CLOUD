"use client";

import React, { createContext, useContext, useEffect, useState, useCallback } from "react";

export type PlanType = "basic" | "pro" | "elite";

interface PlanContextType {
  currentPlan: PlanType;
  serviceType: string;
  hotelId: string;
  hotelLogo: string | null;
  attendanceQrToken: string | null;
  canAccess: (feature: string) => boolean;
  planLimit: (limit: string) => number | "unlimited";
  loading: boolean;
}

const PlanContext = createContext<PlanContextType | undefined>(undefined);

export function PlanProvider({
  children,
  hotelId,
  initialPlan,
  initialServiceType,
}: {
  children: React.ReactNode;
  hotelId: string;
  initialPlan?: string;
  initialServiceType?: string;
}) {
  const [plan, setPlan] = useState<PlanType>(
    (initialPlan?.toLowerCase() as PlanType) || "basic"
  );
  const [serviceType, setServiceType] = useState<string>(
    initialServiceType || "dine_in"
  );
  const [hotelLogo, setHotelLogo] = useState<string | null>(null);
  const [attendanceQrToken, setAttendanceQrToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const fetchLatestPlan = useCallback(async (showSpinner = false) => {
    if (!hotelId) return;
    if (showSpinner) setLoading(true);
    try {
      const res = await fetch("/api/hotel/profile");
      if (res.ok) {
        const data = await res.json();
        if (data && data.plan) {
          setPlan(data.plan.toLowerCase() as PlanType);
        }
        if (data && data.serviceType) {
          setServiceType(data.serviceType);
        }
        if (data && data.logo) {
          setHotelLogo(data.logo);
        }
        if (data && data.attendanceQrToken !== undefined) {
          setAttendanceQrToken(data.attendanceQrToken);
        }
      }
    } catch (err) {
      console.error("Error fetching hotel plan:", err);
    } finally {
      if (showSpinner) setLoading(false);
    }
  }, [hotelId]);

  useEffect(() => {
    if (!hotelId) return;
    fetchLatestPlan(true);

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        fetchLatestPlan(false);
      }
    };
    window.addEventListener("focus", handleVisibility);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("focus", handleVisibility);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [hotelId, fetchLatestPlan]);

  const canAccess = (feature: string): boolean => {
    const p = plan.toLowerCase();
    switch (feature) {
      case "kds_access":
      case "staff_management":
      case "discount_coupons":
      case "customer_feedback":
      case "csv_export":
        return p === "pro" || p === "elite";
      case "advanced_analytics":
        return p === "elite";
      default:
        return false;
    }
  };

  const planLimit = (limit: string): number | "unlimited" => {
    const p = plan.toLowerCase();
    switch (limit) {
      case "max_tables":
        if (p === "basic") return 5;
        if (p === "pro") return 20;
        return "unlimited";
      case "max_menu_items":
        if (p === "basic") return 20;
        if (p === "pro") return 50;
        return "unlimited";
      case "max_staff":
        if (p === "basic") return 0;
        if (p === "pro") return 5;
        return "unlimited";
      case "csv_export_limit":
        if (p === "basic") return 0;
        if (p === "pro") return 30;
        return "unlimited";
      default:
        return 0;
    }
  };

  return (
    <PlanContext.Provider value={{ currentPlan: plan, serviceType, hotelId, hotelLogo, attendanceQrToken, canAccess, planLimit, loading }}>
      {children}
    </PlanContext.Provider>
  );
}

export function usePlan() {
  const context = useContext(PlanContext);
  if (context === undefined) {
    throw new Error("usePlan must be used within a PlanProvider");
  }
  return context;
}
