"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  ContactRound,
  Download,
  Eye,
  EyeOff,
  Loader2,
  Search,
  Trash2,
  Users,
  CheckCircle2,
  Ban,
  Clock,
  RefreshCw,
  Upload,
  UserPlus,
  Pencil,
  Megaphone,
  Lock,
} from "lucide-react";
import { CustomerImportModal } from "@/components/customers/customer-import-modal";
import { PlanUpgradePaywall } from "@/components/dashboard/plan-upgrade-paywall";
import { usePlan } from "@/lib/contexts/plan-context";
import { ELITE_PLAN_BENEFITS } from "@/lib/plan-enforcement";
import { buildImportConsentDeclaration } from "@/lib/consent-declaration";
import { formatINR } from "@/lib/utils";
import type {
  CustomerListFilter,
  HotelCustomerView,
  HotelCustomersSummary,
} from "@/lib/customers-service";

const FILTER_OPTIONS: Array<{ value: CustomerListFilter; label: string }> = [
  { value: "all", label: "All Customers" },
  { value: "opted_in", label: "Opted In (Offers)" },
  { value: "contact_only", label: "Contacts Only" },
  { value: "opted_out", label: "Opted Out" },
  { value: "repeat", label: "Repeat (2+ Visits)" },
  { value: "inactive_30d", label: "Inactive 30d+" },
];

export default function CustomersPage() {
  const { canAccess } = usePlan();
  const hasImportAccess = canAccess("customer_import");
  const hasOffersAccess = canAccess("whatsapp_offers");
  const [customers, setCustomers] = useState<HotelCustomerView[]>([]);
  const [summary, setSummary] = useState<HotelCustomersSummary>({
    total: 0,
    optedIn: 0,
    contactOnly: 0,
    optedOut: 0,
    repeatVisitors: 0,
  });
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const pageSize = 50;

  const [searchInput, setSearchInput] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [filter, setFilter] = useState<CustomerListFilter>("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [revealPhones, setRevealPhones] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<HotelCustomerView | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importUpgradeOpen, setImportUpgradeOpen] = useState(false);
  const [hotelName, setHotelName] = useState("this restaurant");

  // Add customer modal state (Contact only by default; every opt-in box starts unticked)
  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState("");
  const [addPhone, setAddPhone] = useState("");
  const [addConsentRecorded, setAddConsentRecorded] = useState(false);
  const [addConsentDate, setAddConsentDate] = useState("");
  const [addConsentMethod, setAddConsentMethod] = useState<"paper_form" | "website_form" | "verbal_in_store">("paper_form");
  const [addDeclarationAccepted, setAddDeclarationAccepted] = useState(false);
  const [addSaving, setAddSaving] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  // Edit name modal state
  const [editTarget, setEditTarget] = useState<HotelCustomerView | null>(null);
  const [editNameValue, setEditNameValue] = useState("");
  const [editSaving, setEditSaving] = useState(false);

  const loadCustomers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        filter,
        page: String(page),
        pageSize: String(pageSize),
      });
      if (appliedSearch.trim()) {
        params.set("search", appliedSearch.trim());
      }
      const res = await fetch(`/api/hotel/customers?${params.toString()}`, {
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || "Failed to load customer records.");
        return;
      }
      setCustomers(Array.isArray(data.customers) ? data.customers : []);
      setTotal(Number(data.total || 0));
      if (data.summary) setSummary(data.summary);
      if (data.hotelName) setHotelName(String(data.hotelName));
    } catch {
      setError("Network error while loading customers.");
    } finally {
      setLoading(false);
    }
  }, [appliedSearch, filter, page]);

  useEffect(() => {
    loadCustomers();
  }, [loadCustomers]);

  function handleSearchSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPage(1);
    setAppliedSearch(searchInput.trim());
  }

  async function handleExportCsv() {
    setExporting(true);
    setError(null);
    setNotice(null);
    try {
      const params = new URLSearchParams({ filter });
      if (appliedSearch.trim()) params.set("search", appliedSearch.trim());
      const res = await fetch(`/api/hotel/customers/export?${params.toString()}`);
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        setError(errData?.error || "Failed to export customers.");
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `customers-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setNotice("CSV export completed and logged for security audit.");
    } catch {
      setError("Network error while exporting CSV.");
    } finally {
      setExporting(false);
    }
  }

  async function handleConfirmDelete() {
    if (!confirmDelete) return;
    setDeleting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/hotel/customers/${confirmDelete.id}`, {
        method: "DELETE",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || "Could not delete customer record.");
        return;
      }
      setConfirmDelete(null);
      setNotice(
        data?.tombstonePreserved
          ? "Customer record deleted. Their opt-out preference remains enforced permanently."
          : "Customer record deleted."
      );
      await loadCustomers();
    } catch {
      setError("Network error while deleting customer.");
    } finally {
      setDeleting(false);
    }
  }

  function resetAddModal() {
    setAddName("");
    setAddPhone("");
    setAddConsentRecorded(false);
    setAddConsentDate("");
    setAddConsentMethod("paper_form");
    setAddDeclarationAccepted(false);
    setAddError(null);
  }

  async function handleAddCustomer(e: React.FormEvent) {
    e.preventDefault();
    setAddSaving(true);
    setAddError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/hotel/customers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: addName.trim() || null,
          phone: addPhone.trim(),
          consentRecorded: addConsentRecorded,
          consentDate: addConsentRecorded ? addConsentDate : null,
          consentMethod: addConsentRecorded ? addConsentMethod : null,
          declarationAccepted: addConsentRecorded ? addDeclarationAccepted : false,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAddError(data?.error || "Could not save customer.");
        return;
      }
      setAddOpen(false);
      resetAddModal();
      setNotice(
        data.skippedOptOut
          ? "Customer contact updated. Previous opt-out remains strictly enforced."
          : data.action === "updated"
            ? "Existing customer record updated."
            : addConsentRecorded
              ? "Customer added with recorded offers consent."
              : "Customer saved as Contact Only (no promotional messages without consent)."
      );
      await loadCustomers();
    } catch {
      setAddError("Network error while adding customer.");
    } finally {
      setAddSaving(false);
    }
  }

  async function handleSaveCustomerName(e: React.FormEvent) {
    e.preventDefault();
    if (!editTarget) return;
    setEditSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/hotel/customers/${editTarget.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: editNameValue.trim() || null }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || "Could not update customer name.");
        return;
      }
      setEditTarget(null);
      setNotice("Customer name updated.");
      await loadCustomers();
    } catch {
      setError("Network error while updating name.");
    } finally {
      setEditSaving(false);
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="max-w-7xl mx-auto space-y-5">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2.5">
            <ContactRound className="w-6 h-6 text-brand-600 shrink-0" />
            <span>Customers &amp; Consent</span>
          </h1>
          <p className="text-sm text-gray-500 dark:text-zinc-400 mt-1">
            Owner-only directory for your restaurant&apos;s diners. Phone numbers are encrypted at rest and exports are audit-logged.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              resetAddModal();
              setAddOpen(true);
            }}
            className="inline-flex items-center gap-1.5 min-h-[40px] px-3.5 py-2 rounded-xl bg-brand-600 hover:bg-brand-700 text-white text-xs font-semibold"
          >
            <UserPlus className="w-4 h-4" />
            Add Customer
          </button>

          <Link
            href="/dashboard/promotions"
            className="inline-flex items-center gap-1.5 min-h-[40px] px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
          >
            {hasOffersAccess ? <Megaphone className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
            Create Offer{!hasOffersAccess ? " (Elite)" : ""}
          </Link>

          <button
            type="button"
            onClick={() => setRevealPhones((v) => !v)}
            className="inline-flex items-center gap-1.5 min-h-[40px] px-3.5 py-2 rounded-xl border border-gray-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-semibold text-gray-700 dark:text-zinc-200 hover:bg-gray-50 dark:hover:bg-zinc-800"
          >
            {revealPhones ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            {revealPhones ? "Hide Numbers" : "Reveal Numbers"}
          </button>

          <button
            type="button"
            onClick={() => {
              if (!hasImportAccess) setImportUpgradeOpen(true);
              else setImportOpen(true);
            }}
            className={`inline-flex items-center gap-1.5 min-h-[40px] px-3.5 py-2 rounded-xl border text-xs font-semibold ${
              hasImportAccess
                ? "border-brand-200 dark:border-brand-800 bg-brand-50 dark:bg-brand-950/40 text-brand-700 dark:text-brand-300 hover:bg-brand-100"
                : "border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300 hover:bg-amber-100"
            }`}
          >
            {hasImportAccess ? <Upload className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
            Import Excel / CSV{!hasImportAccess ? " (Elite)" : ""}
          </button>

          <button
            type="button"
            onClick={handleExportCsv}
            disabled={exporting}
            className="inline-flex items-center gap-1.5 min-h-[40px] px-3.5 py-2 rounded-xl bg-gray-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-semibold hover:bg-black dark:hover:bg-white disabled:opacity-50"
          >
            {exporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
            Export CSV
          </button>
        </div>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 sm:gap-4">
        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-4">
          <div className="flex items-center justify-between text-xs text-gray-500 dark:text-zinc-400">
            <span>Total Customers</span>
            <Users className="w-4 h-4" />
          </div>
          <p className="text-2xl font-bold text-gray-900 dark:text-white mt-1.5">
            {summary.total}
          </p>
        </div>

        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-4">
          <div className="flex items-center justify-between text-xs text-emerald-600 dark:text-emerald-400">
            <span>Opted In</span>
            <CheckCircle2 className="w-4 h-4" />
          </div>
          <p className="text-2xl font-bold text-gray-900 dark:text-white mt-1.5">
            {summary.optedIn}
          </p>
        </div>

        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-4">
          <div className="flex items-center justify-between text-xs text-gray-500 dark:text-zinc-400">
            <span>Contacts Only</span>
            <Clock className="w-4 h-4" />
          </div>
          <p className="text-2xl font-bold text-gray-900 dark:text-white mt-1.5">
            {summary.contactOnly}
          </p>
        </div>

        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-4">
          <div className="flex items-center justify-between text-xs text-red-600 dark:text-red-400">
            <span>Opted Out</span>
            <Ban className="w-4 h-4" />
          </div>
          <p className="text-2xl font-bold text-gray-900 dark:text-white mt-1.5">
            {summary.optedOut}
          </p>
        </div>

        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-4 col-span-2 lg:col-span-1">
          <div className="flex items-center justify-between text-xs text-brand-600 dark:text-brand-400">
            <span>Repeat (2+ Visits)</span>
            <RefreshCw className="w-4 h-4" />
          </div>
          <p className="text-2xl font-bold text-gray-900 dark:text-white mt-1.5">
            {summary.repeatVisitors}
          </p>
        </div>
      </div>

      {/* Search + Filters */}
      <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-4 space-y-3">
        <form onSubmit={handleSearchSubmit} className="flex flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-gray-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search by name, last 4 digits, or full phone number..."
              className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-gray-200 dark:border-zinc-700 bg-gray-50 dark:bg-zinc-900 text-sm text-gray-900 dark:text-white focus:outline-none focus:border-brand-500"
            />
          </div>
          <div className="flex gap-2">
            <button
              type="submit"
              className="px-4 py-2.5 rounded-xl bg-brand-600 hover:bg-brand-700 text-white text-sm font-semibold"
            >
              Search
            </button>
            {appliedSearch && (
              <button
                type="button"
                onClick={() => {
                  setSearchInput("");
                  setAppliedSearch("");
                  setPage(1);
                }}
                className="px-3.5 py-2.5 rounded-xl border border-gray-200 dark:border-zinc-700 text-sm text-gray-600 dark:text-zinc-300"
              >
                Clear
              </button>
            )}
          </div>
        </form>

        <div className="flex flex-wrap gap-2">
          {FILTER_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => {
                setFilter(opt.value);
                setPage(1);
              }}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                filter === opt.value
                  ? "bg-brand-600 text-white"
                  : "bg-gray-100 dark:bg-zinc-800 text-gray-700 dark:text-zinc-300 hover:bg-gray-200 dark:hover:bg-zinc-700"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-sm text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {notice && (
        <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-sm text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      )}

      {/* Table */}
      <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl overflow-hidden">
        {loading ? (
          <div className="py-16 flex flex-col items-center justify-center gap-3 text-gray-500">
            <Loader2 className="w-6 h-6 animate-spin" />
            <p className="text-sm">Loading customers...</p>
          </div>
        ) : customers.length === 0 ? (
          <div className="py-16 text-center space-y-2 px-4">
            <ContactRound className="w-10 h-10 text-gray-300 dark:text-zinc-700 mx-auto" />
            <p className="text-sm font-medium text-gray-700 dark:text-zinc-300">
              No matching customer records
            </p>
            <p className="text-xs text-gray-500 dark:text-zinc-400">
              Customers appear automatically when diners provide their phone number at checkout.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-left border-collapse">
              <thead>
                <tr className="border-b border-gray-200 dark:border-zinc-800 text-[11px] uppercase tracking-wider text-gray-500 dark:text-zinc-400 bg-gray-50/70 dark:bg-zinc-900/50">
                  <th className="py-3 px-4">Customer</th>
                  <th className="py-3 px-4">Phone</th>
                  <th className="py-3 px-4">Visits</th>
                  <th className="py-3 px-4">Total Spend</th>
                  <th className="py-3 px-4">Offers Consent</th>
                  <th className="py-3 px-4">Last Visit</th>
                  <th className="py-3 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-zinc-800/70 text-sm">
                {customers.map((c) => (
                  <tr key={c.id} className="hover:bg-gray-50/60 dark:hover:bg-zinc-900/30">
                    <td className="py-3.5 px-4">
                      <div className="font-medium text-gray-900 dark:text-white">
                        {c.name || "Guest Diner"}
                      </div>
                      <div className="text-[11px] text-gray-500 dark:text-zinc-400 capitalize">
                        Source: {c.source.replace(/_/g, " ")}
                      </div>
                    </td>
                    <td className="py-3.5 px-4 font-mono text-xs text-gray-700 dark:text-zinc-300">
                      {revealPhones ? c.phone || c.maskedPhone : c.maskedPhone}
                    </td>
                    <td className="py-3.5 px-4 text-gray-700 dark:text-zinc-300">
                      <span className="font-semibold">{c.totalVisits}</span>
                      <span className="text-xs text-gray-400 ml-1">
                        ({c.monthlyVisits} mo)
                      </span>
                    </td>
                    <td className="py-3.5 px-4 font-semibold text-gray-900 dark:text-white">
                      {formatINR(c.totalSpent)}
                    </td>
                    <td className="py-3.5 px-4">
                      {c.whatsappOptOut ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300">
                          Opted Out
                        </span>
                      ) : c.whatsappOptIn ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                          Opted In
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-zinc-300">
                          Contact Only
                        </span>
                      )}
                    </td>
                    <td className="py-3.5 px-4 text-xs text-gray-500 dark:text-zinc-400">
                      {c.lastVisitDate
                        ? new Date(c.lastVisitDate).toLocaleDateString("en-IN", {
                            day: "2-digit",
                            month: "short",
                            year: "numeric",
                          })
                        : "—"}
                    </td>
                    <td className="py-3.5 px-4 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setEditTarget(c);
                            setEditNameValue(c.name || "");
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-gray-700 dark:text-zinc-200 hover:bg-gray-100 dark:hover:bg-zinc-800"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                          Edit Name
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(c)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination */}
        {total > pageSize && (
          <div className="px-4 py-3 border-t border-gray-200 dark:border-zinc-800 flex items-center justify-between text-xs text-gray-500 dark:text-zinc-400">
            <span>
              Page {page} of {totalPages} ({total} total)
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1.5 rounded-lg border border-gray-200 dark:border-zinc-700 disabled:opacity-40"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="px-3 py-1.5 rounded-lg border border-gray-200 dark:border-zinc-700 disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Delete Modal */}
      {confirmDelete && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl max-w-md w-full p-6 space-y-4 shadow-xl">
            <h2 className="text-lg font-bold text-gray-900 dark:text-white">
              Delete Customer Record?
            </h2>
            <p className="text-sm text-gray-600 dark:text-zinc-300">
              Remove <strong>{confirmDelete.name || confirmDelete.maskedPhone}</strong> from your customer list?
              {confirmDelete.whatsappOptOut &&
                " Their WhatsApp opt-out preference will be permanently preserved so they are never messaged again."}
            </p>
            <div className="flex justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setConfirmDelete(null)}
                className="px-4 py-2 rounded-xl border border-gray-200 dark:border-zinc-700 text-sm font-medium"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={handleConfirmDelete}
                className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-semibold disabled:opacity-50"
              >
                {deleting ? "Deleting..." : "Delete Record"}
              </button>
            </div>
          </div>
        </div>
      )}

      <CustomerImportModal
        open={importOpen && hasImportAccess}
        onClose={() => setImportOpen(false)}
        onCompleted={async (msg) => {
          setNotice(msg);
          await loadCustomers();
        }}
      />

      {importUpgradeOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-3 sm:p-4 overflow-y-auto"
          onClick={() => setImportUpgradeOpen(false)}
        >
          <div className="max-w-2xl w-full relative" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => setImportUpgradeOpen(false)}
              className="absolute right-4 top-4 z-10 px-3 py-1.5 rounded-xl bg-slate-800 text-slate-200 text-xs font-semibold hover:bg-slate-700"
            >
              Close
            </button>
            <PlanUpgradePaywall
              featureName="Customer Excel / CSV Import"
              requiredPlan="Elite"
              description="Upload up to 5,000 customer rows at once with automatic phone validation, duplicate detection, and verifiable consent records."
              benefits={ELITE_PLAN_BENEFITS}
            />
          </div>
        </div>
      )}

      {/* Add Customer Modal (defaults strictly to Contact Only unless consent & declaration are recorded) */}
      {addOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-3 sm:p-4">
          <form
            onSubmit={handleAddCustomer}
            className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl max-w-md w-full p-5 sm:p-6 space-y-4 shadow-xl max-h-[90vh] overflow-y-auto"
          >
            <div>
              <h2 className="text-lg font-bold text-gray-900 dark:text-white">
                Add Customer
              </h2>
              <p className="text-xs text-gray-500 dark:text-zinc-400 mt-0.5">
                Saved as Contact Only by default unless you record existing WhatsApp offer consent.
              </p>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                Name (Optional)
              </label>
              <input
                type="text"
                maxLength={80}
                value={addName}
                onChange={(e) => setAddName(e.target.value)}
                placeholder="e.g. Rahul Sharma"
                className="w-full min-h-[44px] border border-gray-200 dark:border-zinc-700 rounded-xl px-3.5 py-2 text-base sm:text-sm bg-white dark:bg-zinc-900"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                Phone Number *
              </label>
              <input
                type="tel"
                required
                maxLength={20}
                value={addPhone}
                onChange={(e) => setAddPhone(e.target.value.replace(/[^\d+\-\s()]/g, ""))}
                placeholder="e.g. 9876543210 or +1 555 669 4031"
                className="w-full min-h-[44px] border border-gray-200 dark:border-zinc-700 rounded-xl px-3.5 py-2 text-base sm:text-sm bg-white dark:bg-zinc-900"
              />
            </div>

            <div className="rounded-xl border border-gray-200 dark:border-zinc-800 p-3.5 space-y-3 bg-gray-50/70 dark:bg-zinc-900/50">
              <label className="flex items-start gap-2.5 text-xs font-semibold text-gray-800 dark:text-zinc-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={addConsentRecorded}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setAddConsentRecorded(checked);
                    if (!checked) setAddDeclarationAccepted(false);
                  }}
                  className="mt-0.5 h-4 w-4 rounded text-emerald-600"
                />
                <span>This customer already agreed to receive WhatsApp offers</span>
              </label>

              {addConsentRecorded && (
                <div className="space-y-3 pt-1">
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                      Consent Date *
                    </label>
                    <input
                      type="date"
                      required
                      value={addConsentDate}
                      onChange={(e) => setAddConsentDate(e.target.value)}
                      className="w-full min-h-[42px] border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-base sm:text-sm bg-white dark:bg-zinc-900"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                      How Consent Was Given *
                    </label>
                    <select
                      value={addConsentMethod}
                      onChange={(e) => setAddConsentMethod(e.target.value as any)}
                      className="w-full min-h-[42px] border border-gray-200 dark:border-zinc-700 rounded-lg px-3 py-2 text-base sm:text-sm bg-white dark:bg-zinc-900"
                    >
                      <option value="paper_form">Signed Paper / Register Form</option>
                      <option value="website_form">Restaurant Website / Booking Form</option>
                      <option value="verbal_in_store">Verbal Permission in Store</option>
                    </select>
                  </div>
                  <label className="flex items-start gap-2.5 text-[11px] leading-snug text-gray-700 dark:text-zinc-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={addDeclarationAccepted}
                      onChange={(e) => setAddDeclarationAccepted(e.target.checked)}
                      className="mt-0.5 h-4 w-4 rounded text-emerald-600"
                    />
                    <span>{buildImportConsentDeclaration(hotelName)}</span>
                  </label>
                </div>
              )}
            </div>

            {addError && (
              <div className="rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 p-3 text-xs text-red-700 dark:text-red-300">
                {addError}
              </div>
            )}

            <div className="flex justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={addSaving}
                onClick={() => setAddOpen(false)}
                className="min-h-[42px] px-4 py-2 rounded-xl border border-gray-200 dark:border-zinc-700 text-sm font-medium"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={addSaving || (addConsentRecorded && !addDeclarationAccepted)}
                className="min-h-[42px] px-4 py-2 rounded-xl bg-brand-600 hover:bg-brand-700 text-white text-sm font-semibold disabled:opacity-50"
              >
                {addSaving ? "Saving..." : "Save Customer"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Edit Name Modal */}
      {editTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-3 sm:p-4">
          <form
            onSubmit={handleSaveCustomerName}
            className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl max-w-sm w-full p-5 sm:p-6 space-y-4 shadow-xl"
          >
            <div>
              <h2 className="text-lg font-bold text-gray-900 dark:text-white">
                Edit Customer Name
              </h2>
              <p className="text-xs text-gray-500 dark:text-zinc-400 mt-0.5 font-mono">
                {revealPhones ? editTarget.phone || editTarget.maskedPhone : editTarget.maskedPhone}
              </p>
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-zinc-300 mb-1">
                Customer Name
              </label>
              <input
                type="text"
                maxLength={80}
                value={editNameValue}
                onChange={(e) => setEditNameValue(e.target.value)}
                placeholder="Enter guest name"
                className="w-full min-h-[44px] border border-gray-200 dark:border-zinc-700 rounded-xl px-3.5 py-2 text-base sm:text-sm bg-white dark:bg-zinc-900"
              />
            </div>
            <div className="flex justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={editSaving}
                onClick={() => setEditTarget(null)}
                className="min-h-[42px] px-4 py-2 rounded-xl border border-gray-200 dark:border-zinc-700 text-sm font-medium"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={editSaving}
                className="min-h-[42px] px-4 py-2 rounded-xl bg-brand-600 hover:bg-brand-700 text-white text-sm font-semibold disabled:opacity-50"
              >
                {editSaving ? "Saving..." : "Save Name"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
