create extension if not exists pg_net with schema extensions;

select cron.unschedule(jobid)
from cron.job
where jobname = 'qbit-support-mail-sync';

select cron.schedule(
  'qbit-support-mail-sync',
  '* * * * *',
  $job$
    select net.http_post(
      url := 'https://jtxyzfjgspnmzlvztjqx.supabase.co/functions/v1/qbit-support',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'apikey', 'sb_publishable_s6GXW0tRJR9vo2T2VdPH7Q_otjhGunV'
      ),
      body := '{"action":"cron_sync"}'::jsonb,
      timeout_milliseconds := 55000
    );
  $job$
);
