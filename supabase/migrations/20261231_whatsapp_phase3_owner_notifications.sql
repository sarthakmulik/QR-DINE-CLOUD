BEGIN;

ALTER TABLE public.platform_settings
  ADD COLUMN IF NOT EXISTS auto_suspend_enabled BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS public.owner_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id UUID REFERENCES public.hotels(id) ON DELETE SET NULL,
  hotel_name_snapshot TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (
    event_type IN (
      'signup',
      'plan_change',
      'payment_received',
      'due_7d',
      'due_3d',
      'due_1d',
      'overdue',
      'announcement'
    )
  ),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key TEXT NOT NULL UNIQUE,
  dashboard_read_at TIMESTAMPTZ,
  email_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (email_status IN ('pending', 'sent', 'skipped', 'failed')),
  email_sent_at TIMESTAMPTZ,
  email_error TEXT,
  whatsapp_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (whatsapp_status IN ('pending', 'sent', 'manual_sent', 'skipped', 'failed')),
  whatsapp_sent_at TIMESTAMPTZ,
  whatsapp_manual_sent_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_owner_notifications_hotel_created
  ON public.owner_notifications (hotel_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_owner_notifications_unread
  ON public.owner_notifications (hotel_id, created_at DESC)
  WHERE dashboard_read_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_owner_notifications_whatsapp_queue
  ON public.owner_notifications (whatsapp_status, created_at DESC);

ALTER TABLE public.owner_notifications ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.owner_notifications FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.owner_notifications TO service_role;

COMMIT;
