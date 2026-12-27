import { NextResponse } from 'next/server';
import {
  cookieOptions,
  demoEnabled,
  hasSameOrigin,
  sessionCookieName,
  verifyPassword,
} from '../../../lib/session';
import { problem, readBody, RequestTooLarge } from '../../../lib/server-http';

const windowMs = 60_000;
let windowEnds = 0;
let failures = 0;

export async function POST(request: Request) {
  if (demoEnabled()) return problem(404, 'Operator sign-in is disabled.');
  if (!hasSameOrigin(request))
    return problem(403, 'The request must come from this dashboard.');
  const now = Date.now();
  if (now >= windowEnds) {
    windowEnds = now + windowMs;
    failures = 0;
  }
  if (failures >= 8) {
    return problem(429, 'Too many sign-in attempts. Try again in a minute.', {
      'Retry-After': String(Math.ceil((windowEnds - now) / 1000)),
    });
  }

  // Reserve the attempt before awaiting the body so concurrent requests also count.
  failures++;
  let password: unknown;
  try {
    const message: unknown = JSON.parse(
      new TextDecoder().decode(await readBody(request, 2048)),
    );
    password =
      message && typeof message === 'object' && 'password' in message
        ? message.password
        : undefined;
  } catch (error) {
    if (error instanceof RequestTooLarge)
      return problem(413, 'The sign-in request is too large.');
    return problem(400, 'Enter the workspace password.');
  }
  if (
    typeof password !== 'string' ||
    password.length === 0 ||
    password.length > 256
  ) {
    return problem(400, 'Enter the workspace password.');
  }

  const session = verifyPassword(password);
  if (session === 'unconfigured')
    return problem(
      503,
      'The dashboard sign-in credentials are not configured.',
    );
  if (session === 'invalid')
    return problem(401, 'The workspace password is incorrect.');
  failures = 0;
  const response = NextResponse.json(
    { signedIn: true },
    { headers: { 'Cache-Control': 'no-store' } },
  );
  response.cookies.set(sessionCookieName(), session, cookieOptions());
  return response;
}

export async function DELETE(request: Request) {
  if (!hasSameOrigin(request))
    return problem(403, 'The request must come from this dashboard.');
  const response = NextResponse.json(
    { signedIn: false },
    { headers: { 'Cache-Control': 'no-store' } },
  );
  response.cookies.set(sessionCookieName(), '', cookieOptions(0));
  return response;
}
