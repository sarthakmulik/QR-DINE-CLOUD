-- Run manually in Supabase SQL Editor after enabling pg_cron, pg_net, and supabase_vault extensions.
-- Never commit real CRON_SECRET values into git.

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;
CREATE EXTENSION IF NOT EXISTS supabase_vault;

-- Store secrets ONLY in Vault (run manually once with real values):
-- SELECT vault.create_secret('https://qr-dine-cloud.vercel.app', 'qrdine_app_url');
-- SELECT vault.create_secret('<SAME_RANDOM_SECRET_AS_VERCEL_CRON_SECRET>', 'qrdine_cron_secret');

SELECT cron.unschedule('qrdine-whatsapp-worker')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'qrdine-whatsapp-worker');

-- Every-minute worker trigger; fails closed (performs zero HTTP calls) if either Vault secret is missing/empty.
SELECT cron.schedule(
  'qrdine-whatsapp-worker',
  '* * * * *',
  $$
  WITH cfg AS (
    SELECT
      NULLIF(TRIM((SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'qrdine_app_url' LIMIT 1)), '') AS app_url,
      NULLIF(TRIM((SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'qrdine_cron_secret' LIMIT 1)), '') AS cron_secret
  )
  SELECT
    net.http_post(
      url := RTRIM(cfg.app_url, '/') || '/api/cron/whatsapp-worker',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || cfg.cron_secret
      ),
      body := jsonb_build_object('source', 'pg_cron', 'triggered_at', NOW()),
      timeout_milliseconds := 30000
    )
  FROM cfg
  WHERE cfg.app_url IS NOT NULL
    AND cfg.cron_secret IS NOT NULL;
  $$
);
