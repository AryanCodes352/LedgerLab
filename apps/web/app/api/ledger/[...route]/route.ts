import { NextResponse } from 'next/server';
import {
  apiOrigin,
  cookieOptions,
  getSession,
  hasSameOrigin,
  sessionCookieName,
} from '../../../../lib/session';
import {
  problem,
  readBody,
  RequestTooLarge,
} from '../../../../lib/server-http';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const allowedRead = new RegExp(
  `^(?:overview|accounts(?:/${uuid})?|journals(?:/${uuid})?|audit/events|reconciliation/batches(?:/${uuid}(?:/discrepancies\\.csv)?)?)$`,
  'i',
);
const allowedWrite = new RegExp(
  `^(?:accounts|transfers|journals/${uuid}/reversal|reconciliation/batches)$`,
  'i',
);

type Context = { params: Promise<{ route: string[] }> };
export const maxDuration = 60;

async function forward(request: Request, context: Context) {
  const session = await getSession();
  if (!session) return problem(401, 'Sign in to open the ledger workspace.');
  const writing = request.method === 'POST';
  if (writing && !hasSameOrigin(request))
    return problem(403, 'The request must come from this dashboard.');
  const path = (await context.params).route.join('/');
  if (!(writing ? allowedWrite : allowedRead).test(path))
    return problem(404, 'Ledger route not found.');

  const apiToken = process.env.LEDGERLAB_API_TOKEN;
  if (!apiToken)
    return problem(503, 'The ledger API credential is not configured.');
  const headers = new Headers({ Authorization: `Bearer ${apiToken}` });
  if (session.workspaceId)
    headers.set('X-LedgerLab-Workspace', session.workspaceId);
  for (const key of ['content-type', 'idempotency-key', 'x-source-name']) {
    const value = request.headers.get(key);
    if (value !== null) headers.set(key, value);
  }

  try {
    const target = new URL(
      `/v1/${path.toLowerCase()}${new URL(request.url).search}`,
      apiOrigin(),
    );
    const body = writing
      ? await readBody(
          request,
          path.toLowerCase() === 'reconciliation/batches'
            ? (session.workspaceId ? 64 : 512) * 1024
            : (session.workspaceId ? 8 : 32) * 1024,
        )
      : undefined;
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body,
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(55_000),
    });
    if (
      upstream.status === 401 ||
      (upstream.status >= 300 && upstream.status < 400)
    ) {
      await upstream.body?.cancel();
      return problem(
        502,
        'The dashboard could not connect to the configured ledger API.',
      );
    }
    const responseHeaders = new Headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    for (const key of [
      'content-type',
      'content-disposition',
      'idempotency-replayed',
      'retry-after',
      'x-request-id',
    ]) {
      const value = upstream.headers.get(key);
      if (value !== null) responseHeaders.set(key, value);
    }
    const response = new NextResponse(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
    if (upstream.status === 410 && session.workspaceId) {
      response.cookies.set(sessionCookieName(), '', cookieOptions(0));
    }
    return response;
  } catch (error) {
    if (error instanceof RequestTooLarge)
      return problem(413, 'This upload exceeds the permitted size.');
    return problem(
      503,
      'The local ledger API is unavailable. Retry in a moment.',
    );
  }
}

export const GET = forward;
export const POST = forward;
