"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, ShieldAlert, Trash2, XCircle, CheckCircle2 } from "lucide-react";
import type {
  AdminErasureRequestView,
  ErasureRequestStatusFilter,
} from "@/lib/admin-erasure";

export function ErasureRequestsPanel() {
  const [requests, setRequests] = useState<AdminErasureRequestView[]>([]);
  const [statusFilter, setStatusFilter] = useState<ErasureRequestStatusFilter>("open");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [activeTicket, setActiveTicket] = useState<{
    row: AdminErasureRequestView;
    action: "verify_and_erase" | "reject";
  } | null>(null);
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const loadTickets = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/admin/erasure-requests?status=${encodeURIComponent(statusFilter)}`,
        { cache: "no-store" }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || "Failed to fetch privacy erasure requests.");
        return;
      }
      setRequests(Array.isArray(data.requests) ? data.requests : []);
    } catch {
      setError("Network error while loading privacy erasure requests.");
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    loadTickets();
  }, [loadTickets]);

  async function handleSubmitAction(e: React.FormEvent) {
    e.preventDefault();
    if (!activeTicket) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/admin/erasure-requests/${activeTicket.row.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: activeTicket.action,
          reason: reason.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || "Action failed.");
        return;
      }
      setNotice(
        activeTicket.action === "verify_and_erase"
          ? `Ticket ${activeTicket.row.ticketRef} verified & customer erased globally (${data.erasureRef}).`
          : `Ticket ${activeTicket.row.ticketRef} rejected and audit-logged.`
      );
      setActiveTicket(null);
      setReason("");
      await loadTickets();
    } catch {
      setError("Network error while processing erasure request.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mt-12 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold flex items-center gap-2">
            <ShieldAlert className="w-5 h-5 text-red-600" />
            Privacy Erasure Tickets
          </h2>
          <p className="text-sm text-gray-500 dark:text-zinc-400">
            Support-verified &ldquo;Delete Everywhere&rdquo; requests submitted via /privacy. Only masked numbers are displayed; actions require a reason and are audit-logged.
          </p>
        </div>
        <div className="flex gap-1.5">
          {(["open", "verified_erased", "rejected", "all"] as ErasureRequestStatusFilter[]).map(
            (st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold capitalize ${
                  statusFilter === st
                    ? "bg-gray-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                    : "bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-zinc-300"
                }`}
              >
                {st.replace(/_/g, " ")}
              </button>
            )
          )}
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-sm text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {notice && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-sm text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      <div className="bg-white dark:bg-[#16161A] rounded-xl border border-gray-200 dark:border-zinc-800 overflow-x-auto">
        {loading ? (
          <div className="py-10 flex items-center justify-center gap-2 text-sm text-gray-500">
            <Loader2 className="w-4 h-4 animate-spin" /> Loading tickets...
          </div>
        ) : requests.length === 0 ? (
          <p className="py-8 px-4 text-center text-sm text-gray-500">
            No {statusFilter === "all" ? "" : statusFilter.replace(/_/g, " ")} erasure tickets.
          </p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-200 dark:border-zinc-800 text-xs uppercase text-gray-500 dark:text-zinc-400">
                <th className="py-3 px-4">Ticket</th>
                <th className="py-3 px-4">Masked Phone</th>
                <th className="py-3 px-4">Note / Resolution</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Created</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
              {requests.map((r) => (
                <tr key={r.id}>
                  <td className="py-3 px-4 font-mono text-xs font-semibold">{r.ticketRef}</td>
                  <td className="py-3 px-4 font-mono text-xs">{r.maskedPhone}</td>
                  <td className="py-3 px-4 text-xs text-gray-600 dark:text-zinc-300 max-w-xs">
                    {r.requesterNote && <div>{r.requesterNote}</div>}
                    {r.resolutionNote && (
                      <div className="text-gray-400 mt-0.5">Reason: {r.resolutionNote}</div>
                    )}
                    {!r.requesterNote && !r.resolutionNote && "—"}
                  </td>
                  <td className="py-3 px-4 text-xs font-semibold capitalize">
                    {r.status.replace(/_/g, " ")}
                  </td>
                  <td className="py-3 px-4 text-xs text-gray-500">
                    {new Date(r.createdAt).toLocaleString("en-IN")}
                  </td>
                  <td className="py-3 px-4 text-right">
                    {r.status === "open" ? (
                      <div className="inline-flex gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setReason("");
                            setActiveTicket({ row: r, action: "verify_and_erase" });
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-semibold"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          Verify &amp; Erase
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setReason("");
                            setActiveTicket({ row: r, action: "reject" });
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-zinc-700 text-xs font-semibold"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          Reject
                        </button>
                      </div>
                    ) : (
                      <span className="text-xs text-gray-400">
                        {r.resolvedAt
                          ? new Date(r.resolvedAt).toLocaleDateString("en-IN")
                          : "Done"}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {activeTicket && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSubmitAction}
            className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl max-w-md w-full p-6 space-y-4 shadow-xl"
          >
            <h3 className="text-lg font-bold">
              {activeTicket.action === "verify_and_erase"
                ? `Verify & Erase (${activeTicket.row.ticketRef})`
                : `Reject Ticket (${activeTicket.row.ticketRef})`}
            </h3>
            <p className="text-sm text-gray-600 dark:text-zinc-300">
              Masked number: <span className="font-mono">{activeTicket.row.maskedPhone}</span>. Enter a mandatory audit reason (at least 10 characters).
            </p>
            <textarea
              required
              minLength={10}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Verified caller ownership via WhatsApp support message on 31 Dec"
              className="w-full rounded-xl border border-gray-200 dark:border-zinc-700 bg-gray-50 dark:bg-zinc-900 p-3 text-sm"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={() => setActiveTicket(null)}
                className="px-4 py-2 rounded-xl border border-gray-200 dark:border-zinc-700 text-sm"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting || reason.trim().length < 10}
                className={`px-4 py-2 rounded-xl text-white text-sm font-semibold disabled:opacity-50 ${
                  activeTicket.action === "verify_and_erase"
                    ? "bg-red-600 hover:bg-red-700"
                    : "bg-gray-900 hover:bg-black"
                }`}
              >
                {submitting
                  ? "Processing..."
                  : activeTicket.action === "verify_and_erase"
                    ? "Confirm Global Erasure"
                    : "Confirm Rejection"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
