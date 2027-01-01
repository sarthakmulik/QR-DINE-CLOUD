"use client";

import { useState, useEffect, useCallback } from "react";
import {
  Megaphone,
  Clock,
  ShieldCheck,
  Send,
  Loader2,
  Lock,
  Sparkles,
  RefreshCw,
  AlertTriangle,
  CheckCircle2,
} from "lucide-react";
import type { CustomOfferTemplateRow } from "@/lib/custom-offer-templates";

interface PromotionCampaign {
  id: string;
  title: string;
  coupon_code: string | null;
  discount_text?: string | null;
  custom_template_id?: string | null;
  meta_template_name?: string | null;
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
  const [providerType, setProviderType] = useState("platform");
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

  // Campaign send state (supports either fixed template or an APPROVED custom template)
  const [selectedCustomTemplateId, setSelectedCustomTemplateId] = useState<string>("");
  const [title, setTitle] = useState("");
  const [couponCode, setCouponCode] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const [audience, setAudience] = useState<"all_opted_in" | "repeat_2_plus" | "inactive_30_days">("all_opted_in");
  const [scheduledFor, setScheduledFor] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Custom Offer Template builder state (Own-WhatsApp only)
  const [customTemplates, setCustomTemplates] = useState<CustomOfferTemplateRow[]>([]);
  const [monthlyUsed, setMonthlyUsed] = useState(0);
  const [monthlyLimit, setMonthlyLimit] = useState(10);
  const [tplTitle, setTplTitle] = useState("");
  const [tplMessage, setTplMessage] = useState("");
  const [tplDiscount, setTplDiscount] = useState("");
  const [tplCoupon, setTplCoupon] = useState("");
  const [tplExpiry, setTplExpiry] = useState("");
  const [tplBusy, setTplBusy] = useState(false);
  const [tplFeedback, setTplFeedback] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);

  const loadData = useCallback(async (selectedAudience = audience) => {
    try {
      const [promoRes, customRes] = await Promise.all([
        fetch(`/api/hotel/whatsapp/promotions?audience=${encodeURIComponent(selectedAudience)}`, {
          cache: "no-store",
        }),
        fetch("/api/hotel/whatsapp/custom-offers", { cache: "no-store" }),
      ]);
      if (promoRes.ok) {
        const data = await promoRes.json();
        setFeatureEnabled(Boolean(data.featureEnabled));
        if (data.featureEnabled) {
          setHotelName(data.hotelName || "Restaurant");
          setHotelPromotionsEnabled(Boolean(data.hotelPromotionsEnabled));
          setProviderType(data.providerType || "platform");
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
      }
      if (customRes.ok) {
        const cData = await customRes.json();
        setCustomTemplates(Array.isArray(cData.templates) ? cData.templates : []);
        setMonthlyUsed(Number(cData.monthlyUsed || 0));
        setMonthlyLimit(Number(cData.monthlyLimit || 10));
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

  async function handleCreateCustomTemplate(e: React.FormEvent) {
    e.preventDefault();
    setTplBusy(true);
    setTplFeedback(null);
    try {
      const res = await fetch("/api/hotel/whatsapp/custom-offers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: tplTitle,
          messageText: tplMessage,
          discountText: tplDiscount,
          couponCode: tplCoupon || null,
          validUntil: tplExpiry,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setTplFeedback({ type: "error", text: data.error || "Failed to submit template" });
        return;
      }
      const created = data.template as CustomOfferTemplateRow;
      setTplFeedback({
        type: created.meta_status === "ERROR" || created.meta_status === "REJECTED" ? "error" : "success",
        text:
          created.meta_status === "APPROVED"
            ? `Template "${created.title}" is APPROVED and ready to send.`
            : created.meta_status === "PENDING"
              ? `Submitted "${created.title}" to Meta for approval (${created.meta_template_name}). Use Refresh Status to check approval.`
              : created.meta_rejection_reason || `Template status: ${created.meta_status}`,
      });
      setTplTitle("");
      setTplMessage("");
      setTplDiscount("");
      setTplCoupon("");
      await loadData(audience);
    } finally {
      setTplBusy(false);
    }
  }

  async function handleRefreshTemplate(id: string, retryIfMissing = false) {
    setRefreshingId(id);
    setTplFeedback(null);
    try {
      const res = await fetch(`/api/hotel/whatsapp/custom-offers/${id}/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ retryIfMissing }),
      });
      const data = await res.json();
      if (!res.ok) {
        setTplFeedback({ type: "error", text: data.error || "Could not check template status." });
        return;
      }
      await loadData(audience);
    } finally {
      setRefreshingId(null);
    }
  }

  async function handleSubmitCampaign(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/hotel/whatsapp/promotions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customTemplateId: selectedCustomTemplateId || null,
          title: selectedCustomTemplateId ? undefined : title,
          couponCode: selectedCustomTemplateId ? undefined : couponCode,
          validUntil: selectedCustomTemplateId ? undefined : validUntil,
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
      if (!selectedCustomTemplateId) {
        setTitle("");
        setCouponCode("");
      }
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

  const isOwnWhatsappConnected = providerType === "custom" && connectionStatus === "connected";
  const selectedCustomTpl =
    customTemplates.find((t) => t.id === selectedCustomTemplateId) || null;
  const approvedCustomTemplates = customTemplates.filter((t) => t.meta_status === "APPROVED");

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

      {/* Custom Offer Templates (Own-WhatsApp / Mode A only) */}
      <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-emerald-600" />
              Custom Offer Wording Templates (Own WhatsApp Only)
            </h2>
            <p className="text-xs text-gray-500 dark:text-zinc-400 mt-0.5">
              Each wording is validated against Meta rules, submitted to your connected WABA with an Unsubscribe button, and can be sent only once APPROVED.
            </p>
          </div>
          <span className="px-3 py-1 rounded-full bg-gray-100 dark:bg-zinc-800 text-xs font-semibold">
            Monthly Quota: {monthlyUsed} / {monthlyLimit}
          </span>
        </div>

        {!isOwnWhatsappConnected ? (
          <div className="rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 p-4 text-xs text-amber-800 dark:text-amber-200">
            Custom offer templates are only available when connected with <strong>My Own WhatsApp</strong> in Settings.
          </div>
        ) : (
          <form onSubmit={handleCreateCustomTemplate} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div>
                <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                  Title (Meta Header)
                </label>
                <input
                  type="text"
                  required
                  maxLength={60}
                  value={tplTitle}
                  onChange={(e) => setTplTitle(e.target.value)}
                  placeholder="Weekend Biryani Fest"
                  className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                  Discount
                </label>
                <input
                  type="text"
                  required
                  maxLength={40}
                  value={tplDiscount}
                  onChange={(e) => setTplDiscount(e.target.value)}
                  placeholder="20% OFF"
                  className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                  Coupon Code (Optional)
                </label>
                <input
                  type="text"
                  maxLength={24}
                  value={tplCoupon}
                  onChange={(e) => setTplCoupon(e.target.value)}
                  placeholder="BIRYANI20"
                  className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900 font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                  Expiry Date (IST)
                </label>
                <input
                  type="date"
                  required
                  value={tplExpiry}
                  onChange={(e) => setTplExpiry(e.target.value)}
                  className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                Offer Message Wording (use plain text, or place {`{{1}}`} cleanly inside text for customer name)
              </label>
              <textarea
                required
                rows={3}
                maxLength={700}
                value={tplMessage}
                onChange={(e) => setTplMessage(e.target.value)}
                placeholder="Enjoy freshly brewed masala chai and starters with your family dinner this weekend!"
                className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900"
              />
              <p className="text-[11px] text-gray-400 mt-1">
                Meta rules enforced before submit: no {`{{1}}`} at start/end, no links inside text, minimum 5 words, and an Unsubscribe button is always attached.
              </p>
            </div>

            {tplFeedback && (
              <div
                className={`rounded-xl px-4 py-2.5 text-xs font-medium border ${
                  tplFeedback.type === "success"
                    ? "bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-200"
                    : "bg-red-50 border-red-200 text-red-700 dark:bg-red-950/40 dark:border-red-800 dark:text-red-200"
                }`}
              >
                {tplFeedback.text}
              </div>
            )}

            <button
              type="submit"
              disabled={tplBusy || monthlyUsed >= monthlyLimit}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-gray-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-bold disabled:opacity-50"
            >
              {tplBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Submit Wording for Meta Approval
            </button>
          </form>
        )}

        {customTemplates.length > 0 && (
          <div className="border-t border-gray-100 dark:border-zinc-800 pt-4 space-y-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-gray-500">
              Submitted Custom Offer Templates
            </h3>
            <div className="divide-y divide-gray-100 dark:divide-zinc-800 border border-gray-200 dark:border-zinc-800 rounded-xl overflow-hidden">
              {customTemplates.map((t) => (
                <div
                  key={t.id}
                  className="p-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-xs bg-white dark:bg-[#16161A]"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-sm text-gray-900 dark:text-white">
                        {t.title}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full font-semibold ${
                          t.meta_status === "APPROVED"
                            ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300"
                            : t.meta_status === "REJECTED" || t.meta_status === "ERROR"
                              ? "bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300"
                              : "bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300"
                        }`}
                      >
                        {t.meta_status}
                      </span>
                      <span className="font-mono text-gray-400">{t.meta_template_name}</span>
                    </div>
                    <p className="text-gray-600 dark:text-zinc-300">
                      {t.discount_text}
                      {t.coupon_code ? ` • Code: ${t.coupon_code}` : ""} • Expires {t.valid_until} (IST)
                    </p>
                    {t.meta_rejection_reason && (
                      <p className="text-red-600 dark:text-red-400 flex items-center gap-1">
                        <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
                        <span>{t.meta_rejection_reason}</span>
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={refreshingId === t.id || !isOwnWhatsappConnected}
                      onClick={() => handleRefreshTemplate(t.id, t.meta_status === "ERROR")}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 dark:border-zinc-700 font-semibold hover:bg-gray-50 dark:hover:bg-zinc-800 disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${refreshingId === t.id ? "animate-spin" : ""}`}
                      />
                      {t.meta_status === "ERROR" ? "Check & Retry" : "Refresh Status"}
                    </button>

                    {t.meta_status === "APPROVED" && (
                      <button
                        type="button"
                        onClick={() => setSelectedCustomTemplateId(t.id)}
                        className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg font-semibold ${
                          selectedCustomTemplateId === t.id
                            ? "bg-emerald-600 text-white"
                            : "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                        }`}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {selectedCustomTemplateId === t.id ? "Selected" : "Use Offer"}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Send / Schedule Campaign */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <form
          onSubmit={handleSubmitCampaign}
          className="lg:col-span-2 bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-6 space-y-4"
        >
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-gray-100 dark:bg-zinc-800 font-semibold">
              <Clock className="w-3.5 h-3.5" />
              Window: 10:00–20:00 IST ({withinIstWindow ? "Open now" : "Outside hours — will schedule for 10:00 IST"})
            </span>
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 font-semibold">
              <ShieldCheck className="w-3.5 h-3.5" />
              {selectedCustomTpl
                ? `Custom: ${selectedCustomTpl.meta_status}`
                : `Default Template: ${promoTemplateStatus?.status || "Not synced"}`}
            </span>
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
              Template Source
            </label>
            <select
              value={selectedCustomTemplateId}
              onChange={(e) => setSelectedCustomTemplateId(e.target.value)}
              className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900"
            >
              <option value="">Default Pre-Approved Offer Template (qrdine_promo_offer_v1)</option>
              {approvedCustomTemplates.map((t) => (
                <option key={t.id} value={t.id}>
                  Approved Custom: {t.title} ({t.discount_text}, exp {t.valid_until})
                </option>
              ))}
            </select>
          </div>

          {!selectedCustomTpl && (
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
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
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

            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                Schedule Time (Optional — defaults to now / next 10:00 IST)
              </label>
              <input
                type="datetime-local"
                value={scheduledFor}
                onChange={(e) => setScheduledFor(e.target.value)}
                className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900"
              />
            </div>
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
              !isOwnWhatsappConnected ||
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
            {selectedCustomTpl ? (
              <>
                <p className="font-bold">{selectedCustomTpl.title}</p>
                <p className="whitespace-pre-line">{selectedCustomTpl.compiled_body}</p>
              </>
            ) : (
              <p>
                Hi Guest, here is a special offer for you from <strong>{hotelName}</strong>:{" "}
                <strong>{title || "20% Off Family Dinner"}</strong>. Please mention or enter the
                code <strong className="font-mono">{couponCode || "DINE20"}</strong> when you place
                your order to use this offer. The offer is valid until{" "}
                <strong>{validUntil || "2027-01-31"}</strong>, so do visit us before it ends. We look
                forward to serving you again.
              </p>
            )}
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
              <th className="text-left px-4 py-3">Code / Discount</th>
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
                  <td className="px-4 py-3 font-mono text-xs">
                    {c.coupon_code || c.discount_text || "—"}
                  </td>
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
