"use client";

import useSWR from "swr";
import { Bell, Check, CheckCheck, Mail } from "lucide-react";

interface OwnerNotificationItem {
  id: string;
  event_type: string;
  title: string;
  body: string;
  dashboard_read_at: string | null;
  email_status: string;
  created_at: string;
}

const fetcher = async (url: string) => {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) return { notifications: [], unreadCount: 0 };
  return res.json();
};

export default function DashboardNotificationsPage() {
  const { data, isLoading, mutate } = useSWR<{
    notifications: OwnerNotificationItem[];
    unreadCount: number;
  }>("/api/hotel/notifications", fetcher, { revalidateOnFocus: true });

  const notifications = data?.notifications || [];
  const unreadCount = data?.unreadCount || 0;

  async function markOne(id: string) {
    await fetch("/api/hotel/notifications", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    mutate();
  }

  async function markAll() {
    await fetch("/api/hotel/notifications", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ markAll: true }),
    });
    mutate();
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2">
            <Bell className="w-6 h-6 text-brand-600" />
            Notifications
          </h1>
          <p className="text-sm text-gray-500 dark:text-zinc-400">
            Account updates, plan changes, payment receipts, and renewal reminders.
          </p>
        </div>

        {unreadCount > 0 && (
          <button
            type="button"
            onClick={markAll}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-gray-900 text-white dark:bg-zinc-100 dark:text-zinc-900 text-xs font-bold hover:opacity-90"
          >
            <CheckCheck className="w-4 h-4" />
            Mark all as read ({unreadCount})
          </button>
        )}
      </div>

      {isLoading ? (
        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-8 text-center text-sm text-gray-500">
          Loading notifications...
        </div>
      ) : notifications.length === 0 ? (
        <div className="bg-white dark:bg-[#16161A] border border-gray-200 dark:border-zinc-800 rounded-2xl p-10 text-center space-y-2">
          <Bell className="w-8 h-8 mx-auto text-gray-400" />
          <p className="text-sm font-semibold text-gray-800 dark:text-zinc-200">
            No notifications yet
          </p>
          <p className="text-xs text-gray-500 dark:text-zinc-400">
            Plan changes, payments, and renewal notices for your restaurant will appear here.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {notifications.map((n) => {
            const isUnread = !n.dashboard_read_at;
            return (
              <div
                key={n.id}
                className={`rounded-2xl border p-4 transition-colors ${
                  isUnread
                    ? "bg-amber-50/70 border-amber-200 dark:bg-amber-950/20 dark:border-amber-800/70"
                    : "bg-white border-gray-200 dark:bg-[#16161A] dark:border-zinc-800"
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-sm text-gray-900 dark:text-zinc-100">
                        {n.title}
                      </span>
                      <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-zinc-300">
                        {n.event_type.replace(/_/g, " ")}
                      </span>
                      {n.email_status === "sent" && (
                        <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                          <Mail className="w-3 h-3" /> Emailed
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-gray-700 dark:text-zinc-300">{n.body}</p>
                    <p className="text-xs text-gray-400">
                      {new Date(n.created_at).toLocaleString("en-IN")}
                    </p>
                  </div>

                  {isUnread ? (
                    <button
                      type="button"
                      onClick={() => markOne(n.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-gray-900 text-white dark:bg-zinc-100 dark:text-zinc-900 text-xs font-semibold"
                    >
                      <Check className="w-3.5 h-3.5" />
                      Mark read
                    </button>
                  ) : (
                    <span className="text-xs font-medium text-gray-400">Read</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
