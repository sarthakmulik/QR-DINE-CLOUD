"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { formatINR } from "@/lib/utils";
import { ClientDate } from "@/components/ui/client-date";
import { ErasureRequestsPanel } from "@/components/admin/erasure-requests-panel";
import {
  Building2,
  IndianRupee,
  Plus,
  AlertTriangle,
  CheckCircle,
  Megaphone,
  TrendingUp,
  ShoppingCart,
  History,
} from "lucide-react";

interface AuditLog {
  id: string;
  hotel_id: string | null;
  user_id: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  details: any;
  created_at: string;
  hotels?: { name: string };
}

interface Broadcast {
  id: string;
  message: string;
  type: string;
  is_active: boolean;
  created_at: string;
}

interface Payment {
  id: string;
  hotel_id: string;
  amount: number;
  payment_date: string;
  method: string;
  notes: string | null;
}

interface Hotel {
  id: string;
  name: string;
  ownerName: string;
  ownerEmail: string;
  ownerPhone: string;
  plan: string;
  serviceType: string;
  status: string;
  billingAmount: number;
  lastPaymentDate: string | null;
  nextDueDate: string | null;
  loginEmail: string;
  whatsappProviderType?: "platform" | "custom";
  whatsappBillEnabled?: boolean;
  whatsappConnectionStatus?: "disconnected" | "connected" | "needs_pin" | "error";
  whatsappDisplayPhone?: string | null;
  whatsappPhoneNumberId?: string | null;
  whatsappWabaId?: string | null;
  whatsappAccessTokenSet?: boolean;
  whatsappPaused?: boolean;
  whatsappPromotionsEnabled?: boolean;
  whatsappTemplatesStatus?: Record<string, { name: string; status: string; error?: string | null }>;
}

interface Stats {
  totalHotels: number;
  activeHotels: number;
  totalMRR: number;
  overdueHotels: number;
  totalOrdersProcessed: number;
  platformGrossVolume: number;
  atRiskHotelsList: {
    id: string;
    name: string;
    ownerName: string;
    ownerEmail: string;
    ownerPhone: string;
  }[];
}

export default function AdminPage() {
  const router = useRouter();
  const [hotels, setHotels] = useState<Hotel[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [broadcasts, setBroadcasts] = useState<Broadcast[]>([]);
  const [showCreate, setShowCreate] = useState(false);
  const [showAuditLogs, setShowAuditLogs] = useState(false);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [organizations, setOrganizations] = useState<{id: string, name: string}[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState({
    name: "",
    ownerName: "",
    ownerEmail: "",
    ownerPhone: "",
    plan: "basic",
    serviceType: "dine_in",
    billingAmount: "",
    useGoogleOAuth: false,
    organizationId: "",
  });
  const [createResult, setCreateResult] = useState<string | null>(null);
  const [newBroadcast, setNewBroadcast] = useState({ message: "", type: "info", sendViaWhatsapp: false });

  const [billingHotel, setBillingHotel] = useState<Hotel | null>(null);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [newPayment, setNewPayment] = useState({ amount: "", method: "upi", notes: "" });
  const [whatsappUsage, setWhatsappUsage] = useState<
    Record<string, { platform: number; custom: number; accepted?: number; delivered?: number; failed?: number }>
  >({});
  const [waAssistHotel, setWaAssistHotel] = useState<Hotel | null>(null);
  const [waAssistForm, setWaAssistForm] = useState({
    accessToken: "",
    phoneNumberId: "",
    wabaId: "",
    twoStepPin: "",
    testPhone: "",
  });
  const [waAssistBusy, setWaAssistBusy] = useState(false);
  const [waAssistFeedback, setWaAssistFeedback] = useState<string | null>(null);
  const [platformSettings, setPlatformSettings] = useState<{
    whatsapp_phone_number_id?: string | null;
    whatsapp_api_key_set?: boolean;
    whatsapp_rate?: number;
    whatsapp_promotions_feature_enabled?: boolean;
    whatsapp_promotions_env_locked?: boolean;
  }>({ whatsapp_phone_number_id: null, whatsapp_api_key_set: false, whatsapp_promotions_feature_enabled: false });
  const [ownerNotifications, setOwnerNotifications] = useState<Array<{
    id: string;
    hotel_id: string | null;
    hotel_name_snapshot: string;
    event_type: string;
    title: string;
    body: string;
    dashboard_read_at: string | null;
    email_status: string;
    whatsapp_status: string;
    waMeUrl: string | null;
    created_at: string;
  }>>([]);
  const [autoSuspendEnabled, setAutoSuspendEnabled] = useState(false);
  const [showPlatformModal, setShowPlatformModal] = useState(false);
  const [platformForm, setPlatformForm] = useState({
    whatsapp_phone_number_id: "",
    whatsapp_access_token: "",
    whatsapp_rate: "0",
    whatsapp_promotions_feature_enabled: false,
    password: "",
  });

  async function loadData() {
    const [hotelsRes, statsRes, broadcastsRes, whatsappRes, platformRes, orgsRes, ownerNotifsRes] = await Promise.all([
      fetch("/api/admin/hotels"),
      fetch("/api/admin/stats"),
      fetch("/api/admin/broadcasts"),
      fetch("/api/admin/whatsapp-usage"),
      fetch("/api/admin/platform-settings"),
      fetch("/api/admin/organizations"),
      fetch("/api/admin/owner-notifications"),
    ]);
    setHotels(await hotelsRes.json());
    if (orgsRes && orgsRes.ok) setOrganizations(await orgsRes.json());
    setStats(await statsRes.json());
    if (broadcastsRes.ok) {
      setBroadcasts(await broadcastsRes.json());
    }
    if (whatsappRes.ok) {
      setWhatsappUsage(await whatsappRes.json());
    }
    if (ownerNotifsRes.ok) {
      const nData = await ownerNotifsRes.json();
      setOwnerNotifications(nData.notifications || []);
      setAutoSuspendEnabled(Boolean(nData.autoSuspendEnabled));
    }
    if (platformRes.ok) {
      const data = await platformRes.json();
      setPlatformSettings(data);
      setPlatformForm({ 
        whatsapp_phone_number_id: data?.whatsapp_phone_number_id || "",
        whatsapp_access_token: "", 
        whatsapp_rate: data?.whatsapp_rate !== undefined ? String(data.whatsapp_rate) : "0",
        whatsapp_promotions_feature_enabled: Boolean(data?.whatsapp_promotions_feature_enabled),
        password: "" 
      });
    }
    setLoading(false);
  }

  useEffect(() => {
    loadData();
  }, []);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    const res = await fetch("/api/admin/hotels", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...form,
        billingAmount: parseFloat(form.billingAmount),
      }),
    });
    const data = await res.json();
    if (res.ok) {
      const creds = data.credentials;
      if (creds.loginEmail) {
        setCreateResult(
          `Hotel created! Login: ${creds.loginEmail} / Password: ${creds.password}`
        );
      } else {
        setCreateResult(creds.message);
      }
      setShowCreate(false);
      setForm({
        name: "",
        ownerName: "",
        ownerEmail: "",
        ownerPhone: "",
        plan: "basic",
        serviceType: "dine_in",
        billingAmount: "",
        useGoogleOAuth: false,
        organizationId: "",
      });
      loadData();
    }
  }

  async function toggleStatus(hotel: Hotel) {
    const newStatus = hotel.status === "active" ? "paused" : "active";
    await fetch(`/api/admin/hotels/${hotel.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: newStatus }),
    });
    loadData();
  }

  async function handleDelete() {
    if (!deleteId) return;
    const res = await fetch(`/api/admin/hotels/${deleteId}`, { method: "DELETE" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(data.error || "Failed to delete hotel");
      setDeleteId(null);
      return;
    }
    setDeleteId(null);
    loadData();
  }

  async function openBilling(hotel: Hotel) {
    setBillingHotel(hotel);
    setNewPayment({ amount: hotel.billingAmount.toString(), method: "upi", notes: "" });
    const res = await fetch(`/api/admin/hotels/${hotel.id}/payments`);
    if (res.ok) {
      setPayments(await res.json());
    }
  }

  async function handleRecordPayment(e: React.FormEvent) {
    e.preventDefault();
    if (!billingHotel) return;
    const res = await fetch(`/api/admin/hotels/${billingHotel.id}/payments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...newPayment, amount: Number(newPayment.amount) }),
    });
    if (res.ok) {
      alert("Payment recorded and next due date extended by 30 days!");
      setBillingHotel(null);
      loadData();
    } else {
      alert("Failed to record payment");
    }
  }

  async function loadAuditLogs() {
    const res = await fetch("/api/admin/audit-logs");
    if (res.ok) setAuditLogs(await res.json());
    setShowAuditLogs(true);
  }

  async function handleImpersonate(hotelId: string) {
    const res = await fetch("/api/admin/impersonate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hotelId }),
    });
    if (res.ok) {
      router.push("/dashboard");
    } else {
      alert("Failed to impersonate hotel");
    }
  }

  async function handleCreateBroadcast(e: React.FormEvent) {
    e.preventDefault();
    
    const payload = { message: newBroadcast.message, type: newBroadcast.type };
    
    const res = await fetch("/api/admin/broadcasts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (newBroadcast.sendViaWhatsapp) {
      await fetch("/api/admin/broadcast-whatsapp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: newBroadcast.message }),
      });
    }

    if (res.ok) {
      setNewBroadcast({ message: "", type: "info", sendViaWhatsapp: false });
      loadData();
    }
  }

  async function toggleBroadcastStatus(id: string, currentStatus: boolean) {
    await fetch(`/api/admin/broadcasts/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ is_active: !currentStatus }),
    });
    loadData();
  }

  async function deleteBroadcast(id: string) {
    if (!confirm("Delete broadcast?")) return;
    await fetch(`/api/admin/broadcasts/${id}`, { method: "DELETE" });
    loadData();
  }

  async function handleSavePlatformSettings(e: React.FormEvent) {
    e.preventDefault();
    const res = await fetch("/api/admin/platform-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...platformForm,
        whatsapp_rate: parseFloat(platformForm.whatsapp_rate)
      }),
    });
    const data = await res.json();
    if (res.ok) {
      alert("Platform settings saved securely!");
      setShowPlatformModal(false);
      setPlatformForm({
        whatsapp_phone_number_id: platformForm.whatsapp_phone_number_id,
        whatsapp_access_token: "",
        whatsapp_rate: platformForm.whatsapp_rate,
        whatsapp_promotions_feature_enabled: platformForm.whatsapp_promotions_feature_enabled,
        password: "",
      });
      loadData();
    } else {
      alert(data.error || "Failed to save settings");
    }
  }

  if (loading) {
    return <div className="text-center py-12 text-gray-500">Loading...</div>;
  }

  return (
    <div className="space-y-8">
      {createResult && (
        <div className="bg-green-50 border border-green-200 text-green-800 px-4 py-3 rounded-lg">
          {createResult}
          <button
            className="ml-4 text-green-600 underline text-sm"
            onClick={() => setCreateResult(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-6 gap-4">
        <StatCard
          icon={<Building2 className="w-5 h-5 text-brand-600" />}
          label="Total Hotels"
          value={stats?.totalHotels ?? 0}
        />
        <StatCard
          icon={<CheckCircle className="w-5 h-5 text-green-600" />}
          label="Active Hotels"
          value={stats?.activeHotels ?? 0}
        />
        <StatCard
          icon={<IndianRupee className="w-5 h-5 text-blue-600" />}
          label="Total MRR"
          value={formatINR(stats?.totalMRR ?? 0)}
        />
        <StatCard
          icon={<ShoppingCart className="w-5 h-5 text-purple-600" />}
          label="Total Orders"
          value={(stats?.totalOrdersProcessed ?? 0).toLocaleString()}
        />
        <StatCard
          icon={<TrendingUp className="w-5 h-5 text-emerald-600" />}
          label="Gross Volume"
          value={formatINR(stats?.platformGrossVolume ?? 0)}
        />
        <StatCard
          icon={<AlertTriangle className="w-5 h-5 text-red-600" />}
          label="Overdue Subscriptions"
          value={stats?.overdueHotels ?? 0}
        />
      </div>

      <div className="flex flex-wrap justify-between items-center gap-3">
        <h2 className="text-xl font-semibold">All Hotels</h2>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={loadAuditLogs}>
            <History className="w-4 h-4 mr-2" />
            Audit Logs
          </Button>
          <Button onClick={() => setShowCreate(true)}>
            <Plus className="w-4 h-4 mr-2" />
            Create Hotel
          </Button>
        </div>
      </div>

      <div className="bg-white dark:bg-zinc-900 rounded-xl shadow-sm border border-gray-200 dark:border-zinc-800">
        <div className="overflow-x-auto">
        <table className="w-full min-w-[900px] text-sm">
          <thead className="bg-gray-50 dark:bg-zinc-900/50 border-b border-gray-200 dark:border-zinc-800">
            <tr>
              <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">
                Hotel Name
              </th>
              <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">
                Owner
              </th>
              <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">
                Plan
              </th>
              <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">
                Type
              </th>
              <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">
                Status
              </th>
              <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">
                Last Payment
              </th>
              <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">
                Next Due
              </th>
              <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">
                Total Due
              </th>
              <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">
                WhatsApp
              </th>
              <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">
                Actions
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
            {hotels.map((hotel) => (
              <tr key={hotel.id} className="hover:bg-gray-50 dark:hover:bg-zinc-800/30">
                <td className="px-4 py-3 font-medium text-gray-900 dark:text-zinc-100">{hotel.name}</td>
                <td className="px-4 py-3">
                  <div className="text-gray-900 dark:text-zinc-100">{hotel.ownerName}</div>
                  <div className="text-xs text-gray-500">{hotel.ownerEmail}</div>
                </td>
                <td className="px-4 py-3">
                  <select
                    value={hotel.plan?.toLowerCase() || "basic"}
                    onChange={async (e) => {
                      const newPlan = e.target.value;
                      setHotels((prev) =>
                        prev.map((h) => (h.id === hotel.id ? { ...h, plan: newPlan } : h))
                      );
                      try {
                        const res = await fetch(`/api/admin/hotels/${hotel.id}/plan`, {
                          method: "PATCH",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ plan: newPlan }),
                        });
                        if (!res.ok) {
                          const errData = await res.json();
                          alert(errData.error || "Failed to update plan");
                          loadData();
                        } else {
                          loadData();
                        }
                      } catch {
                        alert("Failed to update plan due to network error");
                        loadData();
                      }
                    }}
                    className="bg-transparent border border-gray-200 dark:border-zinc-700/80 rounded px-2 py-1 text-xs font-semibold focus:outline-none focus:ring-1 focus:ring-brand-500 text-gray-700 dark:text-zinc-300"
                  >
                    <option value="basic">Basic</option>
                    <option value="pro">Pro</option>
                    <option value="elite">Elite</option>
                  </select>
                </td>
                <td className="px-4 py-3 text-sm text-gray-600 dark:text-zinc-400">
                  {hotel.serviceType === "quick_service" ? "Quick Service" : "Dine In"}
                </td>
                <td className="px-4 py-3">
                  <Badge
                    variant={
                      hotel.status as "active" | "paused" | "suspended"
                    }
                  >
                    {hotel.status}
                  </Badge>
                </td>
                <td className="px-4 py-3 dark:text-zinc-300"><ClientDate date={hotel.lastPaymentDate} /></td>
                <td className="px-4 py-3 dark:text-zinc-300"><ClientDate date={hotel.nextDueDate} /></td>
                <td className="px-4 py-3 font-medium dark:text-zinc-300">
                  {(() => {
                    const baseAmount = hotel.billingAmount || 0;
                    const rate = platformSettings?.whatsapp_rate || 0;
                    const waCost = (whatsappUsage[hotel.id]?.platform || 0) * rate;
                    const total = baseAmount + waCost;
                    return (
                      <div className="flex flex-col">
                        <span>{formatINR(total)}</span>
                        {waCost > 0 && <span className="text-[10px] text-gray-500 font-normal">Incl. {formatINR(waCost)} WA</span>}
                      </div>
                    );
                  })()}
                </td>
                <td className="px-4 py-3 dark:text-zinc-300">
                  <div className="flex flex-col gap-1 text-[11px]">
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge variant="secondary" className="text-[10px] px-1.5 py-0">
                        {hotel.whatsappProviderType === "custom" ? "My own" : "QR Dine"}
                      </Badge>
                      <Badge
                        variant={hotel.whatsappConnectionStatus === "connected" ? "active" : "suspended"}
                        className="text-[10px] px-1.5 py-0"
                      >
                        {hotel.whatsappConnectionStatus || "disconnected"}
                      </Badge>
                      {hotel.whatsappPaused && (
                        <Badge variant="suspended" className="text-[10px] px-1.5 py-0">
                          Paused
                        </Badge>
                      )}
                      <Badge
                        variant={
                          hotel.plan?.toLowerCase() !== "elite"
                            ? "secondary"
                            : hotel.whatsappPromotionsEnabled
                              ? "active"
                              : "secondary"
                        }
                        className="text-[10px] px-1.5 py-0"
                      >
                        {hotel.plan?.toLowerCase() !== "elite"
                          ? "Offers: Elite only"
                          : `Offers: ${hotel.whatsappPromotionsEnabled ? "ON" : "OFF"}`}
                      </Badge>
                    </div>
                    {hotel.whatsappTemplatesStatus?.bill?.status && (
                      <span className="text-[10px] text-gray-500">
                        Bill: {hotel.whatsappTemplatesStatus.bill.status}
                        {hotel.whatsappTemplatesStatus?.promo?.status
                          ? ` • Promo: ${hotel.whatsappTemplatesStatus.promo.status}`
                          : ""}
                      </span>
                    )}
                    {whatsappUsage[hotel.id] && (
                      <span className="text-[10px] text-gray-500">
                        {(whatsappUsage[hotel.id].accepted || 0) + (whatsappUsage[hotel.id].delivered || 0)} sent •{" "}
                        {whatsappUsage[hotel.id].failed || 0} failed
                        {whatsappUsage[hotel.id].platform > 0 && platformSettings?.whatsapp_rate
                          ? ` • ${formatINR(whatsappUsage[hotel.id].platform * platformSettings.whatsapp_rate)}`
                          : ""}
                      </span>
                    )}
                  </div>
                </td>
                <td className="px-4 py-3">
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setWaAssistHotel(hotel);
                        setWaAssistFeedback(null);
                        setWaAssistForm({
                          accessToken: "",
                          phoneNumberId: hotel.whatsappPhoneNumberId || "",
                          wabaId: hotel.whatsappWabaId || "",
                          twoStepPin: "",
                          testPhone: hotel.ownerPhone || "",
                        });
                      }}
                    >
                      WA Setup
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={async () => {
                        const res = await fetch(`/api/admin/hotels/${hotel.id}/whatsapp`, {
                          method: "PATCH",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ paused: !hotel.whatsappPaused }),
                        });
                        if (res.ok) loadData();
                      }}
                    >
                      {hotel.whatsappPaused ? "Resume WA" : "Pause WA"}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={hotel.plan?.toLowerCase() !== "elite"}
                      title={
                        hotel.plan?.toLowerCase() !== "elite"
                          ? "WhatsApp Offers per-hotel switch works only on the Elite plan."
                          : undefined
                      }
                      onClick={async () => {
                        const res = await fetch(`/api/admin/hotels/${hotel.id}/whatsapp`, {
                          method: "PATCH",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ promotionsEnabled: !hotel.whatsappPromotionsEnabled }),
                        });
                        if (res.ok) {
                          loadData();
                        } else {
                          const err = await res.json().catch(() => ({}));
                          alert(err?.error || "Could not update Offers switch.");
                        }
                      }}
                    >
                      {hotel.plan?.toLowerCase() !== "elite"
                        ? "Offers (Elite only)"
                        : hotel.whatsappPromotionsEnabled
                          ? "Disable Offers"
                          : "Enable Offers"}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => openBilling(hotel)}
                    >
                      Billing
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => handleImpersonate(hotel.id)}
                      title="Login to this hotel's dashboard"
                    >
                      Login As
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => toggleStatus(hotel)}
                    >
                      {hotel.status === "active" ? "Pause" : "Activate"}
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() => setDeleteId(hotel.id)}
                    >
                      Delete
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
            {hotels.length === 0 && (
              <tr>
                <td colSpan={10} className="px-4 py-8 text-center text-gray-500">
                  No hotels yet. Create your first hotel account.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        </div>
      </div>

      <div className="mt-12 space-y-6">
        <div className="flex items-center gap-2">
          <Megaphone className="w-5 h-5 text-brand-600" />
          <h2 className="text-xl font-semibold">System Broadcasts</h2>
        </div>
        
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="md:col-span-1 bg-white dark:bg-[#16161A] p-5 rounded-xl border border-gray-200 dark:border-zinc-800">
            <h3 className="font-medium mb-4">Create New Broadcast</h3>
            <form onSubmit={handleCreateBroadcast} className="space-y-4">
              <div>
                <label className="block text-sm mb-1">Message</label>
                <textarea
                  required
                  value={newBroadcast.message}
                  onChange={(e) => setNewBroadcast({ ...newBroadcast, message: e.target.value })}
                  className="w-full border rounded-lg px-3 py-2 dark:bg-zinc-900 dark:border-zinc-800"
                  rows={3}
                />
              </div>
              <div>
                <label className="block text-sm mb-1">Type</label>
                <select
                  value={newBroadcast.type}
                  onChange={(e) => setNewBroadcast({ ...newBroadcast, type: e.target.value })}
                  className="w-full border rounded-lg px-3 py-2 dark:bg-zinc-900 dark:border-zinc-800"
                >
                  <option value="info">Info (Blue)</option>
                  <option value="warning">Warning (Yellow)</option>
                  <option value="success">Success (Green)</option>
                  <option value="error">Error (Red)</option>
                </select>
              </div>
              <div className="flex items-center gap-2 pb-2">
                <input 
                  type="checkbox" 
                  id="waBroadcast" 
                  checked={newBroadcast.sendViaWhatsapp}
                  onChange={(e) => setNewBroadcast({ ...newBroadcast, sendViaWhatsapp: e.target.checked })}
                  className="rounded border-gray-300 dark:border-zinc-700"
                />
                <label htmlFor="waBroadcast" className="text-sm font-medium">Send via WhatsApp</label>
              </div>
              <Button type="submit" className="w-full">Publish</Button>
            </form>
          </div>

          <div className="md:col-span-2 space-y-4">
            {broadcasts.length === 0 ? (
              <div className="text-gray-500 text-sm">No broadcasts yet.</div>
            ) : (
              broadcasts.map(b => (
                <div key={b.id} className="bg-white dark:bg-[#16161A] p-4 rounded-xl border border-gray-200 dark:border-zinc-800 flex justify-between items-start gap-4">
                  <div>
                    <div className="flex items-center gap-2 mb-1">
                      <Badge variant={b.is_active ? "active" : "suspended"}>{b.is_active ? "Active" : "Inactive"}</Badge>
                      <span className="text-xs text-gray-500 uppercase tracking-wider">{b.type}</span>
                      <span className="text-xs text-gray-500"><ClientDate date={b.created_at} /></span>
                    </div>
                    <p className="text-sm dark:text-zinc-300">{b.message}</p>
                  </div>
                  <div className="flex flex-col gap-2 shrink-0">
                    <Button size="sm" variant="secondary" onClick={() => toggleBroadcastStatus(b.id, b.is_active)}>
                      {b.is_active ? "Deactivate" : "Activate"}
                    </Button>
                    <Button size="sm" variant="danger" onClick={() => deleteBroadcast(b.id)}>Delete</Button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      <div className="mt-12 space-y-6">
        <div className="flex items-center gap-2">
          <AlertTriangle className="w-5 h-5 text-red-600" />
          <h2 className="text-xl font-semibold">At-Risk Hotels (0 Orders in 7 days)</h2>
        </div>
        
        <div className="bg-white dark:bg-[#16161A] rounded-xl border border-gray-200 dark:border-zinc-800 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 dark:bg-zinc-900/50 border-b border-gray-200 dark:border-zinc-800">
              <tr>
                <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">Hotel Name</th>
                <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">Owner</th>
                <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">Contact</th>
                <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
              {stats?.atRiskHotelsList?.length === 0 ? (
                <tr><td colSpan={4} className="px-4 py-8 text-center text-gray-500">All active hotels are generating orders!</td></tr>
              ) : (
                stats?.atRiskHotelsList?.map(h => (
                  <tr key={h.id} className="hover:bg-red-50 dark:hover:bg-red-900/10">
                    <td className="px-4 py-3 font-medium text-gray-900 dark:text-zinc-100">{h.name}</td>
                    <td className="px-4 py-3 text-gray-900 dark:text-zinc-300">{h.ownerName}</td>
                    <td className="px-4 py-3">
                      <div className="text-gray-900 dark:text-zinc-300">{h.ownerPhone}</div>
                      <div className="text-xs text-gray-500">{h.ownerEmail}</div>
                    </td>
                    <td className="px-4 py-3">
                      <Button size="sm" variant="secondary" onClick={() => handleImpersonate(h.id)}>Investigate</Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="mt-12 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Megaphone className="w-5 h-5 text-emerald-600" />
            <h2 className="text-xl font-semibold">Owner Alerts &amp; WhatsApp Desk</h2>
          </div>
          <Badge variant={autoSuspendEnabled ? "active" : "secondary"}>
            Auto-Suspend: {autoSuspendEnabled ? "ON" : "OFF (Safe)"}
          </Badge>
        </div>

        <div className="bg-white dark:bg-[#16161A] rounded-xl border border-gray-200 dark:border-zinc-800 overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 dark:bg-zinc-900/50 border-b border-gray-200 dark:border-zinc-800">
              <tr>
                <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">Hotel &amp; Event</th>
                <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">Message</th>
                <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">Channels</th>
                <th className="text-left px-4 py-3 font-medium text-gray-600 dark:text-zinc-300">WhatsApp Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
              {ownerNotifications.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-4 py-8 text-center text-gray-500">
                    No owner lifecycle alerts yet.
                  </td>
                </tr>
              ) : (
                ownerNotifications.slice(0, 25).map((n) => (
                  <tr key={n.id} className="hover:bg-gray-50 dark:hover:bg-zinc-900/40">
                    <td className="px-4 py-3 align-top">
                      <div className="font-semibold text-gray-900 dark:text-zinc-100">
                        {n.hotel_name_snapshot}
                      </div>
                      <div className="text-xs text-gray-500 uppercase tracking-wider mt-0.5">
                        {n.event_type.replace(/_/g, " ")}
                      </div>
                      <div className="text-[11px] text-gray-400 mt-0.5">
                        <ClientDate date={n.created_at} />
                      </div>
                    </td>
                    <td className="px-4 py-3 align-top max-w-sm">
                      <div className="font-medium text-gray-900 dark:text-zinc-100">{n.title}</div>
                      <p className="text-xs text-gray-600 dark:text-zinc-400 mt-0.5">{n.body}</p>
                    </td>
                    <td className="px-4 py-3 align-top">
                      <div className="flex flex-col gap-1 text-xs">
                        <span>Dashboard: {n.dashboard_read_at ? "Read" : "Unread"}</span>
                        <span>Email: {n.email_status}</span>
                        <span>WhatsApp: {n.whatsapp_status}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 align-top">
                      <div className="flex flex-wrap gap-2">
                        {n.waMeUrl ? (
                          <a
                            href={n.waMeUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                          >
                            Send on WhatsApp
                          </a>
                        ) : (
                          <span className="text-xs text-gray-400">Invalid phone</span>
                        )}
                        {n.whatsapp_status !== "manual_sent" && n.whatsapp_status !== "sent" && (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={async () => {
                              const res = await fetch(`/api/admin/owner-notifications/${n.id}`, {
                                method: "PATCH",
                              });
                              if (res.ok) loadData();
                            }}
                          >
                            Mark Sent
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <ErasureRequestsPanel />

      <div className="mt-12 space-y-6">
        <div className="flex items-center gap-2">
          <AlertTriangle className="w-5 h-5 text-purple-600" />
          <h2 className="text-xl font-semibold">Platform API Integrations</h2>
        </div>
        
        <div className="bg-white dark:bg-[#16161A] p-5 rounded-xl border border-gray-200 dark:border-zinc-800 flex flex-col sm:flex-row justify-between sm:items-center gap-4">
            <div className="min-w-0">
              <h3 className="font-medium text-lg mb-1">Platform Settings</h3>
              <p className="text-sm text-gray-500 mb-2">
                Configure Global Meta WhatsApp Cloud API credentials, message rate, and platform-wide WhatsApp Offers switch.
              </p>
              <div className="flex flex-wrap items-center gap-2 mt-3">
                {platformSettings?.whatsapp_api_key_set && platformSettings?.whatsapp_phone_number_id ? (
                  <Badge variant="active">Meta API Configured</Badge>
                ) : (
                  <Badge variant="suspended">API Not configured</Badge>
                )}
                {platformSettings?.whatsapp_promotions_env_locked ? (
                  <Badge variant="suspended">Offers: Forced OFF by Env</Badge>
                ) : platformSettings?.whatsapp_promotions_feature_enabled ? (
                  <Badge variant="active">Offers Feature: Enabled</Badge>
                ) : (
                  <Badge variant="secondary">Offers Feature: Disabled</Badge>
                )}
                {platformSettings?.whatsapp_phone_number_id && (
                  <Badge variant="secondary">Phone ID: {platformSettings.whatsapp_phone_number_id}</Badge>
                )}
                {platformSettings?.whatsapp_rate !== undefined && (
                  <Badge variant="secondary">Rate: {formatINR(platformSettings.whatsapp_rate)} / msg</Badge>
                )}
              </div>
            </div>
          <Button onClick={() => setShowPlatformModal(true)} className="shrink-0">Manage Settings</Button>
        </div>
      </div>

      <Modal open={showCreate} onClose={() => setShowCreate(false)} title="Create Hotel Account">
        <form onSubmit={handleCreate} className="space-y-4">
          <Input label="Hotel Name" value={form.name} onChange={(v) => setForm({ ...form, name: v })} required />
          <Input label="Owner Name" value={form.ownerName} onChange={(v) => setForm({ ...form, ownerName: v })} required />
          <Input label="Owner Email" type="email" value={form.ownerEmail} onChange={(v) => setForm({ ...form, ownerEmail: v })} required />
          <Input label="Owner Phone" value={form.ownerPhone} onChange={(v) => setForm({ ...form, ownerPhone: v })} required />
          <div>
            <label className="block text-sm font-medium mb-1">Plan</label>
            <select
              value={form.plan}
              onChange={(e) => setForm({ ...form, plan: e.target.value.toLowerCase() })}
              className="w-full border rounded-lg px-3 py-2 dark:bg-zinc-900 dark:border-zinc-700/80"
            >
              <option value="basic">Basic</option>
              <option value="pro">Pro</option>
              <option value="elite">Elite</option>
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Service Type</label>
            <select
              value={form.serviceType}
              onChange={(e) => setForm({ ...form, serviceType: e.target.value })}
              className="w-full border rounded-lg px-3 py-2 dark:bg-zinc-900 dark:border-zinc-700/80"
            >
              <option value="dine_in">Dine In (Table Based)</option>
              <option value="quick_service">Quick Service (Pay First)</option>
            </select>
          </div>
          <Input label="Monthly Billing (INR)" type="number" value={form.billingAmount} onChange={(v) => setForm({ ...form, billingAmount: v })} required />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={form.useGoogleOAuth}
              onChange={(e) => setForm({ ...form, useGoogleOAuth: e.target.checked })}
            />
            Link owner&apos;s Gmail via OAuth (skip auto-generated credentials)
          </label>

          <div className="pt-4 mt-4 border-t border-gray-100 dark:border-zinc-800">
            <label className="block text-sm font-medium mb-1 text-indigo-600 dark:text-indigo-400">Franchise Assignment (Optional)</label>
            <select
              value={form.organizationId || ""}
              onChange={(e) => setForm({ ...form, organizationId: e.target.value })}
              className="w-full border border-indigo-200 dark:border-indigo-500/30 rounded-lg px-3 py-2 dark:bg-zinc-900 focus:outline-none focus:ring-2 focus:ring-indigo-500/50"
            >
              <option value="">Create as New Standalone Master Franchise</option>
              {organizations.map(org => (
                <option key={org.id} value={org.id}>Add as branch to: {org.name}</option>
              ))}
            </select>
            <p className="text-xs text-gray-400 mt-1.5 leading-tight">
              If an existing franchise is selected, a unique Branch Manager login will be generated, and the Master Franchise owner will instantly gain full access to this new branch.
            </p>
          </div>

          <Button type="submit" className="w-full mt-4">Create Hotel</Button>
        </form>
      </Modal>

      <Modal open={showAuditLogs} onClose={() => setShowAuditLogs(false)} title="Platform Audit Logs">
        <div className="space-y-4">
          <div className="max-h-[60vh] overflow-y-auto border dark:border-zinc-800 rounded-lg">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 dark:bg-zinc-900 sticky top-0">
                <tr>
                  <th className="text-left px-4 py-2 font-medium">Time</th>
                  <th className="text-left px-4 py-2 font-medium">Hotel</th>
                  <th className="text-left px-4 py-2 font-medium">Action</th>
                  <th className="text-left px-4 py-2 font-medium">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
                {auditLogs.map(log => (
                  <tr key={log.id}>
                    <td className="px-4 py-3 text-gray-500 whitespace-nowrap"><ClientDate date={log.created_at} /></td>
                    <td className="px-4 py-3">{log.hotels?.name || "Global"}</td>
                    <td className="px-4 py-3 font-medium">
                      <Badge variant={log.action.includes("DELETE") ? "suspended" : "active"}>
                        {log.action}
                      </Badge>
                    </td>
                    <td className="px-4 py-3 text-xs text-gray-500 max-w-xs truncate">
                      {JSON.stringify(log.details)}
                    </td>
                  </tr>
                ))}
                {auditLogs.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-4 py-8 text-center text-gray-500">No logs found.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </Modal>

        <Modal open={!!billingHotel} onClose={() => setBillingHotel(null)} title={`Billing Ledger - ${billingHotel?.name}`}>
          <div className="space-y-6">
            <div className="bg-blue-50 text-blue-800 p-4 rounded-lg text-sm border border-blue-200">
              <strong>Billing Cycle:</strong> <ClientDate date={billingHotel?.lastPaymentDate} /> to <ClientDate date={billingHotel?.nextDueDate} /><br/>
              <div className="mt-2 space-y-1">
                <div className="flex justify-between">
                  <span>Base Subscription:</span>
                  <span>{formatINR(billingHotel?.billingAmount || 0)}</span>
                </div>
                {billingHotel && whatsappUsage[billingHotel.id]?.platform > 0 && platformSettings?.whatsapp_rate ? (
                  <div className="flex justify-between text-blue-700/80">
                    <span>WhatsApp Usage ({whatsappUsage[billingHotel.id].platform} msgs @ {formatINR(platformSettings.whatsapp_rate)}):</span>
                    <span>{formatINR(whatsappUsage[billingHotel.id].platform * platformSettings.whatsapp_rate)}</span>
                  </div>
                ) : null}
                <div className="flex justify-between font-semibold pt-1 border-t border-blue-200 mt-1">
                  <span>Total Due:</span>
                  <span>{formatINR((billingHotel?.billingAmount || 0) + (billingHotel && platformSettings?.whatsapp_rate ? (whatsappUsage[billingHotel.id]?.platform || 0) * platformSettings.whatsapp_rate : 0))}</span>
                </div>
              </div>
            </div>

          <div>
            <h3 className="font-semibold mb-3">Record New Payment</h3>
            <form onSubmit={handleRecordPayment} className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <Input label="Amount (INR)" type="number" value={newPayment.amount} onChange={(v) => setNewPayment({ ...newPayment, amount: v })} required />
                <div>
                  <label className="block text-sm font-medium mb-1">Method</label>
                  <select
                    value={newPayment.method}
                    onChange={(e) => setNewPayment({ ...newPayment, method: e.target.value })}
                    className="w-full border rounded-lg px-3 py-2 dark:bg-zinc-900 dark:border-zinc-700/80"
                  >
                    <option value="upi">UPI / Online</option>
                    <option value="bank_transfer">Bank Transfer</option>
                    <option value="cash">Cash</option>
                  </select>
                </div>
              </div>
              <Input label="Notes (Optional)" value={newPayment.notes} onChange={(v) => setNewPayment({ ...newPayment, notes: v })} />
              <Button type="submit" className="w-full">Record Payment & Extend Subscription</Button>
            </form>
          </div>

          <div>
            <h3 className="font-semibold mb-3">Payment History</h3>
            <div className="max-h-64 overflow-y-auto border dark:border-zinc-800 rounded-lg">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 dark:bg-zinc-900 sticky top-0">
                  <tr>
                    <th className="text-left px-4 py-2 font-medium">Date</th>
                    <th className="text-left px-4 py-2 font-medium">Amount</th>
                    <th className="text-left px-4 py-2 font-medium">Method</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
                  {payments.map(p => (
                    <tr key={p.id}>
                      <td className="px-4 py-2 text-gray-500"><ClientDate date={p.payment_date} /></td>
                      <td className="px-4 py-2 font-medium">{formatINR(p.amount)}</td>
                      <td className="px-4 py-2 uppercase text-xs">{p.method}</td>
                    </tr>
                  ))}
                  {payments.length === 0 && (
                    <tr>
                      <td colSpan={3} className="px-4 py-4 text-center text-gray-500">No payment history found.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </Modal>

      <Modal open={!!deleteId} onClose={() => setDeleteId(null)} title="Delete Hotel">
        <p className="text-gray-600 mb-4">
          Are you sure you want to delete this hotel? This action cannot be undone.
          All tables, menus, and order history will be permanently removed.
        </p>
        <div className="flex gap-3 justify-end">
          <Button variant="secondary" onClick={() => setDeleteId(null)}>Cancel</Button>
          <Button variant="danger" onClick={handleDelete}>Delete Hotel</Button>
        </div>
      </Modal>

      <Modal open={showPlatformModal} onClose={() => { setShowPlatformModal(false); setPlatformForm({ ...platformForm, password: "" }); }} title="Secure Platform Settings">
        <form onSubmit={handleSavePlatformSettings} className="space-y-4">
          <p className="text-sm text-gray-500 mb-4">
            These are global platform API keys. Enter your Super Admin password to verify your identity and save changes.
          </p>
          <div>
            <label className="block text-sm font-medium mb-1">Meta Phone Number ID</label>
            <input
              type="text"
              autoComplete="off"
              value={platformForm.whatsapp_phone_number_id}
              onChange={(e) => setPlatformForm({ ...platformForm, whatsapp_phone_number_id: e.target.value })}
              placeholder="e.g. 123456789012345"
              className="w-full border rounded-lg px-3 py-2 dark:bg-zinc-900 dark:border-zinc-700/80 font-mono text-sm"
            />
          </div>
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-sm font-medium">Meta Access Token</label>
              {platformSettings?.whatsapp_api_key_set && (
                <span className="text-[11px] font-semibold text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full">
                  Token Configured
                </span>
              )}
            </div>
            <input
              type="password"
              autoComplete="new-password"
              value={platformForm.whatsapp_access_token}
              onChange={(e) => setPlatformForm({ ...platformForm, whatsapp_access_token: e.target.value })}
              placeholder={platformSettings?.whatsapp_api_key_set ? "•••••••••••••••• (Saved — leave blank to keep current)" : "Paste your Meta permanent Access Token"}
              className="w-full border rounded-lg px-3 py-2 dark:bg-zinc-900 dark:border-zinc-700/80 font-mono text-sm"
            />
            <p className="text-[11px] text-gray-500 mt-1">
              Encrypted server-side with AES-256-GCM and never returned to the browser.
            </p>
          </div>
            <div>
              <label className="block text-sm font-medium mb-1">WhatsApp Message Rate (₹)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={platformForm.whatsapp_rate}
                onChange={(e) => setPlatformForm({ ...platformForm, whatsapp_rate: e.target.value })}
                placeholder="0.80"
                className="w-full border rounded-lg px-3 py-2 dark:bg-zinc-900 dark:border-zinc-700/80"
              />
              <p className="text-xs text-gray-500 mt-1">
                This rate will be used to calculate billing cost for Platform messages.
              </p>
            </div>
            <div className="rounded-xl border border-gray-200 dark:border-zinc-800 p-3.5 space-y-1.5">
              <label className="flex items-start gap-2.5 text-sm font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(platformForm.whatsapp_promotions_feature_enabled)}
                  onChange={(e) =>
                    setPlatformForm({
                      ...platformForm,
                      whatsapp_promotions_feature_enabled: e.target.checked,
                    })
                  }
                  className="mt-0.5 h-4 w-4 rounded text-emerald-600"
                />
                <span>
                  Enable WhatsApp Offers across the platform
                  <span className="block text-xs font-normal text-gray-500 mt-0.5">
                    Restaurants also need Offers turned on individually (or can be toggled per hotel in the table above).
                  </span>
                </span>
              </label>
              {platformSettings?.whatsapp_promotions_env_locked && (
                <p className="text-xs text-amber-600 dark:text-amber-400">
                  Note: WHATSAPP_PROMOTIONS_ENABLED=false is set in server environment variables and keeps Offers turned off until removed.
                </p>
              )}
            </div>
            <hr className="border-gray-100 dark:border-zinc-800 my-4" />
          <Input 
            label="Super Admin Password" 
            type="password"
            value={platformForm.password} 
            onChange={(v) => setPlatformForm({ ...platformForm, password: v })} 
            required 
          />
          <Button type="submit" className="w-full">Save Settings Securely</Button>
        </form>
      </Modal>

      <Modal
        open={!!waAssistHotel}
        onClose={() => {
          setWaAssistHotel(null);
          setWaAssistFeedback(null);
        }}
        title={waAssistHotel ? `WhatsApp Setup — ${waAssistHotel.name}` : "WhatsApp Setup"}
      >
        {waAssistHotel && (
          <div className="space-y-4 text-sm">
            <p className="text-xs text-gray-500">
              Assist this hotel in connecting Mode A (&ldquo;My own WhatsApp&rdquo;). Tokens are encrypted server-side and never displayed back.
            </p>
            <div>
              <label className="block text-xs font-semibold mb-1">
                Meta Access Token {waAssistHotel.whatsappAccessTokenSet ? "(Saved — leave blank to keep)" : ""}
              </label>
              <input
                type="password"
                autoComplete="new-password"
                value={waAssistForm.accessToken}
                onChange={(e) => setWaAssistForm({ ...waAssistForm, accessToken: e.target.value })}
                placeholder={waAssistHotel.whatsappAccessTokenSet ? "•••••••••••• (Saved)" : "Paste permanent Meta token"}
                className="w-full border rounded-lg px-3 py-2 text-sm dark:bg-zinc-900 dark:border-zinc-700 font-mono"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold mb-1">Phone Number ID</label>
                <input
                  type="text"
                  value={waAssistForm.phoneNumberId}
                  onChange={(e) => setWaAssistForm({ ...waAssistForm, phoneNumberId: e.target.value })}
                  placeholder="1551530704707159"
                  className="w-full border rounded-lg px-3 py-2 text-sm dark:bg-zinc-900 dark:border-zinc-700 font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">WhatsApp Business Account ID</label>
                <input
                  type="text"
                  value={waAssistForm.wabaId}
                  onChange={(e) => setWaAssistForm({ ...waAssistForm, wabaId: e.target.value })}
                  placeholder="102938475610293"
                  className="w-full border rounded-lg px-3 py-2 text-sm dark:bg-zinc-900 dark:border-zinc-700 font-mono"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">6-digit Two-Step PIN (only if already set in Meta)</label>
              <input
                type="password"
                maxLength={6}
                value={waAssistForm.twoStepPin}
                onChange={(e) => setWaAssistForm({ ...waAssistForm, twoStepPin: e.target.value.replace(/\D/g, "").slice(0, 6) })}
                placeholder="Optional 6-digit PIN"
                className="w-full sm:w-48 border rounded-lg px-3 py-2 text-sm dark:bg-zinc-900 dark:border-zinc-700 font-mono"
              />
            </div>
            {waAssistFeedback && (
              <p className="text-xs font-medium text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 rounded-lg px-3 py-2">
                {waAssistFeedback}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                disabled={waAssistBusy}
                onClick={async () => {
                  setWaAssistBusy(true);
                  setWaAssistFeedback(null);
                  try {
                    const res = await fetch(`/api/admin/hotels/${waAssistHotel.id}/whatsapp`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        action: "connect",
                        accessToken: waAssistForm.accessToken.trim() || undefined,
                        phoneNumberId: waAssistForm.phoneNumberId.trim(),
                        wabaId: waAssistForm.wabaId.trim(),
                        twoStepPin: waAssistForm.twoStepPin.trim() || undefined,
                      }),
                    });
                    const d = await res.json();
                    if (!res.ok || !d?.ok) {
                      setWaAssistFeedback(d?.error || "Connection failed");
                    } else {
                      const tpls = Object.values(d?.whatsapp?.templatesStatus || {}) as Array<{ status?: string }>;
                      const anyFailed =
                        Boolean(d?.hasTemplateErrors) ||
                        tpls.some((t) => !t || t.status === "ERROR" || t.status === "REJECTED" || t.status === "MISSING");
                      setWaAssistFeedback(
                        anyFailed
                          ? "Connected WhatsApp number, but one or more templates failed — check template status."
                          : "Connected & templates synced!"
                      );
                      setWaAssistForm((p) => ({ ...p, accessToken: "", twoStepPin: "" }));
                      loadData();
                    }
                  } finally {
                    setWaAssistBusy(false);
                  }
                }}
              >
                {waAssistBusy ? "Working..." : "Connect Hotel WhatsApp"}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={waAssistBusy}
                onClick={async () => {
                  setWaAssistBusy(true);
                  setWaAssistFeedback(null);
                  try {
                    const res = await fetch(`/api/admin/hotels/${waAssistHotel.id}/whatsapp`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ action: "refresh" }),
                    });
                    const d = await res.json();
                    setWaAssistFeedback(res.ok ? "Status refreshed from Meta." : d?.error || "Refresh failed");
                    if (res.ok) loadData();
                  } finally {
                    setWaAssistBusy(false);
                  }
                }}
              >
                Refresh Templates
              </Button>
            </div>
            <div className="pt-2 border-t border-gray-100 dark:border-zinc-800 flex gap-2">
              <input
                type="tel"
                value={waAssistForm.testPhone}
                onChange={(e) => setWaAssistForm({ ...waAssistForm, testPhone: e.target.value })}
                placeholder="Test phone (+91...)"
                className="flex-1 border rounded-lg px-3 py-1.5 text-xs dark:bg-zinc-900 dark:border-zinc-700"
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={waAssistBusy || !waAssistForm.testPhone.trim()}
                onClick={async () => {
                  setWaAssistBusy(true);
                  setWaAssistFeedback(null);
                  try {
                    const res = await fetch(`/api/admin/hotels/${waAssistHotel.id}/whatsapp`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ action: "test", phoneNumber: waAssistForm.testPhone.trim() }),
                    });
                    const d = await res.json();
                    setWaAssistFeedback(d?.note || d?.error || (res.ok ? "Test sent" : "Test failed"));
                    if (res.ok) loadData();
                  } finally {
                    setWaAssistBusy(false);
                  }
                }}
              >
                Send Test
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

function StatCard({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode;
  label: string;
  value: string | number;
}) {
  return (
    <div className="bg-white dark:bg-[#16161A] rounded-xl border p-5">
      <div className="flex items-center gap-3 mb-2">{icon}</div>
      <p className="text-2xl font-bold">{value}</p>
      <p className="text-sm text-gray-500">{label}</p>
    </div>
  );
}

function Input({
  label,
  value,
  onChange,
  type = "text",
  required,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  required?: boolean;
}) {
  return (
    <div>
      <label className="block text-sm font-medium mb-1">{label}</label>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        required={required}
        className="w-full border rounded-lg px-3 py-2"
      />
    </div>
  );
}
