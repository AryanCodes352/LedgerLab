BEGIN;

ALTER TABLE public.accounts
  ADD CONSTRAINT accounts_currency_inr CHECK (currency = 'INR'),
  ADD CONSTRAINT accounts_restricted_balance CHECK (allow_overdraft OR balance_paise >= 0);

ALTER TABLE public.journal_entries
  ADD CONSTRAINT journal_posted_timestamp CHECK ((status = 'POSTED') = (posted_at IS NOT NULL)),
  ADD CONSTRAINT journal_no_self_reversal CHECK (reversal_of_id IS DISTINCT FROM id);

ALTER TABLE public.ledger_lines
  ADD CONSTRAINT ledger_lines_positive_amount CHECK (amount_paise > 0);

ALTER TABLE public.idempotency_keys
  ADD CONSTRAINT idempotency_sha256_hex CHECK (request_hash ~ '^[0-9a-f]{64}$');

CREATE FUNCTION public.guard_ledger_line()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  parent_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.journal_entry_id IS DISTINCT FROM OLD.journal_entry_id THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ledger_line_fixed_journal',
      MESSAGE = 'A ledger line cannot move between journals';
  END IF;

  IF TG_OP = 'DELETE' THEN
    parent_id := OLD.journal_entry_id;
  ELSE
    parent_id := NEW.journal_entry_id;
  END IF;

  -- Write a new parent row version so a concurrent posting either sees this edit
  -- or fails serialization under a stronger isolation level.
  UPDATE public.journal_entries
    SET status = status
    WHERE id = parent_id AND status = 'DRAFT';

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ledger_line_draft_only',
      MESSAGE = 'Ledger lines can only change while their journal is a draft';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.guard_and_post_journal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  line_count bigint;
  net_paise numeric;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'journal_starts_draft',
        MESSAGE = 'A journal must start as a draft';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'POSTED' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'journal_immutable',
      MESSAGE = 'A posted journal cannot be changed or deleted';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NEW.status = 'DRAFT' THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'journal_posting_identity',
      MESSAGE = 'Journal identity cannot change during posting';
  END IF;

  -- SUM(bigint) returns numeric, so intermediate aggregates stay exact.
  SELECT count(*), sum(CASE direction WHEN 'CREDIT' THEN amount_paise ELSE -amount_paise END)
    INTO line_count, net_paise
    FROM public.ledger_lines
    WHERE journal_entry_id = OLD.id;

  IF line_count < 2 OR net_paise IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'journal_balanced_posting',
      MESSAGE = 'Posting requires at least two lines and equal debits and credits';
  END IF;

  IF NEW.reversal_of_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.journal_entries WHERE id = NEW.reversal_of_id AND status = 'POSTED'
    ) OR line_count <> (
      SELECT count(*) FROM public.ledger_lines WHERE journal_entry_id = NEW.reversal_of_id
    ) OR EXISTS (
      SELECT account_id, direction, amount_paise
        FROM public.ledger_lines WHERE journal_entry_id = OLD.id
      EXCEPT ALL
      SELECT account_id,
        CASE direction
          WHEN 'CREDIT' THEN 'DEBIT'::public."LedgerDirection"
          ELSE 'CREDIT'::public."LedgerDirection"
        END,
        amount_paise
        FROM public.ledger_lines WHERE journal_entry_id = NEW.reversal_of_id
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'journal_exact_reversal',
        MESSAGE = 'A reversal must exactly invert a posted journal';
    END IF;
  END IF;

  -- Acquire account locks in UUID order, including accounts whose net change is zero.
  -- NO KEY UPDATE remains compatible with foreign-key KEY SHARE locks on these rows.
  PERFORM account.id
    FROM public.accounts AS account
    WHERE EXISTS (
      SELECT 1 FROM public.ledger_lines
        WHERE journal_entry_id = OLD.id AND account_id = account.id
    )
    ORDER BY account.id
    FOR NO KEY UPDATE OF account;

  UPDATE public.accounts AS account
    SET balance_paise = (account.balance_paise + totals.delta_paise)::bigint
    FROM (
      SELECT account_id,
        sum(CASE direction WHEN 'CREDIT' THEN amount_paise ELSE -amount_paise END) AS delta_paise
        FROM public.ledger_lines
        WHERE journal_entry_id = OLD.id
        GROUP BY account_id
    ) AS totals
    WHERE account.id = totals.account_id;

  NEW.posted_at := statement_timestamp();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_ledger_line() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_and_post_journal() FROM PUBLIC;

CREATE FUNCTION public.prevent_ledger_truncate()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ledger_no_truncate',
    MESSAGE = 'Journal entries and ledger lines cannot be truncated';
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_ledger_truncate() FROM PUBLIC;

CREATE TRIGGER ledger_lines_draft_guard
BEFORE INSERT OR UPDATE OR DELETE ON public.ledger_lines
FOR EACH ROW EXECUTE FUNCTION public.guard_ledger_line();

CREATE TRIGGER journals_posting_guard
BEFORE INSERT OR UPDATE OR DELETE ON public.journal_entries
FOR EACH ROW EXECUTE FUNCTION public.guard_and_post_journal();

CREATE TRIGGER ledger_lines_no_truncate
BEFORE TRUNCATE ON public.ledger_lines
FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_ledger_truncate();

CREATE TRIGGER journals_no_truncate
BEFORE TRUNCATE ON public.journal_entries
FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_ledger_truncate();

COMMIT;
