"use client";

import { useState } from "react";
import useSWR from "swr";
import { AlertTriangle, CheckCircle2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";

interface PaymentIssueItem {
  id: string;
  gateway: "razorpay" | "phonepe";
  gatewayOrderId: string;
  gatewayPaymentId: string | null;
  expectedAmountPaise: number;
  paidAmountPaise: number;
  balanceDuePaise: number;
  refundDuePaise: number;
  status: "refund_required" | "mismatch_pending";
  issueType: string | null;
  issueDescription: string | null;
  createdAt: string;
  sessionDeleted: boolean;
  session: {
    id: string;
    tableNumber: number | null;
    orderNumber: number | null;
    status: string;
    total: number;
    customerName: string | null;
    customerPhone: string | null;
    orderType: string;
  } | null;
}

const fetcher = async (url: string) => {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) return { issues: [] };
  return res.json();
};

function formatRupees(paise: number) {
  return `₹${(paise / 100).toFixed(2)}`;
}

export function PaymentIssuesBanner() {
  const { data, mutate, isValidating } = useSWR<{ issues: PaymentIssueItem[] }>(
    "/api/hotel/payment-issues",
    fetcher,
    { refreshInterval: 30000, revalidateOnFocus: true }
  );

  const [busyId, setBusyId] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [methods, setMethods] = useState<Record<string, "Cash" | "UPI" | "Card" | "Waived">>({});
  const [balancesInr, setBalancesInr] = useState<Record<string, string>>({});

  const issues = data?.issues || [];
  if (issues.length === 0) return null;

  async function resolveRefund(issue: PaymentIssueItem) {
    setBusyId(issue.id);
    try {
      const res = await fetch(`/api/hotel/payment-issues/${issue.id}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resolve_refund",
          note: notes[issue.id] || "",
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        alert(json.error || "Failed to mark refund resolved");
      } else {
        await mutate();
      }
    } finally {
      setBusyId(null);
    }
  }

  async function collectBalance(issue: PaymentIssueItem) {
    const method = methods[issue.id] || "Cash";
    const rawInr =
      balancesInr[issue.id] !== undefined
        ? balancesInr[issue.id]
        : (issue.balanceDuePaise / 100).toFixed(2);
    const balancePaise = method === "Waived" ? 0 : Math.round(Number(rawInr) * 100);

    if (!Number.isFinite(balancePaise) || balancePaise < 0) {
      alert("Enter a valid balance amount.");
      return;
    }

    setBusyId(issue.id);
    try {
      const res = await fetch(`/api/hotel/payment-issues/${issue.id}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "collect_balance",
          method,
          balancePaise,
          note: notes[issue.id] || "",
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        alert(json.error || "Failed to collect balance & resolve");
      } else {
        await mutate();
      }
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="mb-6 rounded-2xl border border-rose-200 bg-rose-50/90 p-4 dark:border-rose-900/60 dark:bg-rose-950/30">
      <div className="flex items-center justify-between gap-3 mb-3">
        <div className="flex items-center gap-2 text-rose-800 dark:text-rose-200 font-bold text-sm">
          <AlertTriangle size={18} className="shrink-0 text-rose-600 dark:text-rose-400" />
          <span>
            {issues.length} Payment {issues.length === 1 ? "Issue" : "Issues"} Requiring Action
          </span>
        </div>
        <button
          type="button"
          onClick={() => mutate()}
          disabled={isValidating}
          className="inline-flex items-center gap-1 text-xs font-medium text-rose-700 hover:text-rose-900 dark:text-rose-300"
        >
          <RefreshCw size={13} className={isValidating ? "animate-spin" : ""} />
          Refresh
        </button>
      </div>

      <div className="space-y-3">
        {issues.map((issue) => {
          const isUnderpayment = issue.status === "mismatch_pending" && issue.issueType === "underpayment";
          const sessionLabel = issue.sessionDeleted
            ? "Deleted Session"
            : issue.session?.orderNumber
              ? `Order #${issue.session.orderNumber}`
              : issue.session?.tableNumber
                ? `Table ${issue.session.tableNumber}`
                : `Session ${issue.session?.id.slice(0, 8)}`;

          const defaultMethod = methods[issue.id] || "Cash";
          const defaultBalanceInr =
            balancesInr[issue.id] !== undefined
              ? balancesInr[issue.id]
              : (issue.balanceDuePaise / 100).toFixed(2);

          return (
            <div
              key={issue.id}
              className="rounded-xl border border-rose-200/80 bg-white p-3.5 shadow-sm dark:border-rose-900/50 dark:bg-zinc-900"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center rounded-full bg-rose-100 px-2.5 py-0.5 text-xs font-bold text-rose-700 dark:bg-rose-900/50 dark:text-rose-300">
                      {isUnderpayment ? "Balance Due" : "Refund Required"}
                    </span>
                    <span className="text-sm font-bold text-slate-900 dark:text-zinc-100">
                      {sessionLabel}
                    </span>
                    <span className="text-xs uppercase font-semibold text-slate-500">
                      {issue.gateway}
                    </span>
                  </div>
                  <p className="text-xs text-slate-700 dark:text-zinc-300">
                    {issue.issueDescription}
                  </p>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-zinc-400">
                    <span>Paid: <strong className="text-slate-800 dark:text-zinc-200">{formatRupees(issue.paidAmountPaise)}</strong></span>
                    <span>Bill: <strong className="text-slate-800 dark:text-zinc-200">{formatRupees(issue.expectedAmountPaise)}</strong></span>
                    {isUnderpayment ? (
                      <span>Balance Due: <strong className="text-amber-700 dark:text-amber-400">{formatRupees(issue.balanceDuePaise)}</strong></span>
                    ) : (
                      <span>Refund Due: <strong className="text-rose-700 dark:text-rose-400">{formatRupees(issue.refundDuePaise)}</strong></span>
                    )}
                    {issue.gatewayPaymentId && <span>Payment ID: <code>{issue.gatewayPaymentId}</code></span>}
                    <span>Order ID: <code>{issue.gatewayOrderId}</code></span>
                  </div>
                </div>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800">
                {isUnderpayment && (
                  <>
                    <select
                      value={defaultMethod}
                      onChange={(e) =>
                        setMethods((prev) => ({
                          ...prev,
                          [issue.id]: e.target.value as "Cash" | "UPI" | "Card" | "Waived",
                        }))
                      }
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium dark:border-zinc-700 dark:bg-zinc-800"
                    >
                      <option value="Cash">Cash</option>
                      <option value="UPI">UPI</option>
                      <option value="Card">Card</option>
                      <option value="Waived">Waive Balance</option>
                    </select>
                    {defaultMethod !== "Waived" && (
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={defaultBalanceInr}
                        onChange={(e) =>
                          setBalancesInr((prev) => ({ ...prev, [issue.id]: e.target.value }))
                        }
                        className="w-24 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-800"
                        placeholder="Amount ₹"
                      />
                    )}
                  </>
                )}

                <input
                  type="text"
                  value={notes[issue.id] || ""}
                  onChange={(e) => setNotes((prev) => ({ ...prev, [issue.id]: e.target.value }))}
                  placeholder={isUnderpayment ? "Collection note (optional)" : "Refund ref / note (optional)"}
                  className="flex-1 min-w-[180px] rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-800"
                />

                {isUnderpayment ? (
                  <Button
                    size="sm"
                    onClick={() => collectBalance(issue)}
                    disabled={busyId === issue.id}
                    className="h-8 text-xs bg-amber-600 hover:bg-amber-700 text-white"
                  >
                    <CheckCircle2 size={14} className="mr-1" />
                    {busyId === issue.id ? "Saving..." : "Collect Balance & Resolve"}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    onClick={() => resolveRefund(issue)}
                    disabled={busyId === issue.id}
                    className="h-8 text-xs bg-rose-600 hover:bg-rose-700 text-white"
                  >
                    <CheckCircle2 size={14} className="mr-1" />
                    {busyId === issue.id ? "Saving..." : "Mark Refund Resolved"}
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
