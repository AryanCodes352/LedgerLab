import 'server-only';
import { NextResponse } from 'next/server';

export class RequestTooLarge extends Error {}

export async function readBody(request: Request, limit: number) {
  if (Number(request.headers.get('content-length') ?? 0) > limit) {
    throw new RequestTooLarge();
  }
  const reader = request.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new RequestTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function problem(
  status: number,
  message: string,
  headers?: Record<string, string>,
) {
  return NextResponse.json(
    { error: { message } },
    { status, headers: { 'Cache-Control': 'no-store', ...headers } },
  );
}
