import { NextResponse } from 'next/server';
import {
  apiOrigin,
  cookieOptions,
  demoEnabled,
  getSession,
  hasSameOrigin,
  sessionCookieName,
  signDemo,
} from '../../../../lib/session';
import { problem } from '../../../../lib/server-http';

export const maxDuration = 60;

export async function POST(request: Request) {
  if (!demoEnabled()) return problem(404, 'Recruiter demo is disabled.');
  if (!hasSameOrigin(request))
    return problem(403, 'The request must come from this dashboard.');
  const token = process.env.LEDGERLAB_API_TOKEN;
  if (
    !token ||
    (process.env.LEDGERLAB_SESSION_SECRET?.length ?? 0) < 32 ||
    token === process.env.LEDGERLAB_SESSION_SECRET
  ) {
    return problem(503, 'Recruiter demo is unavailable.');
  }
  try {
    const session = await getSession();
    const upstream = await fetch(new URL('/v1/demo/workspaces', apiOrigin()), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ previousId: session?.workspaceId ?? null }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(55_000),
    });

    if (upstream.status === 410) {
      const response = problem(
        410,
        'This workspace was already reset. Start a fresh demo.',
      );
      response.cookies.set(sessionCookieName(), '', cookieOptions(0));
      return response;
    }
    if (upstream.status === 429)
      return problem(429, 'The demo is at capacity. Try again later.');
    if (upstream.status !== 201)
      return problem(503, 'Recruiter demo is unavailable.');
    const { id, expiresAt } = (await upstream.json()) as {
      id: string;
      expiresAt: string;
    };
    const cookie = signDemo(id, expiresAt);
    const response = NextResponse.json(
      { signedIn: true },
      { headers: { 'Cache-Control': 'no-store' } },
    );
    response.cookies.set(
      sessionCookieName(),
      cookie.value,
      cookieOptions(cookie.maxAge),
    );
    return response;
  } catch {
    return problem(
      503,
      'The demo server is unavailable or waking up. Try again in a moment.',
    );
  }
}
