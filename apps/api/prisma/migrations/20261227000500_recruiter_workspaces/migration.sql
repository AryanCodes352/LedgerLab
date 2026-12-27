BEGIN;

CREATE TABLE public.demo_workspaces (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at timestamptz(3) NOT NULL,
  retired_at timestamptz(3),
  write_requests integer NOT NULL DEFAULT 0,
  CONSTRAINT demo_workspace_write_budget CHECK (write_requests BETWEEN 0 AND 48)
);

ALTER TABLE public.accounts ADD COLUMN workspace_id uuid
  REFERENCES public.demo_workspaces(id) ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE public.journal_entries ADD COLUMN workspace_id uuid
  REFERENCES public.demo_workspaces(id) ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE UNIQUE INDEX accounts_workspace_id_code_key
  ON public.accounts(workspace_id, code) NULLS NOT DISTINCT;
DROP INDEX public.accounts_code_key;

CREATE INDEX accounts_workspace_id_id_idx ON public.accounts(workspace_id, id);
CREATE INDEX journal_entries_workspace_id_status_posted_at_id_idx
  ON public.journal_entries(workspace_id, status, posted_at, id);

CREATE FUNCTION public.enforce_line_workspace()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.accounts AS account CROSS JOIN public.journal_entries AS journal
    WHERE account.id = NEW.account_id AND journal.id = NEW.journal_entry_id
      AND account.workspace_id IS DISTINCT FROM journal.workspace_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ledger_line_workspace_matches',
      MESSAGE = 'Journal and account must be in the same workspace';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER ledger_line_workspace_guard
BEFORE INSERT OR UPDATE OF account_id, journal_entry_id ON public.ledger_lines
FOR EACH ROW EXECUTE FUNCTION public.enforce_line_workspace();

CREATE FUNCTION public.provision_demo_workspace(previous_id uuid)
RETURNS TABLE (id uuid, expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  workspace uuid;
  expiry timestamptz;
  funding uuid;
  reserve uuid;
  clearing uuid;
  opening uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(611014, 6);
  IF (SELECT count(*) FROM public.demo_workspaces) >= 256 OR
     (SELECT count(*) FROM public.demo_workspaces AS w
      WHERE w.created_at > statement_timestamp() - interval '1 hour') >= 12 THEN
    RAISE EXCEPTION USING ERRCODE = 'LL429', MESSAGE = 'Demo workspace capacity reached';
  END IF;

  IF previous_id IS NOT NULL THEN
    UPDATE public.demo_workspaces AS w SET retired_at = statement_timestamp()
    WHERE w.id = previous_id AND w.retired_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'LL410', MESSAGE = 'Demo workspace is already retired';
    END IF;
  END IF;

  INSERT INTO public.demo_workspaces AS w (expires_at)
  VALUES (statement_timestamp() + interval '1 hour') RETURNING w.id, w.expires_at
  INTO workspace, expiry;

  INSERT INTO public.accounts AS a (workspace_id, code, name, allow_overdraft)
    VALUES (workspace, 'DEMO_FUND', 'Simulation funding', true) RETURNING a.id INTO funding;
  INSERT INTO public.accounts AS a (workspace_id, code, name)
    VALUES (workspace, 'DEMO_RESERVE', 'Operating reserve') RETURNING a.id INTO reserve;
  INSERT INTO public.accounts AS a (workspace_id, code, name)
    VALUES (workspace, 'DEMO_CLEARING', 'Vendor clearing') RETURNING a.id INTO clearing;

  INSERT INTO public.journal_entries AS j (workspace_id, reference, memo)
    VALUES (workspace, 'DEMO-OPENING', 'Simulated opening allocation') RETURNING j.id INTO opening;
  INSERT INTO public.ledger_lines (journal_entry_id, account_id, direction, amount_paise)
    VALUES (opening, funding, 'DEBIT', 200000),
      (opening, reserve, 'CREDIT', 150000),
      (opening, clearing, 'CREDIT', 50000);
  UPDATE public.journal_entries AS j SET status = 'POSTED' WHERE j.id = opening;

  RETURN QUERY SELECT workspace, expiry;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_line_workspace() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.provision_demo_workspace(uuid) FROM PUBLIC;

COMMIT;
