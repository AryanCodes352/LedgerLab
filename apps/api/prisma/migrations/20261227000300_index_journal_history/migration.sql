BEGIN;

CREATE INDEX journal_entries_status_posted_at_id_idx
  ON public.journal_entries (status, posted_at, id);

DROP INDEX public.journal_entries_status_posted_at_idx;

COMMIT;
