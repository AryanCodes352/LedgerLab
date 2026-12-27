BEGIN;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM ledgerlab_runtime;
GRANT USAGE ON SCHEMA public TO ledgerlab_runtime;

REVOKE ALL PRIVILEGES ON TABLE
  public.accounts, public.journal_entries, public.ledger_lines,
  public.idempotency_keys, public.reconciliation_batches, public.discrepancies, public.audit_events,
  public.demo_workspaces
FROM PUBLIC, ledgerlab_runtime;

GRANT SELECT ON TABLE
  public.accounts, public.journal_entries, public.ledger_lines,
  public.idempotency_keys, public.reconciliation_batches, public.discrepancies, public.audit_events
TO ledgerlab_runtime;

GRANT INSERT (id, code, name, workspace_id) ON public.accounts TO ledgerlab_runtime;
GRANT INSERT (id, status, memo, reference, reversal_of_id, workspace_id), UPDATE (status)
ON public.journal_entries TO ledgerlab_runtime;
GRANT INSERT (id, journal_entry_id, account_id, direction, amount_paise)
ON public.ledger_lines TO ledgerlab_runtime;
GRANT INSERT (scope, key, request_hash), UPDATE (journal_entry_id)
ON public.idempotency_keys TO ledgerlab_runtime;
GRANT INSERT (account_id, from_date, to_date, format, source_name, idempotency_key, request_hash),
  UPDATE (status, completed_at, summary)
ON public.reconciliation_batches TO ledgerlab_runtime;
GRANT INSERT (batch_id, kind, reference, statement_amount_paise, ledger_amount_paise, ledger_overflow_paise, source_row)
ON public.discrepancies TO ledgerlab_runtime;
GRANT SELECT ON public.demo_workspaces TO ledgerlab_runtime;
GRANT UPDATE (write_requests) ON public.demo_workspaces TO ledgerlab_runtime;
GRANT EXECUTE ON FUNCTION public.provision_demo_workspace(uuid) TO ledgerlab_runtime;

COMMIT;
