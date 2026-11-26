-- Waiting territoryBilling jobs inserted with the column default keep only
-- insert time + 14 days, so pg-boss maintenance can archive one before its
-- start. Give every waiting one pg-boss's own retention (start + 14 days).
UPDATE pgboss.job
SET keepuntil = GREATEST(startafter, now()) + interval '14 days'
WHERE name = 'territoryBilling' AND state IN ('created', 'retry')
  AND keepuntil < GREATEST(startafter, now()) + interval '14 days';
