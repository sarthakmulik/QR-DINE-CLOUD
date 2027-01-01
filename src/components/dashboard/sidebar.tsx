"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";
import {
  LayoutGrid,
  UtensilsCrossed,
  QrCode,
  ClipboardList,
  Settings,
  BarChart3,
  LogOut,
  TrendingUp,
  Users,
  Ticket,
  MessageSquare,
  ChefHat,
  Menu,
  X,
  Moon,
  Sun,
  ChevronDown,
  Building,
  Package,
  Receipt,
  Bell,
  Megaphone,
  ContactRound,
  Lock,
} from "lucide-react";
import { useState, useEffect } from "react";
import { useTheme } from "next-themes";
import { usePlan } from "@/lib/contexts/plan-context";
import { usePrinter } from "@/components/providers/printer-provider";

export function DashboardSidebar({
  hotelName,
  hotelId,
  franchiseHotels = [],
  promotionsFeatureEnabled = false,
}: {
  hotelName: string;
  hotelId?: string;
  franchiseHotels?: { id: string; name: string; address?: string | null }[];
  promotionsFeatureEnabled?: boolean;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const { theme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const { serviceType, canAccess } = usePlan();
  const hasOffersPlan = canAccess("whatsapp_offers");
  const { status: printerStatus } = usePrinter();

  interface SidebarLink {
    href: string;
    label: string;
    icon: typeof LayoutGrid;
    target?: string;
    locked?: boolean;
  }

  const navGroups: Array<{ title: string; items: SidebarLink[] }> = [
    {
      title: "Operations",
      items: [
        ...(franchiseHotels.length > 1
          ? [{ href: "/franchise", label: "Franchise HQ", icon: Building }]
          : []),
        ...(serviceType !== "quick_service"
          ? [{ href: "/dashboard", label: "Tables & Orders", icon: LayoutGrid }]
          : []),
        { href: "/dashboard/orders", label: "Live Orders", icon: ClipboardList },
        ...(hotelId
          ? [{ href: `/kitchen/${hotelId}`, label: "Kitchen Screen", icon: ChefHat, target: "_blank" }]
          : []),
        { href: "/dashboard/register", label: "Cash Register", icon: Receipt },
      ],
    },
    {
      title: "Menu & QR",
      items: [
        { href: "/dashboard/menu", label: "Menu", icon: UtensilsCrossed },
        { href: "/dashboard/inventory", label: "Inventory (BOM)", icon: Package },
        {
          href: "/dashboard/tables",
          label: serviceType === "quick_service" ? "Store QR Code" : "QR Codes",
          icon: QrCode,
        },
      ],
    },
    {
      title: "Customers & Offers",
      items: [
        { href: "/dashboard/customers", label: "Customers", icon: ContactRound },
        {
          href: "/dashboard/promotions",
          label: "Offers",
          icon: Megaphone,
          locked: !hasOffersPlan || !promotionsFeatureEnabled,
        },
        { href: "/dashboard/coupons", label: "Coupons", icon: Ticket },
        { href: "/dashboard/feedback", label: "Customer Reviews", icon: MessageSquare },
      ],
    },
    {
      title: "Insights & Team",
      items: [
        { href: "/dashboard/history", label: "Order History", icon: BarChart3 },
        { href: "/dashboard/analytics", label: "Analytics", icon: TrendingUp },
        { href: "/dashboard/staff", label: "Staff Panel", icon: Users },
      ],
    },
    {
      title: "System",
      items: [
        { href: "/dashboard/notifications", label: "Notifications", icon: Bell },
        { href: "/dashboard/settings", label: "Settings", icon: Settings },
      ],
    },
  ];

  // Bottom nav shows a subset of most-used links (5 max for mobile)
  const bottomNavLinks = [
    ...(serviceType !== "quick_service" ? [{ href: "/dashboard", label: "Tables", icon: LayoutGrid }] : []),
    { href: "/dashboard/menu", label: "Menu", icon: UtensilsCrossed },
    { href: "/dashboard/orders", label: "Orders", icon: ClipboardList },
    { href: "/dashboard/analytics", label: "Analytics", icon: TrendingUp },
    ...(serviceType === "quick_service" ? [{ href: "/dashboard/settings", label: "Settings", icon: Settings }] : []),
  ];

  async function handleSignOut() {
    const supabase = createClient();
    await supabase.auth.signOut();
    router.push("/login");
    router.refresh();
  }

  return (
    <>
      {/* ===== DESKTOP SIDEBAR (md and above) ===== */}
      <aside className="hidden md:flex w-60 bg-white dark:bg-[#111113] border-r border-gray-200 dark:border-zinc-800/50 flex-col flex-shrink-0 transition-colors duration-200">
        {/* Branding */}
        <div className="px-5 py-5 border-b border-gray-100 dark:border-zinc-800/50">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 bg-brand-600 rounded-lg flex items-center justify-center text-white font-bold text-xs tracking-tight flex-shrink-0">
              QR
            </div>
            <div className="min-w-0 flex-1">
              {franchiseHotels.length > 1 ? (
                <div className="relative group">
                  <select 
                    className="w-full appearance-none bg-transparent font-semibold text-sm text-gray-900 dark:text-white truncate leading-tight pr-5 cursor-pointer focus:outline-none"
                    value={hotelId}
                    onChange={(e) => {
                      document.cookie = `active_hotel_id=${e.target.value}; path=/; max-age=31536000`;
                      window.location.reload();
                    }}
                  >
                    {franchiseHotels.map(h => (
                      <option key={h.id} value={h.id} className="text-black">
                        {h.name}{h.address ? ` (${h.address})` : ''}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="w-3 h-3 text-gray-400 absolute right-0 top-1/2 -translate-y-1/2 pointer-events-none group-hover:text-gray-600 dark:group-hover:text-gray-300" />
                </div>
              ) : (
                <p className="font-semibold text-sm text-gray-900 dark:text-white truncate leading-tight">{hotelName}</p>
              )}
              <div className="flex items-center gap-1.5 mt-0.5">
                <div 
                  className={cn("w-1.5 h-1.5 rounded-full flex-shrink-0", 
                    printerStatus === "connected" ? "bg-emerald-500 shadow-[0_0_4px_rgba(16,185,129,0.5)]" : 
                    printerStatus === "connecting" ? "bg-amber-500 animate-pulse" : 
                    printerStatus === "error" ? "bg-red-500" : "bg-gray-300 dark:bg-zinc-600")}
                />
                <p className="text-[11px] text-gray-400 dark:text-zinc-500 leading-tight">Admin Panel</p>
              </div>
            </div>
          </div>
        </div>

        {/* Navigation */}
        <nav className="flex-1 p-3 space-y-4 overflow-y-auto">
          {navGroups.map((group) => (
            <div key={group.title} className="space-y-0.5">
              <p className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-gray-400 dark:text-zinc-500">
                {group.title}
              </p>
              {group.items.map((link) => {
                const active =
                  link.href === "/dashboard"
                    ? pathname === "/dashboard"
                    : pathname.startsWith(link.href);
                return (
                  <Link
                    key={link.href}
                    href={link.href}
                    target={link.target}
                    prefetch={true}
                    className={cn(
                      "flex items-center justify-between gap-2 px-3 py-2 rounded-md text-sm font-medium transition-all duration-100",
                      active
                        ? "bg-brand-50 text-brand-700 dark:bg-brand-500/10 dark:text-brand-400"
                        : "text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-gray-100"
                    )}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <link.icon className={cn("w-4 h-4 flex-shrink-0", active ? "text-brand-600 dark:text-brand-400" : "text-gray-400 dark:text-zinc-500")} />
                      <span className="truncate">{link.label}</span>
                    </span>
                    {link.locked && (
                      <Lock className="w-3.5 h-3.5 text-amber-500 flex-shrink-0" aria-label="Locked" />
                    )}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>

        {/* Footer */}
        <div className="p-3 border-t border-gray-100 dark:border-zinc-800/50 space-y-0.5">
          {mounted && (
            <button
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              className="flex items-center gap-2.5 px-3 py-2 rounded-md text-sm font-medium text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-gray-100 w-full transition-all duration-100"
            >
              {theme === "dark" ? <Sun className="w-4 h-4 text-gray-400 dark:text-zinc-500 flex-shrink-0" /> : <Moon className="w-4 h-4 text-gray-400 dark:text-zinc-500 flex-shrink-0" />}
              {theme === "dark" ? "Light Mode" : "Dark Mode"}
            </button>
          )}
          <button
            onClick={handleSignOut}
            className="flex items-center gap-2.5 px-3 py-2 rounded-md text-sm font-medium text-gray-600 hover:bg-red-50 hover:text-red-600 dark:text-zinc-400 dark:hover:bg-red-500/[0.08] dark:hover:text-red-400 w-full transition-all duration-100"
          >
            <LogOut className="w-4 h-4 flex-shrink-0" />
            Sign out
          </button>
        </div>
      </aside>

      {/* ===== MOBILE TOP HEADER (below md) ===== */}
      <header className="md:hidden fixed top-0 left-0 right-0 z-30 bg-white dark:bg-[#111113] border-b border-gray-200 dark:border-zinc-800/50 flex items-center justify-between px-4 h-14 transition-colors duration-200">
        <div className="flex items-center gap-2.5">
          <div className="w-7 h-7 bg-brand-600 rounded-md flex items-center justify-center text-white font-bold text-[10px] flex-shrink-0">
            QR
          </div>
          <div>
            <p className="font-semibold text-sm text-gray-900 dark:text-white truncate max-w-[150px] leading-tight">{hotelName}</p>
            <div className="flex items-center gap-1.5 mt-0.5">
              <div 
                className={cn("w-1.5 h-1.5 rounded-full flex-shrink-0", 
                  printerStatus === "connected" ? "bg-emerald-500 shadow-[0_0_4px_rgba(16,185,129,0.5)]" : 
                  printerStatus === "connecting" ? "bg-amber-500 animate-pulse" : 
                  printerStatus === "error" ? "bg-red-500" : "bg-gray-300 dark:bg-zinc-600")}
              />
              <p className="text-[10px] text-gray-400 dark:text-zinc-500 leading-tight">Admin Panel</p>
            </div>
          </div>
        </div>
        <button
          onClick={() => setMobileMenuOpen(true)}
          className="p-2 rounded-md text-gray-500 dark:text-zinc-400 hover:bg-gray-100 dark:hover:bg-zinc-800 transition"
          aria-label="Open menu"
        >
          <Menu className="w-5 h-5" />
        </button>
      </header>

      {/* ===== MOBILE FULL MENU SHEET (slide-in) ===== */}
      {mobileMenuOpen && (
        <>
          {/* Backdrop */}
          <div
            className="md:hidden fixed inset-0 z-40 bg-black/30 backdrop-blur-sm"
            onClick={() => setMobileMenuOpen(false)}
          />
          {/* Sheet */}
          <div className="md:hidden fixed top-0 right-0 h-full w-72 bg-white dark:bg-[#111113] z-50 shadow-2xl flex flex-col border-l border-gray-200 dark:border-zinc-800/50 transition-colors duration-200">
            <div className="px-4 py-4 border-b border-gray-100 dark:border-zinc-800/50 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-7 h-7 bg-brand-600 rounded-md flex items-center justify-center text-white font-bold text-[10px] flex-shrink-0">
                  QR
                </div>
                <div className="min-w-0 flex-1">
                  {franchiseHotels.length > 1 ? (
                    <div className="relative group">
                      <select 
                        className="w-full appearance-none bg-transparent font-semibold text-sm text-gray-900 dark:text-white truncate leading-tight pr-5 cursor-pointer focus:outline-none"
                        value={hotelId}
                        onChange={(e) => {
                          document.cookie = `active_hotel_id=${e.target.value}; path=/; max-age=31536000`;
                          window.location.reload();
                        }}
                      >
                        {franchiseHotels.map(h => (
                          <option key={h.id} value={h.id} className="text-black">
                            {h.name}{h.address ? ` (${h.address})` : ''}
                          </option>
                        ))}
                      </select>
                      <ChevronDown className="w-3 h-3 text-gray-400 absolute right-0 top-1/2 -translate-y-1/2 pointer-events-none group-hover:text-gray-600 dark:group-hover:text-gray-300" />
                    </div>
                  ) : (
                    <p className="font-semibold text-sm text-gray-900 dark:text-white truncate max-w-[160px] leading-tight">{hotelName}</p>
                  )}
                  <p className="text-[10px] text-gray-400 dark:text-zinc-500 leading-tight">Admin Panel</p>
                </div>
              </div>
              <button
                onClick={() => setMobileMenuOpen(false)}
                className="p-1.5 rounded-md text-gray-400 hover:bg-gray-100 dark:hover:bg-zinc-800 transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <nav className="flex-1 p-3 space-y-4 overflow-y-auto">
              {navGroups.map((group) => (
                <div key={group.title} className="space-y-0.5">
                  <p className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-gray-400 dark:text-zinc-500">
                    {group.title}
                  </p>
                  {group.items.map((link) => {
                    const active =
                      link.href === "/dashboard"
                        ? pathname === "/dashboard"
                        : pathname.startsWith(link.href);
                    return (
                      <Link
                        key={link.href}
                        href={link.href}
                        target={link.target}
                        onClick={() => setMobileMenuOpen(false)}
                        className={cn(
                          "flex items-center justify-between gap-2 px-3 py-2.5 rounded-md text-sm font-medium transition-all duration-100",
                          active
                            ? "bg-brand-50 text-brand-700 dark:bg-brand-500/10 dark:text-brand-400"
                            : "text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-gray-100"
                        )}
                      >
                        <span className="flex items-center gap-2.5 min-w-0">
                          <link.icon className={cn("w-4 h-4 flex-shrink-0", active ? "text-brand-600 dark:text-brand-400" : "text-gray-400 dark:text-zinc-500")} />
                          <span className="truncate">{link.label}</span>
                        </span>
                        {link.locked && (
                          <Lock className="w-3.5 h-3.5 text-amber-500 flex-shrink-0" aria-label="Locked" />
                        )}
                      </Link>
                    );
                  })}
                </div>
              ))}
            </nav>

            <div className="p-3 border-t border-gray-100 dark:border-zinc-800/50 space-y-0.5">
              {mounted && (
                <button
                  onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
                  className="flex items-center gap-2.5 px-3 py-2.5 rounded-md text-sm font-medium text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-gray-100 w-full transition"
                >
                  {theme === "dark" ? <Sun className="w-4 h-4 text-gray-400 dark:text-zinc-500" /> : <Moon className="w-4 h-4 text-gray-400 dark:text-zinc-500" />}
                  {theme === "dark" ? "Light Mode" : "Dark Mode"}
                </button>
              )}
              <button
                onClick={() => { setMobileMenuOpen(false); handleSignOut(); }}
                className="flex items-center gap-2.5 px-3 py-2.5 rounded-md text-sm font-medium text-gray-600 hover:bg-red-50 hover:text-red-600 dark:text-zinc-400 dark:hover:bg-red-500/[0.08] dark:hover:text-red-400 w-full transition"
              >
                <LogOut className="w-4 h-4" />
                Sign out
              </button>
            </div>
          </div>
        </>
      )}

      {/* ===== MOBILE BOTTOM NAV BAR (below md) ===== */}
      <nav className="md:hidden fixed bottom-0 left-0 right-0 z-30 bg-white dark:bg-[#111113] border-t border-gray-200 dark:border-zinc-800/50 flex items-center justify-around h-16 px-1 transition-colors duration-200">
        {bottomNavLinks.map((link) => {
          const active =
            link.href === "/dashboard"
              ? pathname === "/dashboard"
              : pathname.startsWith(link.href);
          return (
            <Link
              key={link.href}
              href={link.href}
              className={cn(
                "flex flex-col items-center justify-center gap-1 px-3 py-1.5 rounded-lg transition flex-1 max-w-[72px]",
                active
                  ? "text-brand-600 dark:text-brand-400"
                  : "text-gray-400 dark:text-zinc-500"
              )}
            >
              <link.icon className="w-5 h-5" />
              <span className="text-[9px] font-semibold">{link.label}</span>
            </Link>
          );
        })}
        {/* More button triggers full sheet */}
        <button
          onClick={() => setMobileMenuOpen(true)}
          className="flex flex-col items-center justify-center gap-1 px-3 py-1.5 rounded-lg text-gray-400 dark:text-zinc-500 transition flex-1 max-w-[72px]"
        >
          <Menu className="w-5 h-5" />
          <span className="text-[9px] font-semibold">More</span>
        </button>
      </nav>
    </>
  );
}
