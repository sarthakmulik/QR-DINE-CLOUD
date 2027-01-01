import Link from "next/link";
import { ShieldCheck, Lock, FileText, ArrowLeft } from "lucide-react";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPlatformWhatsappReadyForOtp } from "@/lib/customer-privacy";
import { PrivacyErasureClient } from "@/components/privacy/privacy-erasure-client";

export const dynamic = "force-dynamic";

export default async function PrivacyNoticePage() {
  let otpAvailable = false;
  try {
    const sb = createAdminClient();
    otpAvailable = await isPlatformWhatsappReadyForOtp(sb);
  } catch {
    otpAvailable = false;
  }

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-[#0C0C0E] text-gray-900 dark:text-zinc-100 py-10 px-4 sm:px-6">
      <div className="max-w-3xl mx-auto space-y-6">
        <div className="flex items-center justify-between">
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 text-sm font-medium text-gray-600 dark:text-zinc-400 hover:text-gray-900 dark:hover:text-white"
          >
            <ArrowLeft className="w-4 h-4" />
            Back to QR Dine Cloud
          </Link>
        </div>

        <header className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-6 sm:p-8 space-y-3">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
            <ShieldCheck className="w-3.5 h-3.5" />
            Privacy &amp; Customer Data Notice
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight">
            How QR Dine Handles Your Phone Number &amp; Preferences
          </h1>
          <p className="text-sm text-gray-600 dark:text-zinc-400 leading-relaxed">
            This notice explains what information is collected when you scan a QR menu, receive order updates or digital bills, opt in to restaurant offers, and how you can withdraw consent or erase your data everywhere.
          </p>
        </header>

        <section className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-6 space-y-4 text-sm text-gray-700 dark:text-zinc-300 leading-relaxed">
          <h2 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2">
            <FileText className="w-4 h-4 text-brand-600" />
            1. What We Collect &amp; Why
          </h2>
          <ul className="list-disc pl-5 space-y-2">
            <li>
              <strong>Order receipts &amp; loyalty:</strong> Your name (optional) and mobile number may be collected so the restaurant can deliver your WhatsApp digital bill, handle payment or refund support, and apply repeat-visit loyalty discounts where enabled.
            </li>
            <li>
              <strong>Bills never auto-subscribe you to ads:</strong> Entering your mobile number for a receipt or loyalty reward does <strong>not</strong> subscribe you to marketing messages. Promotional offers require ticking an explicit, unticked consent checkbox.
            </li>
            <li>
              <strong>Restaurant-specific isolation:</strong> Each restaurant only sees customers who dined with them or explicitly consented with them. Restaurants cannot access diners from other restaurants.
            </li>
          </ul>

          <h2 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2 pt-2">
            <Lock className="w-4 h-4 text-brand-600" />
            2. Security, Encryption &amp; Retention
          </h2>
          <ul className="list-disc pl-5 space-y-2">
            <li>
              <strong>Encryption at rest:</strong> Customer mobile numbers are encrypted at rest (`AES-256-GCM`) with a separate keyed cryptographic hash (`HMAC-SHA256`) for duplicate, loyalty, and opt-out matching. Phone numbers are never placed in unsubscribe URLs or diagnostic logs.
            </li>
            <li>
              <strong>Retention &amp; accounting records:</strong> Unconsented contact records are scheduled for review after 12 months of inactivity, while statutory tax invoices (`GST`), payment receipts, and financial order totals remain preserved for accounting compliance without linking personal contact details once erased.
            </li>
            <li>
              <strong>One-tap unsubscribe &amp; permanent suppression:</strong> Every promotional WhatsApp message includes a one-tap tokenized unsubscribe link. Once you opt out or request global erasure, an irreversible cryptographic opt-out record ensures you are never re-added by imports or messaged again.
            </li>
          </ul>
        </section>

        <PrivacyErasureClient otpAvailable={otpAvailable} />
      </div>
    </div>
  );
}
