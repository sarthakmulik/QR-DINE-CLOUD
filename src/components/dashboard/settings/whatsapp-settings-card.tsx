"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  HelpCircle,
  Loader2,
  MessageSquare,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Send,
  ShieldCheck,
} from "lucide-react";

interface TemplateStatus {
  name: string;
  status: string;
  category?: string;
  error?: string | null;
}

interface HotelWhatsappState {
  hotelId: string;
  providerType: "platform" | "custom";
  billEnabled: boolean;
  paused: boolean;
  modeBAvailable: boolean;
  wabaId: string | null;
  phoneNumberId: string | null;
  accessTokenSet: boolean;
  connectionStatus: "disconnected" | "connected" | "needs_pin" | "error";
  connectionError: string | null;
  displayPhone: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
  templatesStatus: Record<string, TemplateStatus>;
  connectedAt: string | null;
}

interface RecentLogRow {
  id: string;
  status: string;
  message_category?: string;
  template_name?: string | null;
  provider_message_id?: string | null;
  error_message?: string | null;
  created_at: string;
}

function renderTemplateBadge(label: string, tpl?: TemplateStatus) {
  const status = tpl?.status || "MISSING";
  let classes = "bg-gray-100 text-gray-700 border-gray-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700";
  let friendly = "Not created yet";

  if (status === "APPROVED") {
    classes = "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800";
    friendly = "Approved";
  } else if (status === "PENDING") {
    classes = "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800";
    friendly = "Waiting for Meta approval";
  } else if (status === "REJECTED" || status === "ERROR") {
    classes = "bg-red-50 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800";
    friendly = status === "REJECTED" ? "Rejected by Meta" : "Needs attention";
  }

  return (
    <div key={label} className={`flex flex-col gap-0.5 px-3 py-2 rounded-xl border text-xs ${classes}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">{label}</span>
        <span className="font-bold">{friendly}</span>
      </div>
      {tpl?.error && <span className="text-[11px] opacity-90">{tpl.error}</span>}
    </div>
  );
}

export function WhatsappSettingsCard({
  onBillEnabledChange,
}: {
  onBillEnabledChange?: (enabled: boolean) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [state, setState] = useState<HotelWhatsappState | null>(null);
  const [recentLogs, setRecentLogs] = useState<RecentLogRow[]>([]);

  // Mode A inputs (only 3 main values + conditional PIN)
  const [accessToken, setAccessToken] = useState("");
  const [phoneNumberId, setPhoneNumberId] = useState("");
  const [wabaId, setWabaId] = useState("");
  const [twoStepPin, setTwoStepPin] = useState("");
  const [showPinInput, setShowPinInput] = useState(false);

  const [connecting, setConnecting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [updatingToggle, setUpdatingToggle] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [showGuide, setShowGuide] = useState(false);

  // Test message box
  const [testPhone, setTestPhone] = useState("");
  const [sendingTest, setSendingTest] = useState(false);
  const [testFeedback, setTestFeedback] = useState<{
    type: "success" | "warning" | "error";
    text: string;
  } | null>(null);

  const onBillEnabledChangeRef = useRef(onBillEnabledChange);
  useEffect(() => {
    onBillEnabledChangeRef.current = onBillEnabledChange;
  }, [onBillEnabledChange]);

  const loadWhatsapp = useCallback(async (hydrateInputs = true) => {
    try {
      const res = await fetch("/api/hotel/whatsapp");
      if (!res.ok) return;
      const data = await res.json();
      if (data?.whatsapp) {
        setState(data.whatsapp);
        if (hydrateInputs) {
          setPhoneNumberId((prev) => prev || data.whatsapp.phoneNumberId || "");
          setWabaId((prev) => prev || data.whatsapp.wabaId || "");
        }
        setShowPinInput(data.whatsapp.connectionStatus === "needs_pin");
        onBillEnabledChangeRef.current?.(Boolean(data.whatsapp.billEnabled));
      }
      if (Array.isArray(data?.recentLogs)) {
        setRecentLogs(data.recentLogs);
      }
    } catch {
      // Ignore transient load error
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadWhatsapp(true);
  }, [loadWhatsapp]);

  async function handlePatch(payload: Record<string, any>) {
    setUpdatingToggle(true);
    setStatusMessage(null);
    try {
      const res = await fetch("/api/hotel/whatsapp", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        setStatusMessage({ type: "error", text: data?.error || "Could not update setting." });
        return;
      }
      if (data?.whatsapp) {
        setState(data.whatsapp);
        if (payload.billEnabled !== undefined) {
          onBillEnabledChangeRef.current?.(Boolean(data.whatsapp.billEnabled));
        }
      }
    } catch {
      setStatusMessage({ type: "error", text: "Network error while saving WhatsApp setting." });
    } finally {
      setUpdatingToggle(false);
    }
  }

  async function handleConnect() {
    setConnecting(true);
    setStatusMessage(null);
    try {
      const res = await fetch("/api/hotel/whatsapp/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accessToken: accessToken.trim() || undefined,
          phoneNumberId: phoneNumberId.trim(),
          wabaId: wabaId.trim(),
          twoStepPin: twoStepPin.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (data?.whatsapp) {
        setState(data.whatsapp);
      }

      if (!res.ok || !data?.ok) {
        if (data?.requiresPin) {
          setShowPinInput(true);
        }
        setStatusMessage({
          type: "error",
          text: data?.error || "Could not connect WhatsApp. Please verify the 3 fields.",
        });
        return;
      }

      setAccessToken("");
      setTwoStepPin("");
      setShowPinInput(false);

      const tplValues = Object.values(data?.whatsapp?.templatesStatus || {}) as TemplateStatus[];
      const anyTemplateFailed =
        Boolean(data?.hasTemplateErrors) ||
        tplValues.some(
          (t) => !t || t.status === "ERROR" || t.status === "REJECTED" || t.status === "MISSING"
        );

      if (anyTemplateFailed) {
        setStatusMessage({
          type: "error",
          text: "Connected your WhatsApp number, but message templates need attention — see the errors below.",
        });
      } else {
        setStatusMessage({
          type: "success",
          text: "Connected! Your number is ready and bill/offer templates were set up in Meta.",
        });
      }
      loadWhatsapp(false);
    } catch {
      setStatusMessage({ type: "error", text: "Network error while connecting to Meta." });
    } finally {
      setConnecting(false);
    }
  }

  async function handleRefreshStatus() {
    setRefreshing(true);
    setStatusMessage(null);
    try {
      const res = await fetch("/api/hotel/whatsapp/refresh", { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        setStatusMessage({ type: "error", text: data?.error || "Could not refresh template status." });
        return;
      }
      if (data?.whatsapp) {
        setState(data.whatsapp);
      }
      setStatusMessage({ type: "success", text: "Updated status from Meta." });
    } catch {
      setStatusMessage({ type: "error", text: "Network error while checking Meta." });
    } finally {
      setRefreshing(false);
    }
  }

  async function handleSendTest() {
    if (!testPhone.trim()) return;
    setSendingTest(true);
    setTestFeedback(null);
    try {
      const res = await fetch("/api/hotel/whatsapp/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phoneNumber: testPhone.trim() }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        setTestFeedback({
          type: "error",
          text: data?.error || "Test message failed. Make sure the phone number can receive messages.",
        });
        loadWhatsapp(false);
        return;
      }
      const usedHelloWorld = data?.result?.usedTemplate === "hello_world";
      setTestFeedback({
        type: usedHelloWorld ? "warning" : "success",
        text: data?.result?.note || "Accepted by Meta.",
      });
      loadWhatsapp(false);
    } catch {
      setTestFeedback({ type: "error", text: "Network error sending test message." });
    } finally {
      setSendingTest(false);
    }
  }

  if (loading || !state) {
    return (
      <div className="bg-emerald-50/40 dark:bg-zinc-900/40 border border-emerald-200/60 dark:border-zinc-800 rounded-2xl p-4 text-xs text-gray-500 flex items-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading WhatsApp settings...
      </div>
    );
  }

  const isModeA = state.providerType === "custom";
  const billTpl = state.templatesStatus?.bill;
  const promoTpl = state.templatesStatus?.promo;

  return (
    <div className="bg-emerald-50/40 dark:bg-emerald-950/10 border border-emerald-200/60 dark:border-emerald-900/40 rounded-2xl p-4 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <input
            type="checkbox"
            id="whatsappBillEnabled"
            checked={state.billEnabled}
            disabled={updatingToggle}
            onChange={(e) => handlePatch({ billEnabled: e.target.checked })}
            className="mt-1 h-4 w-4 rounded border-gray-300 dark:border-zinc-700 text-emerald-600 focus:ring-emerald-500 cursor-pointer"
          />
          <div>
            <label htmlFor="whatsappBillEnabled" className="block text-sm font-bold text-gray-900 dark:text-zinc-100 cursor-pointer">
              Automatically send customer bills on WhatsApp
            </label>
            <p className="text-xs text-gray-600 dark:text-zinc-400 leading-relaxed">
              Sends the restaurant name, order number, total, and a &ldquo;View bill&rdquo; button right after payment.
            </p>
          </div>
        </div>

        {isModeA && state.connectionStatus === "connected" && (
          <button
            type="button"
            disabled={updatingToggle}
            onClick={() => handlePatch({ paused: !state.paused })}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
              state.paused
                ? "bg-amber-100 text-amber-800 border-amber-300 hover:bg-amber-200"
                : "bg-white dark:bg-zinc-900 text-gray-700 dark:text-zinc-300 border-gray-200 dark:border-zinc-700 hover:bg-gray-50"
            }`}
          >
            {state.paused ? <PlayCircle className="w-3.5 h-3.5" /> : <PauseCircle className="w-3.5 h-3.5" />}
            {state.paused ? "Resume WhatsApp" : "Pause WhatsApp"}
          </button>
        )}
      </div>

      {/* Mode Chooser */}
      <div className="space-y-2 pt-2 border-t border-emerald-200/40 dark:border-zinc-800">
        <p className="text-xs font-bold uppercase tracking-wider text-gray-700 dark:text-zinc-300">
          Choose How Your Restaurant Sends WhatsApp
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {/* Mode A */}
          <button
            type="button"
            disabled={updatingToggle}
            onClick={() => handlePatch({ providerType: "custom" })}
            className={`text-left p-3.5 rounded-xl border-2 transition-all ${
              isModeA
                ? "border-emerald-600 bg-white dark:bg-zinc-900 shadow-sm"
                : "border-gray-200 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/40 hover:border-gray-300"
            }`}
          >
            <div className="flex items-center justify-between mb-1">
              <span className="font-bold text-sm text-gray-900 dark:text-zinc-100">My own WhatsApp</span>
              {isModeA && (
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">
                  Selected
                </span>
              )}
            </div>
            <p className="text-xs text-gray-600 dark:text-zinc-400">
              Use your restaurant&apos;s own WhatsApp Business number. You pay Meta directly — ₹0 QR Dine fees.
            </p>
          </button>

          {/* Mode B */}
          <button
            type="button"
            disabled={!state.modeBAvailable || updatingToggle}
            onClick={() => state.modeBAvailable && handlePatch({ providerType: "platform" })}
            className={`text-left p-3.5 rounded-xl border-2 transition-all ${
              !state.modeBAvailable
                ? "border-gray-200 dark:border-zinc-800 bg-gray-50/80 dark:bg-zinc-900/30 opacity-75 cursor-not-allowed"
                : !isModeA
                  ? "border-emerald-600 bg-white dark:bg-zinc-900 shadow-sm"
                  : "border-gray-200 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/40 hover:border-gray-300"
            }`}
          >
            <div className="flex items-center justify-between mb-1">
              <span className="font-bold text-sm text-gray-900 dark:text-zinc-100">QR Dine WhatsApp</span>
              {!state.modeBAvailable ? (
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-gray-200 text-gray-700 dark:bg-zinc-700 dark:text-zinc-200">
                  Coming soon
                </span>
              ) : !isModeA ? (
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">
                  Selected
                </span>
              ) : null}
            </div>
            <p className="text-xs text-gray-600 dark:text-zinc-400">
              {state.modeBAvailable
                ? "Sends from QR Dine's shared number using prepaid credits. Charged only when delivered."
                : "Sends from QR Dine's shared number using prepaid credits. No Meta setup needed — launching soon."}
            </p>
          </button>
        </div>
      </div>

      {/* Mode A Setup & Status */}
      {isModeA && (
        <div className="bg-white dark:bg-[#16161A] border border-emerald-200/70 dark:border-zinc-800 rounded-xl p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="font-bold text-sm text-gray-900 dark:text-zinc-100 flex items-center gap-2">
                <MessageSquare className="w-4 h-4 text-emerald-600" />
                Connect Your Own WhatsApp
              </h4>
              <p className="text-xs text-gray-500 dark:text-zinc-400">
                Paste these 3 values once and click Connect. No secret webhook or callback setup required.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowGuide((v) => !v)}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:underline"
            >
              <HelpCircle className="w-3.5 h-3.5" />
              Where do I find these 3 values?
              {showGuide ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          </div>

          {/* Picture Guide */}
          {showGuide && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 bg-gray-50 dark:bg-zinc-900/80 border border-gray-200 dark:border-zinc-800 rounded-xl p-3 text-xs">
              <div className="space-y-2 p-2.5 bg-white dark:bg-zinc-900 rounded-lg border border-gray-100 dark:border-zinc-800">
                <div className="font-bold text-emerald-700 dark:text-emerald-400">1. Permanent Access Token</div>
                <div className="rounded bg-slate-900 text-slate-100 p-2 font-mono text-[10px] leading-snug">
                  <div>Business Settings &rarr; Users</div>
                  <div className="text-emerald-300">&rarr; System Users &rarr; Add (Admin)</div>
                  <div>&rarr; Assign App + WhatsApp Account</div>
                  <div className="text-amber-300">&rarr; Generate Token (Never expire)</div>
                </div>
                <p className="text-gray-600 dark:text-zinc-400 break-words">
                  Check <strong className="break-all">whatsapp_business_messaging</strong> and <strong className="break-all">whatsapp_business_management</strong>. Avoid the 24-hour test token.
                </p>
              </div>

              <div className="space-y-2 p-2.5 bg-white dark:bg-zinc-900 rounded-lg border border-gray-100 dark:border-zinc-800">
                <div className="font-bold text-emerald-700 dark:text-emerald-400">2. Phone Number ID</div>
                <div className="rounded bg-slate-900 text-slate-100 p-2 font-mono text-[10px] leading-snug">
                  <div>Meta App Dashboard &rarr; WhatsApp</div>
                  <div>&rarr; API Setup &rarr; From number</div>
                  <div className="text-emerald-300 mt-1 border border-emerald-500/40 rounded px-1 py-0.5">
                    Phone number ID: 1551530704707159
                  </div>
                </div>
                <p className="text-gray-600 dark:text-zinc-400">
                  Copy the numeric ID right underneath your WhatsApp number (not your actual phone number).
                </p>
              </div>

              <div className="space-y-2 p-2.5 bg-white dark:bg-zinc-900 rounded-lg border border-gray-100 dark:border-zinc-800">
                <div className="font-bold text-emerald-700 dark:text-emerald-400">3. WhatsApp Business Account ID</div>
                <div className="rounded bg-slate-900 text-slate-100 p-2 font-mono text-[10px] leading-snug">
                  <div>Right beside Phone number ID:</div>
                  <div className="text-sky-300 mt-1 border border-sky-500/40 rounded px-1 py-0.5">
                    WhatsApp Business Account ID: 1029...
                  </div>
                </div>
                <p className="text-gray-600 dark:text-zinc-400">
                  Also called your WABA ID. Used only to create and check approval of your templates automatically.
                </p>
              </div>
            </div>
          )}

          {/* Connection status banner */}
          {state.connectionStatus === "connected" && (
            <div className="flex flex-wrap items-center justify-between gap-2 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 rounded-xl px-3.5 py-2.5 text-xs">
              <div className="flex items-center gap-2 text-emerald-900 dark:text-emerald-200">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0" />
                <span>
                  <strong>Connected</strong>
                  {state.verifiedName ? ` — ${state.verifiedName}` : ""}
                  {state.displayPhone ? ` (${state.displayPhone})` : ""}
                  {state.paused ? " — Paused" : ""}
                </span>
              </div>
              {state.qualityRating && (
                <span className="px-2 py-0.5 rounded-full bg-white dark:bg-zinc-900 border border-emerald-200 dark:border-emerald-800 font-semibold text-[11px]">
                  Quality: {state.qualityRating}
                </span>
              )}
            </div>
          )}

          {state.connectionError && (
            <div className="flex items-start gap-2 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-xl px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300">
              <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
              <span>{state.connectionError}</span>
            </div>
          )}

          {statusMessage && (
            <div
              className={`flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-xs border ${
                statusMessage.type === "success"
                  ? "bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/30 dark:border-emerald-800 dark:text-emerald-200"
                  : "bg-red-50 border-red-200 text-red-700 dark:bg-red-950/30 dark:border-red-800 dark:text-red-300"
              }`}
            >
              {statusMessage.type === "success" ? (
                <ShieldCheck className="w-4 h-4 flex-shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
              )}
              <span>{statusMessage.text}</span>
            </div>
          )}

          {/* 3 Fields + Optional Conditional PIN */}
          <div className="grid grid-cols-1 gap-3">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-semibold text-gray-700 dark:text-zinc-300">
                  1. Meta Access Token
                </label>
                {state.accessTokenSet && (
                  <span className="text-[11px] font-semibold text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full">
                    Token saved (encrypted)
                  </span>
                )}
              </div>
              <input
                type="password"
                autoComplete="new-password"
                value={accessToken}
                onChange={(e) => setAccessToken(e.target.value)}
                placeholder={
                  state.accessTokenSet
                    ? "•••••••••••••••• (Saved — leave blank to keep current)"
                    : "Paste your permanent Meta Access Token"
                }
                className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900 font-mono"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                  2. Phone Number ID
                </label>
                <input
                  type="text"
                  autoComplete="off"
                  value={phoneNumberId}
                  onChange={(e) => setPhoneNumberId(e.target.value)}
                  placeholder="e.g. 1551530704707159"
                  className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900 font-mono"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                  3. WhatsApp Business Account ID
                </label>
                <input
                  type="text"
                  autoComplete="off"
                  value={wabaId}
                  onChange={(e) => setWabaId(e.target.value)}
                  placeholder="e.g. 102938475610293"
                  className="w-full border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900 font-mono"
                />
              </div>
            </div>

            {(showPinInput || twoStepPin) && (
              <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-xl p-3 space-y-1.5">
                <label className="block text-xs font-bold text-amber-900 dark:text-amber-200">
                  Existing 6-digit Two-Step Verification PIN
                </label>
                <input
                  type="password"
                  maxLength={6}
                  inputMode="numeric"
                  value={twoStepPin}
                  onChange={(e) => setTwoStepPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  placeholder="Enter your existing 6-digit PIN"
                  className="w-full sm:w-56 border border-amber-300 dark:border-amber-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900 font-mono"
                />
                <p className="text-[11px] text-amber-800 dark:text-amber-300">
                  Your WhatsApp number already has Two-Step Verification turned on in Meta. Enter that PIN above and click Connect again.
                </p>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={connecting || !phoneNumberId.trim() || !wabaId.trim() || (!accessToken.trim() && !state.accessTokenSet)}
              onClick={handleConnect}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-bold transition-colors"
            >
              {connecting ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
              {connecting
                ? "Connecting & creating templates..."
                : state.connectionStatus === "connected"
                  ? "Reconnect & Sync Templates"
                  : "Connect WhatsApp"}
            </button>

            {!showPinInput && state.connectionStatus !== "connected" && (
              <button
                type="button"
                onClick={() => setShowPinInput(true)}
                className="text-xs font-medium text-gray-600 dark:text-zinc-400 hover:underline"
              >
                Already set a 6-digit WhatsApp PIN?
              </button>
            )}
          </div>

          {/* Automatic Templates Approval Status */}
          {state.connectionStatus === "connected" && (
            <div className="pt-3 border-t border-gray-100 dark:border-zinc-800 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold uppercase tracking-wider text-gray-600 dark:text-zinc-400">
                  Message Templates (Created Automatically)
                </span>
                <button
                  type="button"
                  disabled={refreshing}
                  onClick={handleRefreshStatus}
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-gray-700 dark:text-zinc-300 hover:text-emerald-700"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
                  Refresh Status
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {renderTemplateBadge("Bill Receipt", billTpl)}
                {renderTemplateBadge("Promotional Offer", promoTpl)}
              </div>

              {/* Send Test Message */}
              <div className="pt-2 space-y-2">
                <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 dark:text-zinc-400">
                  Send a Test Message
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="tel"
                    value={testPhone}
                    onChange={(e) => setTestPhone(e.target.value)}
                    placeholder="e.g. +91 9876543210"
                    className="flex-1 border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900"
                  />
                  <button
                    type="button"
                    disabled={sendingTest || !testPhone.trim() || state.paused}
                    onClick={handleSendTest}
                    className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-gray-900 hover:bg-gray-800 dark:bg-zinc-100 dark:hover:bg-white dark:text-zinc-900 disabled:opacity-50 text-white text-xs font-bold"
                  >
                    {sendingTest ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                    Send Test Message
                  </button>
                </div>
                <p className="text-[11px] text-gray-500 dark:text-zinc-400">
                  Sends your approved Bill Receipt template (or Meta&apos;s pre-approved test message while approval is pending).
                  Messages sent from your own number display as <strong>accepted</strong> (not delivered).
                </p>
                {testFeedback && (
                  <p
                    className={`text-xs font-medium ${
                      testFeedback.type === "success"
                        ? "text-emerald-700 dark:text-emerald-400"
                        : testFeedback.type === "warning"
                          ? "text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-lg px-3 py-2"
                          : "text-red-600 dark:text-red-400"
                    }`}
                  >
                    {testFeedback.text}
                  </p>
                )}
              </div>

              {/* Recent message log summary (no phone numbers, no raw tokens) */}
              {recentLogs.length > 0 && (
                <div className="pt-2 space-y-1.5">
                  <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-500">
                    Recent Activity
                  </span>
                  <div className="divide-y divide-gray-100 dark:divide-zinc-800 border border-gray-100 dark:border-zinc-800 rounded-lg overflow-hidden">
                    {recentLogs.slice(0, 4).map((log) => (
                      <div key={log.id} className="px-3 py-1.5 text-xs flex items-center justify-between gap-2 bg-gray-50/60 dark:bg-zinc-900/40">
                        <div className="flex items-center gap-2">
                          <Clock className="w-3 h-3 text-gray-400" />
                          <span className="font-medium text-gray-800 dark:text-zinc-200">
                            {log.template_name || log.message_category || "message"}
                          </span>
                        </div>
                        <span
                          className={`font-bold ${
                            log.status === "accepted" || log.status === "delivered"
                              ? "text-emerald-700 dark:text-emerald-400"
                              : "text-red-600 dark:text-red-400"
                          }`}
                        >
                          {log.status}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
