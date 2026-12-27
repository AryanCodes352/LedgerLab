import 'server-only';
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { cookies } from 'next/headers';

const lifetimeSeconds = 8 * 60 * 60;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

export function demoEnabled() {
  return process.env.LEDGERLAB_PUBLIC_DEMO === '1';
}

export function requiresHttps() {
  return (
    process.env.VERCEL === '1' || process.env.LEDGERLAB_REQUIRE_HTTPS === '1'
  );
}

function signingSecret() {
  const secret = process.env.LEDGERLAB_SESSION_SECRET;
  if (
    !secret ||
    secret.length < 32 ||
    secret === process.env.LEDGERLAB_API_TOKEN
  )
    return null;
  return secret;
}

function operatorSettings() {
  const password = process.env.LEDGERLAB_DASHBOARD_PASSWORD;
  const secret = signingSecret();
  if (
    demoEnabled() ||
    requiresHttps() ||
    !secret ||
    !password ||
    password.length < 16 ||
    password === secret ||
    password === process.env.LEDGERLAB_API_TOKEN
  )
    return null;
  const passwordDigest = digest(password);
  return {
    passwordDigest,
    sessionKey: createHmac('sha256', secret)
      .update('operator:')
      .update(passwordDigest)
      .digest(),
  };
}

function demoKey() {
  const secret = signingSecret();
  return demoEnabled() && secret
    ? createHmac('sha256', secret).update('demo:').digest()
    : null;
}

export function webOrigin() {
  const origin = new URL(
    process.env.LEDGERLAB_WEB_ORIGIN ?? 'http://127.0.0.1:3000',
  );
  if (requiresHttps() && origin.protocol !== 'https:')
    throw new Error('Hosted dashboard requires an HTTPS origin.');
  return origin.origin;
}

export function apiOrigin() {
  const origin = new URL(
    process.env.LEDGERLAB_API_URL ?? 'http://127.0.0.1:3001',
  );
  if (requiresHttps() && origin.protocol !== 'https:')
    throw new Error('Hosted API requires an HTTPS origin.');
  if (origin.username || origin.password)
    throw new Error('API origin must not contain credentials.');
  return origin.origin;
}

export function hasSameOrigin(request: Request) {
  return request.headers.get('origin') === webOrigin();
}

function sign(scope: string, expires: number, sessionKey: Buffer) {
  const value = `${scope}.${expires}.${randomBytes(18).toString('base64url')}`;
  const mac = createHmac('sha256', sessionKey)
    .update(value)
    .digest('base64url');
  return `${value}.${mac}`;
}

export function verifyPassword(candidate: string) {
  const config = operatorSettings();
  if (!config) return 'unconfigured';
  if (!timingSafeEqual(config.passwordDigest, digest(candidate)))
    return 'invalid';
  return sign(
    'operator',
    Math.floor(Date.now() / 1000) + lifetimeSeconds,
    config.sessionKey,
  );
}

export function signDemo(workspaceId: string, expiry: string) {
  const sessionKey = demoKey();
  const now = Math.floor(Date.now() / 1000);
  const expires = Math.min(Math.floor(Date.parse(expiry) / 1000), now + 3600);
  const maxAge = expires - now;
  if (
    !sessionKey ||
    !uuidPattern.test(workspaceId) ||
    !Number.isFinite(maxAge) ||
    maxAge < 1
  ) {
    throw new Error('Invalid demo session configuration.');
  }
  return { value: sign(workspaceId, expires, sessionKey), maxAge };
}

export function sessionCookieName() {
  return webOrigin().startsWith('https:')
    ? '__Host-ledgerlab_session'
    : 'ledgerlab_session';
}

export function cookieOptions(maxAge = lifetimeSeconds) {
  return {
    httpOnly: true,
    sameSite: 'strict' as const,
    secure: webOrigin().startsWith('https:'),
    path: '/',
    maxAge,
  };
}

export async function getSession(): Promise<{
  workspaceId: string | null;
} | null> {
  const cookie = (await cookies()).get(sessionCookieName())?.value;
  if (!cookie || cookie.length > 128) return null;
  const [scope, expires, nonce, signature, extra] = cookie.split('.');
  if (
    !scope ||
    (scope !== 'operator' && !uuidPattern.test(scope)) ||
    !expires ||
    !/^\d{10,11}$/.test(expires) ||
    !nonce ||
    !/^[A-Za-z0-9_-]{24}$/.test(nonce) ||
    !signature ||
    !/^[A-Za-z0-9_-]{43}$/.test(signature) ||
    extra !== undefined ||
    Number(expires) <= Math.floor(Date.now() / 1000)
  )
    return null;
  const sessionKey =
    scope === 'operator' ? operatorSettings()?.sessionKey : demoKey();
  if (!sessionKey) return null;
  const expected = createHmac('sha256', sessionKey)
    .update(`${scope}.${expires}.${nonce}`)
    .digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'base64url'))
    ? { workspaceId: scope === 'operator' ? null : scope }
    : null;
}
