-- The charts read credit_events_5m, _1h and _1d, and their refresh policies from
-- 0001 refreshed only a recent window: the last 30 minutes, 3 hours and 3 days.
-- Nothing is refreshed while TimescaleDB's job scheduler is down (2.19 does not
-- restart a scheduler that stopped with an error until the database restarts).
-- When it is back, each policy refreshes its own window and moves the
-- aggregate's watermark past the time in between, which is never materialized
-- and reads as empty: usage charts then miss that time, and balance burn-downs,
-- which add up the whole ledger before their window, are off in every window.
--
-- Without a start offset, each run refreshes every period that TimescaleDB still
-- lists as out of date, however old, so the first run after an outage fills it.
-- Periods that are up to date are not recomputed, so runs cost what they did.
-- The end offsets and schedules stay the same.
--
-- A policy job that starts while this block runs takes its job lock and then
-- waits for the job table, which the block has changed: removing that job then
-- deadlocks. Undoing the block lets the job finish, and the block runs again.
DO $$
DECLARE
  attempts integer := 0;
BEGIN
  LOOP
    BEGIN
      PERFORM remove_continuous_aggregate_policy('credit_events_5m', if_exists => TRUE);
      PERFORM add_continuous_aggregate_policy('credit_events_5m',
        start_offset => NULL,
        end_offset => INTERVAL '1 minute',
        schedule_interval => INTERVAL '5 minutes');
      PERFORM remove_continuous_aggregate_policy('credit_events_1h', if_exists => TRUE);
      PERFORM add_continuous_aggregate_policy('credit_events_1h',
        start_offset => NULL,
        end_offset => INTERVAL '10 minutes',
        schedule_interval => INTERVAL '1 hour');
      PERFORM remove_continuous_aggregate_policy('credit_events_1d', if_exists => TRUE);
      PERFORM add_continuous_aggregate_policy('credit_events_1d',
        start_offset => NULL,
        end_offset => INTERVAL '1 hour',
        schedule_interval => INTERVAL '1 day');
      RETURN;
    EXCEPTION WHEN deadlock_detected THEN
      attempts := attempts + 1;
      IF attempts >= 10 THEN
        RAISE;
      END IF;
      RAISE LOG 'Credit aggregate refresh policies: deadlock with a starting policy job, trying again (attempt %)', attempts + 1;
      PERFORM pg_sleep(1);
    END;
  END LOOP;
END
$$;
