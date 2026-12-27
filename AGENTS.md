# LedgerLab

- Use simulated INR paise only. Deploy only to the explicitly approved free plans after verifying workspace quotas and billing safeguards. Keep other projects untouched.
- Use TypeScript `bigint`, PostgreSQL `bigint`, exact SQL aggregates and decimal integer strings at JSON boundaries. Keep monetary amounts out of JavaScript `number`.
- Post one journal inside an interactive transaction. Create the draft, write its lines and switch it to `POSTED`. Keep the accounting checks and projection in PostgreSQL.
- Keep ordered account locks. Test changes to the write path with real PostgreSQL connections under contention.
- Never edit posted journal rows or ledger lines. Corrections append exact inverse journals.
- Run migrations as the owner and application queries as the dedicated runtime role. Check privilege assumptions with that role.
- Keep raw SQL invariants in versioned Prisma migrations and preserve them in later schema changes.
- Run `npm test`, `npm run lint`, `npm run typecheck`, `npm run format:check` and `npm run security` before reporting verification. Report only results actually observed.
