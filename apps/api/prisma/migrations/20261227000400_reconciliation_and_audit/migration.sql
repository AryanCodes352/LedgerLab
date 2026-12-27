BEGIN;

ALTER TABLE public.reconciliation_batches
  ADD COLUMN account_id uuid,
  ADD COLUMN from_date date,
  ADD COLUMN to_date date,
  ADD COLUMN idempotency_key varchar(128),
  ADD COLUMN request_hash varchar(64),
  ADD COLUMN summary jsonb,
  ADD CONSTRAINT reconciliation_batches_account_id_fkey
    FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT reconciliation_batches_scope_check CHECK (
    (
      account_id IS NULL AND from_date IS NULL AND to_date IS NULL
      AND idempotency_key IS NULL AND request_hash IS NULL AND summary IS NULL
    ) OR (
      account_id IS NOT NULL AND from_date IS NOT NULL AND to_date IS NOT NULL
      AND from_date < to_date AND idempotency_key IS NOT NULL
      AND idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$'
      AND request_hash IS NOT NULL AND request_hash ~ '^[0-9a-f]{64}$'
      AND (
        (status = 'PENDING' AND completed_at IS NULL AND summary IS NULL)
        OR (
          status = 'COMPLETED' AND completed_at IS NOT NULL
          AND summary IS NOT NULL AND jsonb_typeof(summary) = 'object'
        )
      )
    )
  );

CREATE UNIQUE INDEX reconciliation_batches_account_id_idempotency_key_key
  ON public.reconciliation_batches(account_id, idempotency_key);
CREATE INDEX reconciliation_batches_account_id_created_at_id_idx
  ON public.reconciliation_batches(account_id, created_at, id);

ALTER TABLE public.discrepancies ADD COLUMN ledger_overflow_paise text;
ALTER TABLE public.discrepancies ADD CONSTRAINT discrepancies_exact_ledger_amount_check
  CHECK (ledger_overflow_paise IS NULL OR (
    ledger_amount_paise IS NULL AND ledger_overflow_paise ~ '^-?[1-9][0-9]{0,39}$'
    AND ledger_overflow_paise::numeric NOT BETWEEN -9223372036854775808 AND 9223372036854775807
  ));
CREATE INDEX discrepancies_batch_id_id_idx ON public.discrepancies(batch_id, id);
CREATE INDEX discrepancies_batch_id_kind_id_idx ON public.discrepancies(batch_id, kind, id);
DROP INDEX public.discrepancies_batch_id_kind_idx;

CREATE FUNCTION public.guard_scoped_reconciliation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    IF EXISTS (
      SELECT 1 FROM public.reconciliation_batches
        WHERE account_id IS NOT NULL AND status = 'COMPLETED'
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'reconciliation_batch_immutable',
        MESSAGE = 'Completed reconciliation reports cannot be truncated';
    END IF;
    RETURN NULL;
  END IF;
  IF OLD.account_id IS NOT NULL AND OLD.status = 'COMPLETED' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'reconciliation_batch_immutable',
      MESSAGE = 'Completed reconciliation batches are immutable';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.guard_reconciliation_report()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  parent_id uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    parent_id := NEW.batch_id;
  ELSE
    parent_id := OLD.batch_id;
    IF TG_OP = 'UPDATE' AND NEW.batch_id IS DISTINCT FROM parent_id THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'reconciliation_report_batch_fixed',
        MESSAGE = 'Report rows cannot move between batches';
    END IF;
  END IF;

  PERFORM id FROM public.reconciliation_batches
    WHERE id = parent_id AND (account_id IS NULL OR status = 'PENDING')
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'reconciliation_report_immutable',
      MESSAGE = 'Report rows can only change before reconciliation completes';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_scoped_reconciliation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_reconciliation_report() FROM PUBLIC;

CREATE TRIGGER reconciliation_batch_guard
BEFORE UPDATE OR DELETE ON public.reconciliation_batches
FOR EACH ROW EXECUTE FUNCTION public.guard_scoped_reconciliation();

CREATE TRIGGER reconciliation_report_guard
BEFORE INSERT OR UPDATE OR DELETE ON public.discrepancies
FOR EACH ROW EXECUTE FUNCTION public.guard_reconciliation_report();

CREATE TRIGGER reconciliation_batch_no_truncate
BEFORE TRUNCATE ON public.reconciliation_batches
FOR EACH STATEMENT EXECUTE FUNCTION public.guard_scoped_reconciliation();

CREATE TRIGGER reconciliation_report_no_truncate
BEFORE TRUNCATE ON public.discrepancies
FOR EACH STATEMENT EXECUTE FUNCTION public.guard_scoped_reconciliation();

CREATE TYPE public."AuditAction" AS ENUM (
  'ACCOUNT_CREATED', 'JOURNAL_POSTED', 'JOURNAL_REVERSED', 'RECONCILIATION_COMPLETED'
);
CREATE TABLE public.audit_events (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  account_id uuid NOT NULL,
  action public."AuditAction" NOT NULL,
  actor varchar(63),
  journal_entry_id uuid,
  reconciliation_batch_id uuid,
  occurred_at timestamptz(3) NOT NULL,
  CONSTRAINT audit_event_subject_check CHECK (
    (action = 'ACCOUNT_CREATED' AND journal_entry_id IS NULL AND reconciliation_batch_id IS NULL)
    OR (action IN ('JOURNAL_POSTED', 'JOURNAL_REVERSED') AND journal_entry_id IS NOT NULL
      AND reconciliation_batch_id IS NULL)
    OR (action = 'RECONCILIATION_COMPLETED' AND journal_entry_id IS NULL
      AND reconciliation_batch_id IS NOT NULL)
  )
);

CREATE INDEX audit_events_account_id_occurred_at_id_idx
  ON public.audit_events(account_id, occurred_at, id);
CREATE UNIQUE INDEX audit_events_account_id_journal_entry_id_key
  ON public.audit_events(account_id, journal_entry_id);
CREATE UNIQUE INDEX audit_events_reconciliation_batch_id_key
  ON public.audit_events(reconciliation_batch_id);

CREATE FUNCTION public.append_audit_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_TABLE_NAME = 'accounts' THEN
    INSERT INTO public.audit_events (account_id, action, actor, occurred_at)
      VALUES (NEW.id, 'ACCOUNT_CREATED', session_user, NEW.created_at);
  ELSIF TG_TABLE_NAME = 'journal_entries' THEN
    INSERT INTO public.audit_events (account_id, action, actor, journal_entry_id, occurred_at)
      SELECT DISTINCT account_id,
        CASE WHEN NEW.reversal_of_id IS NULL THEN 'JOURNAL_POSTED'::public."AuditAction"
          ELSE 'JOURNAL_REVERSED'::public."AuditAction" END,
        session_user, NEW.id, NEW.posted_at
      FROM public.ledger_lines WHERE journal_entry_id = NEW.id;
  ELSE
    INSERT INTO public.audit_events (account_id, action, actor, reconciliation_batch_id, occurred_at)
      VALUES (NEW.account_id, 'RECONCILIATION_COMPLETED', session_user, NEW.id, NEW.completed_at);
  END IF;

  RETURN NULL;
END;
$$;

CREATE FUNCTION public.prevent_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'audit_events_immutable',
    MESSAGE = 'Audit history is append-only';
END;
$$;

REVOKE ALL ON FUNCTION public.append_audit_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.prevent_audit_mutation() FROM PUBLIC;

CREATE TRIGGER account_audit AFTER INSERT ON public.accounts
FOR EACH ROW EXECUTE FUNCTION public.append_audit_event();

CREATE TRIGGER journal_audit AFTER UPDATE ON public.journal_entries
FOR EACH ROW WHEN (OLD.status = 'DRAFT' AND NEW.status = 'POSTED')
EXECUTE FUNCTION public.append_audit_event();

CREATE TRIGGER reconciliation_audit AFTER UPDATE ON public.reconciliation_batches
FOR EACH ROW WHEN (OLD.status = 'PENDING' AND NEW.status = 'COMPLETED' AND NEW.account_id IS NOT NULL)
EXECUTE FUNCTION public.append_audit_event();

CREATE TRIGGER audit_events_no_mutation BEFORE UPDATE OR DELETE ON public.audit_events
FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_mutation();

CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON public.audit_events
FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_audit_mutation();

-- Trigger creation locks out writers until this backfill and the migration commit.
-- Existing rows have reliable timestamps but no recorded actor.
INSERT INTO public.audit_events (account_id, action, occurred_at)
  SELECT id, 'ACCOUNT_CREATED', created_at FROM public.accounts;
INSERT INTO public.audit_events (account_id, action, journal_entry_id, occurred_at)
  SELECT DISTINCT line.account_id,
    CASE WHEN journal.reversal_of_id IS NULL THEN 'JOURNAL_POSTED'::public."AuditAction"
      ELSE 'JOURNAL_REVERSED'::public."AuditAction" END,
    journal.id, journal.posted_at
  FROM public.journal_entries AS journal
  JOIN public.ledger_lines AS line ON line.journal_entry_id = journal.id
  WHERE journal.status = 'POSTED';

COMMIT;
