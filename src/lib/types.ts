import { parseStoredMetaWhatsappConfig } from "./whatsapp-crypto";
import { isPlanFeatureEnabled } from "./plan-enforcement";

export type UserRole = "superadmin" | "hotel_owner" | "staff";
export type HotelPlan = "basic" | "pro" | "elite";
export type HotelStatus = "active" | "paused" | "suspended";
export type ServiceType = "dine_in" | "quick_service";
export type SessionStatus = "draft" | "payment_pending" | "open" | "checkout_initiated" | "bill_printed" | "closed" | "ready_for_pickup" | "cancelled";
export type PaymentMethod = "Cash" | "UPI" | "Card";
export type WhatsappConnectionStatus = "disconnected" | "connected" | "needs_pin" | "error";

export interface WhatsappTemplateStatusInfo {
  name: string;
  status: "APPROVED" | "PENDING" | "REJECTED" | "PAUSED" | "DISABLED" | "ERROR" | string;
  category?: string;
  language?: string;
  error?: string | null;
}

export interface Profile {
  id: string;
  email: string;
  name: string | null;
  role: UserRole;
  hotel_id: string | null;
  created_at: string;
}

export interface Hotel {
  id: string;
  name: string;
  owner_name: string;
  owner_email: string;
  owner_phone: string;
  login_email: string;
  plan: HotelPlan;
  status: HotelStatus;
  service_type: ServiceType;
  billing_amount: number;
  daily_order_sequence: number;
  last_sequence_reset: string | null;
  last_payment_date: string | null;
  next_due_date: string | null;
  gst_number: string | null;
  logo: string | null;
  address: string | null;
  tax_rate: number;
  created_at: string;
  kitchen_pin: string | null;
  upi_id: string | null;
  whatsapp_bill_enabled?: boolean;
  whatsapp_provider_type?: "platform" | "custom" | null;
  whatsapp_custom_api_key?: string | null;
  whatsapp_waba_id?: string | null;
  whatsapp_phone_number_id?: string | null;
  whatsapp_access_token_enc?: string | null;
  whatsapp_registration_pin_enc?: string | null;
  whatsapp_connection_status?: WhatsappConnectionStatus | null;
  whatsapp_connection_error?: string | null;
  whatsapp_display_phone?: string | null;
  whatsapp_verified_name?: string | null;
  whatsapp_quality_rating?: string | null;
  whatsapp_templates_status?: Record<string, WhatsappTemplateStatusInfo> | null;
  whatsapp_paused?: boolean | null;
  whatsapp_promotions_enabled?: boolean | null;
  whatsapp_last_registered_at?: string | null;
  whatsapp_connected_at?: string | null;
  secure_qr?: boolean | null;
  quick_service_token?: string | null;
  attendance_qr_token?: string | null;
  customizations?: {
    theme?: string;
    qsTheme?: string;
    qsPrimaryColor?: string;
    qsBgColor?: string;
    qsTextColor?: string;
    qsCardBgColor?: string;
    primaryColor?: string;
    secondaryColor?: string;
    textColor?: string;
    fontFamily?: string;
    announcementText?: string;
    welcomeMessage?: string;
    layout?: string;
    printerSize?: string;
    printerType?: "html" | "raw";
    desktopPrinter?: string;
    bluetoothPrinterMac?: string;
  } | null;
  payment_settings?: {
    active_pg?: "none" | "razorpay" | "phonepe";
    razorpay?: {
      key_id: string;
      key_secret: string;
    };
    phonepe?: {
      merchant_id: string;
      salt_key: string;
      salt_index: string;
      env?: "TEST" | "PROD";
    };
  } | null;
  welcome_animation_enabled?: boolean | null;
  welcome_animation_preset?: string | null;
  is_repeating_customer_discount_enabled?: boolean;
}

export interface RestaurantTable {
  id: string;
  hotel_id: string;
  table_number: number;
  label: string | null;
  qr_code_url: string | null;
  current_session_id: string | null;
}

export interface TableSession {
  id: string;
  hotel_id: string;
  table_id: string | null;
  table_number: number | null;
  order_number: number | null;
  start_time: string;
  end_time: string | null;
  status: SessionStatus;
  subtotal: number;
  discount_amount: number;
  tax_amount: number;
  total: number;
  payment_method: PaymentMethod | null;
  payment_reference: string | null;
  closed_at: string | null;
  customer_count: number;
  coupon_code: string | null;
  discount_percent: number;
  assigned_staff_id?: string | null;
  customer_name?: string | null;
  customer_phone?: string | null;
  customer_phone_hash?: string | null;
  erase_phone_on_close?: boolean;
  checkout_initiated_at?: string | null;
  order_type?: "dine_in" | "takeaway" | "delivery" | "zomato" | "swiggy" | "direct";
  customer_address?: string | null;
  delivery_partner_name?: string | null;
  delivery_partner_phone?: string | null;
  external_order_id?: string | null;
  // Internal server-only payment/cancellation metadata (never exposed by public mappers)
  version?: number;
  loyalty_processed_at?: string | null;
  razorpay_order_id?: string | null;
  phonepe_transaction_id?: string | null;
  expected_payment_amount_paise?: number | null;
  paid_amount_paise?: number | null;
  verified_payment_id?: string | null;
  payment_started_at?: string | null;
  cancelled_by?: "auto_cleanup" | "staff" | "system" | null;
}

export type PaymentGatewayType = "razorpay" | "phonepe";
export type PaymentAttemptStatus =
  | "initiated"
  | "authorized"
  | "captured"
  | "settled"
  | "refund_required"
  | "mismatch_pending"
  | "resolved"
  | "failed"
  | "expired";
export type PaymentIssueType =
  | "duplicate_payment"
  | "underpayment"
  | "overpayment"
  | "cancelled_order"
  | "amount_mismatch";

export interface PaymentAttempt {
  id: string;
  hotel_id: string;
  session_id: string | null;
  gateway: PaymentGatewayType;
  gateway_order_id: string;
  gateway_payment_id: string | null;
  expected_amount_paise: number;
  paid_amount_paise: number | null;
  status: PaymentAttemptStatus;
  issue_type: PaymentIssueType | null;
  issue_description: string | null;
  balance_collected_paise: number | null;
  balance_collection_method: "Cash" | "UPI" | "Card" | "Waived" | null;
  resolution_note: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  settled_at: string | null;
}

export interface SessionItem {
  id: string;
  session_id: string;
  menu_item_id: string | null;
  name: string;
  price: number;
  quantity: number;
  added_at: string;
  status: "preparing" | "ready" | "served";
  served_by?: string | null;
}

export interface WaiterRequest {
  id: string;
  hotel_id: string;
  table_number: number;
  status: "pending" | "completed";
  reason?: "assistance" | "cash_collection" | string;
  session_id?: string | null;
  created_at: string;
  updated_at?: string;
  assigned_staff_id?: string | null;
  resolved_by?: string | null;
}

export interface MenuCategory {
  id: string;
  hotel_id: string;
  name: string;
  sort_order: number;
}

export interface MenuItem {
  id: string;
  hotel_id: string;
  category_id: string;
  name: string;
  description: string | null;
  price: number;
  image_url: string | null;
  is_available: boolean;
  spicy_level?: number | null;
  prep_time?: number | null;
  is_vegetarian?: boolean | null;
  contains_nuts?: boolean | null;
  is_gluten_free?: boolean | null;
  is_recommended?: boolean | null;
  parent_item_id?: string | null;
}

export interface AuthUser {
  id: string;
  email: string;
  name: string | null;
  role: UserRole;
  hotelId: string | null;
  hotelPlan?: string | null;
  isImpersonating?: boolean;
  originalAdminId?: string;
}

/** Map DB snake_case hotel to API camelCase */
export function mapHotel(h: Hotel) {
  const plan = (h.plan || "basic").toLowerCase();
  let customizations = h.customizations ?? null;
  if (!customizations) {
    customizations = { qsTheme: "neo_brutalism" };
  } else {
    let layout = customizations.layout || "default";
    if (plan === "basic") {
      layout = "default";
    } else if (plan === "pro") {
      if (layout !== "default" && layout !== "compact" && layout !== "masonry") {
        layout = "default";
      }
    }
    customizations = {
      ...customizations,
      layout,
      qsTheme: customizations.qsTheme || "neo_brutalism",
    };
  }

  return {
    id: h.id,
    name: h.name,
    ownerName: h.owner_name,
    ownerEmail: h.owner_email,
    ownerPhone: h.owner_phone,
    loginEmail: h.login_email,
    plan: h.plan,
    status: h.status,
    serviceType: h.service_type || 'dine_in',
    billingAmount: Number(h.billing_amount),
    lastPaymentDate: h.last_payment_date,
    nextDueDate: h.next_due_date,
    gstNumber: h.gst_number,
    logo: h.logo,
    address: h.address,
    taxRate: Number(h.tax_rate),
    createdAt: h.created_at,
    kitchenPin: h.kitchen_pin ?? null,
    upiId: h.upi_id ?? null,
    secureQr: !!h.secure_qr,
    whatsappBillEnabled: !!h.whatsapp_bill_enabled,
    whatsappProviderType: h.whatsapp_provider_type === "custom" ? "custom" : "platform",
    whatsappCustomApiKeySet: Boolean(
      (h.whatsapp_access_token_enc && h.whatsapp_access_token_enc.trim().length > 0) ||
      (h.whatsapp_custom_api_key && h.whatsapp_custom_api_key.trim().length > 0)
    ),
    whatsappWabaId: h.whatsapp_waba_id ?? null,
    whatsappPhoneNumberId: h.whatsapp_phone_number_id ?? null,
    whatsappAccessTokenSet: Boolean(h.whatsapp_access_token_enc && h.whatsapp_access_token_enc.trim().length > 0),
    whatsappConnectionStatus: h.whatsapp_connection_status ?? "disconnected",
    whatsappConnectionError: h.whatsapp_connection_error ?? null,
    whatsappDisplayPhone: h.whatsapp_display_phone ?? null,
    whatsappVerifiedName: h.whatsapp_verified_name ?? null,
    whatsappQualityRating: h.whatsapp_quality_rating ?? null,
    whatsappTemplatesStatus: h.whatsapp_templates_status ?? {},
    whatsappPaused: !!h.whatsapp_paused,
    whatsappPromotionsEnabled: !!h.whatsapp_promotions_enabled,
    whatsappConnectedAt: h.whatsapp_connected_at ?? null,
    welcomeAnimationEnabled: h.welcome_animation_enabled ?? true,
    welcomeAnimationPreset: h.welcome_animation_preset || "elegant",
    isRepeatingCustomerDiscountEnabled: h.is_repeating_customer_discount_enabled ?? true,
    quickServiceToken: h.quick_service_token ?? null,
    attendanceQrToken: h.attendance_qr_token ?? null,
    customizations: {
      ...customizations,
      printerSize: customizations.printerSize || "80mm",
      printerType: customizations.printerType || "html",
      desktopPrinter: customizations.desktopPrinter || "",
      bluetoothPrinterMac: customizations.bluetoothPrinterMac || "",
    },
    paymentSettings: h.payment_settings ? {
      active_pg: h.payment_settings.active_pg || "none",
      razorpay: h.payment_settings.razorpay ? { key_id: h.payment_settings.razorpay.key_id } : undefined,
      phonepe: h.payment_settings.phonepe ? { env: h.payment_settings.phonepe.env } : undefined,
    } : null,
  };
}

export function isWhatsappBillReady(
  h: Pick<
    Hotel,
    | "whatsapp_bill_enabled"
    | "whatsapp_provider_type"
    | "whatsapp_connection_status"
    | "whatsapp_paused"
  >
): boolean {
  return (
    Boolean(h.whatsapp_bill_enabled) &&
    h.whatsapp_provider_type === "custom" &&
    h.whatsapp_connection_status === "connected" &&
    !h.whatsapp_paused
  );
}

export function isRepeatingDiscountEnabled(
  h: Pick<Hotel, "is_repeating_customer_discount_enabled">
): boolean {
  return h.is_repeating_customer_discount_enabled ?? true;
}

export function getCustomerPhoneRequirement(
  h: Pick<
    Hotel,
    | "whatsapp_bill_enabled"
    | "whatsapp_provider_type"
    | "whatsapp_connection_status"
    | "whatsapp_paused"
    | "is_repeating_customer_discount_enabled"
  >
): { phoneRequired: boolean; phoneReasonText: string | null } {
  const billReady = isWhatsappBillReady(h);
  const discountOn = isRepeatingDiscountEnabled(h);
  const phoneRequired = billReady || discountOn;

  let phoneReasonText: string | null = null;
  if (billReady && discountOn) {
    phoneReasonText = "We'll send your bill on WhatsApp and check your loyalty rewards.";
  } else if (billReady) {
    phoneReasonText = "We'll send your bill on WhatsApp.";
  } else if (discountOn) {
    phoneReasonText = "We'll check your loyalty rewards and repeat-visit discounts.";
  }

  return { phoneRequired, phoneReasonText };
}

/** Strict allow-list mapper for unauthenticated customer-facing pages and APIs */
export function mapPublicHotel(
  h: Hotel,
  opts?: { promotionsFeatureEnabled?: boolean }
) {
  const plan = (h.plan || "basic").toLowerCase();
  const rawCust = h.customizations ?? null;
  let layout = rawCust?.layout || "default";
  if (plan === "basic") {
    layout = "default";
  } else if (plan === "pro") {
    if (layout !== "default" && layout !== "compact" && layout !== "masonry") {
      layout = "default";
    }
  }

  const customizations = rawCust
    ? {
        theme: rawCust.theme,
        qsTheme: rawCust.qsTheme || "neo_brutalism",
        qsPrimaryColor: rawCust.qsPrimaryColor,
        qsBgColor: rawCust.qsBgColor,
        qsTextColor: rawCust.qsTextColor,
        qsCardBgColor: rawCust.qsCardBgColor,
        primaryColor: rawCust.primaryColor,
        secondaryColor: rawCust.secondaryColor,
        textColor: rawCust.textColor,
        fontFamily: rawCust.fontFamily,
        announcementText: rawCust.announcementText,
        welcomeMessage: rawCust.welcomeMessage,
        layout,
      }
    : { qsTheme: "neo_brutalism" };

  const { phoneRequired, phoneReasonText } = getCustomerPhoneRequirement(h);

  return {
    id: h.id,
    name: h.name,
    logo: h.logo,
    plan: h.plan,
    status: h.status,
    serviceType: h.service_type || "dine_in",
    taxRate: Number(h.tax_rate),
    welcomeAnimationEnabled: h.welcome_animation_enabled ?? true,
    welcomeAnimationPreset: h.welcome_animation_preset || "elegant",
    phoneRequired,
    phoneReasonText,
    whatsappPromotionsActive: Boolean(
      opts?.promotionsFeatureEnabled &&
        isPlanFeatureEnabled(h.plan, "whatsapp_offers") &&
        h.whatsapp_promotions_enabled &&
        h.whatsapp_connection_status === "connected"
    ),
    upiId: h.upi_id ?? null,
    customizations,
    paymentSettings: h.payment_settings
      ? {
          active_pg: h.payment_settings.active_pg || "none",
          razorpay: h.payment_settings.razorpay?.key_id
            ? { key_id: h.payment_settings.razorpay.key_id }
            : undefined,
          phonepe: h.payment_settings.phonepe?.env
            ? { env: h.payment_settings.phonepe.env }
            : undefined,
        }
      : null,
  };
}

/** Public-safe Quick-Service session fields (no customer PII or gateway references) */
export function mapPublicQuickServiceSession(s: {
  id: string;
  status: SessionStatus;
  order_number: number | null;
  total: number;
  payment_method: PaymentMethod | null;
  start_time: string;
}) {
  return {
    id: s.id,
    status: s.status,
    order_number: s.order_number,
    orderNumber: s.order_number,
    total: Number(s.total),
    payment_method: s.payment_method,
    paymentMethod: s.payment_method,
    start_time: s.start_time,
    created_at: s.start_time,
    createdAt: s.start_time,
  };
}

/** Strips customer PII & internal fields from mapped TableSession for public dine-in routes */
export function sanitizePublicTableSession<T extends Record<string, any>>(session: T) {
  const hasCustomerPhone = Boolean(
    session.customerPhone || session.customer_phone
  );

  const {
    customerName: _customerName,
    customerPhone: _customerPhone,
    customer_phone: _rawCustomerPhone,
    customer_phone_hash: _customerPhoneHash,
    erase_phone_on_close: _erasePhoneOnClose,
    customerAddress: _customerAddress,
    deliveryPartnerName: _deliveryPartnerName,
    deliveryPartnerPhone: _deliveryPartnerPhone,
    externalOrderId: _externalOrderId,
    paymentReference: _paymentReference,
    assignedStaffId: _assignedStaffId,
    hotel: _hotel,
    razorpay_order_id: _razorpayOrderId,
    phonepe_transaction_id: _phonepeTxnId,
    expected_payment_amount_paise: _expectedPaymentPaise,
    paid_amount_paise: _paidAmountPaise,
    verified_payment_id: _verifiedPaymentId,
    payment_started_at: _paymentStartedAt,
    cancelled_by: _cancelledBy,
    ...safeSession
  } = session;
  return { ...safeSession, hasCustomerPhone };
}

export function mapSessionItem(i: any) {
  return {
    id: i.id,
    sessionId: i.session_id,
    menuItemId: i.menu_item_id,
    name: i.name,
    price: Number(i.price),
    quantity: i.quantity,
    addedAt: i.added_at,
    status: i.status || "preparing",
    servedBy: i.served_by ?? null,
  };
}

export function mapTableSession(
  s: TableSession,
  items: SessionItem[] = [],
  hotel?: Hotel,
  table?: RestaurantTable
) {
  return {
    id: s.id,
    hotelId: s.hotel_id,
    tableId: s.table_id,
    tableNumber: s.table_number,
    orderNumber: s.order_number,
    startTime: s.start_time,
    endTime: s.end_time,
    status: s.status,
    subtotal: Number(s.subtotal),
    discountAmount: Number(s.discount_amount || 0),
    taxAmount: Number(s.tax_amount),
    total: Number(s.total),
    paymentMethod: s.payment_method,
    paymentReference: s.payment_reference ?? null,
    closedAt: s.closed_at,
    customerCount: s.customer_count,
    couponCode: s.coupon_code ?? null,
    discountPercent: Number(s.discount_percent || 0),
    assignedStaffId: s.assigned_staff_id ?? null,
    customerName: s.customer_name ?? null,
    customerPhone: s.customer_phone ?? null,
    checkoutInitiatedAt: s.checkout_initiated_at ?? null,
    orderType: s.order_type ?? "dine_in",
    customerAddress: s.customer_address ?? null,
    deliveryPartnerName: s.delivery_partner_name ?? null,
    deliveryPartnerPhone: s.delivery_partner_phone ?? null,
    externalOrderId: s.external_order_id ?? null,
    items: items.map(mapSessionItem),
    hotel: hotel ? mapHotel(hotel) : undefined,
    table: table
      ? {
          id: table.id,
          label: table.label,
          tableNumber: table.table_number,
        }
      : undefined,
  };
}

export function mapMenuItem(i: MenuItem) {
  return {
    id: i.id,
    hotelId: i.hotel_id,
    categoryId: i.category_id,
    name: i.name,
    description: i.description,
    price: Number(i.price),
    imageUrl: i.image_url,
    isAvailable: i.is_available,
    spicyLevel: i.spicy_level !== null && i.spicy_level !== undefined ? Number(i.spicy_level) : null,
    prepTime: Number(i.prep_time ?? 15),
    isVegetarian: !!i.is_vegetarian,
    containsNuts: !!i.contains_nuts,
    isGlutenFree: !!i.is_gluten_free,
    isRecommended: !!i.is_recommended,
    parentItemId: i.parent_item_id ?? null,
  };
}
export interface Customer {
  id: string;
  hotel_id: string;
  phone: string;
  name: string | null;
  cycle_visits: number;
  monthly_visits: number;
  current_month: string | null;
  total_visits: number;
  total_spent: number;
  last_visit_date: string | null;
  created_at: string;
}

export interface PlatformSettings {
  id: string;
  whatsapp_api_key: string | null;
  whatsapp_rate?: number | null;
  whatsapp_promotions_feature_enabled?: boolean;
  updated_at: string;
}

export function sanitizePlatformSettings(row: any) {
  const parsedMeta = parseStoredMetaWhatsappConfig(row?.whatsapp_api_key);
  return {
    id: row?.id ?? "00000000-0000-0000-0000-000000000001",
    whatsapp_phone_number_id: parsedMeta?.phoneNumberId ?? null,
    whatsapp_api_key_set: Boolean(parsedMeta?.encryptedAccessToken),
    whatsapp_rate:
      row?.whatsapp_rate !== undefined && row?.whatsapp_rate !== null
        ? Number(row.whatsapp_rate)
        : 0,
    whatsapp_promotions_feature_enabled: Boolean(row?.whatsapp_promotions_feature_enabled),
    whatsapp_promotions_env_locked: process.env.WHATSAPP_PROMOTIONS_ENABLED === "false",
    updated_at: row?.updated_at ?? null,
  };
}

export interface RawMaterial {
  id: string;
  hotel_id: string;
  name: string;
  unit: string;
  current_stock: number;
  min_stock_alert: number;
  created_at: string;
}

export interface Recipe {
  id: string;
  menu_item_id: string;
  raw_material_id: string;
  quantity_used: number;
  created_at: string;
  raw_material?: RawMaterial;
}

export interface InventoryLog {
  id: string;
  raw_material_id: string;
  hotel_id: string;
  type: "restock" | "deduction" | "adjustment" | "waste";
  amount: number;
  notes: string | null;
  created_at: string;
}

export interface CashRegister {
  id: string;
  hotel_id: string;
  opened_by: string;
  opened_at: string;
  closed_at: string | null;
  opening_balance: number;
  closing_balance: number | null;
  expected_closing_balance: number | null;
  status: "open" | "closed";
}

export interface CashRegisterLog {
  id: string;
  register_id: string;
  type: "cash_in" | "cash_out" | "sale" | "refund";
  amount: number;
  reason: string | null;
  created_at: string;
}
