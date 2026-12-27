'use client';
import { ArrowRight, LockKeyhole } from 'lucide-react';
import { useRouter } from 'next/navigation';
import type { FormEvent } from 'react';
import { responseError, useCommand } from '../lib/client';
import { Brand, Busy, Feedback, SimulationBanner } from './ui';

export function SignIn({ demo }: { demo: boolean }) {
  const router = useRouter();
  const command = useCommand();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void command.run(async () => {
      const response = await fetch(
        demo ? '/api/session/demo' : '/api/session',
        {
          method: 'POST',
          ...(!demo && {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: form.get('password') }),
          }),
        },
      );
      if (!response.ok) throw await responseError(response);
      router.replace('/');
      router.refresh();
      return 'Opening the workspace…';
    });
  }

  return (
    <main className="login-shell">
      <section className="login-identity" aria-label="LedgerLab">
        <Brand reversed />
        <div className="login-art" aria-hidden="true">
          <i />
          <i />
          <i />
        </div>
        <div className="login-description">
          <h1>Ledger operations</h1>
          <p>
            A simulated workspace for double-entry accounting and statement
            reconciliation.
          </p>
        </div>
      </section>
      <div className="login-content">
        <SimulationBanner />
        <section className="login-form" aria-labelledby="sign-in-title">
          <span className="icon-tile tone-violet">
            <LockKeyhole size={23} aria-hidden="true" />
          </span>
          <h2 id="sign-in-title">
            {demo ? 'Open a recruiter demo' : 'Sign in to LedgerLab'}
          </h2>
          <p>
            {demo
              ? 'Start a private, seeded workspace for one hour. Use simulated data only.'
              : 'Enter your workspace password to continue.'}
          </p>
          <form className="form-stack" onSubmit={submit}>
            {!demo && (
              <label className="field" htmlFor="password">
                <span>Workspace password</span>
                <input
                  id="password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  maxLength={256}
                  required
                />
              </label>
            )}
            <Feedback error={command.error} notice={command.notice} />
            <button
              type="submit"
              className="button button-primary"
              disabled={command.pending}
            >
              <Busy pending={command.pending}>
                {demo ? 'Start private demo' : 'Sign in'}{' '}
                <ArrowRight size={17} aria-hidden="true" />
              </Busy>
            </button>
          </form>
        </section>
      </div>
    </main>
  );
}
