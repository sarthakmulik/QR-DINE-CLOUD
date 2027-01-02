/* eslint-disable @next/next/no-img-element */
"use client";

import React, { useState, useEffect, use, useRef, useMemo, useDeferredValue } from "react";
// Script import removed — Razorpay is loaded dynamically via document.createElement
import { Plus, Minus, Search, ShoppingBag, ArrowLeft, ArrowRight, ShieldCheck, Smartphone, Banknote, CreditCard, Loader2, XCircle, Sparkles, X, AlertCircle } from "lucide-react";
import QRCode from "qrcode";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { formatINR } from "@/lib/utils";
import type { Hotel, MenuCategory, MenuItem, TableSession } from "@/lib/types";
import { createClient } from "@/lib/supabase/client";
import { WelcomeAnimation } from "@/components/ui/WelcomeAnimation";
import { qsThemes } from "@/lib/qs-themes";
import { hexToRgbString, getContrastTextColor, ensureAccessibleForeground } from "@/lib/theme";
import { normalizePhoneE164 } from "@/lib/phone";
import {
  clearPendingIdempotencyKey,
  getOrCreatePendingIdempotencyKey,
  type PendingIdempotencyEntry,
} from "@/lib/client-idempotency";

type MappedMenuItem = {
  id: string;
  hotelId: string;
  categoryId: string;
  name: string;
  description: string | null;
  price: number;
  imageUrl: string | null;
  isAvailable: boolean;
  spicyLevel?: number | null;
  prepTime?: number | null;
  isVegetarian?: boolean | null;
  containsNuts?: boolean | null;
  isGlutenFree?: boolean | null;
  isRecommended?: boolean | null;
};

type CartItem = MappedMenuItem & { quantity: number };

type CategoryWithItems = MenuCategory & { items: MappedMenuItem[] };


export default function QuickServiceClient({
  params,
  initialHotel,
  token,
  mode,
}: {
  params: Promise<{ hotelId: string }>;
  initialHotel?: Partial<Hotel> | null;
  token?: string;
  mode?: string;
}) {
  const { hotelId } = use(params);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [uiError, setUiError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [hotel, setHotel] = useState<Partial<Hotel> | null>(initialHotel || null);
  const [categories, setCategories] = useState<CategoryWithItems[]>([]);
  const [selectedItem, setSelectedItem] = useState<MappedMenuItem | null>(null);
  // Hydrate cart cleanly after mount to prevent SSR hydration mismatch while preserving key/TTL
  const [cart, setCart] = useState<CartItem[]>([]);
  const cartHydratedRef = useRef(false);

  const showUiError = (msg: string) => {
    setUiError(msg);
  };

  useEffect(() => {
    if (!uiError) return;
    const t = setTimeout(() => setUiError(null), 5000);
    return () => clearTimeout(t);
  }, [uiError]);

  useEffect(() => {
    try {
      const stored = localStorage.getItem(`qr_dine_qs_cart_${hotelId}`);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed.expiry && parsed.expiry > Date.now()) {
          setCart(parsed.cart || []);
        } else {
          localStorage.removeItem(`qr_dine_qs_cart_${hotelId}`);
        }
      }
    } catch (e) {
      console.error("Cart restore error:", e);
    } finally {
      cartHydratedRef.current = true;
    }
  }, [hotelId]);

  // Save cart to localStorage whenever it changes after initial hydration
  useEffect(() => {
    if (!cartHydratedRef.current) return;
    if (cart.length > 0) {
      localStorage.setItem(`qr_dine_qs_cart_${hotelId}`, JSON.stringify({
        cart,
        expiry: Date.now() + 2 * 60 * 60 * 1000 // 2 hours
      }));
    } else {
      localStorage.removeItem(`qr_dine_qs_cart_${hotelId}`);
    }
  }, [cart, hotelId]);

  const [activeCategory, setActiveCategory] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const deferredSearchQuery = useDeferredValue(searchQuery);
  
  const [showCart, setShowCart] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const confirmOrderRef = useRef(false);
  const pendingOrderKeyRef = useRef<PendingIdempotencyEntry | null>(null);
  const paymentInFlightRef = useRef(false);
  const [showPayment, setShowPayment] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<"Cash" | "UPI" | "Card" | null>(null);
  const [qsCustomerName, setQsCustomerName] = useState("");
  const [qsCustomerPhone, setQsCustomerPhone] = useState("");
  const [qsWhatsappOptIn, setQsWhatsappOptIn] = useState(false);
  // FIX: Per-order paid state — previously a single boolean which broke with multiple orders.
  // Now a Set<orderId> so "I have paid" only affects the correct order card.
  const [markedPaidOrders, setMarkedPaidOrders] = useState<Set<string>>(new Set());

  // Native UPI States
  const [nativePaymentData, setNativePaymentData] = useState<{ qr_data: string, sessionId: string, gateway: string } | null>(null);
  const [qrImageUrl, setQrImageUrl] = useState<string>("");

  useEffect(() => {
    if (!nativePaymentData) return;
    
    // Poll for payment success
    const interval = setInterval(async () => {
      try {
        const res = await fetch(`/api/quick-service/${hotelId}/order/${nativePaymentData.sessionId}/verify-payment`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ gateway: nativePaymentData.gateway })
        });
        const data = await res.json();
        if (res.ok && data.success) {
          setNativePaymentData(null);
          // Update the order in activeOrders so it shows as paid/open
          setActiveOrders((prev) => prev.map(o =>
            o.id === nativePaymentData.sessionId
              ? { ...o, status: "open", order_number: data.order_number || (o as any).order_number }
              : o
          ));
        }
      } catch (err) {
        // ignore errors during polling
      }
    }, 3000);
    
    return () => clearInterval(interval);
  }, [nativePaymentData, hotelId]);

  useEffect(() => {
    if (nativePaymentData?.qr_data) {
      QRCode.toDataURL(nativePaymentData.qr_data, {
        width: 250,
        margin: 1,
        color: {
          dark: '#000000',
          light: '#ffffff'
        }
      }).then(url => setQrImageUrl(url)).catch(err => console.error(err));
    }
  }, [nativePaymentData]);

  const [activeOrders, setActiveOrders] = useState<TableSession[]>([]);
  // Ref mirror of activeOrders for the polling interval — avoids recreating the
  // interval on every status update (which caused the old interval to thrash).
  const activeOrdersRef = useRef<TableSession[]>([]);
  const [showMenuWhileTracking, setShowMenuWhileTracking] = useState(false);
  const supabase = createClient();

  useEffect(() => {
    async function load() {
      setLoadError(null);
      try {
        const urlParams = new URLSearchParams(window.location.search);
        const sessionIdParam = urlParams.get("session");

        const url = token ? `/api/quick-service/${hotelId}?t=${token}` : `/api/quick-service/${hotelId}`;
        const res = await fetch(url);
        const data = await res.json();
        if (res.ok) {
          setHotel(data.hotel);
          
          // Verify cart items still exist and are available in the fetched menu
          setCategories(data.categories || []);
          if (typeof window !== "undefined") {
            setCart(prev => {
              const allFetchedItems = (data.categories || []).flatMap((c: any) => c.items);
              const validCart = prev.filter(cartItem => 
                allFetchedItems.some((validItem: any) => validItem.id === cartItem.id && validItem.isAvailable)
              );
              // Only update if something was removed to avoid unnecessary re-renders
              return validCart.length === prev.length ? prev : validCart;
            });
          }
        } else {
          setLoadError(data.error || "Unable to load menu right now.");
        }

        let sessionsToRestore: string[] = [];
        if (sessionIdParam) {
          sessionsToRestore.push(sessionIdParam);
        }
        
        // Load plural key
        const storedPlural = localStorage.getItem(`qr_dine_qs_sessions_${hotelId}`);
        if (storedPlural) {
          try {
            const arr = JSON.parse(storedPlural);
            if (Array.isArray(arr)) {
              sessionsToRestore = [...sessionsToRestore, ...arr];
            }
          } catch (e) {}
        } else {
          // Fallback legacy key
          const storedSingular = localStorage.getItem(`qr_dine_qs_session_${hotelId}`);
          if (storedSingular) {
            sessionsToRestore.push(storedSingular);
          }
        }
        
        // Deduplicate
        sessionsToRestore = Array.from(new Set(sessionsToRestore));

        if (sessionsToRestore.length > 0) {
          const validOrders: TableSession[] = [];
          await Promise.all(
            sessionsToRestore.map(async (id) => {
              const res = await fetch(`/api/quick-service/${hotelId}/order/${id}`);
              if (res.ok) {
                const { session: sessionData } = await res.json();
                if (sessionData && sessionData.status !== "closed") {
                  validOrders.push(sessionData as TableSession);
                }
              }
            })
          );
          
          if (validOrders.length > 0) {
            // Sort by created_at desc (newest first)
            validOrders.sort((a, b) => new Date((b as any).created_at || (b as any).createdAt || 0).getTime() - new Date((a as any).created_at || (a as any).createdAt || 0).getTime());
            setActiveOrders(validOrders);
            localStorage.setItem(`qr_dine_qs_sessions_${hotelId}`, JSON.stringify(validOrders.map(o => o.id)));
          } else {
            localStorage.removeItem(`qr_dine_qs_sessions_${hotelId}`);
            localStorage.removeItem(`qr_dine_qs_session_${hotelId}`);
          }
        }
      } catch (err) {
        console.error(err);
        setLoadError("Network error while loading menu. Please try again.");
      } finally {
        setLoading(false);
      }
    }
    load();
  }, [hotelId, token, reloadNonce]);

  // Keep the ref in sync with state so the polling callback always sees latest
  useEffect(() => {
    activeOrdersRef.current = activeOrders;
  }, [activeOrders]);

  // Fallback polling for order status.
  // FIX: Uses a ref for the orders list so the interval is only created/destroyed
  // when orders are added or fully removed — not on every individual status update.
  // This prevents the old bug where the interval was recreated every 5 seconds,
  // causing a cascade of rapid-fire requests.
  useEffect(() => {
    if (activeOrders.length === 0) return;
    
    const pollInterval = setInterval(async () => {
      const currentOrders = activeOrdersRef.current;
      try {
        const updatedOrders = [];
        for (const order of currentOrders) {
          if (order.status === "closed" || order.status === "cancelled") {
            updatedOrders.push(order);
            continue;
          }
          
          try {
            const res = await fetch(`/api/quick-service/${hotelId}/order/${order.id}/status`);
            if (res.ok) {
              const data = await res.json();
              if (data && data.status && (data.status !== order.status || data.order_number !== (order as any).order_number)) {
                updatedOrders.push({ ...order, status: data.status, order_number: data.order_number || (order as any).order_number });
                continue;
              }
            }
          } catch (e) {
            // ignore individual fetch errors
          }
          updatedOrders.push(order);
        }
        let changed = false;
        if (updatedOrders.length !== currentOrders.length) changed = true;
        else {
          for (let i = 0; i < updatedOrders.length; i++) {
            if (updatedOrders[i].status !== currentOrders[i].status ||
                (updatedOrders[i] as any).order_number !== (currentOrders[i] as any).order_number) {
              changed = true;
              break;
            }
          }
        }
        
        if (changed) {
          setActiveOrders(updatedOrders);
          const validIds = updatedOrders
            .filter(o => o.status !== "closed" && o.status !== "cancelled")
            .map(o => o.id);
          if (validIds.length > 0) {
            localStorage.setItem(`qr_dine_qs_sessions_${hotelId}`, JSON.stringify(validIds));
          } else {
            localStorage.removeItem(`qr_dine_qs_sessions_${hotelId}`);
          }
        }
      } catch {
        // Ignore polling errors silently
      }
    }, 5000);

    return () => clearInterval(pollInterval);
  // FIX: Depend only on hotelId and whether orders exist, NOT on activeOrders array itself.
  // The ref keeps the callback current without triggering interval recreation.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hotelId, activeOrders.length === 0]);

  const MAX_QTY_PER_ITEM = 20;

  const updateQuantity = (item: MappedMenuItem, delta: number) => {
    setCart((prev) => {
      const existing = prev.find((i) => i.id === item.id);
      if (existing) {
        const nextQty = existing.quantity + delta;
        if (nextQty <= 0) return prev.filter((i) => i.id !== item.id);
        // FIX: Cap quantity at MAX_QTY_PER_ITEM to prevent absurd orders
        if (nextQty > MAX_QTY_PER_ITEM) return prev;
        return prev.map((i) => (i.id === item.id ? { ...i, quantity: nextQty } : i));
      }
      if (delta > 0) return [...prev, { ...item, quantity: 1 }];
      return prev;
    });
  };

  const cartMap = useMemo(() => {
    const map: Record<string, number> = {};
    for (const item of cart) {
      map[item.id] = item.quantity;
    }
    return map;
  }, [cart]);

  const getQty = (id: string) => cartMap[id] || 0;
  const cartTotal = useMemo(() => cart.reduce((sum, item) => sum + Number(item.price) * item.quantity, 0), [cart]);

  const allItems = useMemo(() => categories.flatMap((c) => c.items), [categories]);
  
  const filteredCategories = useMemo(() => {
    // FIX: Apply BOTH category and search filters together.
    // Previously, selecting a category tab would silently ignore the search query.
    const lowerQuery = deferredSearchQuery.toLowerCase().trim();

    return categories
      .filter(c => activeCategory === "all" || c.id === activeCategory)
      .map(c => ({
        ...c,
        items: lowerQuery
          ? c.items.filter(i => i.name.toLowerCase().includes(lowerQuery) || (i.description && i.description.toLowerCase().includes(lowerQuery)))
          : c.items,
      }))
      .filter(c => c.items.length > 0);
  }, [categories, activeCategory, deferredSearchQuery]);

  const hasItems = filteredCategories.some(c => c.items.length > 0);

  async function triggerOnlinePayment(sessionToPay: TableSession) {
    if (paymentInFlightRef.current) return;
    paymentInFlightRef.current = true;
    setIsProcessing(true);
    try {
      const initRes = await fetch(`/api/quick-service/${hotelId}/order/${sessionToPay.id}/initiate-payment`, {
        method: "POST"
      });
      const initData = await initRes.json();
      
      if (!initRes.ok) {
        showUiError(initData.error || "Failed to initiate payment");
        // Reset processing since there's nothing more to do
        paymentInFlightRef.current = false;
        setIsProcessing(false);
      } else {
        const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

        if (initData.gateway === "razorpay") {
          // Dynamically load Razorpay script to guarantee it's available
          if (!(window as any).Razorpay) {
            await new Promise((resolve) => {
              const script = document.createElement("script");
              script.src = "https://checkout.razorpay.com/v1/checkout.js";
              script.onload = resolve;
              script.onerror = resolve;
              document.body.appendChild(script);
            });
          }
          if (!(window as any).Razorpay) {
            throw new Error("Razorpay SDK failed to load. Please check your connection or ad blocker.");
          }

          // Extract the hotel's brand color dynamically from the customizations
          const brandColor = hotel?.customizations?.qsPrimaryColor || hotel?.customizations?.primaryColor || "#059669";

          const options = {
            key: initData.key_id,
            amount: initData.amount,
            currency: initData.currency,
            name: initData.hotel_name,
            description: `Order #${(sessionToPay as any).orderNumber || sessionToPay.order_number}`,
            image: hotel?.logo || undefined,
            order_id: initData.order_id,
            handler: async function (response: any) {
              // Payment done - reset isProcessing, show verifying spinner
              paymentInFlightRef.current = false;
              setIsProcessing(false);
              setIsVerifying(true);
              try {
                const res = await fetch(`/api/quick-service/${hotelId}/order/${sessionToPay.id}/verify-payment`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    gateway: "razorpay",
                    razorpay_payment_id: response.razorpay_payment_id,
                    razorpay_order_id: response.razorpay_order_id,
                    razorpay_signature: response.razorpay_signature
                  })
                });
                
                const data = await res.json();
                
                if (res.ok && data.success) {
                  setActiveOrders((prev) => prev.map(o =>
                    o.id === sessionToPay.id
                      ? { ...o, status: "open", order_number: data.order_number || (o as any).order_number }
                      : o
                  ));
                } else {
                  throw new Error(data.error || "Payment verification failed");
                }
              } catch (err: any) {
                console.error("Verification error:", err);
                showUiError(err.message || "Payment verification failed. If money was deducted, please contact the counter.");
              } finally {
                setIsVerifying(false);
              }
            },
            prefill: { name: "Customer", contact: "9999999999" },
            theme: {
              color: brandColor,
              hide_topbar: true
            },
            modal: {
              // FIX: ondismiss is the correct place to reset isProcessing.
              // Previously the finally block ran immediately after rzp.open(),
              // hiding the "Connecting..." spinner while the modal was still visible.
              ondismiss: function () {
                paymentInFlightRef.current = false;
                setIsProcessing(false);
              }
            }
          } as any;

          if (isMobile) {
            options.prefill.method = 'upi';
          }

          const rzp = new (window as any).Razorpay(options);
          rzp.on("payment.failed", function (response: any) {
            paymentInFlightRef.current = false;
            setIsProcessing(false);
            showUiError(response.error.description || "Payment failed!");
          });
          // NOTE: Do NOT call setIsProcessing(false) here - the modal is still open.
          // isProcessing will be reset in ondismiss, handler, or payment.failed.
          rzp.open();
          return; // <- prevent the finally block from resetting isProcessing too early
          } else if (initData.gateway === "phonepe") {
            paymentInFlightRef.current = false;
            if (initData.native_upi) {
              setNativePaymentData({ qr_data: initData.qr_data, sessionId: sessionToPay.id, gateway: initData.gateway });
              if (isMobile) {
                window.location.href = initData.qr_data;
              }
            } else {
              window.location.href = initData.redirect_url;
            }
            return;
          }
        }
      } catch (err) {
      console.error(err);
      showUiError("Payment gateway error. Please try again.");
      paymentInFlightRef.current = false;
      setIsProcessing(false);
    }
    // Only reaches here for non-Razorpay / non-PhonePe paths
    paymentInFlightRef.current = false;
    setIsProcessing(false);
  }

  async function handleConfirmOrder() {
    const qsPhoneRequired = Boolean((hotel as any)?.phoneRequired);
    const normalizedQsPhone = normalizePhoneE164(qsCustomerPhone);
    if (qsPhoneRequired && !normalizedQsPhone) {
      showUiError(
        (hotel as any)?.phoneReasonText
          ? `Please enter a valid phone number. ${(hotel as any).phoneReasonText}`
          : "Please enter a valid 10-digit Indian or international phone number."
      );
      return;
    }
    if (qsCustomerPhone.trim().length > 0 && !normalizedQsPhone) {
      showUiError("Please enter a valid 10-digit Indian or international phone number.");
      return;
    }
    if (!paymentMethod) {
      showUiError("Please select a payment method");
      return;
    }
    if (confirmOrderRef.current || isProcessing) return;
    confirmOrderRef.current = true;
    setIsProcessing(true);

    const orderFingerprint = JSON.stringify({
      hotelId,
      orderType: mode === "takeaway" ? "takeaway" : "direct",
      paymentMethod,
      customerName: qsCustomerName.trim(),
      customerPhone: normalizedQsPhone || "",
      whatsappOptIn: Boolean(qsWhatsappOptIn),
      items: [...cart]
        .map((i) => ({ menuItemId: i.id, quantity: i.quantity }))
        .sort((a, b) => a.menuItemId.localeCompare(b.menuItemId)),
    });
    const idempotencyKey = getOrCreatePendingIdempotencyKey(pendingOrderKeyRef, orderFingerprint);

    try {
      const res = await fetch(`/api/quick-service/${hotelId}/order`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idempotencyKey,
          items: cart.map(i => ({ menuItemId: i.id, name: i.name, price: i.price, quantity: i.quantity })),
          paymentMethod,
          orderType: mode === 'takeaway' ? 'takeaway' : 'direct',
          customerName: qsCustomerName.trim() || undefined,
          customerPhone: normalizedQsPhone || undefined,
          whatsappOptIn: qsWhatsappOptIn || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        showUiError(data.error || "Unable to place order.");
        setIsProcessing(false);
        return;
      }

      clearPendingIdempotencyKey(pendingOrderKeyRef);
      const session = data.session;
      
      setCart([]);
      setShowCart(false);
      setShowPayment(false);
      
      const newOrders = [session, ...activeOrders];
      setActiveOrders(newOrders);
      setShowMenuWhileTracking(false);
      localStorage.setItem(`qr_dine_qs_sessions_${hotelId}`, JSON.stringify(newOrders.map(o => o.id)));
      localStorage.removeItem(`qr_dine_qs_session_${hotelId}`);

      // If payment is UPI/Card and a gateway is configured, auto-initiate.
      // Do not clear isProcessing when triggerOnlinePayment leaves Razorpay open;
      // triggerOnlinePayment manages isProcessing across modal handlers.
      const pg = (hotel as any)?.paymentSettings?.active_pg;
      if ((paymentMethod === "UPI" || paymentMethod === "Card") && pg && pg !== "none") {
        await triggerOnlinePayment(session);
        return;
      }
      setIsProcessing(false);
    } catch (err) {
      showUiError("Failed to place order. Please try again.");
      setIsProcessing(false);
    } finally {
      confirmOrderRef.current = false;
    }
  }

  // Pre-Loader / Animations
  const [showWelcome, setShowWelcome] = useState(false);
  useEffect(() => {
    const enabled = (initialHotel as any)?.welcomeAnimationEnabled ?? initialHotel?.welcome_animation_enabled;
    if (initialHotel && enabled) {
      setShowWelcome(true);
      const t = setTimeout(() => setShowWelcome(false), 2800);
      return () => clearTimeout(t);
    }
  }, [initialHotel]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (nativePaymentData) setNativePaymentData(null);
      else if (selectedItem) setSelectedItem(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [nativePaymentData, selectedItem]);

  if (showWelcome && initialHotel) {
    const preset = (initialHotel as any)?.welcomeAnimationPreset ?? initialHotel?.welcome_animation_preset ?? "elegant";
    return <WelcomeAnimation restaurantName={initialHotel.name || "Restaurant"} preset={preset as any} onComplete={() => setShowWelcome(false)} />;
  }

  const qsTheme = hotel?.customizations?.qsTheme || "neo_brutalism";
  const t = qsThemes[qsTheme as keyof typeof qsThemes] || qsThemes.neo_brutalism;

  const customPrimary = hotel?.customizations?.qsPrimaryColor;
  const customCardBg = hotel?.customizations?.qsCardBgColor || hotel?.customizations?.qsBgColor || (t.isDark ? "#18143a" : "#ffffff");
  const customPriceColor = customPrimary
    ? ensureAccessibleForeground(customPrimary, customCardBg, 4.5)
    : undefined;
  const customOnPrimary = customPrimary ? getContrastTextColor(customPrimary) : undefined;

  // Compute CSS variables for custom colors without overriding theme contrast safety
  const qsStyleVars = {
    ...(customPrimary && { "--qs-primary": customPrimary }),
    ...(customPriceColor && { "--qs-price": customPriceColor }),
    ...(customOnPrimary && { "--qs-on-primary": customOnPrimary }),
    ...(hotel?.customizations?.qsBgColor && { "--qs-bg": hotel.customizations.qsBgColor }),
    ...(hotel?.customizations?.qsTextColor && { "--qs-text": hotel.customizations.qsTextColor }),
    ...(hotel?.customizations?.qsCardBgColor && { "--qs-card-bg": hotel.customizations.qsCardBgColor }),
    "--brand-rgb": hexToRgbString(hotel?.customizations?.primaryColor || "#c2410c")
  } as React.CSSProperties;

  const renderErrorBanner = () => {
    if (!uiError) return null;
    return (
      <div
        role="alert"
        className="fixed top-4 inset-x-0 px-4 z-[120] pointer-events-none"
      >
        <div className="max-w-md mx-auto bg-red-700 text-white px-4 py-3 rounded-2xl shadow-xl border border-white/20 flex items-center justify-between gap-3 pointer-events-auto">
          <div className="flex items-center gap-2.5 min-w-0">
            <AlertCircle className="w-5 h-5 flex-shrink-0" />
            <span className="text-sm font-semibold leading-snug">{uiError}</span>
          </div>
          <button
            type="button"
            onClick={() => setUiError(null)}
            aria-label="Dismiss error"
            className="w-11 h-11 rounded-full flex items-center justify-center hover:bg-white/15 flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
    );
  };

  const renderNativePaymentOverlay = () => {
    if (!nativePaymentData) return null;
    return (
      <div
        className="fixed inset-0 z-[100] bg-black/70 flex items-center justify-center p-4"
        role="dialog"
        aria-modal="true"
        aria-label="Scan and Pay UPI QR"
      >
        <div className="bg-white rounded-3xl p-6 max-w-sm w-full shadow-2xl relative flex flex-col items-center text-center space-y-4">
          <button
            type="button"
            onClick={() => {
              setNativePaymentData(null);
              setIsProcessing(false);
            }}
            aria-label="Close UPI payment dialog"
            className="absolute top-3 right-3 w-11 h-11 rounded-full flex items-center justify-center text-gray-700 hover:bg-gray-100 hover:text-gray-950 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
          >
            <X className="w-5 h-5" />
          </button>

          <div className="w-16 h-16 bg-orange-100 rounded-full flex items-center justify-center mb-1">
            <Smartphone className="w-8 h-8 text-orange-700" />
          </div>

          <h2 className="text-xl font-extrabold text-gray-950 tracking-tight">Scan &amp; Pay</h2>
          <p className="text-sm text-gray-700 font-medium pb-1 leading-relaxed">
            Scan the QR code below using any UPI app like GPay, PhonePe, or Paytm.
          </p>

          {qrImageUrl ? (
            <div className="p-3 bg-white border-2 border-gray-200 rounded-2xl shadow-sm">
              <img src={qrImageUrl} alt="UPI QR Code" className="w-48 h-48 rounded-xl object-contain" />
            </div>
          ) : (
            <div className="w-48 h-48 bg-gray-50 rounded-2xl flex items-center justify-center border-2 border-gray-200 border-dashed">
              <Loader2 className="w-8 h-8 animate-spin text-orange-600" />
            </div>
          )}

          <div className="pt-2 w-full space-y-2">
            <a
              href={nativePaymentData.qr_data}
              className="w-full min-h-[52px] h-14 bg-gray-900 hover:bg-gray-800 text-white rounded-2xl font-bold flex items-center justify-center gap-2 shadow-lg transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
            >
              <Sparkles className="w-5 h-5" /> Open UPI App (Mobile)
            </a>
          </div>

          <div className="flex items-center justify-center gap-2 pt-2 text-sm text-gray-700 font-medium">
            <Loader2 className="w-4 h-4 animate-spin text-orange-600" />
            Waiting for payment confirmation...
          </div>
        </div>
      </div>
    );
  };

  if (activeOrders.length > 0 && !showMenuWhileTracking) {
    // Show order tracking screen
    return (
      <div className={`min-h-[100dvh] flex flex-col font-sans transition-colors ${t.appBg}`} style={qsStyleVars}>
        {renderErrorBanner()}
        <header className={`sticky top-0 z-40 shadow-sm pt-safe px-4 py-4 text-center ${t.header}`}>
          <h1 className={`font-black text-xl tracking-tight ${t.textMain}`}>{hotel?.name}</h1>
          <p className={`text-xs font-bold tracking-widest uppercase mt-0.5 ${t.textSub}`}>{mode === 'takeaway' ? 'Takeaway Order' : 'Quick Service'}</p>
        </header>
        
        <main className="flex-1 overflow-y-auto p-5 flex flex-col items-center gap-6 pb-24 scroll-smooth">
          {activeOrders.map((activeOrder) => {
            const isReady = activeOrder.status === "ready_for_pickup";
            const isClosed = activeOrder.status === "closed";

            return (
              <div key={activeOrder.id} className={`p-6 w-full max-w-md relative overflow-hidden text-center shrink-0 ${t.card}`}>
                <h2 className={`text-xs font-bold uppercase tracking-widest mb-1 ${t.textSub}`}>Order Number</h2>
                <div className={`text-5xl font-black mb-4 tracking-tighter ${t.textMain}`}>
                  #{(activeOrder as any).orderNumber || activeOrder.order_number || activeOrder.id.split('-')[0].toUpperCase()}
                </div>
                {Number(activeOrder.total) > 0 && (
                  <p className={`text-sm font-bold mb-6 ${t.textSub}`}>
                    Order Total: <span className={`font-black ${t.priceText}`}>{formatINR(Number(activeOrder.total))}</span>
                  </p>
                )}

            {isClosed ? (
              <div className="flex flex-col items-center">
                <div className="w-20 h-20 bg-emerald-100 text-emerald-700 rounded-full flex items-center justify-center mb-5">
                  <ShieldCheck className="w-10 h-10" />
                </div>
                <h3 className={`text-2xl font-black tracking-tight ${t.textMain}`}>Order Complete</h3>
                <p className={`mt-2 text-base font-medium ${t.textSub}`}>Thank you for dining with us!</p>
                <Button className={`mt-6 w-full min-h-[52px] text-base transition-colors ${t.btnPrimary}`} onClick={() => {
                  const newOrders = activeOrders.filter(o => o.id !== activeOrder.id);
                  setActiveOrders(newOrders);
                  if (newOrders.length > 0) {
                    localStorage.setItem(`qr_dine_qs_sessions_${hotelId}`, JSON.stringify(newOrders.map(o => o.id)));
                  } else {
                    localStorage.removeItem(`qr_dine_qs_sessions_${hotelId}`);
                    window.location.href = window.location.pathname;
                  }
                }}>Dismiss</Button>
              </div>
            ) : isReady ? (
              <div className="flex flex-col items-center">
                <div className="w-20 h-20 bg-emerald-600 text-white rounded-full flex items-center justify-center mb-5 shadow-lg">
                  <ShoppingBag className="w-10 h-10" />
                </div>
                <h3 className={`text-2xl font-black tracking-tight mb-2 ${t.textMain}`}>Ready for Pickup!</h3>
                <p className={`text-base font-medium leading-relaxed ${t.textSub}`}>Your order is hot and ready. Please collect it from the counter.</p>
              </div>
            ) : activeOrder.status === "cancelled" ? (
              <div className="flex flex-col items-center">
                <div className="w-20 h-20 bg-red-100 text-red-700 rounded-full flex items-center justify-center mb-5">
                  <XCircle className="w-10 h-10" />
                </div>
                <h3 className={`text-2xl font-black tracking-tight mb-2 ${t.textMain}`}>Order Cancelled</h3>
                <p className={`text-base font-medium leading-relaxed mb-6 ${t.textSub}`}>Your order was cancelled automatically. Please place a new order.</p>
                <Button className={`w-full min-h-[52px] text-base transition-colors ${t.btnPrimary}`} onClick={() => {
                  const newOrders = activeOrders.filter(o => o.id !== activeOrder.id);
                  setActiveOrders(newOrders);
                  if (newOrders.length > 0) {
                    localStorage.setItem(`qr_dine_qs_sessions_${hotelId}`, JSON.stringify(newOrders.map(o => o.id)));
                  } else {
                    localStorage.removeItem(`qr_dine_qs_sessions_${hotelId}`);
                    window.location.href = window.location.pathname;
                  }
                }}>Dismiss</Button>
              </div>
            ) : activeOrder.status === "payment_pending" ? (
              <div className="flex flex-col items-center w-full">
                {(hotel as any)?.paymentSettings?.active_pg && (hotel as any).paymentSettings.active_pg !== "none" && ((activeOrder as any).paymentMethod === "UPI" || activeOrder.payment_method === "UPI" || (activeOrder as any).paymentMethod === "Card" || activeOrder.payment_method === "Card") ? (
                  <>
                    <div className="w-16 h-16 bg-amber-100 text-amber-800 rounded-full flex items-center justify-center mb-4">
                      <Banknote className="w-8 h-8" />
                    </div>
                    <h3 className={`text-2xl font-black tracking-tight mb-2 ${t.textMain}`}>Complete Payment</h3>
                    <p className={`text-sm font-medium mb-6 ${t.textSub}`}>Please complete your payment to send the order to the kitchen.</p>
                    
                    {isProcessing || isVerifying ? (
                      <div className={`w-full flex flex-col items-center justify-center p-6 ${t.trackingPanel}`}>
                        <Loader2 className="w-10 h-10 animate-spin mb-3" />
                        <p className={`font-bold text-sm ${t.textMain}`}>
                          {isVerifying ? "Verifying Payment securely..." : "Connecting to Secure Gateway..."}
                        </p>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => triggerOnlinePayment(activeOrder)}
                        disabled={isProcessing || isVerifying}
                        className={`w-full min-h-[56px] flex items-center justify-center gap-2 text-base transition-colors active:scale-95 disabled:opacity-60 disabled:cursor-not-allowed ${t.btnPrimary}`}
                      >
                        <span>Pay {formatINR(activeOrder.total)} Online Now</span>
                        <ArrowRight className="w-5 h-5" />
                      </button>
                    )}
                  </>
                ) : ((activeOrder as any).paymentMethod === "UPI" || activeOrder.payment_method === "UPI") && (hotel as any)?.upiId ? (
                  <>
                    <h3 className={`text-2xl font-black tracking-tight mb-4 ${t.textMain}`}>Scan to Pay</h3>
                    <div className="bg-white p-4 rounded-2xl shadow-sm border-2 border-slate-200 inline-block mb-5">
                      <img src={`https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(`upi://pay?pa=${(hotel as any).upiId}&pn=${hotel?.name}&am=${activeOrder.total}&cu=INR`)}`} alt="UPI QR" className="w-48 h-48" />
                    </div>
                    <p className={`mb-6 font-semibold text-base ${t.textSub}`}>Pay <span className={`font-black ${t.textMain}`}>{formatINR(activeOrder.total)}</span> via any UPI App</p>
                    {markedPaidOrders.has(activeOrder.id) ? (
                      <div className="bg-amber-50 border border-amber-300 p-4 rounded-xl text-amber-900 w-full">
                        <div className="flex justify-center mb-2">
                          <Loader2 className="w-7 h-7 animate-spin text-amber-700" />
                        </div>
                        <p className="font-bold">Awaiting Counter Verification</p>
                        <p className="text-sm mt-1">We are verifying your payment. Please wait...</p>
                      </div>
                    ) : (
                      <Button onClick={async () => {
                        setIsProcessing(true);
                        try {
                          const res = await fetch(`/api/quick-service/${hotelId}/order/${activeOrder.id}/mark-paid`, { method: "POST" });
                          if (res.ok) {
                            setMarkedPaidOrders(prev => new Set(prev).add(activeOrder.id));
                          } else {
                            showUiError((await res.json()).error || "Failed to update payment status");
                          }
                        } catch {
                          showUiError("Network error while updating payment status");
                        } finally {
                          setIsProcessing(false);
                        }
                      }} disabled={isProcessing} className="w-full min-h-[52px] text-base bg-emerald-700 hover:bg-emerald-800 text-white rounded-xl font-bold transition-colors active:scale-95">
                        {isProcessing ? <><Loader2 className="w-5 h-5 animate-spin mr-2" /> Verifying...</> : "I have paid successfully"}
                      </Button>
                    )}
                  </>
                ) : (
                  <>
                    <div className="w-16 h-16 bg-amber-100 text-amber-800 rounded-full flex items-center justify-center mb-4">
                      <Banknote className="w-8 h-8" />
                    </div>
                    <h3 className={`text-2xl font-black tracking-tight mb-2 ${t.textMain}`}>Awaiting Payment</h3>
                    <p className={`font-medium text-base leading-relaxed ${t.textSub}`}>Please pay <strong className={t.textMain}>{formatINR(activeOrder.total)}</strong> in cash at the counter to start cooking.</p>
                  </>
                )}
              </div>
            ) : (
              <div className="flex flex-col items-center">
                <div className={`w-20 h-20 mb-5 rounded-full flex items-center justify-center ${t.trackingPanel}`}>
                  <Loader2 className="w-9 h-9 animate-spin" />
                </div>
                <h3 className={`text-2xl font-black tracking-tight mb-2 ${t.textMain}`}>Cooking...</h3>
                <p className={`text-base font-medium leading-relaxed ${t.textSub}`}>Your order has been sent to the kitchen. We will notify you here when it&apos;s ready.</p>
              </div>
            )}
            </div>
            );
          })}
            
          {activeOrders.some(o => o.status !== "closed" && o.status !== "cancelled") && (
            <div className="w-full max-w-md mt-2 mb-8 flex flex-col gap-3 shrink-0">
              <Button 
                onClick={() => setShowMenuWhileTracking(true)}
                variant="secondary"
                className={`w-full min-h-[52px] text-base font-bold transition-colors ${t.btnAction}`}
              >
                Buy Something More
              </Button>
            </div>
          )}
        </main>
        {renderNativePaymentOverlay()}
      </div>
    );
  }

  const cartItemCount = cart.reduce((s, i) => s + i.quantity, 0);
  const bottomBarVisible = cart.length > 0 || (activeOrders.length > 0 && showMenuWhileTracking);

  return (
    <>
      <div className={`min-h-[100dvh] flex flex-col relative pb-safe ${t.appBg}`} style={qsStyleVars}>
      {renderErrorBanner()}
      <header className={`sticky top-0 z-40 shadow-sm pt-safe ${t.header}`}>
        <div className="px-4 py-3.5 flex items-center justify-between gap-3">
          <div className="flex flex-col min-w-0">
            <h1 className={`font-black text-xl tracking-tight leading-tight truncate ${t.textMain}`}>{hotel?.name}</h1>
            <p className={`text-xs font-bold uppercase tracking-widest mt-0.5 ${t.textSub}`}>{mode === 'takeaway' ? 'Takeaway Order' : 'Quick Service'}</p>
          </div>
          {hotel?.logo && (
            <img src={hotel.logo} alt="" className="h-10 w-10 rounded-full object-cover shadow-sm ring-1 ring-black/10 flex-shrink-0" />
          )}
        </div>

        <div className="px-4 pb-3">
          <div className={`relative flex items-center overflow-hidden pl-4 pr-1 ${t.searchWrap}`}>
            <Search className={`flex-shrink-0 ${t.searchIcon}`} size={18} />
            <input
              type="text"
              aria-label="Search menu items"
              placeholder="Search delicious food..."
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                if (e.target.value && activeCategory !== "all") {
                  setActiveCategory("all");
                }
              }}
              className={`w-full py-2.5 min-h-[44px] pl-3 pr-2 text-base focus:outline-none ${t.searchInput}`}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="Clear search"
                className={`w-11 h-11 flex items-center justify-center rounded-full flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current ${t.searchIcon}`}
              >
                <X size={18} />
              </button>
            )}
          </div>
        </div>

        {categories.length > 0 && (
          <div className="overflow-x-auto scrollbar-none px-4 pb-3 flex gap-2 scroll-smooth">
            <button
              type="button"
              onClick={() => {
                if (searchQuery) setSearchQuery("");
                setActiveCategory("all");
              }}
              aria-current={!searchQuery && activeCategory === "all" ? "true" : undefined}
              className={`min-h-[44px] whitespace-nowrap px-4 py-2 text-xs sm:text-sm transition-colors flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current ${!searchQuery && activeCategory === "all" ? t.pillActive : t.pillInactive}`}
            >
              All Items
            </button>
            {categories.map((cat) => {
              const isSelected = !searchQuery && activeCategory === cat.id;
              return (
                <button
                  type="button"
                  key={cat.id}
                  onClick={() => {
                    if (searchQuery) setSearchQuery("");
                    setActiveCategory(cat.id);
                  }}
                  aria-current={isSelected ? "true" : undefined}
                  className={`min-h-[44px] whitespace-nowrap px-4 py-2 text-xs sm:text-sm transition-colors flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current ${isSelected ? t.pillActive : t.pillInactive}`}
                >
                  {cat.name}
                </button>
              );
            })}
          </div>
        )}
      </header>

      <main className={`flex-1 px-4 pt-5 ${bottomBarVisible ? (cart.length > 0 && activeOrders.length > 0 && showMenuWhileTracking ? "pb-48" : "pb-32") : "pb-12"}`}>
        {loading ? (
          <div className="flex flex-col justify-center items-center h-48 gap-3">
            <Loader2 className={`w-10 h-10 animate-spin ${t.priceText}`} />
            <p className={`text-sm font-semibold ${t.textSub}`}>Loading menu...</p>
          </div>
        ) : loadError ? (
          <div className={`max-w-md mx-auto p-6 text-center space-y-4 ${t.card}`}>
            <AlertCircle className="w-10 h-10 text-red-500 mx-auto" />
            <h2 className={`text-lg font-extrabold ${t.textMain}`}>Unable to load menu</h2>
            <p className={`text-sm ${t.textSub}`}>{loadError}</p>
            <button
              type="button"
              onClick={() => {
                setLoading(true);
                setReloadNonce((n) => n + 1);
              }}
              className={`min-h-[44px] px-6 text-sm ${t.btnPrimary}`}
            >
              Try Again
            </button>
          </div>
        ) : hasItems ? (
          <div className="space-y-7 max-w-4xl mx-auto">
            {filteredCategories.map(category => (
              <div key={category.id} id={`qs-cat-${category.id}`}>
                {(activeCategory === "all" && !searchQuery) && (
                  <h2 className={`font-black text-xl mb-3.5 tracking-tight ${t.textMain}`}>
                    {category.name}
                  </h2>
                )}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {category.items.map((item) => {
                    const qty = getQty(item.id);
                    const hasImage = !!item.imageUrl;
                    const soldOut = item.isAvailable === false;
                    return (
                      <div
                        key={item.id}
                        onClick={() => setSelectedItem(item)}
                        className={`p-3 flex items-center gap-3 cursor-pointer transition-colors ${soldOut ? "opacity-75" : ""} ${t.card}`}
                      >
                        <div className={`relative w-20 h-20 sm:w-24 sm:h-24 flex-shrink-0 overflow-hidden ${t.imgWrap}`}>
                          {hasImage ? (
                            <img src={item.imageUrl!} alt={item.name} className={`w-full h-full object-cover ${soldOut ? "grayscale" : ""}`} />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center">
                              <span className={`text-2xl font-black uppercase tracking-tighter ${t.textSub}`}>{item.name.substring(0, 2)}</span>
                            </div>
                          )}
                          {item.isVegetarian !== null && item.isVegetarian !== undefined && (
                            <div
                              className="absolute top-1.5 right-1.5 bg-white p-1 rounded-md shadow-sm border border-black/15"
                              aria-label={item.isVegetarian ? "Vegetarian" : "Non-Vegetarian"}
                              title={item.isVegetarian ? "Vegetarian" : "Non-Vegetarian"}
                            >
                              <div className={`w-3.5 h-3.5 border-2 rounded-[3px] flex items-center justify-center ${item.isVegetarian ? "border-emerald-700" : "border-red-700"}`}>
                                <div className={`w-1.5 h-1.5 rounded-full ${item.isVegetarian ? "bg-emerald-700" : "bg-red-700"}`} />
                              </div>
                            </div>
                          )}
                        </div>
                  
                        <div className="flex-1 min-w-0 flex flex-col justify-between gap-2">
                          <div>
                            <div className="flex items-start justify-between gap-2">
                              <h3 className={`font-bold text-base leading-snug line-clamp-2 ${t.textMain}`}>{item.name}</h3>
                            </div>
                            {item.isVegetarian !== null && item.isVegetarian !== undefined && (
                              <span className="sr-only">{item.isVegetarian ? "Vegetarian" : "Non-Vegetarian"}</span>
                            )}
                            {item.description && (
                              <p className={`text-xs line-clamp-1 mt-1 font-medium ${t.textSub}`}>
                                {item.description}
                              </p>
                            )}
                          </div>

                          <div className="flex items-center justify-between gap-2 mt-1" onClick={(e) => e.stopPropagation()}>
                            <span className={`font-black text-base sm:text-lg tracking-tight leading-none whitespace-nowrap ${t.priceText}`}>
                              {formatINR(item.price)}
                            </span>
                            
                            {soldOut ? (
                              <span className="inline-flex items-center justify-center min-h-[44px] px-3 text-xs font-bold rounded-lg bg-gray-200 text-gray-800 flex-shrink-0">
                                Sold Out
                              </span>
                            ) : qty > 0 ? (
                              <div className={`flex items-center p-0.5 flex-shrink-0 ${t.qtyControl}`}>
                                <button
                                  type="button"
                                  onClick={() => updateQuantity(item, -1)}
                                  aria-label={`Decrease quantity of ${item.name}`}
                                  className={`w-11 h-11 flex items-center justify-center active:scale-95 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current ${t.qtyBtn}`}
                                >
                                  <Minus size={16} strokeWidth={3} />
                                </button>
                                <span className={`font-bold min-w-[24px] text-center text-sm select-none ${t.textMain}`} aria-live="polite">
                                  {qty}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => updateQuantity(item, 1)}
                                  aria-label={`Increase quantity of ${item.name}`}
                                  className={`w-11 h-11 flex items-center justify-center active:scale-95 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current ${t.qtyBtn}`}
                                >
                                  <Plus size={16} strokeWidth={3} />
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => updateQuantity(item, 1)}
                                aria-label={`Add ${item.name} to cart`}
                                className={`min-h-[44px] min-w-[84px] px-4 text-xs sm:text-sm flex items-center justify-center gap-1 flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current ${t.btnPrimary}`}
                              >
                                <Plus size={15} strokeWidth={3} /> Add
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-20 text-center space-y-3">
            <div className={`w-16 h-16 flex items-center justify-center mb-2 ${t.modalHeader}`}>
              <Search className={`w-7 h-7 ${t.searchIcon}`} />
            </div>
            <h3 className={`text-xl font-bold tracking-tight ${t.textMain}`}>
              {searchQuery ? "Nothing found" : "No items available"}
            </h3>
            <p className={`text-sm font-medium ${t.textSub}`}>
              {searchQuery ? `No menu items match "${searchQuery}".` : "Please check back soon."}
            </p>
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className={`min-h-[44px] px-5 text-sm font-bold ${t.btnAction}`}
              >
                Clear Search
              </button>
            )}
          </div>
        )}
      </main>

      {/* Floating Action Cart — Centered cleanly without transform clipping */}
      {cart.length > 0 && !showCart && (
        <div className="fixed bottom-4 inset-x-0 px-4 z-50 animate-slide-up">
          <div className="max-w-md mx-auto">
            <button
              type="button"
              onClick={() => setShowCart(true)}
              aria-label={`Open cart with ${cartItemCount} ${cartItemCount === 1 ? "item" : "items"}, total ${formatINR(cartTotal)}`}
              className={`w-full min-h-[60px] p-3.5 pl-4 flex items-center justify-between gap-3 active:scale-[0.98] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white ${t.cartPopup}`}
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className={`px-3 py-1.5 flex items-center justify-center font-black text-xs sm:text-sm whitespace-nowrap flex-shrink-0 ${t.cartBadge}`}>
                  {cartItemCount === 1 ? "1 Item" : `${cartItemCount} Items`}
                </div>
                <div className="flex flex-col items-start min-w-0">
                  <span className="font-black text-lg sm:text-xl tracking-tight leading-none whitespace-nowrap">{formatINR(cartTotal)}</span>
                </div>
              </div>
              <div className={`flex items-center gap-1.5 font-extrabold text-xs sm:text-sm px-4 min-h-[44px] shadow-sm flex-shrink-0 ${t.cartCta}`}>
                <span>Checkout</span>
                <ArrowRight size={16} strokeWidth={3} />
              </div>
            </button>
          </div>
        </div>
      )}

      {/* Active Order Tracking Banner (Visible when browsing menu) */}
      {activeOrders.length > 0 && showMenuWhileTracking && (
        <div className={`fixed ${cart.length > 0 && !showCart ? 'bottom-24' : 'bottom-4'} inset-x-0 px-4 z-40 animate-slide-up transition-all`}>
          <div className="max-w-md mx-auto">
            <button
              type="button"
              onClick={() => setShowMenuWhileTracking(false)}
              className={`w-full min-h-[56px] p-3.5 flex items-center justify-between gap-3 active:scale-[0.98] transition-colors shadow-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current ${t.card}`}
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className={`w-10 h-10 flex items-center justify-center flex-shrink-0 ${t.modalHeader}`}>
                  <ShoppingBag size={20} />
                </div>
                <div className="flex flex-col items-start text-left min-w-0">
                  <span className={`font-bold tracking-tight text-sm truncate ${t.textMain}`}>Active Orders ({activeOrders.length})</span>
                  <span className={`text-xs font-bold uppercase tracking-wider ${t.priceText}`}>In Progress</span>
                </div>
              </div>
              <div className={`px-3.5 min-h-[44px] text-xs font-bold flex items-center gap-1 flex-shrink-0 ${t.btnPrimary}`}>
                Track <ArrowRight size={14} />
              </div>
            </button>
          </div>
        </div>
      )}

      {/* Quick Item Detail Modal */}
      {selectedItem && (
        <div
          className="fixed inset-0 z-[90] bg-black/65 flex items-end justify-center p-0 sm:items-center sm:p-4"
          onClick={() => setSelectedItem(null)}
          role="dialog"
          aria-modal="true"
          aria-label={selectedItem.name}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className={`w-full max-w-md p-5 space-y-4 shadow-2xl max-h-[85vh] overflow-y-auto ${t.modal}`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className={`text-xl font-black tracking-tight ${t.textMain}`}>{selectedItem.name}</h3>
                {selectedItem.isVegetarian !== null && selectedItem.isVegetarian !== undefined && (
                  <span className={`inline-flex items-center gap-1.5 mt-1 text-xs font-bold px-2.5 py-0.5 rounded-full border ${
                    selectedItem.isVegetarian
                      ? "bg-emerald-50 text-emerald-800 border-emerald-300"
                      : "bg-red-50 text-red-800 border-red-300"
                  }`}>
                    <span className={`w-2 h-2 rounded-full ${selectedItem.isVegetarian ? "bg-emerald-700" : "bg-red-700"}`} />
                    {selectedItem.isVegetarian ? "Veg" : "Non-Veg"}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSelectedItem(null)}
                aria-label="Close item details"
                className={`w-11 h-11 flex items-center justify-center flex-shrink-0 ${t.qtyBtn} ${t.qtyControl}`}
              >
                <X className={`w-5 h-5 ${t.textMain}`} />
              </button>
            </div>

            {selectedItem.imageUrl && (
              <div className={`w-full h-48 overflow-hidden ${t.imgWrap}`}>
                <img src={selectedItem.imageUrl} alt={selectedItem.name} className="w-full h-full object-cover" />
              </div>
            )}

            {selectedItem.description && (
              <p className={`text-sm font-medium leading-relaxed ${t.textSub}`}>{selectedItem.description}</p>
            )}

            <div className={`p-4 flex items-center justify-between gap-3 ${t.modalHeader}`}>
              <span className={`font-black text-xl ${t.priceText}`}>{formatINR(selectedItem.price)}</span>
              {selectedItem.isAvailable === false ? (
                <span className="min-h-[44px] px-4 inline-flex items-center justify-center rounded-xl bg-gray-200 text-gray-800 font-bold text-xs">
                  Sold Out
                </span>
              ) : getQty(selectedItem.id) > 0 ? (
                <div className={`flex items-center p-0.5 ${t.qtyControl}`}>
                  <button
                    type="button"
                    onClick={() => updateQuantity(selectedItem, -1)}
                    aria-label={`Decrease quantity of ${selectedItem.name}`}
                    className={`w-11 h-11 flex items-center justify-center ${t.qtyBtn}`}
                  >
                    <Minus size={16} strokeWidth={3} />
                  </button>
                  <span className={`font-bold min-w-[28px] text-center text-sm ${t.textMain}`}>{getQty(selectedItem.id)}</span>
                  <button
                    type="button"
                    onClick={() => updateQuantity(selectedItem, 1)}
                    aria-label={`Increase quantity of ${selectedItem.name}`}
                    className={`w-11 h-11 flex items-center justify-center ${t.qtyBtn}`}
                  >
                    <Plus size={16} strokeWidth={3} />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => updateQuantity(selectedItem, 1)}
                  className={`min-h-[44px] px-5 text-sm ${t.btnPrimary}`}
                >
                  + Add
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Modern Cart & Payment Modal */}
      <Modal open={showCart} onClose={() => setShowCart(false)} title="" dark={!!t.isDark} className={`!shadow-2xl ${t.modal}`}>
        {!showPayment ? (
          <div className="flex flex-col max-h-[75dvh]">
            <div className="flex items-center gap-3 mb-5">
              <div className={`w-12 h-12 flex items-center justify-center ${t.modalHeader} ${t.priceText}`}>
                <ShoppingBag className="w-6 h-6" />
              </div>
              <div>
                <h3 className={`font-black text-2xl tracking-tight ${t.textMain}`}>Your Order</h3>
                <p className={`text-sm font-medium ${t.textSub}`}>{cartItemCount} {cartItemCount === 1 ? "item" : "items"} selected</p>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto space-y-3 pr-1 pb-4 scroll-smooth">
              {cart.map((item) => (
                <div key={item.id} className={`flex justify-between items-center gap-3 p-3.5 ${t.card}`}>
                  <div className="flex-1 min-w-0">
                    <h4 className={`font-bold text-base line-clamp-2 leading-snug ${t.textMain}`}>{item.name}</h4>
                    <p className={`font-black tracking-tight mt-0.5 ${t.priceText}`}>{formatINR(Number(item.price))}</p>
                  </div>
                  <div className={`flex items-center p-0.5 flex-shrink-0 ${t.qtyControl}`}>
                    <button
                      type="button"
                      onClick={() => updateQuantity(item, -1)}
                      aria-label={`Decrease quantity of ${item.name}`}
                      className={`w-11 h-11 flex items-center justify-center active:scale-95 transition-colors ${t.qtyBtn}`}
                    >
                      <Minus size={16} strokeWidth={3} />
                    </button>
                    <span className={`min-w-[24px] text-center font-black text-sm ${t.textMain}`}>{item.quantity}</span>
                    <button
                      type="button"
                      onClick={() => updateQuantity(item, 1)}
                      aria-label={`Increase quantity of ${item.name}`}
                      className={`w-11 h-11 flex items-center justify-center active:scale-95 transition-colors ${t.qtyBtn}`}
                    >
                      <Plus size={16} strokeWidth={3} />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <div className="pt-4 mt-2">
              <div className={`p-4 mb-4 ${t.modalHeader}`}>
                <div className={`flex justify-between font-medium mb-1.5 text-sm ${t.textSub}`}>
                  <span>Subtotal</span>
                  <span className={`font-bold ${t.textMain}`}>{formatINR(cartTotal)}</span>
                </div>
                <p className={`text-xs ${t.textSub}`}>Final charges shown on bill</p>
                <div className={`flex justify-between font-black text-xl tracking-tight mt-2.5 pt-2.5 border-t border-current/15 ${t.textMain}`}>
                  <span>Total</span>
                  <span className={t.priceText}>{formatINR(cartTotal)}</span>
                </div>
              </div>
              <Button onClick={() => setShowPayment(true)} className={`w-full min-h-[52px] h-14 text-base sm:text-lg transition-colors ${t.btnPrimary}`} disabled={cart.length === 0}>
                Proceed to Payment
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col max-h-[75dvh]">
            <div className="flex items-center gap-3 mb-6">
              <button
                type="button"
                onClick={() => setShowPayment(false)}
                aria-label="Back to cart"
                className={`w-11 h-11 flex items-center justify-center transition-colors active:scale-95 ${t.qtyBtn} ${t.qtyControl}`}
              >
                <ArrowLeft size={22} className={t.textMain} />
              </button>
              <div>
                <h3 className={`font-black text-2xl tracking-tight ${t.textMain}`}>Payment</h3>
                <p className={`text-sm font-medium ${t.textSub}`}>Choose how you want to pay</p>
              </div>
            </div>

            <div className="space-y-3 flex-1 overflow-y-auto pb-4">
              {([
                { id: "UPI", icon: <Smartphone strokeWidth={2.5} />, title: "UPI / QR Code", desc: "GPay, PhonePe, Paytm", color: "bg-purple-100 text-purple-800" },
                { id: "Card", icon: <CreditCard strokeWidth={2.5} />, title: "Credit / Debit Card", desc: "Visa, Mastercard, RuPay", color: "bg-blue-100 text-blue-800" },
                { id: "Cash", icon: <Banknote strokeWidth={2.5} />, title: "Pay at Counter", desc: "Cash on delivery", color: "bg-emerald-100 text-emerald-800" },
              ] as const).map((method) => {
                const isSelected = paymentMethod === method.id;
                return (
                  <label
                    key={method.id}
                    className={`flex items-center gap-3.5 p-4 min-h-[64px] transition-colors cursor-pointer focus-within:ring-2 focus-within:ring-brand-500 ${isSelected ? t.methodActive : t.methodCard}`}
                  >
                    <input
                      type="radio"
                      name="paymentMethod"
                      value={method.id}
                      checked={isSelected}
                      onChange={(e) => setPaymentMethod(e.target.value as any)}
                      className="sr-only"
                    />
                    <div className={`w-11 h-11 rounded-xl flex flex-shrink-0 items-center justify-center shadow-sm ${isSelected ? "bg-black/20 text-current" : method.color}`}>
                      {method.icon}
                    </div>
                    <div className="flex-1 min-w-0">
                      <h4 className={`font-bold text-base tracking-tight ${isSelected ? t.methodActiveText : t.textMain}`}>{method.title}</h4>
                      <p className={`text-xs font-medium mt-0.5 ${isSelected ? `${t.methodActiveText} opacity-90` : t.textSub}`}>{method.desc}</p>
                    </div>
                    <div className={`w-5 h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 ${isSelected ? "border-current bg-current" : "border-slate-400 bg-white"}`}>
                      {isSelected && <div className="w-2 h-2 bg-white rounded-full" />}
                    </div>
                  </label>
                );
              })}
            </div>

            <div className="pt-4 mt-2 space-y-3">
              {((hotel as any)?.phoneRequired || (hotel as any)?.whatsappPromotionsActive) && (
                <div className="rounded-xl border border-gray-200 p-3 space-y-2.5 bg-white/70">
                  {(hotel as any)?.phoneReasonText && (
                    <p className="text-xs text-gray-600 leading-snug">
                      {(hotel as any).phoneReasonText}
                    </p>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label htmlFor="qs-customer-name" className="block text-xs font-bold uppercase tracking-wider text-gray-700 mb-1">
                        Your Name (Optional)
                      </label>
                      <input
                        id="qs-customer-name"
                        type="text"
                        maxLength={80}
                        value={qsCustomerName}
                        onChange={(e) => setQsCustomerName(e.target.value)}
                        placeholder="e.g. Rahul Sharma"
                        className="w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-base text-gray-900 bg-white"
                      />
                    </div>
                    <div>
                      <label htmlFor="qs-customer-phone" className="block text-xs font-bold uppercase tracking-wider text-gray-700 mb-1">
                        {(hotel as any)?.phoneRequired ? "Phone Number *" : "WhatsApp Number (Optional)"}
                      </label>
                      <input
                        id="qs-customer-phone"
                        type="tel"
                        maxLength={20}
                        value={qsCustomerPhone}
                        onChange={(e) => setQsCustomerPhone(e.target.value.replace(/[^\d+\-\s()]/g, ""))}
                        placeholder="e.g. 9876543210 or +1 555 669 4031"
                        className="w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-base text-gray-900 bg-white"
                      />
                    </div>
                  </div>
                  {qsCustomerPhone.trim().length > 0 && !normalizePhoneE164(qsCustomerPhone) && (
                    <p className="text-xs font-medium text-red-600">
                      Enter a valid 10-digit Indian number or international number with +country code.
                    </p>
                  )}
                  {(hotel as any)?.whatsappPromotionsActive && (
                    <label className="flex items-start gap-2 text-xs text-gray-700 cursor-pointer pt-1">
                      <input
                        type="checkbox"
                        checked={qsWhatsappOptIn}
                        onChange={(e) => setQsWhatsappOptIn(e.target.checked)}
                        className="mt-0.5 h-4 w-4 rounded border-gray-300 text-emerald-600"
                      />
                      <span>
                        Yes, send me offers &amp; updates on WhatsApp from{" "}
                        <strong>{hotel?.name || "this restaurant"}</strong>. (Unsubscribe anytime ·{" "}
                        <a
                          href="/privacy"
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          className="underline font-medium"
                        >
                          Privacy Notice
                        </a>
                        )
                      </span>
                    </label>
                  )}
                </div>
              )}
              <Button
                onClick={handleConfirmOrder}
                className={`w-full min-h-[56px] h-14 text-base sm:text-lg transition-colors disabled:opacity-60 disabled:cursor-not-allowed ${t.btnPrimary}`}
                disabled={
                  isProcessing ||
                  !paymentMethod ||
                  (Boolean((hotel as any)?.phoneRequired) && !normalizePhoneE164(qsCustomerPhone))
                }
              >
                <span className="flex items-center justify-center">
                  {isProcessing ? <><Loader2 className="w-5 h-5 mr-2 animate-spin" /> Processing...</> : `Confirm & Pay ${formatINR(cartTotal)}`}
                </span>
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {renderNativePaymentOverlay()}

    </div>
    </>
  );
}
