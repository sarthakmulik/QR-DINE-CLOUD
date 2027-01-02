"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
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
  Smartphone,
  Users,
  ArrowRight,
  ArrowLeft,
  UserPlus,
  Settings,
  Check,
  Info,
} from "lucide-react";
import {
  clearPendingIdempotencyKey,
  getOrCreatePendingIdempotencyKey,
  type PendingIdempotencyEntry,
} from "@/lib/client-idempotency";
import type { CustomOfferTemplateRow } from "@/lib/custom-offer-templates";
import { usePlan } from "@/lib/contexts/plan-context";
import { PlanUpgradePaywall } from "@/components/dashboard/plan-upgrade-paywall";
import { ELITE_PLAN_BENEFITS } from "@/lib/plan-enforcement";
import {
  CUSTOMER_NAME_TOKEN,
  OFFER_EXAMPLE_PRESETS,
  formatReadableIstDate,
  getDefaultFutureDateIst,
  getFriendlyTemplateStatus,
  getOfferDraftWarning,
  renderPhonePreviewBody,
  sanitizeOfferCopyForOwner,
  toBackendOfferMessage,
  toDisplayOfferMessage,
  type OfferExamplePreset,
} from "@/lib/offer-wizard-helpers";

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

type WizardStep = 1 | 2 | 3 | 4 | 5;
type OfferMode = "custom" | "quick";

const WIZARD_STEPS: Array<{ step: WizardStep; title: string }> = [
  { step: 1, title: "Write" },
  { step: 2, title: "Preview" },
  { step: 3, title: "Approval" },
  { step: 4, title: "Audience" },
  { step: 5, title: "Send" },
];

export default function PromotionsPage() {
  const { canAccess } = usePlan();
  const hasOffersAccess = canAccess("whatsapp_offers");
  const [loading, setLoading] = useState(true);
  const [featureEnabled, setFeatureEnabled] = useState(false);
  const [envDisabled, setEnvDisabled] = useState(false);
  const [hotelName, setHotelName] = useState("Your Restaurant");
  const [hotelPromotionsEnabled, setHotelPromotionsEnabled] = useState(false);
  const [providerType, setProviderType] = useState("platform");
  const [connectionStatus, setConnectionStatus] = useState("disconnected");
  const [whatsappPaused, setWhatsappPaused] = useState(false);
  const [promoTemplateStatus, setPromoTemplateStatus] = useState<any>(null);
  const [withinIstWindow, setWithinIstWindow] = useState(true);
  const [audienceStats, setAudienceStats] = useState({
    totalOptedIn: 0,
    audienceMatched: 0,
    weeklyCappedCount: 0,
    eligibleCount: 0,
  });
  const [campaigns, setCampaigns] = useState<PromotionCampaign[]>([]);

  // Wizard navigation
  const [currentStep, setCurrentStep] = useState<WizardStep>(1);
  const [offerMode, setOfferMode] = useState<OfferMode>("custom");
  const messageInputRef = useRef<HTMLTextAreaElement | null>(null);
  const sendingCampaignRef = useRef(false);
  const pendingCampaignKeyRef = useRef<PendingIdempotencyEntry | null>(null);

  // Custom offer writing state
  const [tplTitle, setTplTitle] = useState("");
  const [tplMessage, setTplMessage] = useState("");
  const [tplDiscount, setTplDiscount] = useState("");
  const [tplCoupon, setTplCoupon] = useState("");
  const [tplExpiry, setTplExpiry] = useState(() => getDefaultFutureDateIst(7));
  const [tplBusy, setTplBusy] = useState(false);
  const [tplFeedback, setTplFeedback] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);

  // Quick pre-approved template fallback state (only if already approved)
  const [quickTitle, setQuickTitle] = useState("");
  const [quickCoupon, setQuickCoupon] = useState("");
  const [quickExpiry, setQuickExpiry] = useState(() => getDefaultFutureDateIst(7));

  // Campaign selection & send state
  const [customTemplates, setCustomTemplates] = useState<CustomOfferTemplateRow[]>([]);
  const [monthlyUsed, setMonthlyUsed] = useState(0);
  const [monthlyLimit, setMonthlyLimit] = useState(10);
  const [selectedCustomTemplateId, setSelectedCustomTemplateId] = useState<string>("");
  const [audience, setAudience] = useState<"all_opted_in" | "repeat_2_plus" | "inactive_30_days">("all_opted_in");
  const [scheduleMode, setScheduleMode] = useState<"now" | "later">("now");
  const [scheduledFor, setScheduledFor] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; text: string } | null>(null);

  const loadData = useCallback(
    async (selectedAudience = audience) => {
      if (!hasOffersAccess) {
        setLoading(false);
        return;
      }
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
          setEnvDisabled(Boolean(data.envDisabled));
          setHotelName(data.hotelName || "Your Restaurant");
          setHotelPromotionsEnabled(Boolean(data.hotelPromotionsEnabled));
          setProviderType(data.providerType || "platform");
          setConnectionStatus(data.connectionStatus || "disconnected");
          setWhatsappPaused(Boolean(data.whatsappPaused));

          if (data.featureEnabled) {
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
          const list = Array.isArray(cData.templates) ? (cData.templates as CustomOfferTemplateRow[]) : [];
          setCustomTemplates(list);
          setMonthlyUsed(Number(cData.monthlyUsed || 0));
          setMonthlyLimit(Number(cData.monthlyLimit || 10));
        }
      } finally {
        setLoading(false);
      }
    },
    [audience, hasOffersAccess]
  );

  useEffect(() => {
    loadData(audience);
  }, [audience, loadData]);

  if (!hasOffersAccess) {
    return (
      <PlanUpgradePaywall
        featureName="WhatsApp Offers"
        requiredPlan="Elite"
        description="Write promotional WhatsApp offers, preview them on a phone, submit wording for approval, and reach opted-in diners."
        benefits={ELITE_PLAN_BENEFITS}
      />
    );
  }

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
        setFeedback({ type: "error", text: sanitizeOfferCopyForOwner(data.error) || "Could not update toggle" });
        return;
      }
      setHotelPromotionsEnabled(Boolean(data.hotelPromotionsEnabled));
    } finally {
      setBusy(false);
    }
  }

  function applyExample(preset: OfferExamplePreset) {
    setOfferMode("custom");
    setTplTitle(preset.title);
    setTplMessage(preset.messageText);
    setTplDiscount(preset.discountText);
    setTplCoupon(preset.couponCode);
    setTplExpiry(getDefaultFutureDateIst(preset.defaultDaysValid));
    setQuickTitle(`${preset.discountText} — ${preset.title}`);
    setQuickCoupon(preset.couponCode || "SAVE");
    setQuickExpiry(getDefaultFutureDateIst(preset.defaultDaysValid));
    setTplFeedback(null);
  }

  function insertCustomerNameToken() {
    const el = messageInputRef.current;
    if (!el) {
      setTplMessage((prev) =>
        prev.includes(CUSTOMER_NAME_TOKEN)
          ? prev
          : prev.trim().length > 0
            ? `${prev.trim()} ${CUSTOMER_NAME_TOKEN}`
            : `Hi ${CUSTOMER_NAME_TOKEN}, `
      );
      return;
    }

    const start = el.selectionStart ?? tplMessage.length;
    const end = el.selectionEnd ?? tplMessage.length;
    const before = tplMessage.slice(0, start);
    const after = tplMessage.slice(end);
    const prefix = before.length === 0 ? "Hi " : /\s$/.test(before) ? "" : " ";
    const suffix = after.length === 0 ? ", " : /^\s/.test(after) ? "" : " ";
    const inserted = `${prefix}${CUSTOMER_NAME_TOKEN}${suffix}`;
    const next = `${before}${inserted}${after}`;
    setTplMessage(next);

    requestAnimationFrame(() => {
      el.focus();
      const cursor = before.length + inserted.length;
      el.setSelectionRange(cursor, cursor);
    });
  }

  async function handleSubmitForApproval() {
    setTplBusy(true);
    setTplFeedback(null);
    try {
      const res = await fetch("/api/hotel/whatsapp/custom-offers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: tplTitle,
          messageText: toBackendOfferMessage(tplMessage),
          discountText: tplDiscount,
          couponCode: tplCoupon || null,
          validUntil: tplExpiry,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setTplFeedback({
          type: "error",
          text: sanitizeOfferCopyForOwner(data.error) || "Could not submit your offer for approval.",
        });
        return;
      }
      const created = data.template as CustomOfferTemplateRow;
      setOfferMode("custom");
      if (created.meta_status === "APPROVED") {
        setSelectedCustomTemplateId(created.id);
      }
      setTplFeedback({
        type: created.meta_status === "ERROR" || created.meta_status === "REJECTED" ? "error" : "success",
        text:
          created.meta_status === "APPROVED"
            ? `Your offer "${created.title}" is approved and ready to send!`
            : created.meta_status === "PENDING"
              ? `Sent "${created.title}" for WhatsApp review. Click Check Approval in a minute or two.`
              : sanitizeOfferCopyForOwner(created.meta_rejection_reason) || `Status: ${created.meta_status}`,
      });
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
        setTplFeedback({
          type: "error",
          text: sanitizeOfferCopyForOwner(data.error) || "Could not check approval status right now.",
        });
        return;
      }
      if (data?.template?.meta_status === "APPROVED") {
        setSelectedCustomTemplateId(data.template.id);
        setOfferMode("custom");
        setTplFeedback({
          type: "success",
          text: `"${data.template.title}" is now approved! Click Next to pick your audience.`,
        });
      }
      await loadData(audience);
    } finally {
      setRefreshingId(null);
    }
  }

  async function handleSendCampaign() {
    if (sendingCampaignRef.current || busy) return;
    sendingCampaignRef.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      const usingCustom = offerMode === "custom" && Boolean(selectedCustomTemplateId);
      const isoSchedule =
        scheduleMode === "later" && scheduledFor
          ? new Date(scheduledFor).toISOString()
          : null;
      const fingerprint = JSON.stringify({
        customTemplateId: usingCustom ? selectedCustomTemplateId : null,
        title: usingCustom ? null : quickTitle.trim(),
        couponCode: usingCustom ? null : quickCoupon.trim(),
        validUntil: usingCustom ? null : quickExpiry,
        audience,
        scheduledFor: isoSchedule,
      });
      const idempotencyKey = getOrCreatePendingIdempotencyKey(pendingCampaignKeyRef, fingerprint);

      const res = await fetch("/api/hotel/whatsapp/promotions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idempotencyKey,
          customTemplateId: usingCustom ? selectedCustomTemplateId : null,
          title: usingCustom ? undefined : quickTitle,
          couponCode: usingCustom ? undefined : quickCoupon,
          validUntil: usingCustom ? undefined : quickExpiry,
          audience,
          scheduledFor: isoSchedule,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({
          type: "error",
          text: sanitizeOfferCopyForOwner(data.error) || "Could not send this offer.",
        });
        return;
      }
      clearPendingIdempotencyKey(pendingCampaignKeyRef);
      setFeedback({
        type: "success",
        text: data.deferredOutsideIst
          ? `Scheduled for 10:00 AM IST (${data.queuedCount} customer${data.queuedCount === 1 ? "" : "s"}).`
          : `Offer queued for ${data.queuedCount} customer${data.queuedCount === 1 ? "" : "s"}!`,
      });
      setScheduledFor("");
      await loadData(audience);
    } finally {
      sendingCampaignRef.current = false;
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <div className="p-6 text-sm text-gray-500 flex items-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading WhatsApp Offers...
      </div>
    );
  }

  const isOwnWhatsappConnected =
    providerType === "custom" && connectionStatus === "connected" && !whatsappPaused;

  // Locked Screen (Requirement #2: always visible in sidebar; explain clearly WHY + WHAT TO DO)
  if (!featureEnabled) {
    return (
      <div className="max-w-2xl mx-auto mt-4 space-y-4">
        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-6 sm:p-8 space-y-5">
          <div className="flex items-start gap-3.5">
            <div className="w-11 h-11 rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 flex items-center justify-center shrink-0">
              <Lock className="w-5 h-5 text-amber-600 dark:text-amber-400" />
            </div>
            <div className="min-w-0">
              <h1 className="text-xl font-bold text-gray-900 dark:text-white">
                WhatsApp Offers is Locked
              </h1>
              <p className="text-sm text-gray-600 dark:text-zinc-300 mt-1">
                Promotional WhatsApp offers for <strong>{hotelName}</strong> are currently turned off at the platform level.
              </p>
            </div>
          </div>

          <div className="rounded-xl bg-gray-50 dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 p-4 space-y-2.5 text-sm">
            <p className="font-semibold text-gray-900 dark:text-white">What to do to unlock Offers:</p>
            <ol className="list-decimal list-inside space-y-1.5 text-gray-600 dark:text-zinc-300">
              <li>
                Ask QR Dine support or your administrator to turn on <strong>WhatsApp Offers</strong> for{" "}
                <strong>{hotelName}</strong>
                {envDisabled ? " (the server promotion switch is currently off)" : ""}.
              </li>
              <li>
                {isOwnWhatsappConnected ? (
                  <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                    Your own WhatsApp number is already connected and ready!
                  </span>
                ) : (
                  <>
                    Connect your restaurant&apos;s own WhatsApp number in{" "}
                    <Link href="/dashboard/settings" className="underline font-semibold text-brand-600">
                      Settings
                    </Link>
                    {whatsappPaused ? " and unpause sending" : ""}.
                  </>
                )}
              </li>
              <li>Once enabled, return here to write, preview, get quick approval, and send offers to opted-in guests.</li>
            </ol>
          </div>

          <div className="flex flex-wrap gap-2.5">
            <Link
              href="/dashboard/settings"
              className="inline-flex items-center gap-2 min-h-[44px] px-4 py-2.5 rounded-xl bg-brand-600 hover:bg-brand-700 text-white text-sm font-semibold"
            >
              <Settings className="w-4 h-4" />
              Open Settings
            </Link>
            <Link
              href="/dashboard/customers"
              className="inline-flex items-center gap-2 min-h-[44px] px-4 py-2.5 rounded-xl border border-gray-200 dark:border-zinc-700 text-sm font-semibold text-gray-700 dark:text-zinc-200 hover:bg-gray-50 dark:hover:bg-zinc-800"
            >
              View Customers
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const selectedCustomTpl =
    customTemplates.find((t) => t.id === selectedCustomTemplateId) || null;
  const approvedCustomTemplates = customTemplates.filter((t) => t.meta_status === "APPROVED");
  const quickTemplateApproved = promoTemplateStatus?.status === "APPROVED";
  const draftWarning = getOfferDraftWarning(tplMessage);

  const canProceedFromWrite =
    offerMode === "quick"
      ? Boolean(quickTitle.trim() && quickCoupon.trim() && quickExpiry)
      : Boolean(
          tplTitle.trim().length >= 3 &&
            tplDiscount.trim().length >= 2 &&
            tplExpiry &&
            tplMessage.trim().length >= 5 &&
            !draftWarning
        );

  const hasApprovedSelection =
    (offerMode === "custom" && Boolean(selectedCustomTpl && selectedCustomTpl.meta_status === "APPROVED")) ||
    (offerMode === "quick" && quickTemplateApproved && Boolean(quickTitle.trim() && quickCoupon.trim() && quickExpiry));

  const previewBodyText =
    offerMode === "custom"
      ? selectedCustomTpl && currentStep >= 4
        ? selectedCustomTpl.compiled_body.replace(/\{\{\s*1\s*\}\}/g, "Asha")
        : renderPhonePreviewBody({
            hotelName,
            messageText: tplMessage,
            discountText: tplDiscount,
            couponCode: tplCoupon,
            validUntil: tplExpiry,
            sampleGuestName: "Asha",
          })
      : `Hi Asha, here is a special offer for you from ${hotelName}: ${
          quickTitle || "20% Off Family Dinner"
        }. Please mention or enter the code ${
          quickCoupon || "DINE20"
        } when you place your order to use this offer. The offer is valid until ${formatReadableIstDate(
          quickExpiry
        )}, so do visit us before it ends. We look forward to serving you again.`;

  const previewTitleText =
    offerMode === "custom"
      ? (selectedCustomTpl && currentStep >= 4 ? selectedCustomTpl.title : tplTitle) || "Special Restaurant Offer"
      : quickTitle || "Special Offer";

  return (
    <div className="space-y-6 max-w-5xl mx-auto">
      {/* Header + Guest Opt-in Toggle */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
            <Megaphone className="w-6 h-6 text-emerald-600 shrink-0" />
            <span>WhatsApp Offers</span>
          </h1>
          <p className="text-sm text-gray-500 dark:text-zinc-400 mt-1">
            Send approved offers to guests who agreed to hear from {hotelName}. Delivered cleanly between 10:00 AM and 8:00 PM (max 2 per week).
          </p>
        </div>

        <label className="inline-flex items-center gap-2.5 bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-xl px-4 py-2.5 min-h-[44px] text-sm font-semibold cursor-pointer shrink-0">
          <input
            type="checkbox"
            checked={hotelPromotionsEnabled}
            disabled={busy}
            onChange={(e) => handleToggle(e.target.checked)}
            className="h-4 w-4 rounded text-emerald-600"
          />
          <span>Turn on guest offers</span>
        </label>
      </div>

      {/* Clear Readiness Banners if restaurant side isn't connected or toggled on */}
      {!isOwnWhatsappConnected && (
        <div className="rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-start gap-3 text-sm text-amber-900 dark:text-amber-200">
            <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5 text-amber-600" />
            <div>
              <p className="font-bold">
                {whatsappPaused
                  ? "Your WhatsApp sending is paused"
                  : "Connect your restaurant's WhatsApp number first"}
              </p>
              <p className="text-xs mt-0.5 opacity-90">
                {whatsappPaused
                  ? "Resume WhatsApp in Settings before submitting or sending offers."
                  : "You can still write and preview your offer here, then connect WhatsApp in Settings to get approval and send."}
              </p>
            </div>
          </div>
          <Link
            href="/dashboard/settings"
            className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shrink-0"
          >
            <Settings className="w-4 h-4" />
            Go to Settings
          </Link>
        </div>
      )}

      {isOwnWhatsappConnected && !hotelPromotionsEnabled && (
        <div className="rounded-2xl bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="text-sm text-blue-900 dark:text-blue-200">
            <p className="font-bold">Guest offers toggle is currently OFF</p>
            <p className="text-xs mt-0.5 opacity-90">
              Turn it on above to collect unticked guest opt-ins when diners order and to send campaigns.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => handleToggle(true)}
            className="min-h-[44px] px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shrink-0"
          >
            Turn On Offers
          </button>
        </div>
      )}

      {/* 5-Step Progress Bar */}
      <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-3 sm:p-4">
        <div className="grid grid-cols-5 gap-1.5 sm:gap-3">
          {WIZARD_STEPS.map((item) => {
            const active = currentStep === item.step;
            const completed = currentStep > item.step;
            return (
              <button
                key={item.step}
                type="button"
                onClick={() => setCurrentStep(item.step)}
                className={`flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-2 min-h-[44px] px-1.5 sm:px-3 py-2 rounded-xl text-[11px] sm:text-xs font-bold transition-colors ${
                  active
                    ? "bg-emerald-600 text-white shadow-sm"
                    : completed
                      ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                      : "bg-gray-100 text-gray-600 dark:bg-zinc-900 dark:text-zinc-400 hover:bg-gray-200 dark:hover:bg-zinc-800"
                }`}
              >
                <span
                  className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] shrink-0 ${
                    active
                      ? "bg-white/20 text-white"
                      : completed
                        ? "bg-emerald-600 text-white"
                        : "bg-gray-200 dark:bg-zinc-800 text-gray-700 dark:text-zinc-300"
                  }`}
                >
                  {completed ? <Check className="w-3 h-3" /> : item.step}
                </span>
                <span className="truncate max-w-full">{item.title}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* STEP 1: WRITE */}
      {currentStep === 1 && (
        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-4 sm:p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold text-gray-900 dark:text-white">
                Step 1: Write Your Offer
              </h2>
              <p className="text-xs text-gray-500 dark:text-zinc-400 mt-0.5">
                Start from an example below or write your own message in simple words.
              </p>
            </div>
            {approvedCustomTemplates.length > 0 && (
              <button
                type="button"
                onClick={() => setCurrentStep(3)}
                className="inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3.5 py-2 rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-xs font-bold text-emerald-700 dark:text-emerald-300 shrink-0"
              >
                Reuse an Approved Offer ({approvedCustomTemplates.length})
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Ready Examples */}
          <div className="space-y-2">
            <p className="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-zinc-400">
              Ready Examples (Tap to Fill)
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {OFFER_EXAMPLE_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => applyExample(preset)}
                  className="text-left p-3.5 rounded-xl border border-gray-200 dark:border-zinc-800 hover:border-emerald-400 dark:hover:border-emerald-600 bg-gray-50/70 dark:bg-zinc-900/60 transition-colors"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-sm text-gray-900 dark:text-white">
                      {preset.label}
                    </span>
                    <Sparkles className="w-4 h-4 text-emerald-600 shrink-0" />
                  </div>
                  <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1">
                    {preset.tagline} · {preset.discountText}
                  </p>
                </button>
              ))}
            </div>
          </div>

          {/* Form Fields */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1.5">
                Offer Headline
              </label>
              <input
                type="text"
                maxLength={60}
                value={offerMode === "quick" ? quickTitle : tplTitle}
                onChange={(e) =>
                  offerMode === "quick" ? setQuickTitle(e.target.value) : setTplTitle(e.target.value)
                }
                placeholder="e.g. Weekend Family Treat"
                className="w-full min-h-[44px] border border-gray-200 dark:border-zinc-700 rounded-xl px-3.5 py-2.5 text-base sm:text-sm bg-white dark:bg-zinc-900"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1.5">
                Discount or Gift
              </label>
              <input
                type="text"
                maxLength={40}
                value={tplDiscount}
                onChange={(e) => setTplDiscount(e.target.value)}
                disabled={offerMode === "quick"}
                placeholder="e.g. 20% OFF or Free Dessert"
                className="w-full min-h-[44px] border border-gray-200 dark:border-zinc-700 rounded-xl px-3.5 py-2.5 text-base sm:text-sm bg-white dark:bg-zinc-900 disabled:opacity-50"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1.5">
                Coupon Code {offerMode === "custom" ? "(Optional)" : "(Required for Quick Offer)"}
              </label>
              <input
                type="text"
                maxLength={24}
                value={offerMode === "quick" ? quickCoupon : tplCoupon}
                onChange={(e) =>
                  offerMode === "quick" ? setQuickCoupon(e.target.value) : setTplCoupon(e.target.value)
                }
                placeholder="e.g. FAMILY20"
                className="w-full min-h-[44px] border border-gray-200 dark:border-zinc-700 rounded-xl px-3.5 py-2.5 text-base sm:text-sm bg-white dark:bg-zinc-900 font-mono"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1.5">
                Offer Ends On
              </label>
              <input
                type="date"
                value={offerMode === "quick" ? quickExpiry : tplExpiry}
                onChange={(e) =>
                  offerMode === "quick" ? setQuickExpiry(e.target.value) : setTplExpiry(e.target.value)
                }
                className="w-full min-h-[44px] border border-gray-200 dark:border-zinc-700 rounded-xl px-3.5 py-2.5 text-base sm:text-sm bg-white dark:bg-zinc-900"
              />
            </div>
          </div>

          {offerMode === "custom" && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-semibold text-gray-700 dark:text-zinc-300">
                  Message to Customer
                </label>
                <button
                  type="button"
                  onClick={insertCustomerNameToken}
                  className="inline-flex items-center gap-1.5 min-h-[36px] px-3 py-1.5 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-xs font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  Insert customer name
                </button>
              </div>
              <textarea
                ref={messageInputRef}
                rows={4}
                maxLength={700}
                value={tplMessage}
                onChange={(e) => setTplMessage(e.target.value)}
                placeholder="Write a warm invitation for your guests. You can tap 'Insert customer name' above, or we'll automatically greet each guest by name."
                className="w-full border border-gray-200 dark:border-zinc-700 rounded-xl px-3.5 py-2.5 text-base sm:text-sm bg-white dark:bg-zinc-900"
              />
              <p className="text-xs text-gray-500 dark:text-zinc-400">
                Keep it friendly (at least 5 words) and do not paste website links — an Unsubscribe button is included automatically.
              </p>
              {draftWarning && (
                <div className="rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
                  {draftWarning}
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-3 pt-2 border-t border-gray-100 dark:border-zinc-800">
            <button
              type="button"
              disabled={!canProceedFromWrite}
              onClick={() => setCurrentStep(2)}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-bold w-full sm:w-auto"
            >
              Preview on Phone
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* STEP 2: PREVIEW ON A PHONE */}
      {currentStep === 2 && (
        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-4 sm:p-6 space-y-6">
          <div>
            <h2 className="text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Smartphone className="w-5 h-5 text-emerald-600" />
              Step 2: Preview on a Customer&apos;s Phone
            </h2>
            <p className="text-xs text-gray-500 dark:text-zinc-400 mt-0.5">
              This is how your WhatsApp offer will look to a guest named Asha.
            </p>
          </div>

          <div className="max-w-xs mx-auto rounded-[28px] border-4 border-gray-800 dark:border-zinc-700 bg-[#efeae2] dark:bg-zinc-900 overflow-hidden shadow-lg">
            {/* Phone Header */}
            <div className="bg-[#075e54] text-white px-4 py-3 flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-full bg-white/20 flex items-center justify-center font-bold text-xs shrink-0">
                {hotelName.slice(0, 2).toUpperCase()}
              </div>
              <div className="min-w-0">
                <p className="text-xs font-bold truncate">{hotelName}</p>
                <p className="text-[10px] text-emerald-100">Official Business Account</p>
              </div>
            </div>

            {/* Message Bubble */}
            <div className="p-3.5 space-y-2">
              <div className="bg-white dark:bg-zinc-800 rounded-2xl rounded-tl-sm p-3.5 shadow-sm space-y-2 text-xs text-gray-800 dark:text-zinc-100">
                <p className="font-bold text-sm text-gray-900 dark:text-white">
                  {previewTitleText}
                </p>
                <p className="whitespace-pre-line leading-relaxed">{previewBodyText}</p>
                <p className="text-[10px] text-gray-400">
                  Sent by {hotelName}
                </p>
                <div className="pt-2 border-t border-gray-100 dark:border-zinc-700 text-center font-semibold text-emerald-700 dark:text-emerald-400">
                  Unsubscribe
                </div>
              </div>
              <p className="text-[10px] text-center text-gray-500">
                Customers can tap Unsubscribe at any time.
              </p>
            </div>
          </div>

          <div className="flex flex-col-reverse sm:flex-row sm:justify-between gap-2.5 pt-2 border-t border-gray-100 dark:border-zinc-800">
            <button
              type="button"
              onClick={() => setCurrentStep(1)}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2.5 rounded-xl border border-gray-200 dark:border-zinc-700 text-sm font-semibold"
            >
              <ArrowLeft className="w-4 h-4" />
              Edit Message
            </button>
            <button
              type="button"
              onClick={() => setCurrentStep(3)}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold"
            >
              Next: Approval
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* STEP 3: APPROVAL */}
      {currentStep === 3 && (
        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-4 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-emerald-600" />
                Step 3: WhatsApp Approval
              </h2>
              <p className="text-xs text-gray-500 dark:text-zinc-400 mt-0.5">
                WhatsApp checks every new custom offer wording once (usually takes a few minutes up to 24 hours).
              </p>
            </div>
            <span className="px-3 py-1 rounded-full bg-gray-100 dark:bg-zinc-800 text-xs font-semibold">
              {monthlyUsed} of {monthlyLimit} new designs used this month
            </span>
          </div>

          {offerMode === "custom" && canProceedFromWrite && (
            <div className="rounded-xl border border-gray-200 dark:border-zinc-800 bg-gray-50/70 dark:bg-zinc-900/50 p-4 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div>
                  <p className="font-bold text-sm text-gray-900 dark:text-white">
                    {tplTitle} ({tplDiscount})
                  </p>
                  <p className="text-xs text-gray-500">
                    Valid until {formatReadableIstDate(tplExpiry)}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={tplBusy || !isOwnWhatsappConnected || monthlyUsed >= monthlyLimit}
                  onClick={handleSubmitForApproval}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-gray-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-bold disabled:opacity-50 shrink-0"
                >
                  {tplBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  Submit for Approval
                </button>
              </div>
              {monthlyUsed >= monthlyLimit && (
                <p className="text-xs text-amber-700 dark:text-amber-300">
                  You have used all {monthlyLimit} custom offer submissions for this month. Pick an already-approved offer below.
                </p>
              )}
            </div>
          )}

          {tplFeedback && (
            <div
              className={`rounded-xl px-4 py-3 text-xs font-medium border ${
                tplFeedback.type === "success"
                  ? "bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-200"
                  : "bg-red-50 border-red-200 text-red-700 dark:bg-red-950/40 dark:border-red-800 dark:text-red-200"
              }`}
            >
              {tplFeedback.text}
            </div>
          )}

          {/* List of submitted custom offers */}
          <div className="space-y-2.5">
            <p className="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-zinc-400">
              Your Saved Offers
            </p>
            {customTemplates.length === 0 ? (
              <div className="rounded-xl border border-dashed border-gray-200 dark:border-zinc-800 p-5 text-center text-xs text-gray-500">
                No custom offers submitted yet. Click &ldquo;Submit for Approval&rdquo; above after writing your offer in Step 1.
              </div>
            ) : (
              <div className="divide-y divide-gray-100 dark:divide-zinc-800 border border-gray-200 dark:border-zinc-800 rounded-xl overflow-hidden">
                {customTemplates.map((t) => {
                  const statusMeta = getFriendlyTemplateStatus(t.meta_status);
                  const isSelected = offerMode === "custom" && selectedCustomTemplateId === t.id;
                  return (
                    <div
                      key={t.id}
                      className="p-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 bg-white dark:bg-[#16161A]"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-bold text-sm text-gray-900 dark:text-white">
                            {t.title}
                          </span>
                          <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${statusMeta.toneClass}`}>
                            {statusMeta.label}
                          </span>
                        </div>
                        <p className="text-xs text-gray-600 dark:text-zinc-300">
                          {t.discount_text}
                          {t.coupon_code ? ` · Code: ${t.coupon_code}` : ""} · Ends{" "}
                          {formatReadableIstDate(t.valid_until)}
                        </p>
                        <p className="text-xs text-gray-500 dark:text-zinc-400 line-clamp-2">
                          {toDisplayOfferMessage(t.message_text)}
                        </p>
                        {t.meta_rejection_reason && (
                          <p className="text-xs text-red-600 dark:text-red-400 flex items-start gap-1.5 pt-0.5">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            <span>{sanitizeOfferCopyForOwner(t.meta_rejection_reason)}</span>
                          </p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={refreshingId === t.id || !isOwnWhatsappConnected}
                          onClick={() => handleRefreshTemplate(t.id, t.meta_status === "ERROR")}
                          className="inline-flex items-center gap-1.5 min-h-[40px] px-3 py-1.5 rounded-xl border border-gray-200 dark:border-zinc-700 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-zinc-800 disabled:opacity-50"
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${refreshingId === t.id ? "animate-spin" : ""}`} />
                          {t.meta_status === "ERROR" ? "Check & Retry" : "Check Approval"}
                        </button>

                        {t.meta_status === "APPROVED" && (
                          <button
                            type="button"
                            onClick={() => {
                              setOfferMode("custom");
                              setSelectedCustomTemplateId(t.id);
                            }}
                            className={`inline-flex items-center gap-1.5 min-h-[40px] px-3.5 py-1.5 rounded-xl text-xs font-bold ${
                              isSelected
                                ? "bg-emerald-600 text-white"
                                : "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                            }`}
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            {isSelected ? "Selected" : "Use This Offer"}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Instant pre-approved fallback option if owner already has it approved */}
          {quickTemplateApproved && (
            <div className="rounded-xl border border-gray-200 dark:border-zinc-800 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <p className="text-xs font-bold text-gray-900 dark:text-white">
                  Or send immediately with Quick Offer
                </p>
                <p className="text-xs text-gray-500 dark:text-zinc-400">
                  Your standard coupon offer wording is already pre-approved — just enter a headline, coupon code, and end date.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setOfferMode("quick");
                  if (!quickTitle && tplTitle) setQuickTitle(tplTitle);
                  if (!quickCoupon && tplCoupon) setQuickCoupon(tplCoupon);
                  if (tplExpiry) setQuickExpiry(tplExpiry);
                }}
                className={`min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-bold shrink-0 ${
                  offerMode === "quick"
                    ? "bg-emerald-600 text-white"
                    : "border border-gray-200 dark:border-zinc-700"
                }`}
              >
                {offerMode === "quick" ? "Using Quick Offer" : "Use Quick Offer"}
              </button>
            </div>
          )}

          {offerMode === "quick" && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/40 dark:bg-emerald-950/20 p-4">
              <div>
                <label className="block text-xs font-semibold mb-1">Offer Summary</label>
                <input
                  type="text"
                  value={quickTitle}
                  onChange={(e) => setQuickTitle(e.target.value)}
                  placeholder="20% Off Dinner"
                  className="w-full min-h-[42px] border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-base sm:text-sm bg-white dark:bg-zinc-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Coupon Code</label>
                <input
                  type="text"
                  value={quickCoupon}
                  onChange={(e) => setQuickCoupon(e.target.value)}
                  placeholder="DINE20"
                  className="w-full min-h-[42px] border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-base sm:text-sm bg-white dark:bg-zinc-900 font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Offer Ends On</label>
                <input
                  type="date"
                  value={quickExpiry}
                  onChange={(e) => setQuickExpiry(e.target.value)}
                  className="w-full min-h-[42px] border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-base sm:text-sm bg-white dark:bg-zinc-900"
                />
              </div>
            </div>
          )}

          <div className="flex flex-col-reverse sm:flex-row sm:justify-between gap-2.5 pt-2 border-t border-gray-100 dark:border-zinc-800">
            <button
              type="button"
              onClick={() => setCurrentStep(2)}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2.5 rounded-xl border border-gray-200 dark:border-zinc-700 text-sm font-semibold"
            >
              <ArrowLeft className="w-4 h-4" />
              Back to Preview
            </button>
            <button
              type="button"
              disabled={!hasApprovedSelection}
              onClick={() => setCurrentStep(4)}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-bold"
            >
              Next: Choose Audience
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* STEP 4: CHOOSE AUDIENCE */}
      {currentStep === 4 && (
        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-4 sm:p-6 space-y-5">
          <div>
            <h2 className="text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Users className="w-5 h-5 text-emerald-600" />
              Step 4: Choose Who Receives This Offer
            </h2>
            <p className="text-xs text-gray-500 dark:text-zinc-400 mt-0.5">
              Only guests who gave permission are included. Guests receive at most 2 offers per week.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {[
              {
                id: "all_opted_in" as const,
                title: "All Opted-In Guests",
                desc: "Every guest who agreed to WhatsApp offers",
              },
              {
                id: "repeat_2_plus" as const,
                title: "Regular Guests",
                desc: "Opted-in diners who visited 2 or more times",
              },
              {
                id: "inactive_30_days" as const,
                title: "Missed for 30+ Days",
                desc: "Opted-in guests who have not visited recently",
              },
            ].map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setAudience(opt.id)}
                className={`text-left p-4 rounded-xl border transition-colors min-h-[84px] ${
                  audience === opt.id
                    ? "border-emerald-600 bg-emerald-50/70 dark:bg-emerald-950/30"
                    : "border-gray-200 dark:border-zinc-800 hover:border-gray-300"
                }`}
              >
                <p className="font-bold text-sm text-gray-900 dark:text-white">{opt.title}</p>
                <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1">{opt.desc}</p>
              </button>
            ))}
          </div>

          {/* Count Banner */}
          <div className="rounded-xl border border-gray-200 dark:border-zinc-800 bg-gray-50 dark:bg-zinc-900 p-4 space-y-1.5">
            <p className="text-base font-bold text-gray-900 dark:text-white">
              {audienceStats.eligibleCount}{" "}
              {audienceStats.eligibleCount === 1 ? "person" : "people"} will receive this offer
            </p>
            <p className="text-xs text-gray-500 dark:text-zinc-400">
              Total opted-in customers: {audienceStats.totalOptedIn} · Matching this filter:{" "}
              {audienceStats.audienceMatched} · Held back by 2-offers/week limit:{" "}
              {audienceStats.weeklyCappedCount}
            </p>
          </div>

          {/* Requirement #4: Explain clearly when 0 recipients */}
          {audienceStats.eligibleCount === 0 && (
            <div className="rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50/70 dark:bg-amber-950/30 p-4 space-y-2.5 text-xs text-amber-900 dark:text-amber-200">
              <div className="flex items-start gap-2 font-bold text-sm">
                <Info className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                <span>Why nobody is selected yet</span>
              </div>
              {audienceStats.totalOptedIn === 0 ? (
                <div className="space-y-1.5">
                  <p>
                    None of your customers have opted in to WhatsApp offers yet. By rule, offers can only go to customers who actively say &ldquo;Yes&rdquo;.
                  </p>
                  <p className="font-semibold">How to grow your opted-in list:</p>
                  <ul className="list-disc list-inside space-y-1">
                    <li>
                      Turn on <strong>Turn on guest offers</strong> above so customers see an unticked permission checkbox next to their phone number while ordering at tables, quick service, or takeaway.
                    </li>
                    <li>
                      Remind staff to ask dine-in/takeaway guests if they&apos;d like to tick the offers box for weekend discounts.
                    </li>
                    <li>
                      Or record customers who signed a paper/in-store opt-in form from your{" "}
                      <Link href="/dashboard/customers" className="underline font-bold">
                        Customers page
                      </Link>
                      .
                    </li>
                  </ul>
                </div>
              ) : audienceStats.audienceMatched === 0 ? (
                <p>
                  You have {audienceStats.totalOptedIn} opted-in customer(s), but none match this specific group. Try choosing <strong>All Opted-In Guests</strong> above.
                </p>
              ) : (
                <p>
                  All matching opted-in customers have already received 2 promotional offers this week. Try again in a few days when their weekly limit resets.
                </p>
              )}
            </div>
          )}

          <div className="flex flex-col-reverse sm:flex-row sm:justify-between gap-2.5 pt-2 border-t border-gray-100 dark:border-zinc-800">
            <button
              type="button"
              onClick={() => setCurrentStep(3)}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2.5 rounded-xl border border-gray-200 dark:border-zinc-700 text-sm font-semibold"
            >
              <ArrowLeft className="w-4 h-4" />
              Back to Approval
            </button>
            <button
              type="button"
              onClick={() => setCurrentStep(5)}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold"
            >
              Next: Send or Schedule
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* STEP 5: SEND OR SCHEDULE */}
      {currentStep === 5 && (
        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-4 sm:p-6 space-y-5">
          <div>
            <h2 className="text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <Send className="w-5 h-5 text-emerald-600" />
              Step 5: Send or Schedule
            </h2>
            <p className="text-xs text-gray-500 dark:text-zinc-400 mt-0.5">
              Review everything once before sending. Messages only deliver between 10:00 AM and 8:00 PM IST.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => setScheduleMode("now")}
              className={`text-left p-4 rounded-xl border ${
                scheduleMode === "now"
                  ? "border-emerald-600 bg-emerald-50/70 dark:bg-emerald-950/30"
                  : "border-gray-200 dark:border-zinc-800"
              }`}
            >
              <p className="font-bold text-sm text-gray-900 dark:text-white">Send Right Away</p>
              <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1">
                {withinIstWindow
                  ? "Sends immediately because we are inside the 10:00 AM – 8:00 PM window."
                  : "Currently outside 10:00 AM – 8:00 PM; will hold safely and send at 10:00 AM IST."}
              </p>
            </button>

            <button
              type="button"
              onClick={() => setScheduleMode("later")}
              className={`text-left p-4 rounded-xl border ${
                scheduleMode === "later"
                  ? "border-emerald-600 bg-emerald-50/70 dark:bg-emerald-950/30"
                  : "border-gray-200 dark:border-zinc-800"
              }`}
            >
              <p className="font-bold text-sm text-gray-900 dark:text-white">Schedule for Later</p>
              <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1">
                Pick a future date and time (before the offer expires).
              </p>
            </button>
          </div>

          {scheduleMode === "later" && (
            <div className="max-w-sm">
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1.5">
                Date &amp; Time to Send
              </label>
              <input
                type="datetime-local"
                value={scheduledFor}
                onChange={(e) => setScheduledFor(e.target.value)}
                className="w-full min-h-[44px] border border-gray-200 dark:border-zinc-700 rounded-xl px-3.5 py-2 text-base sm:text-sm bg-white dark:bg-zinc-900"
              />
            </div>
          )}

          <div className="rounded-xl border border-gray-200 dark:border-zinc-800 bg-gray-50 dark:bg-zinc-900 p-4 space-y-2 text-xs">
            <div className="flex justify-between gap-2">
              <span className="text-gray-500">Offer:</span>
              <span className="font-bold text-gray-900 dark:text-white text-right">
                {offerMode === "custom" && selectedCustomTpl
                  ? `${selectedCustomTpl.title} (${selectedCustomTpl.discount_text})`
                  : quickTitle || "Not selected"}
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-gray-500">Recipients:</span>
              <span className="font-bold text-gray-900 dark:text-white">
                {audienceStats.eligibleCount}{" "}
                {audienceStats.eligibleCount === 1 ? "customer" : "customers"}
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-gray-500">Delivery Window:</span>
              <span className="font-semibold text-gray-800 dark:text-zinc-200 inline-flex items-center gap-1">
                <Clock className="w-3.5 h-3.5" />
                10:00 AM – 8:00 PM IST
              </span>
            </div>
          </div>

          {feedback && (
            <div
              className={`rounded-xl px-4 py-3 text-xs font-medium border ${
                feedback.type === "success"
                  ? "bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-200"
                  : "bg-red-50 border-red-200 text-red-700 dark:bg-red-950/40 dark:border-red-800 dark:text-red-200"
              }`}
            >
              {feedback.text}
            </div>
          )}

          <div className="flex flex-col-reverse sm:flex-row sm:justify-between gap-2.5 pt-2 border-t border-gray-100 dark:border-zinc-800">
            <button
              type="button"
              onClick={() => setCurrentStep(4)}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2.5 rounded-xl border border-gray-200 dark:border-zinc-700 text-sm font-semibold"
            >
              <ArrowLeft className="w-4 h-4" />
              Back to Audience
            </button>
            <button
              type="button"
              disabled={
                busy ||
                !hotelPromotionsEnabled ||
                !isOwnWhatsappConnected ||
                !hasApprovedSelection ||
                audienceStats.eligibleCount === 0 ||
                (scheduleMode === "later" && !scheduledFor)
              }
              onClick={handleSendCampaign}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-6 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-bold"
            >
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              {scheduleMode === "later"
                ? "Schedule Offer"
                : withinIstWindow
                  ? `Send to ${audienceStats.eligibleCount} Customer${audienceStats.eligibleCount === 1 ? "" : "s"}`
                  : "Schedule for 10:00 AM IST"}
            </button>
          </div>
        </div>
      )}

      {/* Past Campaigns (table scrolls cleanly inside its own container at 360px) */}
      <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl">
        <div className="px-4 sm:px-6 py-4 border-b border-gray-100 dark:border-zinc-800 font-bold text-sm text-gray-900 dark:text-white">
          Past &amp; Scheduled Offers
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[540px] text-sm">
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
                  <td colSpan={5} className="px-4 py-8 text-center text-gray-500 text-xs">
                    No offers sent yet.
                  </td>
                </tr>
              ) : (
                campaigns.map((c) => (
                  <tr key={c.id}>
                    <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">{c.title}</td>
                    <td className="px-4 py-3 font-mono text-xs text-gray-700 dark:text-zinc-300">
                      {c.coupon_code || c.discount_text || "—"}
                    </td>
                    <td className="px-4 py-3 text-xs text-gray-600 dark:text-zinc-300">
                      {formatReadableIstDate(c.valid_until)}
                    </td>
                    <td className="px-4 py-3">{c.total_queued}</td>
                    <td className="px-4 py-3 capitalize text-xs font-semibold">{c.status}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
