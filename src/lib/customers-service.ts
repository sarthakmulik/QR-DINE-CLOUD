import { logAudit } from "./audit";
import {
  buildSafeCsv,
  hasHotelOptOutOrErasureTombstone,
  recordHotelOptOutTombstone,
} from "./customer-privacy";
import {
  buildImportConsentDeclaration,
  IMPORT_CONSENT_DECLARATION_VERSION,
  parseConsentDate,
  parseConsentMethod,
} from "./customer-import";
import { maskPhoneLast4, normalizePhoneE164 } from "./phone";
import {
  assertPhoneCryptoConfigured,
  computePhoneHash,
  extractPhoneLast4,
  protectPhone,
  resolveDecryptedPhone,
} from "./phone-crypto";
import { consumeRateLimit } from "./rate-limit";

export type CustomerListFilter =
  | "all"
  | "opted_in"
  | "contact_only"
  | "opted_out"
  | "repeat"
  | "inactive_30d";

export interface HotelCustomerView {
  id: string;
  name: string | null;
  phone: string | null;
  maskedPhone: string;
  source: string;
  totalVisits: number;
  monthlyVisits: number;
  totalSpent: number;
  whatsappOptIn: boolean;
  whatsappOptInAt: string | null;
  whatsappOptInSource: string | null;
  whatsappOptOut: boolean;
  whatsappOptOutAt: string | null;
  lastVisitDate: string | null;
  createdAt: string;
}

export interface HotelCustomersSummary {
  total: number;
  optedIn: number;
  contactOnly: number;
  optedOut: number;
  repeatVisitors: number;
}

function escapePostgrestLikeValue(raw: string): string {
  return raw.replace(/[%_\\,()]/g, "").trim();
}

function buildFilteredCustomerQuery(
  sb: any,
  hotelId: string,
  search: string,
  filter: CustomerListFilter,
  columns: string
) {
  let query = sb
    .from("customers")
    .select(columns, { count: "exact" })
    .eq("hotel_id", hotelId)
    .is("deleted_at", null);

  const trimmedSearch = search.trim();
  if (trimmedSearch.length > 0) {
    const digitsOnly = trimmedSearch.replace(/\D/g, "");
    const e164 = digitsOnly.length >= 7 ? normalizePhoneE164(trimmedSearch) : null;
    if (e164) {
      const hash = computePhoneHash(e164);
      query = query.or(`phone_hash.eq.${hash},phone.eq.${e164}`);
    } else if (/^\d{4}$/.test(trimmedSearch)) {
      query = query.or(`phone_last4.eq.${trimmedSearch},phone.ilike.%${trimmedSearch}`);
    } else {
      const safeText = escapePostgrestLikeValue(trimmedSearch);
      if (safeText.length > 0) {
        query = query.ilike("name", `%${safeText}%`);
      }
    }
  }

  switch (filter) {
    case "opted_in":
      query = query.eq("whatsapp_opt_in", true).eq("whatsapp_opt_out", false);
      break;
    case "contact_only":
      query = query.eq("whatsapp_opt_in", false).eq("whatsapp_opt_out", false);
      break;
    case "opted_out":
      query = query.eq("whatsapp_opt_out", true);
      break;
    case "repeat":
      query = query.gte("total_visits", 2);
      break;
    case "inactive_30d": {
      const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      query = query.or(`last_visit_date.is.null,last_visit_date.lt.${cutoff}`);
      break;
    }
    case "all":
    default:
      break;
  }

  return query;
}

function mapCustomerRow(row: any): HotelCustomerView {
  const plainPhone = resolveDecryptedPhone(row.phone_enc, row.phone);
  const last4 = row.phone_last4 || (plainPhone ? extractPhoneLast4(plainPhone) : "****");
  return {
    id: row.id,
    name: row.name ?? null,
    phone: plainPhone,
    maskedPhone: plainPhone ? maskPhoneLast4(plainPhone) : `******${last4}`,
    source: row.source || "organic",
    totalVisits: Number(row.total_visits || 0),
    monthlyVisits: Number(row.monthly_visits || 0),
    totalSpent: Number(row.total_spent || 0),
    whatsappOptIn: Boolean(row.whatsapp_opt_in) && !Boolean(row.whatsapp_opt_out),
    whatsappOptInAt: row.whatsapp_opt_in_at ?? null,
    whatsappOptInSource: row.whatsapp_opt_in_source ?? null,
    whatsappOptOut: Boolean(row.whatsapp_opt_out),
    whatsappOptOutAt: row.whatsapp_opt_out_at ?? null,
    lastVisitDate: row.last_visit_date ?? null,
    createdAt: row.created_at,
  };
}

export async function listHotelCustomers(input: {
  sb: any;
  hotelId: string;
  search?: string;
  filter?: CustomerListFilter;
  page?: number;
  pageSize?: number;
}): Promise<{
  customers: HotelCustomerView[];
  total: number;
  page: number;
  pageSize: number;
  summary: HotelCustomersSummary;
}> {
  assertPhoneCryptoConfigured();

  const page = Math.max(1, Number(input.page || 1));
  const pageSize = Math.min(100, Math.max(10, Number(input.pageSize || 50)));
  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;
  const search = String(input.search || "");
  const filter: CustomerListFilter = [
    "all",
    "opted_in",
    "contact_only",
    "opted_out",
    "repeat",
    "inactive_30d",
  ].includes(String(input.filter))
    ? (input.filter as CustomerListFilter)
    : "all";

  const columns =
    "id, hotel_id, name, phone, phone_enc, phone_hash, phone_last4, source, total_visits, monthly_visits, total_spent, whatsapp_opt_in, whatsapp_opt_in_at, whatsapp_opt_in_source, whatsapp_opt_out, whatsapp_opt_out_at, last_visit_date, created_at";

  const [listRes, totalRes, optedInRes, optedOutRes, repeatRes] = await Promise.all([
    buildFilteredCustomerQuery(input.sb, input.hotelId, search, filter, columns)
      .order("last_visit_date", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false })
      .range(from, to),
    input.sb
      .from("customers")
      .select("id", { count: "exact", head: true })
      .eq("hotel_id", input.hotelId)
      .is("deleted_at", null),
    input.sb
      .from("customers")
      .select("id", { count: "exact", head: true })
      .eq("hotel_id", input.hotelId)
      .is("deleted_at", null)
      .eq("whatsapp_opt_in", true)
      .eq("whatsapp_opt_out", false),
    input.sb
      .from("customers")
      .select("id", { count: "exact", head: true })
      .eq("hotel_id", input.hotelId)
      .is("deleted_at", null)
      .eq("whatsapp_opt_out", true),
    input.sb
      .from("customers")
      .select("id", { count: "exact", head: true })
      .eq("hotel_id", input.hotelId)
      .is("deleted_at", null)
      .gte("total_visits", 2),
  ]);

  if (listRes.error) {
    throw new Error(listRes.error.message || "Failed to load customers");
  }

  const totalAll = Number(totalRes.count || 0);
  const optedIn = Number(optedInRes.count || 0);
  const optedOut = Number(optedOutRes.count || 0);

  return {
    customers: (listRes.data || []).map(mapCustomerRow),
    total: Number(listRes.count || 0),
    page,
    pageSize,
    summary: {
      total: totalAll,
      optedIn,
      optedOut,
      contactOnly: Math.max(0, totalAll - optedIn - optedOut),
      repeatVisitors: Number(repeatRes.count || 0),
    },
  };
}

export async function deleteHotelCustomer(input: {
  sb: any;
  hotelId: string;
  userId: string;
  customerId: string;
  logAuditFn?: typeof logAudit;
}): Promise<{ ok: true; tombstonePreserved: boolean } | { ok: false; status: 404; error: string }> {
  assertPhoneCryptoConfigured();

  // Tenant isolation: match both id AND verified owner hotelId
  const { data: customer } = await input.sb
    .from("customers")
    .select("id, hotel_id, phone, phone_enc, phone_hash, whatsapp_opt_out")
    .eq("id", input.customerId)
    .eq("hotel_id", input.hotelId)
    .is("deleted_at", null)
    .maybeSingle();

  if (!customer) {
    return { ok: false, status: 404, error: "Customer not found." };
  }

  const plainPhone = resolveDecryptedPhone(customer.phone_enc, customer.phone);
  const phoneHash =
    customer.phone_hash || (plainPhone ? computePhoneHash(plainPhone) : null);

  let tombstonePreserved = false;
  if (customer.whatsapp_opt_out && phoneHash) {
    await recordHotelOptOutTombstone(input.sb, input.hotelId, phoneHash);
    tombstonePreserved = true;
  }

  const nowIso = new Date().toISOString();

  // Cancel any pending promotional sends for this hotel customer
  const { data: pendingRecs } = await input.sb
    .from("whatsapp_promotion_recipients")
    .select("id, outbox_id")
    .eq("hotel_id", input.hotelId)
    .eq("customer_id", customer.id)
    .in("status", ["pending", "queued"]);

  if (Array.isArray(pendingRecs) && pendingRecs.length > 0) {
    const recIds = pendingRecs.map((r: any) => r.id);
    const outboxIds = pendingRecs.map((r: any) => r.outbox_id).filter(Boolean);

    await input.sb
      .from("whatsapp_promotion_recipients")
      .update({
        status: "skipped_opt_out",
        skip_reason: "Deleted by restaurant owner",
        customer_name: null,
        normalized_phone: null,
        updated_at: nowIso,
      })
      .in("id", recIds);

    if (outboxIds.length > 0) {
      await input.sb
        .from("whatsapp_outbox")
        .update({
          status: "skipped",
          last_error: "Customer deleted by restaurant owner",
          recipient_phone_enc: null,
          updated_at: nowIso,
        })
        .in("id", outboxIds)
        .eq("status", "pending");
    }
  }

  await input.sb
    .from("customers")
    .update({
      name: null,
      phone: null,
      phone_enc: null,
      phone_hash: null,
      phone_last4: null,
      whatsapp_opt_in: false,
      deleted_at: nowIso,
    })
    .eq("id", customer.id)
    .eq("hotel_id", input.hotelId);

  // Zero customer names or phone numbers in audit details
  const auditWriter = input.logAuditFn ?? logAudit;
  await auditWriter({
    hotelId: input.hotelId,
    userId: input.userId,
    action: "customer.deleted",
    entityType: "customers",
    entityId: customer.id,
    details: { tombstonePreserved },
  });

  return { ok: true, tombstonePreserved };
}

export async function exportHotelCustomersCsv(input: {
  sb: any;
  hotelId: string;
  userId: string;
  search?: string;
  filter?: CustomerListFilter;
  consumeRateLimitFn?: typeof consumeRateLimit;
  logAuditFn?: typeof logAudit;
}): Promise<
  | { ok: true; csv: string; filename: string; rowCount: number }
  | { ok: false; status: number; error: string }
> {
  assertPhoneCryptoConfigured();

  const limiter = input.consumeRateLimitFn ?? consumeRateLimit;
  const limitRes = await limiter(
    `customers:export:${input.hotelId}`,
    5,
    60 * 60 * 1000,
    input.sb
  );
  if (!limitRes.allowed) {
    return {
      ok: false,
      status: 429,
      error: "Export limit reached (5 per hour). Please wait before exporting again.",
    };
  }

  const filter: CustomerListFilter = [
    "all",
    "opted_in",
    "contact_only",
    "opted_out",
    "repeat",
    "inactive_30d",
  ].includes(String(input.filter))
    ? (input.filter as CustomerListFilter)
    : "all";
  const search = String(input.search || "");

  const columns =
    "id, name, phone, phone_enc, phone_last4, source, total_visits, monthly_visits, total_spent, whatsapp_opt_in, whatsapp_opt_in_at, whatsapp_opt_in_source, whatsapp_opt_out, whatsapp_opt_out_at, last_visit_date, created_at";

  const { data: rows, error } = await buildFilteredCustomerQuery(
    input.sb,
    input.hotelId,
    search,
    filter,
    columns
  )
    .order("last_visit_date", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false })
    .limit(10000);

  if (error) {
    throw new Error(error.message || "Failed to export customers");
  }

  const mapped = (rows || []).map(mapCustomerRow);
  const headers = [
    "Name",
    "Phone",
    "Source",
    "Total Visits",
    "Monthly Visits",
    "Total Spent (INR)",
    "WhatsApp Status",
    "Consent Source",
    "Consent Date",
    "Opt-Out Date",
    "Last Visit",
    "Added On",
  ];

  const csvRows = mapped.map((c: HotelCustomerView) => {
    const statusLabel = c.whatsappOptOut
      ? "Opted Out"
      : c.whatsappOptIn
        ? "Opted In"
        : "Contact Only";
    return [
      c.name || "",
      c.phone || "",
      c.source,
      c.totalVisits,
      c.monthlyVisits,
      c.totalSpent.toFixed(2),
      statusLabel,
      c.whatsappOptInSource || "",
      c.whatsappOptInAt || "",
      c.whatsappOptOutAt || "",
      c.lastVisitDate || "",
      c.createdAt || "",
    ];
  });

  // Audit BEFORE returning exported payload (never stores phone numbers or names)
  if (input.logAuditFn) {
    await input.logAuditFn({
      hotelId: input.hotelId,
      userId: input.userId,
      action: "customers.exported",
      entityType: "customers",
      details: {
        format: "csv",
        rowCount: mapped.length,
        filter,
        hasSearch: search.trim().length > 0,
      },
    });
  } else {
    const { error: auditErr } = await input.sb.from("platform_audit_logs").insert([
      {
        hotel_id: input.hotelId,
        user_id: input.userId,
        action: "customers.exported",
        entity_type: "customers",
        details: {
          format: "csv",
          rowCount: mapped.length,
          filter,
          hasSearch: search.trim().length > 0,
        },
      },
    ]);
    if (auditErr) {
      throw new Error("Could not record export audit log.");
    }
  }

  const dateSlug = new Date().toISOString().slice(0, 10);
  return {
    ok: true,
    csv: buildSafeCsv(headers, csvRows),
    filename: `customers-${dateSlug}.csv`,
    rowCount: mapped.length,
  };
}

export interface AddManualCustomerInput {
  sb: any;
  hotelId: string;
  userId: string;
  name?: string | null;
  phone: string;
  consentRecorded?: boolean;
  consentDate?: string | null;
  consentMethod?: string | null;
  declarationAccepted?: boolean;
  logAuditFn?: typeof logAudit;
}

/**
 * Adds or updates a single customer from the owner's Customers page.
 * Defaults to Contact Only (`whatsapp_opt_in = false`) unless both consentDate
 * and an active consentMethod (`paper_form`, `website_form`, `verbal_in_store`)
 * plus the restaurant-named declaration are verified. Opt-outs and tombstones
 * always win and cannot be overwritten.
 */
export async function addHotelCustomerManual(
  input: AddManualCustomerInput
): Promise<
  | { ok: true; customer: HotelCustomerView; action: "inserted" | "updated"; skippedOptOut: boolean }
  | { ok: false; status: 400 | 409; error: string }
> {
  assertPhoneCryptoConfigured();

  const normalized = normalizePhoneE164(input.phone);
  if (!normalized) {
    return {
      ok: false,
      status: 400,
      error: "Please enter a valid 10-digit Indian phone number or international number with +country code.",
    };
  }

  const cleanName = typeof input.name === "string" ? input.name.trim().slice(0, 80) : "";
  const wantsConsent = Boolean(input.consentRecorded);

  let consentDate: string | null = null;
  let consentMethod: "paper_form" | "website_form" | "verbal_in_store" | null = null;

  if (wantsConsent) {
    const dateCheck = parseConsentDate(String(input.consentDate || ""));
    if (!dateCheck.ok) {
      return { ok: false, status: 400, error: dateCheck.error };
    }
    const methodCheck = parseConsentMethod(String(input.consentMethod || ""));
    if (!methodCheck.ok) {
      return { ok: false, status: 400, error: methodCheck.error };
    }
    if (input.declarationAccepted !== true) {
      return {
        ok: false,
        status: 400,
        error: "Please confirm the consent declaration naming your restaurant before enabling WhatsApp offers.",
      };
    }
    consentDate = dateCheck.iso;
    consentMethod = methodCheck.method;
  }

  const protectedPhone = protectPhone(normalized);
  if (!protectedPhone) {
    return {
      ok: false,
      status: 400,
      error: "Please enter a valid phone number.",
    };
  }
  const tombstoned = await hasHotelOptOutOrErasureTombstone(
    input.sb,
    input.hotelId,
    protectedPhone.phoneHash
  );
  if (tombstoned) {
    return {
      ok: false,
      status: 409,
      error: "This number previously unsubscribed or requested deletion and cannot be added for offers.",
    };
  }

  const { data: existing } = await input.sb
    .from("customers")
    .select("*")
    .eq("hotel_id", input.hotelId)
    .or(`phone_hash.eq.${protectedPhone.phoneHash},phone.eq.${protectedPhone.normalizedE164}`)
    .is("deleted_at", null)
    .maybeSingle();

  const { data: hotel } = await input.sb
    .from("hotels")
    .select("name")
    .eq("id", input.hotelId)
    .maybeSingle();
  const declarationText = buildImportConsentDeclaration(hotel?.name || "this restaurant");
  const nowIso = new Date().toISOString();

  if (existing) {
    const isOptedOut = Boolean(existing.whatsapp_opt_out);
    const grantConsent = wantsConsent && !isOptedOut && !existing.whatsapp_opt_in;
    const patch: Record<string, any> = {
      phone: protectedPhone.normalizedE164,
      phone_enc: protectedPhone.phoneEnc,
      phone_hash: protectedPhone.phoneHash,
      phone_last4: protectedPhone.phoneLast4,
      ...(cleanName && !existing.name ? { name: cleanName } : cleanName ? { name: cleanName } : {}),
    };

    if (grantConsent && consentDate && consentMethod) {
      patch.whatsapp_opt_in = true;
      patch.whatsapp_opt_in_at = `${consentDate}T00:00:00+05:30`;
      patch.whatsapp_opt_in_source = `manual:${consentMethod}`;
      patch.import_consent_date = consentDate;
      patch.import_consent_method = consentMethod;
      patch.import_declaration_accepted_at = nowIso;
      patch.import_declaration_by = input.userId;
    }

    const { data: updated, error: upErr } = await input.sb
      .from("customers")
      .update(patch)
      .eq("id", existing.id)
      .eq("hotel_id", input.hotelId)
      .select("*")
      .single();

    if (upErr || !updated) {
      throw new Error(upErr?.message || "Failed to update existing customer");
    }

    return {
      ok: true,
      customer: mapCustomerRow(updated),
      action: "updated",
      skippedOptOut: wantsConsent && isOptedOut,
    };
  }

  const rowToInsert: Record<string, any> = {
    hotel_id: input.hotelId,
    phone: protectedPhone.normalizedE164,
    phone_enc: protectedPhone.phoneEnc,
    phone_hash: protectedPhone.phoneHash,
    phone_last4: protectedPhone.phoneLast4,
    name: cleanName || null,
    source: "manual",
    whatsapp_opt_in: wantsConsent,
    whatsapp_opt_in_at: wantsConsent && consentDate ? `${consentDate}T00:00:00+05:30` : null,
    whatsapp_opt_in_source: wantsConsent && consentMethod ? `manual:${consentMethod}` : null,
    import_consent_date: wantsConsent ? consentDate : null,
    import_consent_method: wantsConsent ? consentMethod : null,
    import_declaration_accepted_at: wantsConsent ? nowIso : null,
    import_declaration_by: wantsConsent ? input.userId : null,
    whatsapp_opt_out: false,
  };

  const { data: inserted, error: insErr } = await input.sb
    .from("customers")
    .insert(rowToInsert)
    .select("*")
    .single();

  if (insErr || !inserted) {
    throw new Error(insErr?.message || "Failed to add customer");
  }

  if (input.logAuditFn) {
    await input.logAuditFn({
      hotelId: input.hotelId,
      userId: input.userId,
      action: "customers.manual_added",
      entityType: "customers",
      entityId: inserted.id,
      details: {
        withConsent: wantsConsent,
        consentMethod: wantsConsent ? consentMethod : null,
        declarationVersion: wantsConsent ? IMPORT_CONSENT_DECLARATION_VERSION : null,
        declarationPreview: wantsConsent ? declarationText.slice(0, 60) : null,
      },
    });
  } else {
    await input.sb
      .from("platform_audit_logs")
      .insert([
        {
          hotel_id: input.hotelId,
          user_id: input.userId,
          action: "customers.manual_added",
          entity_type: "customers",
          entity_id: inserted.id,
          details: {
            withConsent: wantsConsent,
            consentMethod: wantsConsent ? consentMethod : null,
            declarationVersion: wantsConsent ? IMPORT_CONSENT_DECLARATION_VERSION : null,
          },
        },
      ])
      .catch(() => {});
  }

  return {
    ok: true,
    customer: mapCustomerRow(inserted),
    action: "inserted",
    skippedOptOut: false,
  };
}

export async function updateHotelCustomerName(input: {
  sb: any;
  hotelId: string;
  customerId: string;
  name: string | null;
}): Promise<
  | { ok: true; customer: HotelCustomerView }
  | { ok: false; status: 400 | 404; error: string }
> {
  assertPhoneCryptoConfigured();

  const cleanName = typeof input.name === "string" ? input.name.trim().slice(0, 80) : "";

  const { data: existing } = await input.sb
    .from("customers")
    .select("id")
    .eq("id", input.customerId)
    .eq("hotel_id", input.hotelId)
    .is("deleted_at", null)
    .maybeSingle();

  if (!existing) {
    return { ok: false, status: 404, error: "Customer not found." };
  }

  const { data: updated, error } = await input.sb
    .from("customers")
    .update({ name: cleanName || null })
    .eq("id", input.customerId)
    .eq("hotel_id", input.hotelId)
    .select("*")
    .single();

  if (error || !updated) {
    throw new Error(error?.message || "Failed to update customer name");
  }

  return { ok: true, customer: mapCustomerRow(updated) };
}
