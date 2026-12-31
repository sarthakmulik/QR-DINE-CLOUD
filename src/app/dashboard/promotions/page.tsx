"use client";

import { useState, useEffect, useCallback } from "react";
import { Megaphone, Clock, ShieldCheck, Send, Loader2, Lock } from "lucide-react";

interface PromotionCampaign {
  id: string;
  title: string;
  coupon_code: string;
  valid_until: string;
  audience: string;
  status: string;
  scheduled_for: string;
  total_eligible: number;
  total_queued: number;
  created_at: string;
}

export default function PromotionsPage() {
  const [loading, setLoading] = useState(true);
  const [featureEnabled, setFeatureEnabled] = useState(false);
  const [hotelName, setHotelName] = useState("Restaurant");
  const [hotelPromotionsEnabled, setHotelPromotionsEnabled] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState("disconnected");
  const [promoTemplateStatus, setPromoTemplateStatus] = useState<any>(null);
  const [withinIstWindow, setWithinIstWindow] = useState(true);
  const [audienceStats, setAudienceStats] = useState({
    totalOptedIn: 0,
    audienceMatched: 0,
    weeklyCappedCount: 0,
    eligibleCount: 0,
  });
  const [campaigns, setCampaigns] = useState<PromotionCampaign[]>([]);

  const [title, setTitle] = useState("");
  const [couponCode, setCouponCode] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const [audience, setAudience] = useState<"all_opted_in" | "repeat_2_plus" | "inactive_30_days">("all_opted_in");
  const [scheduledFor, setScheduledFor] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; text: string } | null>(null);

  const loadData = useCallback(async (selectedAudience = audience) => {
    try {
      const res = await fetch(
        `/api/hotel/whatsapp/promotions?audience=${encodeURIComponent(selectedAudience)}`,
        { cache: "no-store" }
      );
      if (!res.ok) return;
      const data = await res.json();
      setFeatureEnabled(Boolean(data.featureEnabled));
      if (data.featureEnabled) {
        setHotelName(data.hotelName || "Restaurant");
        setHotelPromotionsEnabled(Boolean(data.hotelPromotionsEnabled));
        setConnectionStatus(data.connectionStatus || "disconnected");
        setPromoTemplateStatus(data.promoTemplateStatus || null);
        setWithinIstWindow(Boolean(data.withinIstWindow));
        setAudienceStats({
          totalOptedIn: data.audience?.totalOptedIn || 0,
          audienceMatched: data.audience?.audienceMatched || 0,
          weeklyCappedCount: data.audience?.weeklyCappedCount || 0,
          eligibleCount: data.audience?.eligibleCount || 0,
        });
        setCampaigns(data.campaigns || []);
      }
    } finally {
      setLoading(false);
    }
  }, [audience]);

  useEffect(() => {
    loadData(audience);
  }, [audience, loadData]);

  async function handleToggle(next: boolean) {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/hotel/whatsapp/promotions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "toggle", enabled: next }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ type: "error", text: data.error || "Could not update toggle" });
        return;
      }
      setHotelPromotionsEnabled(Boolean(data.hotelPromotionsEnabled));
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/hotel/whatsapp/promotions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          couponCode,
          validUntil,
          audience,
          scheduledFor: scheduledFor ? new Date(scheduledFor).toISOString() : null,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ type: "error", text: data.error || "Failed to queue campaign" });
        return;
      }
      setFeedback({
        type: "success",
        text: data.deferredOutsideIst
          ? `Campaign scheduled for 10:00 IST (${data.queuedCount} opted-in customer(s)).`
          : `Queued promotion for ${data.queuedCount} opted-in customer(s).`,
      });
      setTitle("");
      setCouponCode("");
      setScheduledFor("");
      await loadData(audience);
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <div className="p-8 text-sm text-gray-500 flex items-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading WhatsApp Promotions...
      </div>
    );
  }

  if (!featureEnabled) {
    return (
      <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-10 text-center space-y-3 max-w-xl mx-auto mt-8">
        <Lock className="w-8 h-8 text-gray-400 mx-auto" />
        <h1 className="text-lg font-bold text-gray-900 dark:text-white">
          WhatsApp Promotions Disabled
        </h1>
        <p className="text-sm text-gray-500 dark:text-zinc-400">
          Promotional campaigns are behind a feature flag and turned off by default.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2">
            <Megaphone className="w-6 h-6 text-emerald-600" />
            WhatsApp Promotions
          </h1>
          <p className="text-sm text-gray-500 dark:text-zinc-400">
            Send approved promotional offers only to customers who opted in. Max 2 per customer per week, 10:00–20:00 IST.
          </p>
        </div>

        <label className="inline-flex items-center gap-2.5 bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-xl px-4 py-2.5 text-sm font-semibold cursor-pointer">
          <input
            type="checkbox"
            checked={hotelPromotionsEnabled}
            disabled={busy}
            onChange={(e) => handleToggle(e.target.checked)}
            className="h-4 w-4 rounded text-emerald-600"
          />
          Enable customer opt-in &amp; promos
        </label>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <form
          onSubmit={handleSubmit}
          className="lg:col-span-2 bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-6 space-y-4"
        >
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-gray-100 dark:bg-zinc-800 font-semibold">
              <Clock className="w-3.5 h-3.5" />
              Window: 10:00–20:00 IST ({withinIstWindow ? "Open now" : "Outside hours — will schedule for 10:00 IST"})
            </span>
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 font-semibold">
              <ShieldCheck className="w-3.5 h-3.5" />
              Template: {promoTemplateStatus?.status || "Not synced"}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                Offer Summary
              </label>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="20% Off Family Dinner"
                className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                Coupon Code
              </label>
              <input
                type="text"
                required
                value={couponCode}
                onChange={(e) => setCouponCode(e.target.value)}
                placeholder="DINE20"
                className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900 font-mono"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                Valid Until (Date)
              </label>
              <input
                type="date"
                required
                value={validUntil}
                onChange={(e) => setValidUntil(e.target.value)}
                className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                Audience
              </label>
              <select
                value={audience}
                onChange={(e) => setAudience(e.target.value as any)}
                className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900"
              >
                <option value="all_opted_in">All opted-in customers</option>
                <option value="repeat_2_plus">Repeat customers (2+ visits)</option>
                <option value="inactive_30_days">Inactive 30+ days</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
              Schedule Time (Optional — defaults to now / next 10:00 IST)
            </label>
            <input
              type="datetime-local"
              value={scheduledFor}
              onChange={(e) => setScheduledFor(e.target.value)}
              className="w-full sm:w-72 border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900"
            />
          </div>

          <div className="bg-gray-50 dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-xl p-3 text-xs space-y-1">
            <div className="font-bold text-gray-800 dark:text-zinc-200">
              Eligible recipients: {audienceStats.eligibleCount}
            </div>
            <div className="text-gray-500">
              Opted-in total: {audienceStats.totalOptedIn} • Matched segment: {audienceStats.audienceMatched} • Excluded by 2/week cap: {audienceStats.weeklyCappedCount}
            </div>
          </div>

          {feedback && (
            <div
              className={`rounded-xl px-4 py-2.5 text-xs font-medium border ${
                feedback.type === "success"
                  ? "bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-200"
                  : "bg-red-50 border-red-200 text-red-700 dark:bg-red-950/40 dark:border-red-800 dark:text-red-200"
              }`}
            >
              {feedback.text}
            </div>
          )}

          <button
            type="submit"
            disabled={
              busy ||
              !hotelPromotionsEnabled ||
              connectionStatus !== "connected" ||
              audienceStats.eligibleCount === 0
            }
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-bold"
          >
            <Send className="w-4 h-4" />
            {withinIstWindow ? "Send / Queue Campaign" : "Schedule for 10:00 IST"}
          </button>
        </form>

        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-6 space-y-3">
          <h2 className="font-bold text-sm text-gray-900 dark:text-white">
            Live Message Preview
          </h2>
          <div className="rounded-2xl bg-emerald-50/70 dark:bg-zinc-900 border border-emerald-200/70 dark:border-zinc-800 p-4 text-xs leading-relaxed space-y-3 text-gray-800 dark:text-zinc-200">
            <p>
              Hi Guest, here is a special offer for you from <strong>{hotelName}</strong>:{" "}
              <strong>{title || "20% Off Family Dinner"}</strong>. Please mention or enter the code{" "}
              <strong className="font-mono">{couponCode || "DINE20"}</strong> when you place your
              order to use this offer. The offer is valid until{" "}
              <strong>{validUntil || "2027-01-31"}</strong>, so do visit us before it ends. We look
              forward to serving you again.
            </p>
            <div className="pt-2 border-t border-emerald-200/60 dark:border-zinc-800 text-center font-semibold text-emerald-700 dark:text-emerald-400">
              Unsubscribe (random opaque link)
            </div>
          </div>
        </div>
      </div>

      <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-gray-100 dark:border-zinc-800 font-bold text-sm">
          Recent Campaigns
        </div>
        <table className="w-full text-sm">
          <thead className="bg-gray-50 dark:bg-zinc-900/50 text-xs text-gray-500 uppercase">
            <tr>
              <th className="text-left px-4 py-3">Offer</th>
              <th className="text-left px-4 py-3">Code</th>
              <th className="text-left px-4 py-3">Valid Until</th>
              <th className="text-left px-4 py-3">Queued</th>
              <th className="text-left px-4 py-3">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
            {campaigns.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-gray-500">
                  No campaigns created yet.
                </td>
              </tr>
            ) : (
              campaigns.map((c) => (
                <tr key={c.id}>
                  <td className="px-4 py-3 font-medium">{c.title}</td>
                  <td className="px-4 py-3 font-mono text-xs">{c.coupon_code}</td>
                  <td className="px-4 py-3">{c.valid_until}</td>
                  <td className="px-4 py-3">{c.total_queued}</td>
                  <td className="px-4 py-3 capitalize">{c.status}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
