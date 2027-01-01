"use client";

import { useState } from "react";
import {
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Loader2,
  ShieldAlert,
  Upload,
  X,
} from "lucide-react";
import type { ImportPreviewResult } from "@/lib/customer-import";

export function CustomerImportModal({
  open,
  onClose,
  onCompleted,
}: {
  open: boolean;
  onClose: () => void;
  onCompleted: (message: string) => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreviewResult | null>(null);
  const [declarationAccepted, setDeclarationAccepted] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  function resetAll() {
    setFile(null);
    setPreview(null);
    setDeclarationAccepted(false);
    setError(null);
  }

  async function handlePreview(e: React.FormEvent) {
    e.preventDefault();
    if (!file) return;
    setLoadingPreview(true);
    setError(null);
    setPreview(null);
    setDeclarationAccepted(false);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/hotel/customers/import/preview", {
        method: "POST",
        body: form,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || "Could not parse uploaded file.");
        return;
      }
      setPreview(data as ImportPreviewResult);
    } catch {
      setError("Network error while inspecting spreadsheet.");
    } finally {
      setLoadingPreview(false);
    }
  }

  async function handleCommit() {
    if (!preview?.commitToken) return;
    setCommitting(true);
    setError(null);
    try {
      const res = await fetch("/api/hotel/customers/import/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          commitToken: preview.commitToken,
          declarationAccepted: preview.requiresDeclaration ? declarationAccepted : false,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || "Failed to import customers.");
        return;
      }
      const msg = `Imported ${data.insertedCount} new, updated ${data.updatedCount} existing (${data.consentedCount} consented, ${data.skippedOptOutCount} opted-out skipped).`;
      resetAll();
      onCompleted(msg);
      onClose();
    } catch {
      setError("Network error while saving imported customers. Safe to retry.");
    } finally {
      setCommitting(false);
    }
  }

  function downloadIssuesCsv() {
    if (!preview?.issuesCsv) return;
    const blob = new Blob([preview.issuesCsv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `import-issues-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function handleDownloadTemplate(format: "xlsx" | "csv") {
    setError(null);
    try {
      const res = await fetch(`/api/hotel/customers/import/template?format=${format}`);
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data?.error || "Failed to download template.");
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `qrdine-customers-template.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setError("Network error while downloading template.");
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl max-w-3xl w-full p-6 space-y-5 shadow-xl my-8">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <FileSpreadsheet className="w-5 h-5 text-brand-600" />
              Import Customers (Excel / CSV)
            </h2>
            <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1">
              Max 2 MB and 5,000 rows (.xlsx or .csv). Imported contacts cannot receive promotions unless both consent_date and valid consent_method are provided. Opt-outs always win.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              resetAll();
              onClose();
            }}
            aria-label="Close import modal"
            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-700 dark:hover:text-zinc-200"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Template downloads */}
        <div className="flex flex-wrap items-center gap-2 p-3 rounded-xl bg-gray-50 dark:bg-zinc-900/60 border border-gray-200 dark:border-zinc-800 text-xs">
          <span className="font-semibold text-gray-700 dark:text-zinc-300 mr-1">
            Download Template:
          </span>
          <button
            type="button"
            onClick={() => handleDownloadTemplate("xlsx")}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-800 border border-gray-200 dark:border-zinc-700 font-semibold hover:bg-gray-100"
          >
            <Download className="w-3.5 h-3.5" />
            Excel (.xlsx)
          </button>
          <button
            type="button"
            onClick={() => handleDownloadTemplate("csv")}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-800 border border-gray-200 dark:border-zinc-700 font-semibold hover:bg-gray-100"
          >
            <Download className="w-3.5 h-3.5" />
            CSV (.csv)
          </button>
        </div>

        {error && (
          <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-sm text-red-700 dark:text-red-300 flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 mt-0.5 flex-shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {!preview ? (
          <form onSubmit={handlePreview} className="space-y-4">
            <div className="border-2 border-dashed border-gray-300 dark:border-zinc-700 rounded-2xl p-6 text-center space-y-2">
              <Upload className="w-8 h-8 text-gray-400 mx-auto" />
              <label className="block text-sm font-medium text-gray-700 dark:text-zinc-200 cursor-pointer">
                <span>{file ? file.name : "Choose a .xlsx or .csv file"}</span>
                <input
                  type="file"
                  accept=".csv,.xlsx"
                  onChange={(e) => setFile(e.target.files?.[0] || null)}
                  className="mt-2 block w-full text-xs text-gray-500 file:mr-4 file:py-2 file:px-4 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-brand-600 file:text-white hover:file:bg-brand-700 cursor-pointer"
                />
              </label>
              <p className="text-[11px] text-gray-400">
                Allowed consent methods: paper_form, website_form, verbal_in_store. Billing receipts alone are rejected.
              </p>
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  resetAll();
                  onClose();
                }}
                className="px-4 py-2 rounded-xl border border-gray-200 dark:border-zinc-700 text-sm"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!file || loadingPreview}
                className="inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-brand-600 hover:bg-brand-700 text-white text-sm font-semibold disabled:opacity-50"
              >
                {loadingPreview && <Loader2 className="w-4 h-4 animate-spin" />}
                Preview Import
              </button>
            </div>
          </form>
        ) : (
          <div className="space-y-4">
            {/* Counts */}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-xs">
              <div className="p-3 rounded-xl bg-gray-50 dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800">
                <div className="text-gray-500">New Contact Only</div>
                <div className="text-lg font-bold">{preview.summary.validContactOnly}</div>
              </div>
              <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900">
                <div className="text-emerald-700 dark:text-emerald-300">New Consented</div>
                <div className="text-lg font-bold">{preview.summary.validWithConsent}</div>
              </div>
              <div className="p-3 rounded-xl bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900">
                <div className="text-blue-700 dark:text-blue-300">Existing Matches</div>
                <div className="text-lg font-bold">{preview.summary.existingCustomer}</div>
              </div>
              <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900">
                <div className="text-amber-700 dark:text-amber-300">In-File Duplicates</div>
                <div className="text-lg font-bold">{preview.summary.duplicateInFile}</div>
              </div>
              <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900">
                <div className="text-red-700 dark:text-red-300">Opt-Outs Skipped</div>
                <div className="text-lg font-bold">{preview.summary.skippedOptedOut}</div>
              </div>
              <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900">
                <div className="text-red-700 dark:text-red-300">Invalid Rows</div>
                <div className="text-lg font-bold">{preview.summary.invalid}</div>
              </div>
            </div>

            {preview.issuesCsv && (
              <div className="flex items-center justify-between p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-xs">
                <span className="text-amber-800 dark:text-amber-200 font-medium">
                  Some rows had duplicates, errors, or prior opt-outs and will not be opted in.
                </span>
                <button
                  type="button"
                  onClick={downloadIssuesCsv}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-amber-300 dark:border-amber-800 font-semibold text-amber-800 dark:text-amber-200"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download Issue Report
                </button>
              </div>
            )}

            {/* Preview table */}
            <div className="max-h-60 overflow-y-auto border border-gray-200 dark:border-zinc-800 rounded-xl">
              <table className="w-full text-left text-xs">
                <thead className="bg-gray-50 dark:bg-zinc-900 sticky top-0 border-b border-gray-200 dark:border-zinc-800">
                  <tr>
                    <th className="py-2 px-3">Row</th>
                    <th className="py-2 px-3">Name</th>
                    <th className="py-2 px-3">Phone</th>
                    <th className="py-2 px-3">Consent</th>
                    <th className="py-2 px-3">Result</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
                  {preview.previewRows.map((r, idx) => (
                    <tr key={`${r.rowNumber}-${idx}`}>
                      <td className="py-2 px-3 font-mono">{r.rowNumber}</td>
                      <td className="py-2 px-3">{r.name || "Guest"}</td>
                      <td className="py-2 px-3 font-mono">{r.maskedPhone}</td>
                      <td className="py-2 px-3">
                        {r.consentDate ? `${r.consentDate} (${r.consentMethod})` : "Contact only"}
                      </td>
                      <td className="py-2 px-3">{r.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {preview.requiresDeclaration && (
              <label className="flex items-start gap-3 p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-900 dark:text-emerald-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={declarationAccepted}
                  onChange={(e) => setDeclarationAccepted(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-emerald-400 text-emerald-600"
                />
                <span>
                  <strong className="block mb-1">
                    Owner Consent Declaration ({preview.declarationVersion})
                  </strong>
                  {preview.declarationText}
                </span>
              </label>
            )}

            <div className="flex justify-between items-center pt-2">
              <button
                type="button"
                disabled={committing}
                onClick={resetAll}
                className="px-4 py-2 rounded-xl border border-gray-200 dark:border-zinc-700 text-xs font-semibold"
              >
                Upload Different File
              </button>
              <button
                type="button"
                disabled={
                  committing ||
                  !preview.commitToken ||
                  (preview.requiresDeclaration && !declarationAccepted)
                }
                onClick={handleCommit}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold disabled:opacity-50"
              >
                {committing ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <CheckCircle2 className="w-4 h-4" />
                )}
                {committing
                  ? "Importing..."
                  : `Confirm Import (${preview.summary.readyToImportCount} contacts)`}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
