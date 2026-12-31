-- Revert application code before running this rollback.
BEGIN;

DROP TABLE IF EXISTS public.owner_notifications;

ALTER TABLE public.platform_settings
  DROP COLUMN IF EXISTS auto_suspend_enabled;

COMMIT;
