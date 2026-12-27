import { redirect } from 'next/navigation';
import { Dashboard } from '../components/dashboard';
import { views, type View } from '../lib/ledger';
import { getSession } from '../lib/session';

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await getSession();
  if (!session) redirect('/sign-in');
  const params = await searchParams;
  const view: View =
    views.find((candidate) => candidate === params.view) ?? 'overview';
  const scalar = (value: string | string[] | undefined) =>
    typeof value === 'string' ? value : '';
  return (
    <Dashboard
      key={session.workspaceId ?? 'operator'}
      demo={Boolean(session.workspaceId)}
      view={view}
      journalId={scalar(params.journal)}
      accountId={scalar(params.account)}
      batchId={scalar(params.batch)}
    />
  );
}
