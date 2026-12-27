import type { PrismaClient } from '../generated/prisma/client.ts';

export async function runtimePolicy(db: PrismaClient) {
  const [policy] = await db.$queryRaw<
    { restricted: boolean; encrypted: boolean }[]
  >`
    SELECT (
      current_user = 'ledgerlab_runtime'
      AND NOT (role.rolsuper OR role.rolcreaterole OR role.rolcreatedb OR role.rolbypassrls)
      AND NOT pg_has_role(current_user, (
        SELECT relowner FROM pg_class WHERE oid = 'public.accounts'::regclass
      ), 'MEMBER')
      AND NOT has_schema_privilege(current_user, 'public', 'CREATE')
      AND NOT has_column_privilege(current_user, 'public.accounts', 'allow_overdraft', 'INSERT')
      AND NOT has_column_privilege(current_user, 'public.accounts', 'balance_paise', 'UPDATE')
      AND NOT has_table_privilege(current_user, 'public.audit_events', 'INSERT, UPDATE, DELETE, TRUNCATE')
    ) AS restricted,
    coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS encrypted
    FROM pg_roles AS role WHERE role.rolname = current_user
  `;
  return policy;
}
