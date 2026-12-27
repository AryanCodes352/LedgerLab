import { redirect } from 'next/navigation';
import { SignIn } from '../../components/sign-in';
import { demoEnabled, getSession } from '../../lib/session';

export default async function SignInPage() {
  if (await getSession()) redirect('/');
  return <SignIn demo={demoEnabled()} />;
}
