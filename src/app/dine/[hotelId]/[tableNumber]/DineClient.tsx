"use client";

import React, { useEffect, useState, use, useCallback, useMemo, useRef, useDeferredValue } from "react";
import { formatINR, formatMenuPrice } from "@/lib/utils";
import { ShoppingBag, Plus, Minus, X, AlertCircle, Bell, Star, CheckCircle, Ticket, Loader2, Search, Sparkles, Smartphone, TrendingUp } from "lucide-react";
import QRCode from "qrcode";
import { generateBrandColors } from "@/lib/theme";
import { WelcomeAnimation } from "@/components/ui/WelcomeAnimation";
import { normalizePhoneE164 } from "@/lib/phone";
import {
  clearPendingIdempotencyKey,
  getOrCreatePendingIdempotencyKey,
  type PendingIdempotencyEntry,
} from "@/lib/client-idempotency";

interface MenuItem {
  id: string;
  name: string;
  description: string | null;
  price: number;
  imageUrl: string | null;
  isAvailable?: boolean;
  spicyLevel?: number;
  prepTime?: number;
  isVegetarian?: boolean;
  containsNuts?: boolean;
  isGlutenFree?: boolean;
  isRecommended?: boolean;
  parentItemId?: string | null;
}

interface Category {
  id: string;
  name: string;
  items: MenuItem[];
}

interface CartItem {
  menuItemId: string;
  name: string;
  price: number;
  quantity: number;
  status?: string;
}


type PageState =
  | { type: "loading" }
  | { type: "paused" }
  | {
      type: "checkout";
      hotelName: string;
      hotelLogo: string | null;
      hotelPlan: string;
      taxRate: number;
      sessionId: string;
      orderNumber?: number | null;
      items: CartItem[];
      subtotal: number;
      discountAmount: number;
      taxAmount: number;
      total: number;
    }
  | {
      type: "menu";
      hotelName: string;
      hotelLogo: string | null;
      hotelPlan: string;
      taxRate: number;
      isPhoneMandatory: boolean;
      phoneReasonText?: string | null;
      sessionHasCustomerPhone?: boolean;
      whatsappPromotionsActive?: boolean;
      sessionId: string | null;
      orderNumber?: number | null;
      categories: Category[];
      runningItems: CartItem[];
      runningSubtotal: number;
    }
  | { type: "confirmed" }
  | { type: "error"; message: string }
  | { type: "thankyou"; hotelName: string; hotelLogo: string | null; hotelPlan: string; sessionId: string; orderNumber?: number | null }
  | { type: "closed" };

function getCartKey(hotelId: string, tableNumber: string) {
  return `cart_${hotelId}_${tableNumber}`;
}

function loadCart(hotelId: string, tableNumber: string): CartItem[] {
  try {
    const raw = localStorage.getItem(getCartKey(hotelId, tableNumber));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (parsed.expiry && parsed.expiry > Date.now()) {
      return parsed.cart as CartItem[];
    } else {
      localStorage.removeItem(getCartKey(hotelId, tableNumber));
      return [];
    }
  } catch {
    return [];
  }
}

function saveCart(hotelId: string, tableNumber: string, cart: CartItem[]) {
  try {
    if (cart.length === 0) {
      localStorage.removeItem(getCartKey(hotelId, tableNumber));
    } else {
      localStorage.setItem(getCartKey(hotelId, tableNumber), JSON.stringify({
        cart,
        expiry: Date.now() + 2 * 60 * 60 * 1000 // 2 hours
      }));
    }
  } catch {
    // localStorage quota error — silently ignore
  }
}

interface CategorySectionProps {
  cat: Category;
  layout: string;
  isDark: boolean;
  cartMap: Record<string, number>;
  addToCart: (item: MenuItem) => void;
  updateQty: (itemId: string, delta: number) => void;
  bounceId: string | null;
  setSelectedItem: (item: any) => void;
  runningItemsMap: Record<string, boolean>;
  searchQuery?: string;
}

/* ─── SEARCH HIGHLIGHT UTILITY ─── */
function highlightText(text: string, query: string): React.ReactNode {
  if (!query || !query.trim()) return <>{text}</>;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(${escaped})`, 'gi');
  const parts = text.split(regex);
  return (
    <>
      {parts.map((part, i) =>
        new RegExp(`^${escaped}$`, 'i').test(part)
          ? <mark key={i} className="bg-brand-300/40 text-brand-950 rounded px-0.5 not-italic">{part}</mark>
          : part
      )}
    </>
  );
}

/* ─── IMAGE WITH CLEAN FALLBACK SURFACE ─── */
function ShimmerImage({ src, alt, className, containerClassName }: {
  src: string; alt: string; className: string; containerClassName?: string;
}) {
  return (
    <div className={`relative bg-gray-200 dark:bg-slate-800 ${containerClassName || ""}`} style={{ overflow: "hidden" }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt={alt}
        className={`relative ${className}`}
        loading="lazy"
      />
    </div>
  );
}

/* ─── CORNER VEG / NON-VEG FSSAI MARKER (Masonry & Fullscreen Story) ─── */
function CornerDietaryMarker({ isVegetarian }: { isVegetarian?: boolean }) {
  if (isVegetarian === undefined || isVegetarian === null) return null;
  return (
    <span
      className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-white/95 border border-gray-300 shadow-sm text-xs font-extrabold text-gray-900"
      aria-label={isVegetarian ? "Vegetarian" : "Non-Vegetarian"}
    >
      <span
        className={`w-3.5 h-3.5 rounded-[3px] border-2 flex items-center justify-center flex-shrink-0 ${
          isVegetarian ? "border-emerald-700" : "border-red-700"
        }`}
        aria-hidden="true"
      >
        <span className={`w-1.5 h-1.5 rounded-full ${isVegetarian ? "bg-emerald-700" : "bg-red-700"}`} />
      </span>
      <span className="leading-none">{isVegetarian ? "Veg" : "Non-Veg"}</span>
    </span>
  );
}

/* ─── SHARED DIETARY BADGES (>=12px WCAG AA) ─── */
function DietaryBadges({ item, isDark }: { item: MenuItem; isDark: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {item.isVegetarian === true && (
        <span className={`inline-flex items-center gap-1 text-xs font-bold px-2 py-0.5 rounded-full border ${
          isDark
            ? "bg-emerald-500/20 text-emerald-200 border-emerald-400/40"
            : "bg-emerald-50 text-emerald-800 border-emerald-300"
        }`}>
          <span className={`w-2 h-2 rounded-full inline-block ${isDark ? "bg-emerald-300" : "bg-emerald-700"}`} aria-hidden="true" />
          Veg
        </span>
      )}
      {item.isVegetarian === false && (
        <span className={`inline-flex items-center gap-1 text-xs font-bold px-2 py-0.5 rounded-full border ${
          isDark
            ? "bg-red-500/20 text-red-200 border-red-400/40"
            : "bg-red-50 text-red-800 border-red-300"
        }`}>
          <span className={`w-2 h-2 rounded-full inline-block ${isDark ? "bg-red-300" : "bg-red-700"}`} aria-hidden="true" />
          Non-Veg
        </span>
      )}
      {item.isGlutenFree && (
        <span className={`text-xs font-bold px-2 py-0.5 rounded-full border ${
          isDark ? "bg-indigo-500/20 text-indigo-200 border-indigo-400/40" : "bg-indigo-50 text-indigo-800 border-indigo-300"
        }`}>GF</span>
      )}
      {item.containsNuts && (
        <span className={`text-xs font-bold px-2 py-0.5 rounded-full border ${
          isDark ? "bg-amber-500/20 text-amber-200 border-amber-400/40" : "bg-amber-50 text-amber-900 border-amber-300"
        }`}>🥜 Nuts</span>
      )}
      {item.spicyLevel !== undefined && item.spicyLevel !== null && (
        <span className={`text-xs font-bold px-2 py-0.5 rounded-full border ${
          isDark ? "bg-rose-500/20 text-rose-200 border-rose-400/40" : "bg-rose-50 text-rose-800 border-rose-300"
        }`}>
          {item.spicyLevel === 0 ? "Mild" : item.spicyLevel === 1 ? "Med" : "Hot"} 🌶️
        </span>
      )}
    </div>
  );
}

/* ─── SHARED QTY CONTROLLER (>=44px touch targets) ─── */
function QtyController({ itemId, qty, updateQty, isDark, fullWidth = false }: {
  itemId: string;
  qty: number;
  updateQty: (id: string, delta: number) => void;
  isDark: boolean;
  size?: "sm" | "md" | "lg";
  fullWidth?: boolean;
}) {
  return (
    <div className={`inline-flex items-center rounded-full border font-bold shadow-sm min-h-[44px] ${
      fullWidth ? "w-full justify-between px-1" : "gap-0 px-0"
    } ${
      isDark
        ? "bg-slate-900 border-white/20 text-white"
        : "bg-white border-gray-300 text-gray-900"
    }`}>
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); updateQty(itemId, -1); }}
        aria-label="Decrease quantity"
        className={`w-11 h-11 rounded-full flex items-center justify-center active:scale-95 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
          isDark ? "hover:bg-white/10 text-white" : "hover:bg-gray-100 text-gray-900"
        }`}
      >
        <Minus className="w-4 h-4" strokeWidth={2.75} />
      </button>
      <span className={`min-w-[18px] text-center select-none font-black text-sm ${
        isDark ? "text-white" : "text-gray-950"
      }`} aria-live="polite">
        {qty}
      </span>
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); updateQty(itemId, 1); }}
        aria-label="Increase quantity"
        className={`w-11 h-11 rounded-full flex items-center justify-center active:scale-95 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
          isDark ? "hover:bg-white/10 text-white" : "hover:bg-gray-100 text-gray-900"
        }`}
      >
        <Plus className="w-4 h-4" strokeWidth={2.75} />
      </button>
    </div>
  );
}

const CategorySection = React.memo(function CategorySection({
  cat,
  layout,
  isDark,
  cartMap,
  addToCart,
  updateQty,
  bounceId,
  setSelectedItem,
  runningItemsMap,
  searchQuery = "",
}: CategorySectionProps) {


  const visibleItems = useMemo(() => {
    return cat.items.filter((item) => {
      if (item.parentItemId) {
        if (!runningItemsMap[item.parentItemId] && !cartMap[item.parentItemId]) {
          return false;
        }
      }
      return true;
    });
  }, [cat.items, runningItemsMap, cartMap]);

  if (visibleItems.length === 0) return null;

  /* ─── CATEGORY HEADING ─── */
  const isTrending = cat.id === "trending-now-virtual";
  const categoryHeading = (
    <div className="flex items-center gap-3 mb-3">
      {isTrending ? (
        <h2 className="font-black text-sm tracking-widest uppercase bg-clip-text text-transparent bg-gradient-to-r from-amber-600 via-orange-600 to-red-600">
          {cat.name}
        </h2>
      ) : (
        <h2 className={`font-black text-sm tracking-[0.16em] uppercase ${
          isDark ? "text-slate-200" : "text-gray-700"
        }`}>{cat.name}</h2>
      )}
      <div className={`flex-1 h-px ${isTrending ? "bg-gradient-to-r from-orange-500/50 to-transparent" : isDark ? "bg-white/10" : "bg-gray-200"}`} />
      <span className={`text-xs font-bold uppercase tracking-wider ${
        isDark ? "text-slate-400" : "text-gray-600"
      }`}>{visibleItems.length} {visibleItems.length === 1 ? "item" : "items"}</span>
    </div>
  );

  /* ══════════════════ 1. COMPACT ("The Apple Minimalist") ══════════════════ */
  if (layout === "compact") {
    return (
      <section id={`cat-${cat.id}`} className="space-y-2" style={{ scrollMarginTop: "var(--dine-sticky-h, 176px)" }}>
        {categoryHeading}
        <div className={`rounded-3xl border overflow-hidden ${
          isDark
            ? "bg-slate-900 border-white/15 divide-y divide-white/10"
            : "bg-white border-gray-200 divide-y divide-gray-100 shadow-sm"
        }`}>
          {visibleItems.map((item) => {
            const qty = cartMap[item.id] || 0;
            const soldOut = item.isAvailable === false;
            return (
              <div
                key={item.id}
                onClick={() => setSelectedItem(item)}
                className={`px-3 py-3.5 flex items-center justify-between gap-2.5 transition-colors cursor-pointer group relative ${
                  soldOut ? "opacity-75" : isDark ? "hover:bg-white/[0.04]" : "hover:bg-gray-50"
                }`}
              >
                {/* Left: thumb + info */}
                <div className="flex items-start gap-2.5 min-w-0 flex-1">
                  <div className="relative flex-shrink-0">
                    {item.imageUrl ? (
                      <ShimmerImage
                        src={item.imageUrl}
                        alt={item.name}
                        className={`w-[52px] h-[52px] rounded-2xl object-cover ${soldOut ? "grayscale" : ""}`}
                        containerClassName="w-[52px] h-[52px] rounded-2xl"
                      />
                    ) : (
                      <div className={`w-[52px] h-[52px] rounded-2xl flex items-center justify-center text-xl flex-shrink-0 ${
                        isDark ? "bg-slate-800 border border-white/10" : "bg-orange-50 border border-orange-200/70"
                      }`}>🍽️</div>
                    )}
                    {item.isRecommended && (
                      <div className="absolute -top-1.5 -right-1.5 w-6 h-6 bg-amber-600 rounded-full flex items-center justify-center border-2 border-white dark:border-slate-900 z-10 shadow-sm" title="Recommended">
                        <Star className="w-3 h-3 text-white fill-white" />
                      </div>
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 className={`font-extrabold leading-snug text-[15px] tracking-tight break-words line-clamp-2 ${
                      isDark ? "text-white" : "text-gray-950"
                    }`}>{highlightText(item.name, searchQuery)}</h3>
                    {item.description && (
                      <p className={`text-xs line-clamp-1 mt-0.5 font-medium ${isDark ? "text-slate-300" : "text-gray-600"}`}>
                        {highlightText(item.description, searchQuery)}
                      </p>
                    )}
                    <div className="mt-1.5">
                      <DietaryBadges item={item} isDark={isDark} />
                    </div>
                  </div>
                </div>

                {/* Right: price + CTA */}
                <div className="flex flex-col items-end justify-center gap-2 flex-shrink-0" onClick={(e) => e.stopPropagation()}>
                  <span
                    className="font-black text-[15px] tracking-tight"
                    style={{ color: isDark ? "var(--brand-text-dark, #fdba74)" : "var(--brand-text-light, #c2410c)" }}
                  >
                    {formatMenuPrice(item.price)}
                  </span>
                  {soldOut ? (
                    <span className="inline-flex items-center justify-center min-h-[44px] px-3 rounded-full text-xs font-bold bg-gray-200 text-gray-700">
                      Sold Out
                    </span>
                  ) : qty > 0 ? (
                    <QtyController itemId={item.id} qty={qty} updateQty={updateQty} isDark={isDark} />
                  ) : (
                    <button
                      type="button"
                      onClick={() => addToCart(item)}
                      aria-label={`Add ${item.name} to cart`}
                      className={`min-h-[44px] min-w-[76px] px-4 rounded-full text-xs font-black tracking-wide transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 border ${
                        isDark
                          ? "bg-slate-800 text-white hover:bg-slate-700 border-white/25"
                          : "bg-gray-900 text-white hover:bg-gray-800 border-gray-900"
                      }`}
                    >
                      ADD
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );
  }

  /* ══════════════════ 2. MASONRY ("The Bento Box Grid") ══════════════════ */
  if (layout === "masonry") {
    return (
      <section id={`cat-${cat.id}`} className="space-y-2" style={{ scrollMarginTop: "var(--dine-sticky-h, 176px)" }}>
        {categoryHeading}
        <div className="grid grid-cols-2 gap-3">
          {visibleItems.map((item) => {
            const qty = cartMap[item.id] || 0;
            const soldOut = item.isAvailable === false;
            return (
              <div
                key={item.id}
                onClick={() => setSelectedItem(item)}
                className={`flex flex-col h-full rounded-3xl border overflow-hidden relative transition-colors cursor-pointer ${
                  soldOut ? "opacity-75" : ""
                } ${
                  isDark
                    ? "bg-slate-900 border-white/15 shadow-md"
                    : "bg-white border-gray-200 shadow-sm"
                }`}
              >
                {/* Image zone */}
                <div className="relative overflow-hidden w-full h-36 flex-shrink-0">
                  {item.imageUrl ? (
                    <ShimmerImage
                      src={item.imageUrl}
                      alt={item.name}
                      className={`w-full h-full object-cover ${soldOut ? "grayscale" : ""}`}
                      containerClassName="w-full h-full"
                    />
                  ) : (
                    <div className={`w-full h-full flex items-center justify-center text-4xl ${
                      isDark ? "bg-slate-800" : "bg-orange-50"
                    }`}>🍽️</div>
                  )}
                  <div className="absolute top-2 left-2 right-2 flex items-start justify-between gap-1 flex-wrap">
                    <CornerDietaryMarker isVegetarian={item.isVegetarian} />
                    {item.isRecommended && (
                      <span className="text-xs font-extrabold px-2.5 py-1 rounded-full bg-amber-600 text-white shadow-sm">
                        ★ Pick
                      </span>
                    )}
                  </div>
                </div>

                {/* Content */}
                <div className="p-3 flex-1 flex flex-col justify-between gap-2.5">
                  <div>
                    <h3 className={`font-extrabold text-sm tracking-tight line-clamp-2 leading-snug ${
                      isDark ? "text-white" : "text-gray-950"
                    }`}>{highlightText(item.name, searchQuery)}</h3>
                    {item.description && (
                      <p className={`text-xs line-clamp-2 mt-1 leading-relaxed font-medium ${isDark ? "text-slate-300" : "text-gray-600"}`}>
                        {highlightText(item.description, searchQuery)}
                      </p>
                    )}
                  </div>
                  <div className={`flex flex-col gap-2 pt-2 border-t ${isDark ? "border-white/10" : "border-gray-100"}`}>
                    <span
                      className="font-black text-[15px] tracking-tight"
                      style={{ color: isDark ? "var(--brand-text-dark, #fdba74)" : "var(--brand-text-light, #c2410c)" }}
                    >
                      {formatMenuPrice(item.price)}
                    </span>
                    <div onClick={(e) => e.stopPropagation()}>
                      {soldOut ? (
                        <div className="w-full min-h-[44px] rounded-2xl font-bold text-xs flex items-center justify-center bg-gray-200 text-gray-700">
                          Sold Out
                        </div>
                      ) : qty > 0 ? (
                        <QtyController itemId={item.id} qty={qty} updateQty={updateQty} isDark={isDark} fullWidth />
                      ) : (
                        <button
                          type="button"
                          onClick={() => addToCart(item)}
                          aria-label={`Add ${item.name} to cart`}
                          className="w-full min-h-[44px] rounded-2xl font-extrabold text-xs flex items-center justify-center gap-1.5 shadow-sm active:scale-95 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
                          style={{
                            backgroundColor: isDark ? "rgb(var(--brand-rgb))" : "#0f172a",
                            color: isDark ? "var(--brand-on-primary, #ffffff)" : "#ffffff",
                          }}
                        >
                          <Plus className="w-4 h-4" strokeWidth={2.75} /> ADD
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );
  }

  /* ══════════════════ 3. FULLSCREEN STORY ("The Instagram Immersive") ══════════════════ */
  if (layout === "fullscreen_story") {
    return (
      <section id={`cat-${cat.id}`} className="space-y-2" style={{ scrollMarginTop: "var(--dine-sticky-h, 176px)" }}>
        {categoryHeading}
        <div className="grid grid-cols-2 gap-3">
          {visibleItems.map((item) => {
            const qty = cartMap[item.id] || 0;
            const soldOut = item.isAvailable === false;
            return (
              <div
                key={item.id}
                onClick={(e) => {
                  const target = e.target as HTMLElement;
                  if (target.closest(".qty-controller") || target.closest(".add-btn")) return;
                  setSelectedItem(item);
                }}
                className={`flex flex-col rounded-3xl overflow-hidden h-80 relative cursor-pointer shadow-md border ${
                  soldOut ? "opacity-80" : ""
                } ${isDark ? "border-white/15" : "border-gray-200"}`}
              >
                <div className="absolute top-2.5 left-2.5 right-2.5 z-20 flex items-start justify-between gap-1.5 flex-wrap">
                  <CornerDietaryMarker isVegetarian={item.isVegetarian} />
                  {item.isRecommended && (
                    <span className="text-xs font-extrabold px-2.5 py-1 rounded-full bg-amber-600 text-white shadow-sm">
                      ✦ Top
                    </span>
                  )}
                </div>
                <div className="absolute inset-0 z-0 bg-black">
                  {item.imageUrl ? (
                    <ShimmerImage
                      src={item.imageUrl}
                      alt={item.name}
                      className={`w-full h-full object-cover opacity-90 ${soldOut ? "grayscale" : ""}`}
                      containerClassName="w-full h-full"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-5xl bg-slate-900">🍽️</div>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black via-black/65 to-black/15" />
                </div>
                <div className="absolute bottom-0 left-0 right-0 p-3 z-10 flex flex-col gap-2">
                  <div>
                    <h3 className="font-extrabold text-[15px] leading-snug text-white line-clamp-2">{highlightText(item.name, searchQuery)}</h3>
                    <span className="font-black text-[15px] text-amber-300 mt-0.5 block">
                      {formatMenuPrice(item.price)}
                    </span>
                  </div>
                  <div className="flex items-center justify-end" onClick={(e) => e.stopPropagation()}>
                    {soldOut ? (
                      <span className="w-full min-h-[44px] rounded-2xl font-bold text-xs flex items-center justify-center bg-gray-800/90 text-gray-200 border border-white/20">
                        Sold Out
                      </span>
                    ) : qty > 0 ? (
                      <QtyController itemId={item.id} qty={qty} updateQty={updateQty} isDark={true} fullWidth />
                    ) : (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); addToCart(item); }}
                        aria-label={`Add ${item.name} to cart`}
                        className="add-btn w-full min-h-[44px] px-4 rounded-2xl font-black text-xs flex items-center justify-center gap-1.5 shadow-md active:scale-95 transition-colors bg-white text-gray-950 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                      >
                        <Plus className="w-4 h-4" strokeWidth={3} /> ADD
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );
  }

  /* ══════════════════ 4. DARK SLIDER ("The Noir Luxe") ══════════════════ */
  if (layout === "dark_slider") {
    return (
      <section id={`cat-${cat.id}`} className="space-y-2" style={{ scrollMarginTop: "var(--dine-sticky-h, 176px)" }}>
        <div className="flex items-center gap-3 mb-3">
          <h2 className="font-black text-sm tracking-widest uppercase text-slate-200">{cat.name}</h2>
          <div className="flex-1 h-px bg-gradient-to-r from-brand-500/60 to-transparent" />
          <span className="text-xs font-bold uppercase tracking-wider text-slate-400">{visibleItems.length} {visibleItems.length === 1 ? "item" : "items"}</span>
        </div>
        <div className="space-y-3">
          {visibleItems.map((item) => {
            const qty = cartMap[item.id] || 0;
            const soldOut = item.isAvailable === false;
            return (
              <div
                key={item.id}
                onClick={() => setSelectedItem(item)}
                className={`relative cursor-pointer rounded-3xl p-4 flex gap-4 transition-colors border border-white/10 ${
                  soldOut ? "opacity-75" : ""
                }`}
                style={{
                  background: "#050505",
                  boxShadow: "0 10px 28px -6px rgba(0,0,0,0.85)",
                }}
              >
                {item.imageUrl ? (
                  <div className="relative overflow-hidden rounded-2xl flex-shrink-0 w-[92px] h-[92px] z-10 border border-white/10">
                    <ShimmerImage
                      src={item.imageUrl}
                      alt={item.name}
                      className={`w-full h-full object-cover ${soldOut ? "grayscale" : ""}`}
                      containerClassName="w-full h-full"
                    />
                    {item.isRecommended && (
                      <div className="absolute top-1.5 right-1.5 w-6 h-6 bg-black rounded-full flex items-center justify-center border border-amber-400/70" title="Recommended">
                        <Star className="w-3.5 h-3.5 text-amber-300 fill-amber-300" />
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="w-[92px] h-[92px] rounded-2xl bg-[#0a0a0a] border border-white/10 flex items-center justify-center text-3xl flex-shrink-0 z-10 relative">
                    🍽️
                    {item.isRecommended && (
                      <div className="absolute top-1.5 right-1.5 w-6 h-6 bg-black rounded-full flex items-center justify-center border border-amber-400/70" title="Recommended">
                        <Star className="w-3.5 h-3.5 text-amber-300 fill-amber-300" />
                      </div>
                    )}
                  </div>
                )}

                <div className="flex-1 min-w-0 flex flex-col justify-between z-10">
                  <div>
                    <h3 className="font-extrabold text-white text-base leading-snug tracking-tight line-clamp-2">{highlightText(item.name, searchQuery)}</h3>
                    {item.description && (
                      <p className="text-xs text-slate-300 font-medium line-clamp-2 mt-1 leading-relaxed">{highlightText(item.description, searchQuery)}</p>
                    )}
                    <div className="mt-2">
                      <DietaryBadges item={item} isDark={true} />
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 mt-3 pt-2.5 border-t border-white/10">
                    <span
                      className="font-black text-base tracking-tight"
                      style={{ color: "var(--brand-text-dark, #fdba74)" }}
                    >
                      {formatMenuPrice(item.price)}
                    </span>
                    <div onClick={(e) => e.stopPropagation()}>
                      {soldOut ? (
                        <span className="inline-flex items-center justify-center min-h-[44px] px-3 rounded-full text-xs font-bold bg-slate-800 text-slate-300 border border-white/15">
                          Sold Out
                        </span>
                      ) : qty > 0 ? (
                        <QtyController itemId={item.id} qty={qty} updateQty={updateQty} isDark={true} />
                      ) : (
                        <button
                          type="button"
                          onClick={() => addToCart(item)}
                          aria-label={`Add ${item.name} to cart`}
                          className="min-h-[44px] min-w-[92px] px-4 rounded-full font-bold text-xs uppercase tracking-wider flex items-center justify-center gap-1.5 active:scale-95 transition-colors border border-white/25 text-white bg-white/10 hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400"
                        >
                          <Plus className="w-3.5 h-3.5" strokeWidth={3} /> ADD
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );
  }

  /* ══════════════════ 5. DEFAULT ("The Floating Glass") ══════════════════ */
  return (
    <section id={`cat-${cat.id}`} className="space-y-2" style={{ scrollMarginTop: "var(--dine-sticky-h, 176px)" }}>
      {categoryHeading}
      <div className="space-y-4">
        {visibleItems.map((item) => {
          const qty = cartMap[item.id] || 0;
          const soldOut = item.isAvailable === false;
          return (
            <div
              key={item.id}
              onClick={() => setSelectedItem(item)}
              className={`rounded-3xl border p-4 flex gap-4 transition-colors cursor-pointer relative mt-4 ${
                soldOut ? "opacity-75" : ""
              } ${
                isDark
                  ? "bg-slate-900 border-white/15 shadow-md"
                  : "bg-white border-gray-200 shadow-sm"
              }`}
            >
              <div className="relative flex-shrink-0 -mt-3">
                {item.imageUrl ? (
                  <ShimmerImage
                    src={item.imageUrl}
                    alt={item.name}
                    className={`w-[96px] h-[96px] rounded-2xl object-cover shadow-md border-2 border-white dark:border-slate-800 ${soldOut ? "grayscale" : ""}`}
                    containerClassName="w-[96px] h-[96px] rounded-2xl"
                  />
                ) : (
                  <div className={`w-[96px] h-[96px] rounded-2xl flex items-center justify-center text-4xl flex-shrink-0 shadow-md border-2 border-white dark:border-slate-800 ${
                    isDark ? "bg-slate-800" : "bg-orange-50"
                  }`}>🍽️</div>
                )}
                {item.isRecommended && (
                  <div className="absolute -bottom-1.5 -right-1.5 w-7 h-7 bg-amber-600 rounded-full flex items-center justify-center shadow-md border-2 border-white dark:border-slate-900 z-10" title="Recommended">
                    <Star className="w-3.5 h-3.5 text-white fill-white" />
                  </div>
                )}
              </div>
              <div className="flex-1 min-w-0 flex flex-col justify-between">
                <div>
                  <h3 className={`font-extrabold text-base leading-snug tracking-tight line-clamp-2 ${
                    isDark ? "text-white" : "text-gray-950"
                  }`}>{highlightText(item.name, searchQuery)}</h3>
                  {item.description && (
                    <p className={`text-xs font-medium line-clamp-2 mt-1 leading-relaxed ${isDark ? "text-slate-300" : "text-gray-600"}`}>
                      {highlightText(item.description, searchQuery)}
                    </p>
                  )}
                  <div className="mt-2">
                    <DietaryBadges item={item} isDark={isDark} />
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 mt-3 pt-2">
                  <span
                    className="font-black text-base tracking-tight"
                    style={{ color: isDark ? "var(--brand-text-dark, #fdba74)" : "var(--brand-text-light, #c2410c)" }}
                  >
                    {formatMenuPrice(item.price)}
                  </span>
                  <div onClick={(e) => e.stopPropagation()}>
                    {soldOut ? (
                      <span className="inline-flex items-center justify-center min-h-[44px] px-3 rounded-full text-xs font-bold bg-gray-200 text-gray-700">
                        Sold Out
                      </span>
                    ) : qty > 0 ? (
                      <QtyController itemId={item.id} qty={qty} updateQty={updateQty} isDark={isDark} />
                    ) : (
                      <button
                        type="button"
                        onClick={() => addToCart(item)}
                        aria-label={`Add ${item.name} to cart`}
                        className="min-h-[44px] min-w-[92px] px-5 rounded-full font-black text-xs flex items-center justify-center gap-1.5 shadow-sm active:scale-95 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
                        style={{
                          backgroundColor: isDark ? "rgb(var(--brand-rgb))" : "#0f172a",
                          color: isDark ? "var(--brand-on-primary, #ffffff)" : "#ffffff",
                        }}
                      >
                        <Plus className="w-4 h-4" strokeWidth={3} /> ADD
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}, (prev, next) => {
  if (prev.cat !== next.cat) return false;
  if (prev.layout !== next.layout) return false;
  if (prev.isDark !== next.isDark) return false;
  if (prev.searchQuery !== next.searchQuery) return false;

  const prevBounceInCat = prev.bounceId ? prev.cat.items.some(i => i.id === prev.bounceId) : false;
  const nextBounceInCat = next.bounceId ? next.cat.items.some(i => i.id === next.bounceId) : false;
  if (prevBounceInCat !== nextBounceInCat) return false;

  for (const item of next.cat.items) {
    if (prev.cartMap[item.id] !== next.cartMap[item.id]) return false;
    if (item.parentItemId && prev.cartMap[item.parentItemId] !== next.cartMap[item.parentItemId]) return false;
  }
  return true;
});

export default function DineClient({
  params,
  searchParams,
  initialHotel
}: {
  params: Promise<{ hotelId: string; tableNumber: string }>;
  searchParams: Promise<{ [key: string]: string | undefined }>;
  initialHotel: any;
}) {
  const { hotelId, tableNumber } = use(params);
  const [state, setState] = useState<PageState>({ type: "loading" });
  const [cart, setCartRaw] = useState<CartItem[]>([]);
  const [cartLoaded, setCartLoaded] = useState(false);
  const [showCart, setShowCart] = useState(false);
  const [ordering, setOrdering] = useState(false);
  const [bounceId, setBounceId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; type: "success" | "error" | "info" } | null>(null);

  const showToast = useCallback((msg: string, type: "success" | "error" | "info" = "info", duration = 3500) => {
    setToast({ message: msg, type });
    setTimeout(() => setToast(null), duration);
  }, []);

  const renderToast = useCallback(() => {
    if (!toast) return null;
    
    let bgClass = "bg-brand-600"; 
    let Icon = AlertCircle;
    
    if (toast.type === "success") {
      bgClass = "bg-emerald-600";
      Icon = CheckCircle;
    } else if (toast.type === "error") {
      bgClass = "bg-rose-600";
      Icon = AlertCircle;
    }

    return (
      <div className={`fixed top-4 left-4 right-4 z-[100] ${bgClass} text-white px-4 py-3.5 rounded-2xl shadow-xl flex items-center gap-2.5 max-w-md mx-auto border border-white/10 backdrop-blur-md animate-fade-in`}>
        <Icon className="w-5 h-5 flex-shrink-0 filter drop-shadow-[0_1px_2px_rgba(0,0,0,0.1)]" />
        <span className="text-xs font-bold tracking-wide leading-tight">{toast.message}</span>
      </div>
    );
  }, [toast]);
  const [customizations, setCustomizations] = useState<any>(null);
  const [selectedItem, setSelectedItem] = useState<any>(null);
  const [upsellsMap, setUpsellsMap] = useState<Record<string, string>>({});
  const [trendingItemIds, setTrendingItemIds] = useState<string[]>([]);

  const layout = customizations?.layout || "default";
  const isDark = layout === "dark_slider";

  const stickyHeaderRef = useRef<HTMLDivElement | null>(null);
  const [stickyHeight, setStickyHeight] = useState(176);

  // Native UPI States
  const [nativePaymentData, setNativePaymentData] = useState<{ qr_data: string, sessionId: string, gateway: string } | null>(null);
  const [qrImageUrl, setQrImageUrl] = useState<string>("");


  useEffect(() => {
    if (!nativePaymentData) return;
    
    // Poll for payment success
    const interval = setInterval(async () => {
      try {
        const res = await fetch(`/api/dine/${hotelId}/${tableNumber}/verify-payment`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: nativePaymentData.sessionId, gateway: nativePaymentData.gateway })
        });
        const data = await res.json();
        if (res.ok && data.success) {
          setNativePaymentData(null);
          setState({ type: "closed" });
        }
      } catch (err) {
        // ignore errors during polling
      }
    }, 3000);
    
    return () => clearInterval(interval);
  }, [nativePaymentData, hotelId, tableNumber]);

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

  // Gated features state
  const [appliedCoupon, setAppliedCoupon] = useState<{ code: string; percent: number } | null>(null);
  const [couponError, setCouponError] = useState<string | null>(null);
  const [couponCodeInput, setCouponCodeInput] = useState("");
  const [submittingFeedback, setSubmittingFeedback] = useState(false);
  const [feedbackSubmitted, setFeedbackSubmitted] = useState(false);
  const [feedbackRating, setFeedbackRating] = useState(0);
  const [feedbackComment, setFeedbackComment] = useState("");
  const [waiterCallCooldown, setWaiterCallCooldown] = useState(false);
  const [cashRequested, setCashRequested] = useState(false);
  const [isValidatingCoupon, setIsValidatingCoupon] = useState(false);
  const placingOrderRef = useRef(false);
  const pendingOrderKeyRef = useRef<PendingIdempotencyEntry | null>(null);
  const paymentInFlightRef = useRef(false);

  const [countdown, setCountdown] = useState(5);
  const [startCountdown, setStartCountdown] = useState(false);

  const [searchQuery, setSearchQuery] = useState("");
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [activeCategory, setActiveCategory] = useState<string | null>(null);

  const [showWelcome, setShowWelcome] = useState(false);
  const [sessionChecked, setSessionChecked] = useState(false);
  const [isProcessingPayment, setIsProcessingPayment] = useState(false);
  const [isVerifyingPayment, setIsVerifyingPayment] = useState(false);
  const [confirmCountdown, setConfirmCountdown] = useState(3);
  const [cartBounce, setCartBounce] = useState(false);
  const [promotionsActive, setPromotionsActive] = useState(false);
  const prevCartCountRef = useRef(0);

  const [showIdentityModal, setShowIdentityModal] = useState(false);
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [whatsappOptIn, setWhatsappOptIn] = useState(false);

  useEffect(() => {
    const el = stickyHeaderRef.current;
    if (!el) return;
    const update = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      if (h > 0) setStickyHeight(h);
    };
    update();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
  }, [state.type, customizations?.announcementText, searchQuery]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (nativePaymentData) setNativePaymentData(null);
      else if (showIdentityModal) setShowIdentityModal(false);
      else if (showCart) setShowCart(false);
      else if (selectedItem) setSelectedItem(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [nativePaymentData, showIdentityModal, showCart, selectedItem]);
  
  const [loyaltyDiscount, setLoyaltyDiscount] = useState<{ type: string; percent: number; name: string | null } | null>(null);
  const [checkingLoyalty, setCheckingLoyalty] = useState(false);

  // Check loyalty discount when phone number normalizes validly
  useEffect(() => {
    const normalized = normalizePhoneE164(customerPhone);
    if (normalized && hotelId) {
      setCheckingLoyalty(true);
      fetch(`/api/dine/${hotelId}/customer?phone=${encodeURIComponent(normalized)}`)
        .then(res => res.json())
        .then(data => {
          if (data.discountPercent > 0) {
            setLoyaltyDiscount({
              type: data.discountType,
              percent: data.discountPercent,
              name: data.customer?.name || null
            });
            // Use functional state update to avoid depending on customerName
            setCustomerName(prev => {
              if (data.customer?.name && !prev) {
                return data.customer.name;
              }
              return prev;
            });
            showToast(`Welcome back${data.customer?.name ? " " + data.customer.name : ""}! ${data.discountPercent}% loyalty discount applied.`, "success");
          } else {
            setLoyaltyDiscount(null);
          }
        })
        .catch(console.error)
        .finally(() => setCheckingLoyalty(false));
    } else {
      setLoyaltyDiscount(null);
    }
  }, [customerPhone, hotelId, showToast]); // Removed customerName to prevent keystroke spam

  useEffect(() => {
    fetch(`/api/hotel/menu/upsells?hotelId=${hotelId}`)
      .then(res => res.json())
      .then(data => {
        if (data.upsellsMap) setUpsellsMap(data.upsellsMap);
        if (data.trendingItems) setTrendingItemIds(data.trendingItems);
      })
      .catch(console.error);
  }, [hotelId]);

  useEffect(() => {
    const key = `qr_welcome_shown_${initialHotel?.id}`;
    const alreadySeen = sessionStorage.getItem(key);
    const plan = (initialHotel?.plan || "").toLowerCase();
    
    if (!alreadySeen && initialHotel?.welcome_animation_enabled && ["pro", "elite"].includes(plan)) {
      sessionStorage.setItem(key, "1");
      setShowWelcome(true);
    }
    setSessionChecked(true);
  }, [initialHotel]);

  const [welcomePreset, setWelcomePreset] = useState<"elegant" | "vibrant" | "minimal">(() => {
    return initialHotel?.welcome_animation_preset || "elegant";
  });

  const closeWindow = useCallback(() => {
    try {
      window.close();
    } catch (e) {
      console.error("Failed to close window:", e);
    }
  }, []);


  const load = useCallback(async (sessionOnly = false) => {
    let sign = "";
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      sign = params.get("sign") || "";
    }
    const query = new URLSearchParams();
    if (sessionOnly) query.set("sessionOnly", "true");
    if (sign) query.set("sign", sign);
    const res = await fetch(`/api/dine/${hotelId}/${tableNumber}?${query.toString()}`);
    const data = await res.json();

    if (data.error === "paused") {
      setState({ type: "paused" });
      return;
    }
    if (data.session) {
      try {
        sessionStorage.removeItem(`session_terminated_${hotelId}_${tableNumber}`);
      } catch {}
      if (data.session.couponCode) {
        setAppliedCoupon({
          code: data.session.couponCode,
          percent: data.session.discountPercent || 0,
        });
      } else {
        setAppliedCoupon(null);
      }
    } else {
      setAppliedCoupon(null);
    }
    if (data.error === "checkout") {
      if (data.session?.id) {
        sessionStorage.setItem(`last_session_id_${hotelId}_${tableNumber}`, data.session.id);
        if (data.session.orderNumber) sessionStorage.setItem(`last_order_number_${hotelId}_${tableNumber}`, data.session.orderNumber.toString());
        sessionStorage.removeItem(`session_closed_at_${hotelId}_${tableNumber}`);
      }
      if (data.hotel) {
        setCustomizations(data.hotel.customizations || null);
        sessionStorage.setItem(`hotel_name_${hotelId}`, data.hotel.name);
        sessionStorage.setItem(`hotel_logo_${hotelId}`, data.hotel.logo || "");
        sessionStorage.setItem(`hotel_plan_${hotelId}`, data.hotel.plan);
        sessionStorage.setItem(`hotel_tax_rate_${hotelId}`, String(data.hotel.taxRate));
        sessionStorage.setItem(`hotel_phone_mandatory_${hotelId}`, String(Boolean(data.hotel.phoneRequired)));
        if (data.hotel.phoneReasonText) {
          sessionStorage.setItem(`hotel_phone_reason_${hotelId}`, data.hotel.phoneReasonText);
        } else {
          sessionStorage.removeItem(`hotel_phone_reason_${hotelId}`);
        }
      }
      setState((prev) => {
        return {
          type: "checkout",
          hotelName: data.hotel.name,
          hotelLogo: data.hotel.logo,
          hotelPlan: data.hotel.plan,
          taxRate: data.hotel.taxRate !== undefined && data.hotel.taxRate !== null ? data.hotel.taxRate : 5,
          sessionId: data.session.id,
          orderNumber: data.session.orderNumber,
          items: data.session.items || [],
          subtotal: data.session.subtotal,
          discountAmount: data.session.discountAmount || 0,
          taxAmount: data.session.taxAmount,
          total: data.session.total,
        };
      });
      return;
    }
    if (!res.ok) {
      const errMsg = data.error === "invalid_qr"
        ? "Security Check Failed: Please scan the physical QR code printed on your table. Direct or manual link entry is restricted."
        : data.error || "Something went wrong";
      setState({ type: "error", message: errMsg });
      return;
    }

    if (data.session?.id) {
      sessionStorage.setItem(`last_session_id_${hotelId}_${tableNumber}`, data.session.id);
      if (data.session.orderNumber) sessionStorage.setItem(`last_order_number_${hotelId}_${tableNumber}`, data.session.orderNumber.toString());
      sessionStorage.removeItem(`session_closed_at_${hotelId}_${tableNumber}`);
      sessionStorage.setItem(`table_last_active_${hotelId}_${tableNumber}`, Date.now().toString());
    } else {
      const cooldownAt = localStorage.getItem(`table_cooldown_${hotelId}_${tableNumber}`);
      if (cooldownAt) {
        const diff = Date.now() - parseInt(cooldownAt);
        if (diff < 2 * 60 * 60 * 1000) {
          setState({ type: "closed" });
          return;
        } else {
          localStorage.removeItem(`table_cooldown_${hotelId}_${tableNumber}`);
        }
      }
      const lastSessionId = sessionStorage.getItem(`last_session_id_${hotelId}_${tableNumber}`);
      const closedAt = sessionStorage.getItem(`session_closed_at_${hotelId}_${tableNumber}`);
      
      if (lastSessionId) {
        let isRecentlyClosed = true;
        if (closedAt) {
          const diff = Date.now() - parseInt(closedAt);
          if (diff > 30 * 60 * 1000) { // 30 minutes
            isRecentlyClosed = false;
          }
        }
        
        if (isRecentlyClosed) {
          if (!closedAt) {
            sessionStorage.setItem(`session_closed_at_${hotelId}_${tableNumber}`, String(Date.now()));
          }
          setState({
            type: "thankyou",
            hotelName: data.hotel.name,
            hotelLogo: data.hotel.logo,
            hotelPlan: data.hotel.plan,
            sessionId: lastSessionId,
            orderNumber: sessionStorage.getItem(`last_order_number_${hotelId}_${tableNumber}`) ? parseInt(sessionStorage.getItem(`last_order_number_${hotelId}_${tableNumber}`) as string) : null,
          });
          return;
        } else {
          sessionStorage.removeItem(`last_session_id_${hotelId}_${tableNumber}`);
          sessionStorage.removeItem(`session_closed_at_${hotelId}_${tableNumber}`);
        }
      }
    }

    if (data.hotel) {
      setCustomizations(data.hotel.customizations || null);
      setPromotionsActive(Boolean(data.hotel.whatsappPromotionsActive));
      sessionStorage.setItem(`hotel_name_${hotelId}`, data.hotel.name);
      sessionStorage.setItem(`hotel_logo_${hotelId}`, data.hotel.logo || "");
      sessionStorage.setItem(`hotel_plan_${hotelId}`, data.hotel.plan);
      sessionStorage.setItem(`hotel_tax_rate_${hotelId}`, String(data.hotel.taxRate));
      sessionStorage.setItem(`hotel_phone_mandatory_${hotelId}`, String(Boolean(data.hotel.phoneRequired)));
      if (data.hotel.phoneReasonText) {
        sessionStorage.setItem(`hotel_phone_reason_${hotelId}`, data.hotel.phoneReasonText);
      } else {
        sessionStorage.removeItem(`hotel_phone_reason_${hotelId}`);
      }
    }
    if (data.categories && !sessionOnly) {
      sessionStorage.setItem(`menu_${hotelId}`, JSON.stringify(data.categories));
    }

    // Security: Prevent fake orders from minimized tabs restoring hours later
    if (!data.session?.id) {
      const lastActiveStr = sessionStorage.getItem(`table_last_active_${hotelId}_${tableNumber}`);
      if (lastActiveStr) {
        const diff = Date.now() - parseInt(lastActiveStr);
        // Virtual Takeaway tables (>= 900000) are device-specific, so allow them to start new sessions immediately
        if (diff < 12 * 60 * 60 * 1000 && parseInt(tableNumber) < 900000) {
          // If they were active here recently, block them from starting a new session on this physical table
          setState({ type: "closed" });
          return;
        } else {
          // Expired or Virtual Table, allow fresh start
          sessionStorage.removeItem(`table_last_active_${hotelId}_${tableNumber}`);
        }
      }
    }

    setState((prev) => {
      const categories = sessionOnly && prev.type === "menu" ? prev.categories : (data.categories || []);
      const newSessionId = data.session ? data.session.id : null;
      const newRunningItems = data.session ? data.session.items : [];
      const newRunningSubtotal = data.session ? data.session.subtotal : 0;

      const newPhoneMandatory = Boolean(data.hotel.phoneRequired);
      const newPhoneReason = data.hotel.phoneReasonText ?? null;
      const newSessionHasPhone = Boolean(data.session?.hasCustomerPhone);
      const newWhatsappPromotionsActive = Boolean(data.hotel.whatsappPromotionsActive);

      if (prev.type === "menu") {
        // Prevent layout stutters by bailing out if nothing actually changed
        const isSameItems = JSON.stringify(prev.runningItems) === JSON.stringify(newRunningItems);
        const isSameCategories = prev.categories === categories || (sessionOnly && prev.categories.length > 0);
        
        if (
          isSameItems &&
          prev.runningSubtotal === newRunningSubtotal &&
          prev.sessionId === newSessionId &&
          prev.isPhoneMandatory === newPhoneMandatory &&
          prev.phoneReasonText === newPhoneReason &&
          prev.sessionHasCustomerPhone === newSessionHasPhone &&
          prev.whatsappPromotionsActive === newWhatsappPromotionsActive &&
          isSameCategories
        ) {
          return prev;
        }
      }

      return {
        type: "menu",
        hotelName: data.hotel.name,
        hotelLogo: data.hotel.logo,
        hotelPlan: data.hotel.plan,
        taxRate: data.hotel.taxRate !== undefined && data.hotel.taxRate !== null ? data.hotel.taxRate : 5,
        isPhoneMandatory: newPhoneMandatory,
        phoneReasonText: newPhoneReason,
        sessionHasCustomerPhone: newSessionHasPhone,
        whatsappPromotionsActive: Boolean(data.hotel.whatsappPromotionsActive),
        sessionId: newSessionId,
        categories,
        runningItems: newRunningItems,
        runningSubtotal: newRunningSubtotal,
      };
    });
  }, [hotelId, tableNumber]);

  useEffect(() => {
    if (state.type === "thankyou") {
      const isBasic = state.hotelPlan.toLowerCase() === "basic";
      if (isBasic || feedbackSubmitted) {
        setStartCountdown(true);
      }
    }
  }, [state, feedbackSubmitted]);

  // Listen for visibility change (e.g. user minimizing and reopening browser)
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        if (state.type !== "closed" && state.type !== "thankyou" && state.type !== "paused" && state.type !== "loading" && state.type !== "error") {
          load(true);
        }
      }
    };
    
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [state.type, load]);

  useEffect(() => {
    if (!startCountdown) return;
    
    const interval = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(interval);
          try {
            localStorage.setItem(`table_cooldown_${hotelId}_${tableNumber}`, Date.now().toString());
            sessionStorage.removeItem(`cart_${hotelId}_${tableNumber}`);
            sessionStorage.removeItem(`last_session_id_${hotelId}_${tableNumber}`);
            sessionStorage.removeItem(`session_closed_at_${hotelId}_${tableNumber}`);
          } catch (e) {
            console.error("Failed to clear session storage:", e);
          }
          setState({ type: "closed" });
          closeWindow();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [startCountdown, closeWindow, hotelId, tableNumber]);

  useEffect(() => {
    if (state.type === "closed") {
      window.history.pushState(null, "", window.location.href);
      const preventBack = () => {
        window.history.pushState(null, "", window.location.href);
      };
      window.addEventListener("popstate", preventBack);
      return () => {
        window.removeEventListener("popstate", preventBack);
      };
    }
  }, [state.type]);

  // Clear selected item when layout changes to prevent modal showing on wrong layout
  useEffect(() => {
    setSelectedItem(null);
  }, [customizations?.layout]);

  const categories = useMemo(() => {
    if (state.type !== "menu") return [];
    
    const baseCats = [...state.categories];
    
    if (trendingItemIds.length > 0) {
      const allItems = baseCats.flatMap(c => c.items);
      const trendingItems = trendingItemIds
        .map(id => allItems.find(item => item.id === id))
        .filter(Boolean) as MenuItem[];
        
      if (trendingItems.length > 0) {
        baseCats.unshift({
          id: "trending-now-virtual",
          name: "🔥 Trending Now",
          items: trendingItems
        });
      }
    }
    
    return baseCats;
  }, [state, trendingItemIds]);

  // Keep activeCategory ref to avoid recreating the scroll listener
  const activeCategoryRef = useRef<string | null>(null);
  useEffect(() => {
    activeCategoryRef.current = activeCategory;
  }, [activeCategory]);

  const categoryPositions = useRef<Record<string, { top: number; bottom: number }>>({});
  const isManualScrollingRef = useRef(false);
  const scrollTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  const measureCategoryPositions = useCallback(() => {
    const positions: Record<string, { top: number; bottom: number }> = {};
    for (const cat of categories) {
      const el = document.getElementById(`cat-${cat.id}`);
      if (el) {
        const top = el.offsetTop;
        const height = el.offsetHeight;
        positions[cat.id] = { top, bottom: top + height };
      }
    }
    categoryPositions.current = positions;
  }, [categories]);

  useEffect(() => {
    if (state.type === "menu" && categories.length > 0) {
      setActiveCategory((prev) => (prev && categories.some((c) => c.id === prev) ? prev : categories[0].id));
    }
  }, [state.type, categories]);

  useEffect(() => {
    if (state.type === "menu") {
      const handle = setTimeout(() => {
        measureCategoryPositions();
      }, 100);
      window.addEventListener("resize", measureCategoryPositions);
      return () => {
        clearTimeout(handle);
        window.removeEventListener("resize", measureCategoryPositions);
      };
    }
  }, [state.type, categories, measureCategoryPositions, customizations?.layout]);

  useEffect(() => {
    if (state.type !== "menu" || searchQuery || categories.length === 0) return;

    let ticking = false;

    const handleScroll = () => {
      if (isManualScrollingRef.current) return;
      if (!ticking) {
        window.requestAnimationFrame(() => {
          const headerOffset = stickyHeight + 16;
          const scrollPosition = window.scrollY + headerOffset;

          let currentActive: string | null = null;
          for (const cat of categories) {
            const pos = categoryPositions.current[cat.id];
            if (pos && scrollPosition >= pos.top && scrollPosition < pos.bottom) {
              currentActive = cat.id;
              break;
            }
          }

          if (!currentActive && categories.length > 0) {
            if (window.scrollY < 50) {
              currentActive = categories[0].id;
            }
          }

          if (currentActive && currentActive !== activeCategoryRef.current) {
            setActiveCategory(currentActive);
            const btn = document.getElementById(`cat-btn-${currentActive}`);
            if (btn) {
              btn.scrollIntoView({ behavior: "auto", block: "nearest", inline: "center" });
            }
          }
          ticking = false;
        });
        ticking = true;
      }
    };

    window.addEventListener("scroll", handleScroll, { passive: true });
    handleScroll();
    return () => {
      window.removeEventListener("scroll", handleScroll);
      if (scrollTimeoutRef.current) clearTimeout(scrollTimeoutRef.current);
    };
  }, [state.type, searchQuery, categories, stickyHeight]);

  // Load cart and cached menu from sessionStorage on mount
  useEffect(() => {
    const saved = loadCart(hotelId, tableNumber);
    setCartRaw(saved);
    setCartLoaded(true);

    const cooldownAt = localStorage.getItem(`table_cooldown_${hotelId}_${tableNumber}`);
    if (cooldownAt) {
      const diff = Date.now() - parseInt(cooldownAt);
      if (diff < 2 * 60 * 60 * 1000) {
        setState({ type: "closed" });
        return;
      } else {
        localStorage.removeItem(`table_cooldown_${hotelId}_${tableNumber}`);
      }
    }

    // Check if the session was recently closed BEFORE loading cached menu
    const lastSessionId = sessionStorage.getItem(`last_session_id_${hotelId}_${tableNumber}`);
    const closedAt = sessionStorage.getItem(`session_closed_at_${hotelId}_${tableNumber}`);
    
    if (lastSessionId) {
      let isRecentlyClosed = true;
      if (closedAt) {
        const diff = Date.now() - parseInt(closedAt);
        if (diff > 30 * 60 * 1000) { // 30 minutes
          isRecentlyClosed = false;
        }
      }
      
      if (isRecentlyClosed) {
        setState({
          type: "thankyou",
          hotelName: sessionStorage.getItem(`hotel_name_${hotelId}`) || "",
          hotelLogo: sessionStorage.getItem(`hotel_logo_${hotelId}`) || null,
          hotelPlan: sessionStorage.getItem(`hotel_plan_${hotelId}`) || "basic",
          sessionId: lastSessionId,
        });
        return;
      }
    }

    try {
      const cached = sessionStorage.getItem(`menu_${hotelId}`);
      if (cached) {
        const categories = JSON.parse(cached);
        setState({
          type: "menu",
          hotelName: sessionStorage.getItem(`hotel_name_${hotelId}`) || "",
          hotelLogo: sessionStorage.getItem(`hotel_logo_${hotelId}`) || null,
          hotelPlan: sessionStorage.getItem(`hotel_plan_${hotelId}`) || "basic",
          taxRate: Number(sessionStorage.getItem(`hotel_tax_rate_${hotelId}`) || 5),
          isPhoneMandatory: sessionStorage.getItem(`hotel_phone_mandatory_${hotelId}`) === "true",
          phoneReasonText: sessionStorage.getItem(`hotel_phone_reason_${hotelId}`) || null,
          sessionHasCustomerPhone: false,
          sessionId: null,
          categories,
          runningItems: [],
          runningSubtotal: 0,
        });
      }
    } catch (e) {
      console.error("Failed to load cached menu:", e);
    }
  }, [hotelId, tableNumber, load]);

  const setCart = useCallback((updater: CartItem[] | ((prev: CartItem[]) => CartItem[])) => {
    setCartRaw((prev) => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      saveCart(hotelId, tableNumber, next);
      return next;
    });
  }, [hotelId, tableNumber]);


  useEffect(() => {
    if (state.type === "paused" || state.type === "thankyou" || state.type === "confirmed" || state.type === "closed") return;
    load();
    // Poll every 15s to detect checkout/bill state, optimizing for heavy traffic
    const interval = setInterval(() => load(true), 15000);
    return () => clearInterval(interval);
  }, [load, state.type]);

  async function callWaiter() {
    if (waiterCallCooldown) return;
    try {
      let sign = "";
      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        sign = params.get("sign") || "";
      }
      const res = await fetch(`/api/dine/${hotelId}/call-waiter`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ 
          tableNumber: parseInt(tableNumber), 
          signature: sign,
          sessionId: (state as any).sessionId || null
        }),
      });
      const data = await res.json();
      if (res.ok) {
        showToast("Waiter notified! Assistance is on the way.", "success");
        setWaiterCallCooldown(true);
        setTimeout(() => setWaiterCallCooldown(false), 30000); // 30s cooldown
      } else {
        showToast(data.error || "Failed to notify waiter.", "error");
      }
    } catch {
      showToast("Failed to connect to the server.", "error");
    }
  }

  async function requestCashCollection() {
    if (cashRequested) return;
    try {
      let sign = "";
      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        sign = params.get("sign") || "";
      }
      const res = await fetch(`/api/dine/${hotelId}/call-waiter`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ 
          tableNumber: parseInt(tableNumber), 
          signature: sign,
          reason: "cash_collection",
          sessionId: state.type === "checkout" ? state.sessionId : null,
          customerPhone: normalizePhoneE164(customerPhone) || undefined
        }),
      });
      const data = await res.json();
      if (res.ok) {
        showToast("Cash waiter called! Please wait.", "success");
        setCashRequested(true);
        setTimeout(() => setCashRequested(false), 60000);
      } else {
        showToast(data.error || "Failed to call cash waiter.", "error");
      }
    } catch {
      showToast("Failed to connect to the server.", "error");
    }
  }

  async function handleApplyCoupon() {
    if (!couponCodeInput) return;
    setIsValidatingCoupon(true);
    setCouponError(null);
    try {
      let sign = "";
      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        sign = params.get("sign") || "";
      }
      // Single call: apply-coupon validates AND applies atomically (no extra round-trip)
      const res = await fetch(`/api/dine/${hotelId}/${tableNumber}/apply-coupon?sign=${sign}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: couponCodeInput.trim() }),
      });
      const data = await res.json();
      if (res.ok) {
        // Optimistic: update coupon state immediately from response
        const discountPct = data.discountPercent ?? 0;
        setAppliedCoupon({ code: couponCodeInput.trim().toUpperCase(), percent: discountPct });
        // Update running totals in state from response
        setState((prev) => {
          if (prev.type === "menu") {
            return { ...prev, runningSubtotal: data.subtotal ?? prev.runningSubtotal };
          }
          if (prev.type === "checkout") {
            return {
              ...prev,
              subtotal: data.subtotal ?? prev.subtotal,
              discountAmount: data.discountAmount ?? prev.discountAmount,
              taxAmount: data.taxAmount ?? prev.taxAmount,
              total: data.total ?? prev.total,
            };
          }
          return prev;
        });
        showToast(`Coupon applied: ${discountPct}% off!`, "success");
      } else {
        setCouponError(data.error || "Invalid coupon code.");
      }
    } catch {
      setCouponError("Failed to validate coupon.");
    } finally {
      setIsValidatingCoupon(false);
    }
  }

  async function handleRemoveCoupon() {
    // Optimistic: remove coupon state immediately
    setAppliedCoupon(null);
    setCouponCodeInput("");

    let sign = "";
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      sign = params.get("sign") || "";
    }
    // Fire-and-forget server update
    fetch(`/api/dine/${hotelId}/${tableNumber}/apply-coupon?sign=${sign}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "" }),
    }).catch((e) => console.error("Failed to remove coupon:", e));
  }

  async function handleSubmitFeedback() {
    if (feedbackRating < 1 || feedbackRating > 5) {
      showToast("Please select a rating.", "info");
      return;
    }
    setSubmittingFeedback(true);
    try {
      const sessionId = state.type === "checkout" || state.type === "thankyou" ? state.sessionId : "";
      const res = await fetch(`/api/dine/${hotelId}/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId,
          rating: feedbackRating,
          comment: feedbackComment,
        }),
      });
      const data = await res.json();
      if (res.ok) {
        setFeedbackSubmitted(true);
        showToast("Thank you for your feedback!", "success");
      } else {
        showToast(data.error || "Failed to submit review.", "error");
      }
    } catch {
      showToast("Server error. Please try again.", "error");
    } finally {
      setSubmittingFeedback(false);
    }
  }

  const addToCart = useCallback((item: MenuItem) => {
    // Premium Haptic Feedback
    if (typeof navigator !== "undefined" && navigator.vibrate) {
      navigator.vibrate(50); // Light tap
    }
    
    setBounceId(item.id);
    setTimeout(() => setBounceId(null), 400);
    setCart((prev) => {
      const existing = prev.find((c) => c.menuItemId === item.id);
      if (existing) {
        return prev.map((c) =>
          c.menuItemId === item.id ? { ...c, quantity: c.quantity + 1 } : c
        );
      }
      return [
        ...prev,
        {
          menuItemId: item.id,
          name: item.name,
          price: item.price,
          quantity: 1,
        },
      ];
    });
  }, [setCart]);

  const updateQty = useCallback((menuItemId: string, delta: number) => {
    // Premium Haptic Feedback
    if (typeof navigator !== "undefined" && navigator.vibrate) {
      navigator.vibrate(delta > 0 ? 50 : 30); // Lighter tap for minus
    }
    
    setCart((prev) =>
      prev
          .map((c) =>
            c.menuItemId === menuItemId
              ? { ...c, quantity: c.quantity + delta }
              : c
          )
          .filter((c) => c.quantity > 0)
    );
  }, [setCart]);

  const cartTotal = useMemo(() => cart.reduce((s, c) => s + c.price * c.quantity, 0), [cart]);
  const cartCount = useMemo(() => cart.reduce((s, c) => s + c.quantity, 0), [cart]);

  // Cart pill bounce animation on item add
  useEffect(() => {
    if (cartCount > prevCartCountRef.current) {
      setCartBounce(true);
      const t = setTimeout(() => setCartBounce(false), 450);
      return () => clearTimeout(t);
    }
    prevCartCountRef.current = cartCount;
  }, [cartCount]);

  // Auto-return from "Order Confirmed" screen after 3s
  useEffect(() => {
    if (state.type !== "confirmed") {
      setConfirmCountdown(3);
      return;
    }
    setConfirmCountdown(3);
    const iv = setInterval(() => {
      setConfirmCountdown(prev => {
        if (prev <= 1) {
          clearInterval(iv);
          setState({ type: "loading" });
          load();
          return 3;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(iv);
  }, [state.type, load]);

  // Pre-calculate cart quantities mapping for O(1) rendering lookup
  const cartMap = useMemo(() => {
    const map: Record<string, number> = {};
    for (const c of cart) {
      map[c.menuItemId] = c.quantity;
    }
    return map;
  }, [cart]);

  const runningItemsMap = useMemo(() => {
    const map: Record<string, boolean> = {};
    if (state.type === "menu" && state.runningItems) {
      for (const i of state.runningItems) {
        map[i.menuItemId] = true;
      }
    }
    return map;
  }, [state]);

  async function placeOrder() {
    if (placingOrderRef.current || ordering || cart.length === 0) return;

    const normalizedPhone = normalizePhoneE164(customerPhone);
    if (
      state.type === "menu" &&
      state.isPhoneMandatory &&
      !state.sessionHasCustomerPhone &&
      (!customerName.trim() || !normalizedPhone)
    ) {
      setShowIdentityModal(true);
      setShowCart(false);
      return;
    }

    placingOrderRef.current = true;
    setOrdering(true);

    // Optimistic UI: show confirmed immediately, clear cart
    const cartSnapshot = [...cart];
    const prevState = state;
    const activeSessionId = state.type === "menu" ? state.sessionId : undefined;
    const orderFingerprint = JSON.stringify({
      hotelId,
      tableNumber,
      sessionId: activeSessionId || null,
      customerName: customerName.trim(),
      customerPhone: normalizedPhone || "",
      whatsappOptIn: Boolean(whatsappOptIn),
      items: [...cartSnapshot]
        .map((c) => ({ menuItemId: c.menuItemId, quantity: c.quantity }))
        .sort((a, b) => a.menuItemId.localeCompare(b.menuItemId)),
    });
    const idempotencyKey = getOrCreatePendingIdempotencyKey(pendingOrderKeyRef, orderFingerprint);

    setCart([]);
    setShowCart(false);
    setShowIdentityModal(false);
    setState({ type: "confirmed" });

    try {
      let sign = "";
      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        sign = params.get("sign") || "";
      }
      const res = await fetch(`/api/dine/${hotelId}/${tableNumber}/order?sign=${sign}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idempotencyKey,
          items: cartSnapshot.map((c) => ({
            menuItemId: c.menuItemId,
            quantity: c.quantity,
          })),
          sessionId: activeSessionId,
          customerName: customerName || undefined,
          customerPhone: normalizedPhone || undefined,
          whatsappOptIn: whatsappOptIn || undefined,
        }),
      });

      const data = await res.json();

      if (res.status === 403 && data.error === "session_closed") {
        clearPendingIdempotencyKey(pendingOrderKeyRef);
        setState({ type: "closed" });
        return;
      }

      if (res.status === 423) {
        clearPendingIdempotencyKey(pendingOrderKeyRef);
        // Checkout locked — restore state
        setState({
          type: "checkout",
          hotelName: data.hotel?.name || (prevState.type === "menu" ? prevState.hotelName : ""),
          hotelLogo: data.hotel?.logo || (prevState.type === "menu" ? prevState.hotelLogo : null),
          hotelPlan: data.hotel?.plan || (prevState.type === "menu" ? prevState.hotelPlan : "basic"),
          taxRate: data.hotel?.taxRate ?? (prevState.type === "menu" ? prevState.taxRate : 5),
          sessionId: data.session?.id || "",
          items: data.session?.items || [],
          subtotal: data.session?.subtotal || 0,
          discountAmount: data.session?.discountAmount || 0,
          taxAmount: data.session?.taxAmount || 0,
          total: data.session?.total || 0,
        });
        return;
      }

      if (!res.ok) {
        // Keep pending idempotency key on transient/network errors so retries stay idempotent;
        // rotate if server explicitly rejected key mismatch.
        if (data?.error === "idempotency_payload_mismatch") {
          clearPendingIdempotencyKey(pendingOrderKeyRef);
        }
        // Restore cart on failure
        setCart(cartSnapshot);
        setShowCart(true);
        setState(prevState);
        if (data.error === "phone_required" || data.error === "invalid_phone") {
          setShowIdentityModal(true);
        }
        showToast(data.message || data.error || "Failed to place order. Please try again.", "error");
        return;
      }
      clearPendingIdempotencyKey(pendingOrderKeyRef);
      // On success — state already shows "confirmed" from optimistic update
    } catch {
      // Restore cart on network error (keep pendingOrderKeyRef for safe retry)
      setCart(cartSnapshot);
      setShowCart(true);
      setState(prevState);
      showToast("Network error. Please check your connection and try again.", "error");
    } finally {
      placingOrderRef.current = false;
      setOrdering(false);
    }
  }

  function renderContent() {
    if (state.type === "loading") {
      return (
      <div className={`min-h-screen flex flex-col items-center justify-center ${
        isDark ? "bg-slate-950 text-white" : "bg-gradient-to-br from-gray-50 via-white to-gray-50/50"
      }`}>
        <div className="flex flex-col items-center space-y-4">
          <div className="relative flex items-center justify-center">
            <div className="w-12 h-12 border-4 border-brand-200 border-t-brand-600 rounded-full animate-spin shadow-sm" />
            <span className="absolute text-xl">🍽️</span>
          </div>
          <div className="text-center space-y-1">
            <h3 className={`font-extrabold tracking-tight text-base ${isDark ? "text-white" : "text-gray-950"}`}>Preparing Menu</h3>
            <p className={`text-xs font-semibold ${isDark ? "text-slate-300" : "text-gray-600"}`}>Connecting to kitchen...</p>
          </div>
        </div>
      </div>
    );
  }

  if (state.type === "paused") {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-gray-50 via-white to-gray-100/50 px-4">
        <div className="bg-white rounded-3xl border border-gray-200 p-8 shadow-xl max-w-md w-full text-center space-y-6 relative overflow-hidden">
          <div className="mx-auto w-20 h-20 bg-rose-50 border border-rose-200 rounded-full flex items-center justify-center text-4xl">
            🚪
          </div>

          <div className="space-y-2">
            <h1 className="text-2xl font-black text-gray-950 tracking-tight">
              Restaurant is Closed
            </h1>
            <p className="text-sm text-gray-700 font-medium leading-relaxed">
              We are not accepting digital orders right now. The kitchen might be closed or taking a break.
            </p>
          </div>

          <div className="bg-gray-50 border border-gray-200 rounded-2xl p-4 flex items-center gap-3.5 text-left">
            <div className="text-2xl bg-white w-11 h-11 rounded-xl flex items-center justify-center shadow-sm border border-gray-200">⏳</div>
            <div>
              <h4 className="text-xs font-bold text-gray-900 uppercase tracking-wider">Please check back later</h4>
              <p className="text-xs text-gray-600 mt-0.5 leading-normal font-medium">Contact the restaurant staff or waiter directly if you are seated.</p>
            </div>
          </div>

          <div className="pt-2">
            <button
              type="button"
              onClick={() => {
                setState({ type: "loading" });
                load();
              }}
              className="w-full min-h-[48px] bg-gray-900 hover:bg-gray-800 text-white py-3.5 rounded-xl font-bold text-sm shadow-md transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
            >
              Check Again
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (state.type === "thankyou") {
    const isBasic = state.hotelPlan.toLowerCase() === "basic";
    const showFeedback = !isBasic && !feedbackSubmitted;
    const getRatingLabel = (rating: number) => {
      switch (rating) {
        case 1: return "Terrible";
        case 2: return "Bad";
        case 3: return "Average";
        case 4: return "Good";
        case 5: return "Excellent!";
        default: return "";
      }
    };

    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-gray-50 via-white to-gray-100/50 px-4">
        <div className="bg-white rounded-3xl border border-gray-200 p-8 shadow-xl max-w-md w-full text-center space-y-6 relative overflow-hidden">
          {showFeedback ? (
            <div className="space-y-6">
              <div className="mx-auto w-16 h-16 bg-brand-50 border border-brand-200 rounded-full flex items-center justify-center text-3xl shadow-sm">
                ⭐
              </div>
              <div className="space-y-2">
                <h1 className="text-xl font-extrabold text-gray-950 tracking-tight">Rate Your Experience</h1>
                <p className="text-sm text-gray-600 font-medium leading-relaxed">
                  We hope you had a wonderful meal! Please share your thoughts to help us improve.
                </p>
              </div>

              {/* Emoji Quick Reactions */}
              <div className="flex justify-center gap-2 py-1">
                {[
                  { emoji: "😞", value: 1, label: "Terrible" },
                  { emoji: "😐", value: 2, label: "Bad" },
                  { emoji: "😊", value: 3, label: "Average" },
                  { emoji: "😄", value: 4, label: "Good" },
                  { emoji: "🤩", value: 5, label: "Excellent!" },
                ].map(({ emoji, value, label }) => (
                  <button
                    key={value}
                    type="button"
                    aria-label={`Rate ${label}`}
                    onClick={() => setFeedbackRating(value)}
                    className={`min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
                      feedbackRating === value ? "scale-110 bg-amber-100 ring-2 ring-amber-500" : "opacity-70 hover:opacity-100"
                    }`}
                    title={label}
                  >
                    <span className="text-2xl leading-none">{emoji}</span>
                  </button>
                ))}
              </div>

              {/* Star Rating Selectors */}
              <div className="flex flex-col items-center gap-1.5 py-1">
                <div className="flex justify-center gap-1">
                  {[1, 2, 3, 4, 5].map((star) => (
                    <button
                      key={star}
                      type="button"
                      aria-label={`Rate ${star} stars`}
                      onClick={() => setFeedbackRating(star)}
                      className="min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 transition-transform active:scale-110"
                    >
                      <Star
                        className={`w-8 h-8 transition-colors ${
                          star <= feedbackRating
                            ? "text-amber-500 fill-amber-500"
                            : "text-gray-300 hover:text-amber-400"
                        }`}
                      />
                    </button>
                  ))}
                </div>
                {feedbackRating > 0 && (
                  <span className="text-xs text-amber-800 font-extrabold">
                    {getRatingLabel(feedbackRating)}
                  </span>
                )}
              </div>

              {/* Feedback Comment Input */}
              <div className="space-y-1 text-left">
                <label htmlFor="dine-feedback-comment" className="text-xs text-gray-700 font-bold uppercase tracking-wider">Comments (optional)</label>
                <textarea
                  id="dine-feedback-comment"
                  placeholder="Tell us what you liked or how we can improve..."
                  value={feedbackComment}
                  onChange={(e) => setFeedbackComment(e.target.value)}
                  rows={3}
                  className="w-full bg-gray-50 border border-gray-300 rounded-2xl p-3.5 text-base text-gray-900 focus:outline-none focus:ring-2 focus:ring-brand-500 placeholder-gray-500 resize-none font-medium transition-colors focus:bg-white"
                />
              </div>

              <div className="space-y-2.5 pt-1">
                <button
                  type="button"
                  onClick={handleSubmitFeedback}
                  disabled={submittingFeedback || feedbackRating === 0}
                  className="w-full min-h-[48px] bg-gray-900 hover:bg-gray-800 text-white py-3.5 rounded-2xl text-sm font-bold disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-1.5 shadow-md transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
                >
                  {submittingFeedback && <Loader2 className="w-4 h-4 animate-spin" />}
                  Submit Feedback
                </button>
                <button
                  type="button"
                  onClick={() => setFeedbackSubmitted(true)}
                  className="w-full min-h-[44px] bg-gray-100 hover:bg-gray-200 border border-gray-300 text-gray-800 py-3 rounded-2xl text-sm font-bold transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-500"
                >
                  Skip
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-6">
              <div className="mx-auto w-20 h-20 bg-emerald-50 border border-emerald-200 rounded-full flex items-center justify-center text-4xl text-emerald-700">
                ❤️
              </div>
              <div className="space-y-2">
                <h1 className="text-2xl font-black text-gray-950 tracking-tight">
                  {customerName ? `Thank you, ${customerName.split(" ")[0]}! 🙏` : "Thank You! 🙏"}
                </h1>
                <p className="text-sm text-gray-700 font-medium leading-relaxed">
                  Your payment has been received and your session is closed. We hope to see you again!
                </p>
              </div>

              <div className="bg-emerald-50 border border-emerald-200 rounded-2xl py-3 px-4 flex items-center justify-center gap-2 text-emerald-900 text-xs font-bold">
                <span>🚪</span>
                <span>Auto-closing in {countdown} seconds...</span>
              </div>

              <div className="pt-2">
                <button
                  type="button"
                  onClick={closeWindow}
                  className="w-full min-h-[48px] bg-gray-900 hover:bg-gray-800 text-white py-3.5 rounded-2xl font-bold text-sm shadow-lg transition-colors active:scale-95 flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
                >
                  Close Tab Now
                </button>
              </div>

              <p className="text-xs text-gray-600 font-semibold leading-normal">
                If the tab does not close automatically, you can safely close it manually. All session inputs have been deactivated.
              </p>
            </div>
          )}
        </div>
      </div>
    );
  }


  async function triggerOnlinePayment() {
    if (state.type !== "checkout") return;
    if (paymentInFlightRef.current || isProcessingPayment || isVerifyingPayment) return;

    paymentInFlightRef.current = true;
    setIsProcessingPayment(true);
    try {
      const initRes = await fetch(`/api/dine/${hotelId}/${tableNumber}/initiate-payment`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: state.sessionId,
          customerPhone: normalizePhoneE164(customerPhone) || undefined,
          whatsappOptIn: whatsappOptIn || undefined,
        })
      });
      const initData = await initRes.json();
      
      if (!initRes.ok) {
        showToast(initData.error || "Failed to initiate payment", "error");
        paymentInFlightRef.current = false;
        setIsProcessingPayment(false);
        return;
      }

      const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

      if (initData.gateway === "razorpay") {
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
        const brandColor = customizations?.primaryColor || "#059669";

        const options = {
          key: initData.key_id,
          amount: initData.amount,
          currency: initData.currency,
          name: initData.hotel_name,
          description: `Table ${tableNumber} Order`,
          image: state.hotelLogo || undefined,
          order_id: initData.order_id,
          handler: async function (response: any) {
            paymentInFlightRef.current = false;
            setIsProcessingPayment(false);
            setIsVerifyingPayment(true);
            try {
              const res = await fetch(`/api/dine/${hotelId}/${tableNumber}/verify-payment`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  sessionId: state.sessionId,
                  gateway: "razorpay",
                  razorpay_payment_id: response.razorpay_payment_id,
                  razorpay_order_id: response.razorpay_order_id,
                  razorpay_signature: response.razorpay_signature
                })
              });
              
              const data = await res.json();
              
              if (res.ok && data.success) {
                setState({ type: "closed" });
              } else {
                throw new Error(data.error || "Payment verification failed");
              }
            } catch (err: any) {
              setIsVerifyingPayment(false);
              showToast(err.message || "Failed to verify payment", "error");
            }
          },
          prefill: {
            contact: ""
          },
          theme: {
            color: brandColor,
            hide_topbar: true
          },
          modal: {
            ondismiss: function() {
              paymentInFlightRef.current = false;
              setIsProcessingPayment(false);
            }
          }
        } as any;

        if (isMobile && !initData.key_id.startsWith("rzp_test_")) {
          options.prefill.method = 'upi';
        }

        const rzp = new (window as any).Razorpay(options);
        rzp.on("payment.failed", function (response: any) {
          paymentInFlightRef.current = false;
          setIsProcessingPayment(false);
          showToast(response.error.description || "Payment failed", "error");
        });
        rzp.open();
      } else if (initData.gateway === "phonepe") {
        paymentInFlightRef.current = false;
        if (initData.native_upi) {
          setNativePaymentData({ qr_data: initData.qr_data, sessionId: initData.sessionId, gateway: initData.gateway });
          if (isMobile) {
            window.location.href = initData.qr_data;
          }
        } else {
          window.location.href = initData.redirect_url;
        }
      } else {
        paymentInFlightRef.current = false;
        setIsProcessingPayment(false);
      }
    } catch (err: any) {
      paymentInFlightRef.current = false;
      setIsProcessingPayment(false);
      showToast(err.message || "Failed to initiate payment", "error");
    }
  }

  if (state.type === "checkout") {
    const isBasic = state.hotelPlan.toLowerCase() === "basic";

    // Calculate totals based on coupon
    const subtotal = state.subtotal;
    const discountAmount = state.discountAmount !== undefined ? state.discountAmount : (appliedCoupon ? subtotal * (appliedCoupon.percent / 100) : 0);
    const discountedSubtotal = subtotal - discountAmount;
    const taxRate = state.taxRate !== undefined && state.taxRate !== null ? state.taxRate : 5;
    const taxAmount = state.discountAmount !== undefined ? state.taxAmount : Math.round(discountedSubtotal * (taxRate / 100) * 100) / 100;
    const finalTotal = state.discountAmount !== undefined ? state.total : Math.round((discountedSubtotal + taxAmount) * 100) / 100;

    return (
      <div className={`min-h-screen pb-12 ${isDark ? "bg-slate-950 text-slate-100" : "bg-gray-50 text-gray-900"}`}>
        {renderToast()}

        <header className={`border-b sticky top-0 z-30 px-4 py-3 flex items-center justify-between ${
          isDark ? "bg-slate-900 border-white/10" : "bg-white border-gray-200"
        }`}>
          <div className="flex items-center gap-3 min-w-0">
            {state.hotelLogo ? (
              <>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={state.hotelLogo}
                  alt=""
                  className="w-11 h-11 rounded-full object-cover border border-gray-200 shadow-sm flex-shrink-0"
                />
              </>
            ) : (
              <div className={`w-11 h-11 border rounded-full flex items-center justify-center text-lg shadow-sm flex-shrink-0 ${
                isDark ? "bg-slate-800 border-white/15 text-white" : "bg-orange-50 border-orange-200 text-orange-700"
              }`}>
                🍽️
              </div>
            )}
            <div className="min-w-0">
              <h1 className={`font-extrabold text-[15px] tracking-tight leading-tight truncate ${isDark ? "text-white" : "text-gray-950"}`}>{state.hotelName}</h1>
              <p className={`text-xs font-semibold mt-0.5 ${isDark ? "text-slate-300" : "text-gray-600"}`}>
                {parseInt(tableNumber) >= 900000 ? (state.orderNumber ? `Takeaway Order #${state.orderNumber}` : "Takeaway Order") : "Table " + tableNumber}
              </p>
            </div>
          </div>
          {!isBasic && (
            <button
              type="button"
              onClick={callWaiter}
              disabled={waiterCallCooldown}
              className={`min-h-[44px] px-4 rounded-full text-xs font-bold flex items-center gap-1.5 shadow-sm transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 flex-shrink-0 ${
                waiterCallCooldown
                  ? isDark
                    ? "bg-slate-800 text-slate-400 border border-white/10 cursor-not-allowed"
                    : "bg-gray-100 text-gray-500 border border-gray-300 cursor-not-allowed"
                  : isDark
                    ? "bg-slate-800 border border-white/20 text-white hover:bg-slate-700"
                    : "bg-white border border-gray-300 text-gray-900 hover:bg-gray-100"
              }`}
            >
              <Bell className="w-3.5 h-3.5" />
              {waiterCallCooldown ? "Called" : "Call Waiter"}
            </button>
          )}
        </header>

        <main className="max-w-md mx-auto px-4 py-6 space-y-6">
          {/* Status Alert */}
          <div className={`border rounded-3xl p-5 text-center space-y-2 shadow-sm ${
            isDark ? "bg-slate-900 border-white/15" : "bg-orange-50 border-orange-200"
          }`}>
            <div className={`mx-auto w-12 h-12 rounded-full flex items-center justify-center text-2xl ${
              isDark ? "bg-slate-800" : "bg-orange-100"
            }`}>
              💳
            </div>
            <h2 className={`text-base font-extrabold tracking-tight ${isDark ? "text-white" : "text-gray-950"}`}>Select Payment Method</h2>
            <p className={`text-xs font-medium leading-relaxed ${isDark ? "text-slate-300" : "text-gray-700"}`}>
              Please verify your items below and choose how you would like to pay.
            </p>
          </div>

          {/* Receipt Summary */}
          <div className={`rounded-3xl shadow-sm border p-5 space-y-4 relative overflow-hidden ${
            isDark ? "bg-slate-900 border-white/15" : "bg-white border-gray-200"
          }`}>
            <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-brand-600 to-brand-500" />
            <h3 className={`font-extrabold text-xs uppercase tracking-widest ${isDark ? "text-slate-300" : "text-gray-600"}`}>Bill Summary</h3>

            {/* Items List */}
            <div className={`divide-y ${isDark ? "divide-white/10" : "divide-gray-100"}`}>
              {state.items.map((item, idx) => {
                const status = item.status?.toLowerCase() || 'pending';
                const statusColors = {
                  pending: isDark ? "bg-amber-500/20 text-amber-200 border-amber-400/40" : "bg-amber-50 text-amber-900 border-amber-300",
                  preparing: isDark ? "bg-blue-500/20 text-blue-200 border-blue-400/40" : "bg-blue-50 text-blue-900 border-blue-300",
                  ready: isDark ? "bg-emerald-500/20 text-emerald-200 border-emerald-400/40" : "bg-emerald-50 text-emerald-900 border-emerald-300",
                  delivered: isDark ? "bg-slate-700 text-slate-200 border-slate-500" : "bg-gray-100 text-gray-800 border-gray-300",
                };
                const currentColors = statusColors[status as keyof typeof statusColors] || statusColors.pending;

                return (
                  <div key={idx} className="py-3 flex justify-between text-sm items-center gap-3">
                    <div className="min-w-0">
                      <p className={`font-bold tracking-tight ${isDark ? "text-white" : "text-gray-950"}`}>
                        {item.name}
                      </p>
                      <div className="flex items-center flex-wrap gap-2 mt-1.5">
                        <p className={`text-xs font-semibold ${isDark ? "text-slate-300" : "text-gray-600"}`}>
                          {item.quantity} × {formatINR(item.price)}
                        </p>
                        <span className={`text-xs px-2 py-0.5 rounded font-bold border ${currentColors}`}>
                          {status === 'pending' ? '🟡 Pending' : status === 'preparing' ? '🔵 Preparing' : status === 'ready' ? '🟢 Ready' : '✓ Delivered'}
                        </span>
                      </div>
                    </div>
                    <span className={`font-extrabold tracking-tight flex-shrink-0 ${isDark ? "text-white" : "text-gray-950"}`}>
                      {formatINR(item.price * item.quantity)}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className={`border-t border-dashed my-2 ${isDark ? "border-white/20" : "border-gray-300"}`} />

            {/* Calculations */}
            <div className={`pt-2 space-y-2.5 text-sm font-semibold ${isDark ? "text-slate-300" : "text-gray-700"}`}>
              <div className="flex justify-between">
                <span>Subtotal</span>
                <span className={`font-bold ${isDark ? "text-white" : "text-gray-950"}`}>{formatINR(subtotal)}</span>
              </div>

              {appliedCoupon && (
                <div className={`flex justify-between font-bold p-2.5 rounded-xl border ${
                  isDark ? "text-emerald-200 bg-emerald-950/60 border-emerald-500/40" : "text-emerald-800 bg-emerald-50 border-emerald-200"
                }`}>
                  <span className="flex items-center gap-1.5">
                    <Ticket className="w-4 h-4" />
                    Discount ({appliedCoupon.code})
                  </span>
                  <span>-{formatINR(discountAmount)}</span>
                </div>
              )}

              <div className="flex justify-between">
                <span>GST ({taxRate}%)</span>
                <span className={`font-bold ${isDark ? "text-white" : "text-gray-950"}`}>{formatINR(taxAmount)}</span>
              </div>

              <div className={`flex justify-between font-black text-lg pt-3 border-t ${isDark ? "text-white border-white/15" : "text-gray-950 border-gray-200"}`}>
                <span>Total Amount</span>
                <span
                  className="font-black tracking-tight"
                  style={{ color: isDark ? "var(--brand-text-dark, #fdba74)" : "var(--brand-text-light, #c2410c)" }}
                >
                  {formatINR(finalTotal)}
                </span>
              </div>
            </div>
          </div>

          {/* Payment Actions */}
          <div className="space-y-3 pt-2">
            <div className={`rounded-2xl p-4 shadow-sm border mb-3 ${
              isDark ? "bg-slate-900 border-white/15" : "bg-white border-gray-200"
            }`}>
              <label htmlFor="checkout-whatsapp" className={`block text-xs font-bold uppercase tracking-wider mb-2 ${isDark ? "text-slate-300" : "text-gray-700"}`}>
                {typeof window !== "undefined" &&
                sessionStorage.getItem(`hotel_phone_reason_${hotelId}`)?.includes("WhatsApp")
                  ? "WhatsApp Number for e-Bill (Optional)"
                  : "Phone Number (Optional)"}
              </label>
              <input
                id="checkout-whatsapp"
                type="tel"
                maxLength={20}
                value={customerPhone}
                onChange={(e) => setCustomerPhone(e.target.value.replace(/[^\d+\-\s()]/g, ''))}
                placeholder="e.g. 9876543210 or +1 555 669 4031"
                className={`w-full px-4 py-3 rounded-xl text-base font-semibold outline-none transition-colors ${
                  isDark
                    ? "bg-slate-800 border border-white/20 text-white placeholder:text-slate-400 focus:border-brand-400"
                    : "bg-gray-50 border border-gray-300 text-gray-900 placeholder:text-gray-500 focus:border-brand-500 focus:bg-white"
                }`}
              />
              {promotionsActive && (
                <label className={`mt-3 flex items-start gap-2.5 text-xs leading-snug cursor-pointer ${isDark ? "text-slate-300" : "text-gray-600"}`}>
                  <input
                    type="checkbox"
                    checked={whatsappOptIn}
                    onChange={(e) => setWhatsappOptIn(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-gray-300 text-emerald-600"
                  />
                  <span>
                    Yes, send me offers &amp; updates on WhatsApp from <strong>{state.hotelName}</strong>. (Unsubscribe anytime ·{" "}
                    <a
                      href="/privacy"
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      className="underline font-medium hover:text-brand-600"
                    >
                      Privacy Notice
                    </a>
                    )
                  </span>
                </label>
              )}
            </div>

            <button
              type="button"
              onClick={triggerOnlinePayment}
              disabled={isProcessingPayment || isVerifyingPayment}
              className="w-full min-h-[56px] h-14 bg-gray-950 hover:bg-black disabled:opacity-60 disabled:cursor-not-allowed text-white rounded-2xl font-bold text-base flex items-center justify-center gap-2 shadow-xl transition-colors active:scale-95 border border-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400"
            >
              {(isProcessingPayment || isVerifyingPayment) ? (
                <><Loader2 className="w-5 h-5 animate-spin" /> {isVerifyingPayment ? "Verifying Payment..." : "Processing..."}</>
              ) : (
                <><Sparkles className="w-5 h-5 text-emerald-400" /> Pay Online (UPI / Card)</>
              )}
            </button>
            <div className="text-center pt-1">
              <span className={`text-xs font-bold uppercase tracking-widest ${isDark ? "text-slate-400" : "text-gray-600"}`}>OR</span>
            </div>
            <button
              type="button"
              onClick={requestCashCollection}
              disabled={isProcessingPayment || isVerifyingPayment || cashRequested}
              className={`w-full min-h-[48px] rounded-2xl font-bold text-sm transition-colors active:scale-95 disabled:opacity-60 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
                cashRequested
                  ? isDark
                    ? "bg-emerald-950 text-emerald-200 border border-emerald-500/40"
                    : "bg-emerald-50 text-emerald-800 border border-emerald-300"
                  : isDark
                    ? "bg-slate-800 hover:bg-slate-700 text-white border border-white/20"
                    : "bg-white hover:bg-gray-100 text-gray-950 border border-gray-300"
              }`}
            >
              {cashRequested ? "Waiter is coming..." : "Pay with Cash"}
            </button>
          </div>

          {/* Coupon Input Area (Pro/Elite only) */}
          {!isBasic && (
            <div className={`rounded-3xl shadow-sm border p-5 space-y-4 ${
              isDark ? "bg-slate-900 border-white/15" : "bg-white border-gray-200"
            }`}>
              <h3 className={`font-extrabold text-sm tracking-tight ${isDark ? "text-white" : "text-gray-950"}`}>Apply Coupon</h3>
              {appliedCoupon ? (
                <div className={`border rounded-2xl p-4 flex items-center justify-between gap-3 ${
                  isDark ? "bg-emerald-950/50 border-emerald-500/40" : "bg-emerald-50 border-emerald-200"
                }`}>
                  <div className="flex items-center gap-3">
                    <CheckCircle className={`w-5 h-5 flex-shrink-0 ${isDark ? "text-emerald-300" : "text-emerald-700"}`} />
                    <div>
                      <p className={`text-xs font-black uppercase tracking-wider ${isDark ? "text-emerald-200" : "text-emerald-900"}`}>Coupon Applied</p>
                      <p className={`text-xs font-semibold mt-0.5 ${isDark ? "text-emerald-300" : "text-emerald-800"}`}>{appliedCoupon.code} ({appliedCoupon.percent}% Off)</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleRemoveCoupon}
                    className="min-h-[44px] px-4 text-xs text-red-700 hover:text-red-800 font-extrabold bg-red-50 hover:bg-red-100 rounded-xl border border-red-200 transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
                  >
                    Remove
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex gap-2">
                    <input
                      type="text"
                      aria-label="Promo code"
                      placeholder="Enter promo code"
                      value={couponCodeInput}
                      onChange={(e) => setCouponCodeInput(e.target.value)}
                      className={`flex-1 min-w-0 rounded-2xl px-4 py-3 text-base uppercase font-extrabold focus:outline-none focus:ring-2 focus:ring-brand-500 transition-colors ${
                        isDark
                          ? "bg-slate-800 border border-white/20 text-white placeholder:text-slate-400"
                          : "bg-gray-50 border border-gray-300 text-gray-900 placeholder:text-gray-500 focus:bg-white"
                      }`}
                    />
                    <button
                      type="button"
                      onClick={handleApplyCoupon}
                      disabled={isValidatingCoupon || !couponCodeInput}
                      className="min-h-[48px] bg-gray-900 hover:bg-gray-800 text-white px-5 rounded-2xl text-sm font-bold disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 shadow-sm transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
                    >
                      {isValidatingCoupon && <Loader2 className="w-4 h-4 animate-spin" />}
                      Apply
                    </button>
                  </div>
                  {couponError && (
                    <p className="text-xs text-red-600 font-semibold flex items-center gap-1.5 px-1">
                      <AlertCircle className="w-4 h-4 text-red-600 flex-shrink-0" />
                      {couponError}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </main>
      </div>
    );
  }

  if (state.type === "confirmed") {
    const progressPct = ((3 - confirmCountdown) / 3) * 100;
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-emerald-50 via-white to-emerald-50/30 px-4">
        <div className="bg-white rounded-3xl border border-emerald-200 p-8 shadow-xl max-w-sm w-full text-center space-y-6 relative overflow-hidden">
          <div className="mx-auto w-20 h-20 bg-emerald-50 border border-emerald-200 rounded-full flex items-center justify-center text-4xl text-emerald-700">
            ✅
          </div>
          <div className="space-y-2">
            <h1 className="text-2xl font-black text-gray-950 tracking-tight">
              Order Placed!
            </h1>
            <p className="text-sm text-gray-700 font-semibold leading-relaxed">
              Your order has been successfully sent to the kitchen! Sit back and relax while we prepare it.
            </p>
          </div>

          <div className="space-y-2">
            <div className="w-full h-2 bg-gray-200 rounded-full overflow-hidden">
              <div
                className="h-full bg-emerald-600 rounded-full transition-all duration-1000 ease-linear"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <p className="text-xs text-gray-600 font-semibold">
              Returning to menu in {confirmCountdown}s...
            </p>
          </div>

          <div className="pt-1">
            <button
              type="button"
              onClick={() => {
                setState({ type: "loading" });
                load();
              }}
              className="w-full min-h-[48px] bg-gray-900 hover:bg-gray-800 text-white py-3.5 rounded-2xl font-bold text-sm shadow-lg transition-colors active:scale-95 flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
            >
              Order More Items Now
            </button>
          </div>
        </div>
      </div>
    );
  }


  if (state.type === "error") {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 px-4 relative overflow-hidden text-center">
        <div className="bg-slate-900 rounded-3xl border border-white/15 p-8 shadow-2xl max-w-md w-full space-y-6 relative z-10">
          <div className="mx-auto w-16 h-16 bg-red-950/60 border border-red-400/40 rounded-full flex items-center justify-center text-3xl text-red-300">
            ⚠️
          </div>

          <div className="space-y-2.5">
            <h1 className="text-xl font-black text-white tracking-tight">
              Access Restricted
            </h1>
            <p className="text-sm text-slate-200 font-medium leading-relaxed px-2">
              {state.message}
            </p>
          </div>

          <button
            type="button"
            onClick={() => {
              setState({ type: "loading" });
              load();
            }}
            className="w-full min-h-[48px] rounded-2xl bg-white text-slate-950 font-bold text-sm hover:bg-slate-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            Try Again
          </button>

          <div className="border-t border-white/10 pt-4">
            <p className="text-xs text-slate-300 uppercase tracking-widest font-bold">
              QR Dine Security Protocol
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (state.type === "closed") {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-950 px-4 relative overflow-hidden">
        <div className="bg-slate-900 rounded-3xl border border-white/15 p-8 shadow-2xl max-w-sm w-full text-center space-y-6 relative z-10">
          <div className="mx-auto w-20 h-20 bg-emerald-950/60 border border-emerald-400/40 rounded-full flex items-center justify-center text-3xl text-emerald-300">
            ✓
          </div>

          <div className="space-y-2.5">
            <h1 className="text-xl font-black text-white tracking-tight">
              Session Terminated
            </h1>
            <p className="text-sm text-slate-200 font-medium leading-relaxed">
              Your dining session has been safely closed. All temporary carts and payment state details have been securely cleared from this device.
            </p>
          </div>

          <div className="border-t border-white/10 pt-4">
            <p className="text-xs text-slate-300 font-semibold leading-normal">
              You can now safely close this browser tab. To start a new order, scan the table QR code again.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return null;
}

  const filteredCategories = useMemo(() => {
    if (state.type !== "menu") return [];
    return state.categories.map((cat) => {
      let mappedItems = cat.items.map((item) => {
        if (item.parentItemId) {
          return { ...item, name: `${item.name} 🥤 Refill` };
        }
        return item;
      });

      const items = mappedItems.filter((item) => {
        // Search filter
        const matchesSearch = item.name.toLowerCase().includes(deferredSearchQuery.toLowerCase()) ||
        (item.description && item.description.toLowerCase().includes(deferredSearchQuery.toLowerCase()));

        if (!matchesSearch) return false;
        return true;
      });
      return { ...cat, items };
    }).filter((cat) => cat.items.length > 0);
  }, [state.type, state.type === "menu" ? state.categories : undefined, deferredSearchQuery]);

  const brandVariables = customizations?.primaryColor ? generateBrandColors(customizations.primaryColor) : {};
  const customStyles = {
    ...brandVariables,
    "--dine-sticky-h": `${stickyHeight + 12}px`,
    fontFamily: customizations?.fontFamily ? `${customizations.fontFamily}, sans-serif` : "inherit"
  } as React.CSSProperties;

  if (!sessionChecked) {
    return (
      <div 
        style={{ ...customStyles, height: '100vh', width: '100vw' }} 
        className={`fixed inset-0 z-[99999] transition-colors duration-300 ${customizations?.layout === "dark_slider" ? "bg-slate-950" : "bg-gray-50"}`} 
      />
    );
  }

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
              setIsProcessingPayment(false);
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
              {/* eslint-disable-next-line @next/next/no-img-element */}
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

  if (state.type !== "menu") {
    return (
      <div style={customStyles}>
        {customizations?.fontFamily && (
          <link
            rel="stylesheet"
            href={`https://fonts.googleapis.com/css2?family=${customizations.fontFamily.replace(/\s+/g, "+")}:wght@400;500;600;700;800;900&display=swap`}
          />
        )}
        {showWelcome && (
          <WelcomeAnimation
            restaurantName={initialHotel?.name || ""}
            preset={welcomePreset}
            theme={{
              primaryColor: customizations?.primaryColor,
              fontFamily: customizations?.fontFamily,
              layout: customizations?.layout
            }}
            onComplete={() => setShowWelcome(false)}
          />
        )}
        {renderContent()}
        {renderNativePaymentOverlay()}
      </div>
    );
  }

  return (
    <div style={customStyles}>
      {customizations?.fontFamily && (
        <link
          rel="stylesheet"
          href={`https://fonts.googleapis.com/css2?family=${customizations.fontFamily.replace(/\s+/g, "+")}:wght@400;500;600;700;800;900&display=swap`}
        />
      )}
      
      {showWelcome && (
        <WelcomeAnimation
          restaurantName={initialHotel?.name || state.hotelName || ""}
          preset={welcomePreset}
          theme={{
            primaryColor: customizations?.primaryColor,
            fontFamily: customizations?.fontFamily,
            layout: customizations?.layout
          }}
          onComplete={() => setShowWelcome(false)}
        />
      )}

      <div className={`min-h-screen pb-32 transition-colors duration-300 ${isDark ? "bg-slate-950 text-slate-100" : "bg-gray-50 text-gray-800"}`}>
      {/* Toast notification */}
      {renderToast()}

      {/* Announcement Ticker */}
      {customizations?.announcementText && (
        <div
          className="py-1.5 px-4 overflow-hidden relative select-none"
          style={{ backgroundColor: "rgb(var(--brand-rgb))", color: "var(--brand-on-primary, #ffffff)" }}
        >
          <div className="whitespace-nowrap inline-block animate-marquee font-bold text-xs uppercase tracking-wider">
            {customizations.announcementText}
          </div>
        </div>
      )}

      {/* Combined Sticky Header */}
      <div
        ref={stickyHeaderRef}
        className={`sticky top-0 z-30 flex flex-col border-b transition-colors ${
          isDark ? "bg-slate-950 border-white/10" : "bg-white border-gray-200 shadow-sm"
        }`}
      >
        <header className={`px-4 py-3 flex items-center justify-between gap-2 ${
          isDark ? "bg-slate-900" : "bg-white"
        }`}>
        <div className="flex items-center gap-3 min-w-0">
          {state.hotelLogo ? (
            <div className="relative flex-shrink-0">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={state.hotelLogo}
                alt=""
                className="w-11 h-11 rounded-full object-cover border border-gray-200 dark:border-zinc-700 shadow-sm"
              />
              <span className="absolute bottom-0 right-0 w-2.5 h-2.5 bg-emerald-500 border-2 border-white rounded-full" />
            </div>
          ) : (
            <div className={`w-11 h-11 rounded-full flex items-center justify-center text-lg shadow-sm border flex-shrink-0 ${
              isDark ? "bg-slate-800 border-white/15 text-white" : "bg-orange-50 border-orange-200 text-orange-700"
            }`}>
              🍽️
            </div>
          )}
          <div className="min-w-0">
            <h1 className={`font-extrabold text-[15px] tracking-tight leading-tight truncate ${
              isDark ? "text-white" : "text-gray-950"
            }`}>{state.hotelName}</h1>
            <p className={`text-xs font-semibold mt-0.5 ${
              isDark ? "text-slate-300" : "text-gray-600"
            }`}>{parseInt(tableNumber) >= 900000 ? (state.orderNumber ? `Takeaway Order #${state.orderNumber}` : "Takeaway Order") : "Table " + tableNumber}</p>
          </div>
        </div>
        {state.hotelPlan.toLowerCase() !== "basic" && (
          <button
            type="button"
            onClick={callWaiter}
            disabled={waiterCallCooldown}
            className={`min-h-[44px] px-4 rounded-full text-xs font-bold flex items-center gap-1.5 shadow-sm transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 flex-shrink-0 ${
              waiterCallCooldown
                ? isDark
                  ? "bg-slate-800 text-slate-400 border border-white/10 cursor-not-allowed"
                  : "bg-gray-100 text-gray-500 border border-gray-300 cursor-not-allowed"
                : isDark
                  ? "bg-slate-800 border border-white/20 text-white hover:bg-slate-700"
                  : "bg-white border border-gray-300 text-gray-900 hover:bg-gray-100"
            }`}
          >
            <Bell className="w-3.5 h-3.5" />
            {waiterCallCooldown ? "Called" : "Call Waiter"}
          </button>
        )}
      </header>

      {/* Search bar */}
      <div className={`px-4 pt-2.5 pb-2 ${
        isDark ? "bg-slate-950" : "bg-gray-50"
      }`}>
        <div className="relative max-w-md mx-auto">
          <input
            type="text"
            aria-label="Search menu items"
            placeholder="Search delicious food..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className={`w-full rounded-2xl pl-11 pr-12 py-2.5 min-h-[44px] text-base focus:outline-none focus:ring-2 focus:ring-brand-500 transition-colors font-medium ${
              isDark ? "bg-slate-900 border border-white/20 text-white placeholder-slate-400" : "bg-white border border-gray-300 text-gray-900 placeholder-gray-500"
            }`}
          />
          <Search className={`w-4 h-4 absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none ${
            isDark ? "text-slate-400" : "text-gray-500"
          }`} />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              aria-label="Clear search"
              className={`absolute right-1 top-1/2 -translate-y-1/2 w-11 h-11 rounded-full flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
                isDark ? "hover:bg-slate-800 text-slate-300 hover:text-white" : "hover:bg-gray-100 text-gray-600 hover:text-gray-900"
              }`}
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Category Navigation Bar — always reachable while scrolling */}
      <div className={`pb-2.5 pt-1 no-print ${
        isDark ? "bg-slate-950" : "bg-gray-50"
      }`}>
        <div className="flex gap-2 overflow-x-auto px-4 scroll-smooth scrollbar-none max-w-md mx-auto items-center">
          {categories.map((cat) => {
            const isActive = !searchQuery && activeCategory === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                id={`cat-btn-${cat.id}`}
                aria-current={isActive ? "true" : undefined}
                onClick={() => {
                  if (searchQuery) setSearchQuery("");
                  setActiveCategory(cat.id);
                  isManualScrollingRef.current = true;
                  if (scrollTimeoutRef.current) clearTimeout(scrollTimeoutRef.current);

                  setTimeout(() => {
                    const el = document.getElementById(`cat-${cat.id}`);
                    if (el) {
                      const elementPosition = el.getBoundingClientRect().top;
                      const offsetPosition = elementPosition + window.pageYOffset - (stickyHeight + 12);
                      window.scrollTo({
                        top: Math.max(0, offsetPosition),
                        behavior: "auto"
                      });
                    }
                  }, searchQuery ? 50 : 0);

                  scrollTimeoutRef.current = setTimeout(() => {
                    isManualScrollingRef.current = false;
                  }, 400);
                }}
                className={`min-h-[44px] px-4 py-2 rounded-full text-xs font-extrabold whitespace-nowrap transition-colors flex items-center justify-center border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
                  isActive
                    ? "border-transparent shadow-sm"
                    : isDark
                      ? "bg-slate-900 text-slate-200 border-white/15 hover:bg-slate-800"
                      : "bg-white text-gray-800 border-gray-300 hover:bg-gray-100"
                }`}
                style={isActive ? {
                  backgroundColor: "rgb(var(--brand-rgb))",
                  color: "var(--brand-on-primary, #ffffff)",
                } : undefined}
              >
                <span>{cat.name}</span>
              </button>
            );
          })}
        </div>
      </div>
      </div> {/* End Combined Sticky Header */}

      {/* Custom Welcome Banner (scrolls naturally above menu, keeps sticky header compact) */}
      {customizations?.welcomeMessage && !searchQuery && (
        <div className="px-4 pt-3">
          <div className={`border rounded-2xl p-3.5 max-w-md mx-auto text-center space-y-1 ${
            isDark ? "bg-slate-900/70 border-white/10" : "bg-white border-gray-200"
          }`}>
            <h2 className={`font-extrabold text-sm tracking-tight ${isDark ? "text-white" : "text-gray-900"}`}>
              {customizations.welcomeMessage}
            </h2>
            <p className={`text-xs font-semibold uppercase tracking-wider ${isDark ? "text-slate-300" : "text-gray-600"}`}>
              {state.hotelName} — {parseInt(tableNumber) >= 900000 ? (state.orderNumber ? `Takeaway Order #${state.orderNumber}` : "Takeaway Order") : "Table " + tableNumber}
            </p>
          </div>
        </div>
      )}

      {/* Running Items Section */}
      {state.runningItems && state.runningItems.length > 0 && (
        <div className="px-4 pt-4 max-w-md mx-auto">
          <div className={`rounded-3xl border shadow-sm overflow-hidden ${
            isDark ? "bg-slate-900 border-white/15" : "bg-white border-gray-200"
          }`}>
            <div className={`px-5 py-3.5 border-b flex items-center justify-between ${
              isDark ? "bg-slate-800/60 border-white/10 text-white font-bold text-xs" : "bg-orange-50/70 border-gray-200 text-gray-900 font-bold text-xs"
            }`}>
              <div className="flex items-center gap-2">
                <ShoppingBag className={`w-4 h-4 ${isDark ? "text-amber-300" : "text-orange-700"}`} />
                <span>Your Order So Far</span>
              </div>
              <span className={`text-xs px-2.5 py-0.5 rounded-full font-bold uppercase tracking-wider ${
                isDark ? "bg-white/10 text-slate-200" : "bg-orange-100 text-orange-900"
              }`}>
                Active Session
              </span>
            </div>

            <div className={`px-5 py-3 divide-y max-h-48 overflow-y-auto ${
              isDark ? "divide-white/10" : "divide-gray-100"
            }`}>
              {state.runningItems.map((item, idx) => {
                const status = item.status?.toLowerCase() || 'pending';
                const statusColors = {
                  pending: isDark ? "bg-amber-500/20 text-amber-200 border-amber-400/40" : "bg-amber-50 text-amber-900 border-amber-300",
                  preparing: isDark ? "bg-blue-500/20 text-blue-200 border-blue-400/40" : "bg-blue-50 text-blue-900 border-blue-300",
                  ready: isDark ? "bg-emerald-500/20 text-emerald-200 border-emerald-400/40" : "bg-emerald-50 text-emerald-900 border-emerald-300",
                  delivered: isDark ? "bg-slate-700 text-slate-200 border-slate-500" : "bg-gray-100 text-gray-800 border-gray-300",
                };
                const currentColors = statusColors[status as keyof typeof statusColors] || statusColors.pending;

                return (
                  <div key={idx} className={`py-2.5 flex justify-between text-sm items-center font-semibold gap-3 ${
                    isDark ? "text-slate-200" : "text-gray-800"
                  }`}>
                    <div className="min-w-0">
                      <div className="flex items-center flex-wrap gap-2">
                        <span className={isDark ? "text-white font-bold" : "text-gray-950 font-bold"}>{item.name}</span>
                        <span className={`text-xs px-2 py-0.5 rounded font-bold border ${currentColors}`}>
                          {status === 'pending' ? '🟡 Pending' : status === 'preparing' ? '🔵 Preparing' : status === 'ready' ? '🟢 Ready' : '✓ Delivered'}
                        </span>
                      </div>
                      <span className={`text-xs font-medium block mt-0.5 ${isDark ? "text-slate-300" : "text-gray-600"}`}>Qty: {item.quantity}</span>
                    </div>
                    <span className={`font-extrabold flex-shrink-0 ${isDark ? "text-white" : "text-gray-950"}`}>
                      {formatINR(item.price * item.quantity)}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className={`px-5 py-3.5 border-t flex justify-between items-center text-xs ${
              isDark ? "bg-slate-950/60 border-white/10" : "bg-gray-50 border-gray-200"
            }`}>
              <span className={`font-bold uppercase tracking-wider text-xs ${isDark ? "text-slate-300" : "text-gray-700"}`}>Running Subtotal</span>
              <span className={`font-black text-sm tracking-tight ${isDark ? "text-white" : "text-gray-950"}`}>
                {formatINR(state.runningSubtotal || 0)}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Menu Categories / Items list */}
      <div className="px-4 py-4 space-y-6 max-w-md mx-auto">
        {filteredCategories.length > 0 ? (
          filteredCategories.map((cat) => (
            <CategorySection
              key={cat.id}
              cat={cat}
              layout={layout}
              isDark={isDark}
              cartMap={cartMap}
              addToCart={addToCart}
              updateQty={updateQty}
              bounceId={bounceId}
              setSelectedItem={setSelectedItem}
              runningItemsMap={runningItemsMap}
              searchQuery={searchQuery}
            />
          ))
        ) : (
          <div className="text-center py-16 px-4 space-y-4 max-w-sm mx-auto">
            <div className="text-5xl">🔍</div>
            <h3 className={`font-bold text-lg ${isDark ? "text-white" : "text-gray-900"}`}>
              {searchQuery ? "No matches found" : "No menu items yet"}
            </h3>
            <p className={`text-sm font-medium leading-relaxed ${isDark ? "text-slate-300" : "text-gray-600"}`}>
              {searchQuery
                ? `We couldn't find any items matching "${searchQuery}". Try searching for something else or browse categories.`
                : "Please check back shortly or ask your server for today's menu."}
            </p>
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className={`min-h-[44px] px-5 py-2.5 rounded-xl text-sm font-bold transition-colors active:scale-95 border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
                  isDark
                    ? "bg-slate-900 border-white/20 text-white hover:bg-slate-800"
                    : "bg-white text-gray-900 border-gray-300 hover:bg-gray-100"
                }`}
              >
                Clear Search
              </button>
            )}
          </div>
        )}
      </div>

      {/* Floating Bottom Cart Pill — Centered cleanly without transform collision */}
      {cartCount > 0 && (
        <div className="fixed bottom-4 inset-x-0 px-4 z-40 no-print animate-slide-up">
          <div className="max-w-md mx-auto">
            <button
              type="button"
              onClick={() => {
                setCouponError(null);
                setShowCart(true);
              }}
              aria-label={`View cart, ${cartCount} ${cartCount === 1 ? "item" : "items"}, total ${formatINR(cartTotal)}`}
              className="w-full min-h-[60px] p-3.5 rounded-2xl font-black flex items-center justify-between gap-3 active:scale-[0.98] shadow-2xl border border-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              style={{
                backgroundColor: "rgb(var(--brand-rgb))",
                color: "var(--brand-on-primary, #ffffff)",
              }}
            >
              {/* Left: count + price */}
              <div className="flex items-center gap-3 pl-0.5 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-black/20 border border-white/20 flex items-center justify-center font-black text-sm flex-shrink-0">
                  {cartCount}
                </div>
                <div className="flex flex-col text-left">
                  <span className="text-xs opacity-90 uppercase tracking-wider font-bold leading-tight whitespace-nowrap">
                    {cartCount === 1 ? "1 item" : `${cartCount} items`}
                  </span>
                  <span className="text-lg font-black tracking-tight leading-tight">{formatINR(cartTotal)}</span>
                </div>
              </div>

              {/* Right: View Cart CTA */}
              <div className="flex items-center gap-2 bg-black/20 px-4 py-2.5 rounded-xl text-xs font-black uppercase tracking-wider border border-white/20 flex-shrink-0">
                <span>View Cart</span>
                <ShoppingBag className="w-4 h-4" />
              </div>
            </button>
          </div>
        </div>
      )}



      {/* Immersive Item Detail Modal */}
      {selectedItem && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center no-print animate-fade-in"
          role="dialog"
          aria-modal="true"
          aria-label={selectedItem.name}
        >
          {/* Backdrop */}
          <div
            onClick={() => setSelectedItem(null)}
            className="absolute inset-0 bg-black/70 transition-opacity"
          />

          {/* Modal Content Container */}
          <div className={`relative w-full max-w-md rounded-t-3xl overflow-hidden shadow-2xl flex flex-col max-h-[92vh] animate-slide-up ${
            isDark
              ? "bg-slate-950 text-slate-100 border-t border-white/15"
              : "bg-white text-gray-800 border-t border-gray-200"
          }`}>
            {/* Slide handle visual */}
            <div className={`mx-auto w-12 h-1.5 rounded-full my-3 flex-shrink-0 ${
              isDark ? "bg-slate-700" : "bg-gray-300"
            }`} />

            {/* Header / Image Area */}
            <div className="relative h-[32vh] min-h-48 max-h-68 w-full flex-shrink-0 px-5 pb-5 flex items-end overflow-hidden">
              {selectedItem.imageUrl ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img
                  src={selectedItem.imageUrl}
                  alt={selectedItem.name}
                  className="absolute inset-0 w-full h-full object-cover"
                />
              ) : (
                <div className={`absolute inset-0 w-full h-full flex items-center justify-center text-7xl ${
                  isDark ? "bg-slate-800" : "bg-orange-50"
                }`}>
                  🍽️
                </div>
              )}
              <div className="absolute inset-0 bg-gradient-to-t from-slate-950 via-slate-950/50 to-transparent" />

              {/* Close Button (>=44px) */}
              <button
                type="button"
                onClick={() => setSelectedItem(null)}
                aria-label="Close item details"
                className="absolute top-4 right-4 w-11 h-11 rounded-full bg-black/70 hover:bg-black/85 flex items-center justify-center text-white transition-colors active:scale-95 shadow-md border border-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <X className="w-5 h-5" />
              </button>

              {/* Headline inside Image */}
              <div className="relative z-10 w-full space-y-2">
                {selectedItem.isRecommended && (
                  <div className="flex gap-2 flex-wrap">
                    <span className="bg-amber-600 text-white text-xs font-extrabold uppercase tracking-wider px-3 py-1 rounded-full shadow-sm">
                      Chef&apos;s Special
                    </span>
                  </div>
                )}
                <h2 className="text-2xl font-black tracking-tight leading-tight text-white">
                  {selectedItem.name}
                </h2>
              </div>
            </div>

            {/* Body Scroll Area */}
            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              {/* Price & Cart Actions */}
              <div className={`p-4 rounded-2xl border flex justify-between items-center gap-3 ${
                isDark ? "bg-slate-900 border-white/15" : "bg-gray-50 border-gray-200"
              }`}>
                <div className="space-y-0.5">
                  <p className={`text-xs font-bold uppercase tracking-wider ${isDark ? "text-slate-300" : "text-gray-600"}`}>Price</p>
                  <p
                    className="text-2xl font-black tracking-tight"
                    style={{ color: isDark ? "var(--brand-text-dark, #fdba74)" : "var(--brand-text-light, #c2410c)" }}
                  >
                    {formatMenuPrice(selectedItem.price)}
                  </p>
                </div>

                {/* Quantity controller or Add Button */}
                {selectedItem.isAvailable === false ? (
                  <span className="inline-flex items-center justify-center min-h-[44px] px-4 rounded-full font-bold text-xs bg-gray-200 text-gray-800">
                    Sold Out
                  </span>
                ) : (() => {
                  const cartItem = cart.find((c) => c.menuItemId === selectedItem.id);
                  const qty = cartItem ? cartItem.quantity : 0;
                  return qty > 0 ? (
                    <QtyController itemId={selectedItem.id} qty={qty} updateQty={updateQty} isDark={isDark} />
                  ) : (
                    <button
                      type="button"
                      onClick={() => addToCart(selectedItem)}
                      className={`min-h-[48px] px-6 bg-gray-900 hover:bg-gray-800 text-white rounded-full font-black text-sm flex items-center justify-center gap-1.5 shadow-md active:scale-95 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
                        bounceId === selectedItem.id ? "animate-cart-bounce" : ""
                      }`}
                    >
                      <Plus className="w-4 h-4" />
                      Add to Order
                    </button>
                  );
                })()}
              </div>

              {/* Description */}
              {selectedItem.description && (
                <div className="space-y-1.5">
                  <h4 className={`text-xs font-bold uppercase tracking-widest ${isDark ? "text-slate-300" : "text-gray-600"}`}>
                    About this dish
                  </h4>
                  <p className={`text-sm leading-relaxed font-medium ${isDark ? "text-slate-200" : "text-gray-700"}`}>
                    {selectedItem.description}
                  </p>
                </div>
              )}

              {/* Story elements */}
              <div className="grid grid-cols-2 gap-3">
                {selectedItem.spicyLevel !== null && selectedItem.spicyLevel !== undefined && (
                  <div className={`p-3.5 rounded-2xl border ${isDark ? "bg-slate-900 border-white/15" : "bg-gray-50 border-gray-200"}`}>
                    <h5 className={`text-xs font-bold uppercase tracking-wider mb-1.5 ${isDark ? "text-slate-300" : "text-gray-600"}`}>Spice Level</h5>
                    <div className="flex gap-1 items-center font-bold">
                      {Array.from({ length: 3 }).map((_, idx) => {
                        const spicyLevel = selectedItem.spicyLevel ?? 0;
                        const isActive = spicyLevel >= idx;
                        return (
                          <span
                            key={idx}
                            className={`text-base ${isActive ? "opacity-100" : "opacity-20"}`}
                          >
                            🌶️
                          </span>
                        );
                      })}
                      <span className={`text-xs font-bold ml-1 ${isDark ? "text-slate-200" : "text-gray-700"}`}>
                        {selectedItem.spicyLevel === 0 ? "Mild" : selectedItem.spicyLevel === 1 ? "Medium" : "Spicy"}
                      </span>
                    </div>
                  </div>
                )}

                <div className={`p-3.5 rounded-2xl border ${isDark ? "bg-slate-900 border-white/15" : "bg-gray-50 border-gray-200"} ${
                  (selectedItem.spicyLevel === null || selectedItem.spicyLevel === undefined) ? "col-span-2" : "col-span-1"
                }`}>
                  <h5 className={`text-xs font-bold uppercase tracking-wider mb-1.5 ${isDark ? "text-slate-300" : "text-gray-600"}`}>Prep Time</h5>
                  <p className={`text-sm font-bold ${isDark ? "text-white" : "text-gray-900"}`}>
                    ⏱️ {selectedItem.prepTime ?? 15} mins
                  </p>
                </div>
              </div>

              {/* Dietary Badges */}
              <div className="space-y-2">
                <h4 className={`text-xs font-bold uppercase tracking-widest ${isDark ? "text-slate-300" : "text-gray-600"}`}>
                  Dietary &amp; Allergens
                </h4>
                <DietaryBadges item={selectedItem} isDark={isDark} />
              </div>

              {/* Pairs well with widget */}
              {upsellsMap[selectedItem.id] && state.type === "menu" && (() => {
                const pairId = upsellsMap[selectedItem.id];
                const pair = state.categories.flatMap(c => c.items).find(i => i.id === pairId);
                if (!pair) return null;
                return (
                  <div className={`p-4 mt-2 rounded-2xl border ${isDark ? "bg-slate-900 border-white/15" : "bg-orange-50 border-orange-200"}`}>
                    <div className="flex items-center gap-2 mb-2">
                      <Sparkles className={`w-4 h-4 ${isDark ? "text-amber-300" : "text-orange-700"}`} />
                      <span className={`text-xs font-extrabold uppercase tracking-wider ${isDark ? "text-amber-300" : "text-orange-900"}`}>Pairs well with</span>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex-1 min-w-0">
                        <p className={`font-bold text-sm truncate ${isDark ? "text-white" : "text-gray-950"}`}>{pair.name}</p>
                        <p
                          className="text-xs font-extrabold mt-0.5"
                          style={{ color: isDark ? "var(--brand-text-dark, #fdba74)" : "var(--brand-text-light, #c2410c)" }}
                        >
                          {formatMenuPrice(pair.price)}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => addToCart(pair)}
                        aria-label={`Add ${pair.name} to order`}
                        className="w-11 h-11 flex-shrink-0 rounded-full bg-gray-900 hover:bg-gray-800 text-white flex items-center justify-center active:scale-95 transition-colors shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
                      >
                        <Plus className="w-5 h-5" strokeWidth={2.75} />
                      </button>
                    </div>
                  </div>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* Cart Modal Bottom Sheet */}
      {showCart && (
        <div
          className="fixed inset-0 z-50 bg-black/65 flex items-end justify-center p-0"
          onClick={() => setShowCart(false)}
          role="dialog"
          aria-modal="true"
          aria-label="Your Order Cart"
        >
          <div
            className={`w-full max-w-md rounded-t-3xl max-h-[85vh] flex flex-col shadow-2xl border-t overflow-hidden animate-slide-up modal-scroll ${
              isDark ? "bg-slate-900 border-white/15" : "bg-white border-gray-200"
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Slide handle visual */}
            <div className={`mx-auto w-12 h-1.5 rounded-full my-3 flex-shrink-0 ${
              isDark ? "bg-slate-700" : "bg-gray-300"
            }`} />

            {/* Header */}
            <div className={`flex items-center justify-between px-5 pb-3.5 pt-1 border-b sticky top-0 z-10 ${
              isDark ? "bg-slate-900 border-white/15" : "bg-white border-gray-200"
            }`}>
              <h2 className={`font-extrabold text-lg tracking-tight ${isDark ? "text-white" : "text-gray-950"}`}>Your Order Cart</h2>
              <button
                type="button"
                onClick={() => setShowCart(false)}
                aria-label="Close cart"
                className={`w-11 h-11 rounded-full flex items-center justify-center border transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
                  isDark ? "bg-slate-800 border-white/15 text-white hover:bg-slate-700" : "bg-gray-100 border-gray-300 text-gray-800 hover:bg-gray-200"
                }`}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Cart Items list */}
            <div className={`p-5 overflow-y-auto flex-1 space-y-3 ${cart.length > 0 ? (isDark ? "divide-y divide-white/10" : "divide-y divide-gray-100") : ""}`}>
              {cart.length > 0 ? (
                cart.map((item, index) => (
                  <div
                    key={item.menuItemId}
                    className={`flex items-center justify-between gap-3 ${index > 0 ? "pt-3" : ""}`}
                  >
                    <div className="min-w-0 flex-1">
                      <p className={`font-bold text-sm tracking-tight line-clamp-2 ${isDark ? "text-white" : "text-gray-950"}`}>{item.name}</p>
                      <p
                        className="text-xs font-extrabold mt-0.5"
                        style={{ color: isDark ? "var(--brand-text-dark, #fdba74)" : "var(--brand-text-light, #c2410c)" }}
                      >
                        {formatMenuPrice(item.price)}
                      </p>
                    </div>
                    <div className={`flex items-center border rounded-full min-h-[44px] px-0.5 flex-shrink-0 ${
                      isDark ? "bg-slate-800 border-white/20" : "bg-gray-50 border-gray-300"
                    }`}>
                      <button
                        type="button"
                        onClick={() => updateQty(item.menuItemId, -1)}
                        aria-label={`Decrease quantity of ${item.name}`}
                        className={`w-11 h-11 rounded-full flex items-center justify-center transition-colors active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
                          isDark ? "hover:bg-slate-700 text-white" : "hover:bg-gray-200 text-gray-900"
                        }`}
                      >
                        <Minus className="w-4 h-4" />
                      </button>
                      <span className={`font-extrabold text-sm min-w-[24px] text-center select-none ${isDark ? "text-white" : "text-gray-950"}`}>
                        {item.quantity}
                      </span>
                      <button
                        type="button"
                        onClick={() => updateQty(item.menuItemId, 1)}
                        aria-label={`Increase quantity of ${item.name}`}
                        className={`w-11 h-11 rounded-full flex items-center justify-center transition-colors active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
                          isDark ? "hover:bg-slate-700 text-white" : "hover:bg-gray-200 text-gray-900"
                        }`}
                      >
                        <Plus className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))
              ) : (
                /* Empty Cart Suggestions */
                <div className="flex flex-col items-center justify-center h-full py-6">
                  <div className="w-16 h-16 bg-orange-50 dark:bg-orange-500/15 rounded-full flex items-center justify-center mb-4 border border-orange-200 dark:border-orange-500/30">
                    <ShoppingBag className="w-8 h-8 text-orange-600" />
                  </div>
                  <h3 className={`font-extrabold text-lg tracking-tight mb-1 ${isDark ? "text-white" : "text-gray-900"}`}>Your cart is empty</h3>
                  <p className={`text-sm font-medium text-center mb-6 max-w-[240px] leading-relaxed ${isDark ? "text-slate-300" : "text-gray-600"}`}>
                    Need some inspiration? Here are what others are ordering right now.
                  </p>

                  {trendingItemIds.length > 0 && state.type === "menu" && (
                    <div className="w-full space-y-3">
                      <div className="flex items-center gap-2 mb-1">
                        <TrendingUp className="w-4 h-4 text-orange-600" />
                        <span className={`text-xs font-extrabold uppercase tracking-wider ${isDark ? "text-amber-300" : "text-orange-800"}`}>
                          Trending Now
                        </span>
                      </div>
                      {trendingItemIds.slice(0, 3).map(id => {
                        const allItems = state.categories.flatMap(c => c.items);
                        const item = allItems.find(i => i.id === id);
                        if (!item) return null;

                        return (
                          <div key={item.id} className={`p-3 rounded-2xl border flex justify-between items-center gap-3 ${
                            isDark ? "bg-slate-800 border-white/15" : "bg-white border-gray-200 shadow-sm"
                          }`}>
                            <div className="flex-1 min-w-0">
                              <p className={`font-bold text-sm truncate ${isDark ? "text-white" : "text-gray-900"}`}>{item.name}</p>
                              <p className={`text-xs font-extrabold mt-0.5 ${isDark ? "text-slate-300" : "text-gray-600"}`}>
                                {formatMenuPrice(item.price)}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => addToCart(item)}
                              aria-label={`Add ${item.name} to cart`}
                              className="flex-shrink-0 min-h-[44px] px-4 rounded-xl font-bold text-xs flex items-center gap-1.5 transition-colors active:scale-95 bg-gray-900 text-white hover:bg-gray-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
                            >
                              <Plus className="w-4 h-4" /> ADD
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Smart AI Upsell Widget */}
            {(() => {
              if (state.type !== "menu" || cart.length === 0) return null;

              const cartItemIds = new Set(cart.map(c => c.menuItemId));
              let suggestedUpsell: MenuItem | null = null;
              let sourceItemName = "";

              for (const cartItem of cart) {
                const recId = upsellsMap[cartItem.menuItemId];
                if (recId && !cartItemIds.has(recId)) {
                  for (const cat of state.categories) {
                    const match = cat.items.find(i => i.id === recId);
                    if (match) {
                      suggestedUpsell = match;
                      sourceItemName = cartItem.name;
                      break;
                    }
                  }
                }
                if (suggestedUpsell) break;
              }

              if (!suggestedUpsell) return null;

              return (
                <div className={`mx-5 mb-3 p-3.5 rounded-2xl border ${
                  isDark
                    ? "bg-slate-800 border-white/15"
                    : "bg-orange-50 border-orange-200"
                }`}>
                  <div className="flex items-center gap-2 mb-1.5">
                    <Sparkles className={`w-4 h-4 ${isDark ? "text-amber-300" : "text-orange-700"}`} />
                    <span className={`text-xs font-extrabold uppercase tracking-wider ${isDark ? "text-amber-300" : "text-orange-900"}`}>
                      Matches with {sourceItemName}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      <p className={`font-bold text-sm tracking-tight leading-tight truncate ${isDark ? "text-white" : "text-gray-950"}`}>
                        {suggestedUpsell.name}
                      </p>
                      <p className={`text-xs font-extrabold mt-0.5 ${isDark ? "text-slate-300" : "text-gray-700"}`}>
                        {formatMenuPrice(suggestedUpsell.price)}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => addToCart(suggestedUpsell!)}
                      aria-label={`Add ${suggestedUpsell.name} to cart`}
                      className="flex-shrink-0 w-11 h-11 rounded-full bg-gray-900 hover:bg-gray-800 text-white flex items-center justify-center transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
                    >
                      <Plus className="w-5 h-5" />
                    </button>
                  </div>
                </div>
              );
            })()}

            {/* Total and Checkout Action */}
            <div className={`p-5 border-t ${
              isDark ? "border-white/15 bg-slate-950" : "border-gray-200 bg-gray-50"
            }`}>
              <div className="flex justify-between items-center mb-1 font-semibold">
                <span className={`font-bold text-xs uppercase tracking-widest ${isDark ? "text-slate-300" : "text-gray-700"}`}>Items Subtotal</span>
                <span className={`font-black text-xl tracking-tight ${isDark ? "text-white" : "text-gray-950"}`}>{formatINR(cartTotal)}</span>
              </div>
              <p className={`text-xs mb-3.5 font-medium ${isDark ? "text-slate-300" : "text-gray-600"}`}>Excl. taxes &amp; applicable charges</p>
              <button
                type="button"
                onClick={placeOrder}
                disabled={ordering || cart.length === 0}
                className="w-full min-h-[52px] py-3.5 rounded-2xl font-bold text-base shadow-lg active:scale-95 transition-colors flex items-center justify-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                style={{
                  backgroundColor: "rgb(var(--brand-rgb))",
                  color: "var(--brand-on-primary, #ffffff)",
                }}
              >
                {ordering && <Loader2 className="w-5 h-5 animate-spin" />}
                {ordering ? "Placing Order..." : "Confirm & Send to Kitchen"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Identity Modal Bottom Sheet */}
      {showIdentityModal && (
        <div
          className="fixed inset-0 z-[60] bg-black/65 flex items-end justify-center p-0"
          onClick={() => setShowIdentityModal(false)}
          role="dialog"
          aria-modal="true"
          aria-label="Verify Details"
        >
          <div
            className={`w-full max-w-md rounded-t-3xl max-h-[85vh] flex flex-col shadow-2xl border-t overflow-hidden animate-slide-up modal-scroll ${
              isDark ? "bg-slate-900 border-white/15" : "bg-white border-gray-200"
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Slide handle visual */}
            <div className={`mx-auto w-12 h-1.5 rounded-full my-3 flex-shrink-0 ${
              isDark ? "bg-slate-700" : "bg-gray-300"
            }`} />

            {/* Header */}
            <div className={`flex items-center justify-between px-5 pb-3.5 pt-1 border-b sticky top-0 z-10 ${
              isDark ? "bg-slate-900 border-white/15" : "bg-white border-gray-200"
            }`}>
              <h2 className={`font-extrabold text-lg tracking-tight ${isDark ? "text-white" : "text-gray-950"}`}>Verify Details</h2>
              <button
                type="button"
                onClick={() => setShowIdentityModal(false)}
                aria-label="Close details dialog"
                className={`w-11 h-11 rounded-full flex items-center justify-center border transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
                  isDark ? "bg-slate-800 border-white/15 text-white hover:bg-slate-700" : "bg-gray-100 border-gray-300 text-gray-800 hover:bg-gray-200"
                }`}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Form Content */}
            <div className="p-5 space-y-5 overflow-y-auto">
              <p className={`text-sm ${isDark ? "text-slate-300" : "text-gray-700"} font-medium leading-relaxed`}>
                {(state.type === "menu" && state.phoneReasonText) ||
                  "Please enter your details to start the session. We use this to verify your table and securely process your order."}
              </p>

              <div className="space-y-4">
                <div className="space-y-1.5">
                  <label htmlFor="dine-customer-name" className={`block text-xs font-bold uppercase tracking-wider ${isDark ? "text-slate-300" : "text-gray-700"}`}>
                    Your Name
                  </label>
                  <input
                    id="dine-customer-name"
                    type="text"
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder="e.g. Rahul Sharma"
                    className={`w-full px-4 py-3 rounded-2xl text-base font-semibold outline-none transition-colors ${
                      isDark
                        ? "bg-slate-800 border border-white/20 text-white placeholder:text-slate-400 focus:border-brand-400"
                        : "bg-gray-50 border border-gray-300 text-gray-900 placeholder:text-gray-500 focus:border-brand-500 focus:bg-white"
                    }`}
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="dine-customer-phone" className={`block text-xs font-bold uppercase tracking-wider ${isDark ? "text-slate-300" : "text-gray-700"}`}>
                    Phone Number
                  </label>
                  <input
                    id="dine-customer-phone"
                    type="tel"
                    maxLength={20}
                    value={customerPhone}
                    onChange={(e) => setCustomerPhone(e.target.value.replace(/[^\d+\-\s()]/g, ''))}
                    placeholder="e.g. 9876543210 or +1 555 669 4031"
                    className={`w-full px-4 py-3 rounded-2xl text-base font-semibold outline-none transition-colors ${
                      isDark
                        ? "bg-slate-800 border border-white/20 text-white placeholder:text-slate-400 focus:border-brand-400"
                        : "bg-gray-50 border border-gray-300 text-gray-900 placeholder:text-gray-500 focus:border-brand-500 focus:bg-white"
                    }`}
                  />
                  <p className={`text-xs ${isDark ? "text-slate-400" : "text-gray-500"}`}>
                    Accepts a 10-digit Indian number or an international number with +country code.
                  </p>
                  {customerPhone.trim().length > 0 && !normalizePhoneE164(customerPhone) && (
                    <p className="text-xs font-semibold text-red-500">
                      Please enter a valid 10-digit Indian number or international +country number.
                    </p>
                  )}
                  {promotionsActive && (
                    <label className={`mt-2.5 flex items-start gap-2.5 text-xs leading-snug cursor-pointer ${isDark ? "text-slate-300" : "text-gray-600"}`}>
                      <input
                        type="checkbox"
                        checked={whatsappOptIn}
                        onChange={(e) => setWhatsappOptIn(e.target.checked)}
                        className="mt-0.5 h-4 w-4 rounded border-gray-300 text-emerald-600"
                      />
                      <span>
                        Yes, send me offers &amp; updates on WhatsApp from <strong>{state.hotelName}</strong>. (Unsubscribe anytime ·{" "}
                        <a
                          href="/privacy"
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          className="underline font-medium hover:text-brand-600"
                        >
                          Privacy Notice
                        </a>
                        )
                      </span>
                    </label>
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={placeOrder}
                disabled={ordering || !customerName.trim() || !normalizePhoneE164(customerPhone)}
                className="w-full min-h-[52px] py-4 mt-2 rounded-2xl font-black text-base tracking-wide transition-colors active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                style={{
                  backgroundColor: "rgb(var(--brand-rgb))",
                  color: "var(--brand-on-primary, #ffffff)",
                }}
              >
                <span className="relative flex items-center justify-center gap-2">
                  {ordering && <Loader2 className="w-5 h-5 animate-spin" />}
                  {ordering ? "Starting Order..." : "Start Order"}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {renderNativePaymentOverlay()}

      </div>
    </div>
  );
}
