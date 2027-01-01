import { buildNonPiiErasureRef } from "./customer-privacy";
import { assertPhoneCryptoConfigured, decryptPhone } from "./phone-crypto";

export type ErasureRequestStatusFilter = "open" | "verified_erased" | "rejected" | "all";

export interface AdminErasureRequestView {
  id: string;
  ticketRef: string;
  maskedPhone: string;
  requesterNote: string | null;
  status: "open" | "verified_erased" | "rejected";
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
  createdAt: string;
}

export interface AdminAuditWriterInput {
  hotelId: string | null;
  userId: string;
  action: string;
  entityType: string;
  entityId?: string;
  details?: Record<string, any>;
}

/**
 * Lists customer_erasure_requests for Superadmin review.
 * Strictly omits `phone_enc`, `phone_hash`, and any full phone number.
 */
export async function listAdminErasureRequests(input: {
  sb: any;
  status?: ErasureRequestStatusFilter;
  limit?: number;
}): Promise<AdminErasureRequestView[]> {
  const statusFilter: ErasureRequestStatusFilter = [
    "open",
    "verified_erased",
    "rejected",
    "all",
  ].includes(String(input.status))
    ? (input.status as ErasureRequestStatusFilter)
    : "open";

  const limit = Math.min(200, Math.max(1, Number(input.limit || 50)));

  let query = input.sb
    .from("customer_erasure_requests")
    .select(
      "id, ticket_ref, phone_last4, requester_note, status, resolved_by, resolved_at, resolution_note, created_at"
    )
    .order("created_at", { ascending: false })
    .limit(limit);

  if (statusFilter !== "all") {
    query = query.eq("status", statusFilter);
  }

  const { data, error } = await query;
  if (error) {
    throw new Error(error.message || "Failed to load erasure tickets");
  }

  return (data || []).map((row: any) => ({
    id: row.id,
    ticketRef: row.ticket_ref,
    maskedPhone: row.phone_last4 ? `******${row.phone_last4}` : "******",
    requesterNote: row.requester_note ?? null,
    status: row.status,
    resolvedBy: row.resolved_by ?? null,
    resolvedAt: row.resolved_at ?? null,
    resolutionNote: row.resolution_note ?? null,
    createdAt: row.created_at,
  }));
}

export async function resolveAdminErasureRequest(input: {
  sb: any;
  adminUserId: string;
  requestId: string;
  action: "verify_and_erase" | "reject";
  reason: string;
  logAuditFn?: (entry: AdminAuditWriterInput) => Promise<void>;
}): Promise<
  | { ok: true; status: "verified_erased"; erasureRef: string }
  | { ok: true; status: "rejected" }
  | { ok: false; status: number; error: string }
> {
  assertPhoneCryptoConfigured();

  const cleanReason = String(input.reason || "").trim();
  if (cleanReason.length < 10) {
    return {
      ok: false,
      status: 400,
      error: "Please enter a clear verification or rejection reason (at least 10 characters).",
    };
  }

  if (input.action !== "verify_and_erase" && input.action !== "reject") {
    return { ok: false, status: 400, error: "Invalid action." };
  }

  const { data: reqRow, error: fetchErr } = await input.sb
    .from("customer_erasure_requests")
    .select("id, ticket_ref, phone_hash, phone_enc, phone_last4, status")
    .eq("id", input.requestId)
    .maybeSingle();

  if (fetchErr) {
    throw new Error(fetchErr.message || "Failed to load erasure ticket");
  }
  if (!reqRow) {
    return { ok: false, status: 404, error: "Erasure request not found." };
  }
  if (reqRow.status !== "open") {
    return {
      ok: false,
      status: 409,
      error: `Erasure request was already ${reqRow.status.replace(/_/g, " ")}.`,
    };
  }

  const writeAudit = async (entry: AdminAuditWriterInput) => {
    if (input.logAuditFn) {
      await input.logAuditFn(entry);
      return;
    }
    const { error: auditErr } = await input.sb.from("platform_audit_logs").insert([entry]);
    if (auditErr) {
      throw new Error(auditErr.message || "Failed to write audit log");
    }
  };

  const nowIso = new Date().toISOString();

  if (input.action === "reject") {
    const { data: updated, error: updateErr } = await input.sb
      .from("customer_erasure_requests")
      .update({
        status: "rejected",
        phone_enc: null,
        phone_last4: null,
        resolved_by: input.adminUserId,
        resolved_at: nowIso,
        resolution_note: cleanReason,
      })
      .eq("id", reqRow.id)
      .eq("status", "open")
      .select("id")
      .maybeSingle();

    if (updateErr) {
      throw new Error(updateErr.message || "Failed to reject erasure ticket");
    }
    if (!updated) {
      return { ok: false, status: 409, error: "Erasure request is no longer open." };
    }

    await writeAudit({
      hotelId: null,
      userId: input.adminUserId,
      action: "admin.erasure_request.rejected",
      entityType: "customer_erasure_requests",
      entityId: reqRow.id,
      details: {
        ticketRef: reqRow.ticket_ref,
        reason: cleanReason,
      },
    });

    return { ok: true, status: "rejected" };
  }

  // verify_and_erase: decrypt transiently in Node to match any unbackfilled legacy rows too
  const normalizedPhone = reqRow.phone_enc ? decryptPhone(reqRow.phone_enc) : null;
  const erasureRef = buildNonPiiErasureRef(reqRow.phone_hash);

  const { error: rpcErr } = await input.sb.rpc("erase_customer_everywhere", {
    p_phone_hash: reqRow.phone_hash,
    p_normalized_phone: normalizedPhone || null,
    p_erasure_ref: erasureRef,
    p_channel: "support_ticket",
    p_reason: cleanReason,
    p_requested_by: input.adminUserId,
  });

  if (rpcErr) {
    throw new Error(rpcErr.message || "Failed to execute global customer erasure");
  }

  await writeAudit({
    hotelId: null,
    userId: input.adminUserId,
    action: "admin.erasure_request.verified_erased",
    entityType: "customer_erasure_requests",
    entityId: reqRow.id,
    details: {
      ticketRef: reqRow.ticket_ref,
      erasureRef,
      reason: cleanReason,
    },
  });

  return { ok: true, status: "verified_erased", erasureRef };
}
