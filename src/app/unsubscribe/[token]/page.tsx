"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { CheckCircle2, AlertCircle, Loader2, ShieldOff } from "lucide-react";

export default function WhatsappUnsubscribePage() {
  const params = useParams<{ token: string }>();
  const token = String(params?.token || "");

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [info, setInfo] = useState<{
    hotelName: string;
    maskedPhone: string;
    alreadyOptedOut: boolean;
  } | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    if (!token) {
      setError("Invalid unsubscribe link.");
      setLoading(false);
      return;
    }

    fetch(`/api/public/whatsapp/unsubscribe?token=${encodeURIComponent(token)}`)
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!active) return;
        if (!res.ok) {
          setError(data?.error || "Unsubscribe link is invalid or expired.");
        } else {
          setInfo(data);
          if (data.alreadyOptedOut) setDone(true);
        }
      })
      .catch(() => {
        if (active) setError("Could not verify unsubscribe link.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [token]);

  async function handleConfirm() {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/public/whatsapp/unsubscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || "Failed to unsubscribe.");
        return;
      }
      setDone(true);
    } catch {
      setError("Network error while updating preferences.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-[#0C0C0E] flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-3xl p-6 sm:p-8 shadow-sm space-y-5 text-center">
        {loading ? (
          <div className="py-8 flex flex-col items-center gap-3 text-gray-500">
            <Loader2 className="w-6 h-6 animate-spin" />
            <p className="text-sm">Verifying link...</p>
          </div>
        ) : error ? (
          <div className="py-4 space-y-3">
            <AlertCircle className="w-10 h-10 text-red-500 mx-auto" />
            <h1 className="text-lg font-bold text-gray-900 dark:text-white">
              Link Not Found
            </h1>
            <p className="text-sm text-gray-600 dark:text-zinc-400">{error}</p>
          </div>
        ) : done ? (
          <div className="py-4 space-y-3">
            <CheckCircle2 className="w-12 h-12 text-emerald-600 mx-auto" />
            <h1 className="text-xl font-bold text-gray-900 dark:text-white">
              Unsubscribed
            </h1>
            <p className="text-sm text-gray-600 dark:text-zinc-400">
              You will no longer receive promotional WhatsApp offers from{" "}
              <strong>{info?.hotelName}</strong> ({info?.maskedPhone}).
            </p>
            <p className="text-xs text-gray-400">
              Order bills will still work normally when you dine with them.
            </p>
            <div className="pt-2">
              <a
                href="/privacy"
                className="text-xs font-medium text-brand-600 hover:underline"
              >
                Privacy Notice &amp; Delete Data Everywhere →
              </a>
            </div>
          </div>
        ) : (
          <div className="py-2 space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 flex items-center justify-center mx-auto">
              <ShieldOff className="w-6 h-6 text-amber-700 dark:text-amber-300" />
            </div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-white">
              Unsubscribe from Offers
            </h1>
            <p className="text-sm text-gray-600 dark:text-zinc-400">
              Stop receiving promotional WhatsApp messages from{" "}
              <strong>{info?.hotelName}</strong> for number{" "}
              <span className="font-mono font-semibold">{info?.maskedPhone}</span>?
            </p>
            <button
              type="button"
              disabled={submitting}
              onClick={handleConfirm}
              className="w-full py-3 px-4 rounded-xl bg-gray-900 hover:bg-black text-white dark:bg-zinc-100 dark:text-zinc-900 font-bold text-sm disabled:opacity-50"
            >
              {submitting ? "Updating..." : "Confirm Unsubscribe"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
