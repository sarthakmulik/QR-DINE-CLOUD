"use client";

import useSWR from "swr";
import Link from "next/link";
import { Bell, Check } from "lucide-react";

interface OwnerNotificationItem {
  id: string;
  event_type: string;
  title: string;
  body: string;
  dashboard_read_at: string | null;
  created_at: string;
}

const fetcher = async (url: string) => {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) return { notifications: [], unreadCount: 0 };
  return res.json();
};

export function OwnerNotificationsBanner() {
  const { data, mutate } = useSWR<{ notifications: OwnerNotificationItem[]; unreadCount: number }>(
    "/api/hotel/notifications",
    fetcher,
    { refreshInterval: 60000, revalidateOnFocus: true }
  );

  const unread = (data?.notifications || []).filter((n) => !n.dashboard_read_at);
  if (unread.length === 0) return null;

  const latest = unread[0];

  async function markRead(id: string) {
    await fetch("/api/hotel/notifications", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    mutate();
  }

  return (
    <div className="mb-4 rounded-2xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/90 dark:bg-amber-950/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-start gap-3 min-w-0">
        <div className="mt-0.5 w-8 h-8 rounded-xl bg-amber-100 dark:bg-amber-900/60 flex items-center justify-center flex-shrink-0">
          <Bell className="w-4 h-4 text-amber-700 dark:text-amber-300" />
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-bold text-amber-950 dark:text-amber-100">
              {latest.title}
            </span>
            {unread.length > 1 && (
              <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-200/80 text-amber-900 dark:bg-amber-900 dark:text-amber-200">
                +{unread.length - 1} more
              </span>
            )}
          </div>
          <p className="text-xs text-amber-900/90 dark:text-amber-200/90 line-clamp-2">
            {latest.body}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2 flex-shrink-0">
        <Link
          href="/dashboard/notifications"
          className="text-xs font-semibold text-amber-900 dark:text-amber-200 hover:underline px-2 py-1"
        >
          View all
        </Link>
        <button
          type="button"
          onClick={() => markRead(latest.id)}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-amber-900 text-white hover:bg-amber-800 text-xs font-semibold"
        >
          <Check className="w-3.5 h-3.5" />
          Mark read
        </button>
      </div>
    </div>
  );
}
