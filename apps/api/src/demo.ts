import express, { type RequestHandler, type Response } from 'express';
import type { PrismaClient } from '../generated/prisma/client.ts';
import { ApiError, hasPostgresState } from './errors.ts';
import { object, uuid } from './validation.ts';

export const demoUploadLimit = 64 * 1024;
export const demoStatementRows = 250;

export function workspaceOf(response: Response): string | null {
  const workspace: unknown = response.locals.workspaceId;
  return typeof workspace === 'string' ? workspace : null;
}

export function demoProvisionRoute(db: PrismaClient) {
  const router = express.Router();
  router.post(
    '/demo/workspaces',
    express.json({ limit: '1kb', inflate: false }),
    async (req, res) => {
      const input = object(req.body, ['previousId']);
      const previousId =
        input.previousId == null
          ? null
          : uuid(input.previousId, 'Previous workspace');
      try {
        const [workspace] = await db.$queryRaw<
          { id: string; expiresAt: Date }[]
        >`
        SELECT id, expires_at AS "expiresAt"
        FROM public.provision_demo_workspace(${previousId}::uuid)
      `;
        if (!workspace)
          throw new Error('Demo provisioning returned no workspace.');
        res.status(201).json(workspace);
      } catch (error) {
        if (hasPostgresState(error, 'LL429')) {
          throw new ApiError(
            429,
            'DEMO_CAPACITY',
            'Demo capacity is limited. Try again later.',
          );
        }
        if (hasPostgresState(error, 'LL410')) {
          throw new ApiError(
            410,
            'DEMO_EXPIRED',
            'This workspace was already reset. Start a fresh demo.',
          );
        }
        throw error;
      }
    },
  );
  return router;
}

export function admitDemo(db: PrismaClient): RequestHandler {
  return async (req, res, next) => {
    const scope = req.get('x-ledgerlab-workspace');
    if (!scope)
      throw new ApiError(
        403,
        'DEMO_REQUIRED',
        'A private demo workspace is required.',
      );
    const id = uuid(scope, 'Demo workspace');
    const active = await db.demoWorkspace.findUnique({
      where: { id, retiredAt: null, expiresAt: { gt: new Date() } },
      select: { id: true },
    });
    if (!active)
      throw new ApiError(
        410,
        'DEMO_EXPIRED',
        'This demo workspace has expired or been reset.',
      );
    if (req.method === 'POST') {
      const taken = await db.$executeRaw`
        UPDATE public.demo_workspaces SET write_requests = write_requests + 1
        WHERE id = ${id}::uuid AND retired_at IS NULL
          AND expires_at > statement_timestamp() AND write_requests < 48
      `;
      if (taken !== 1)
        throw new ApiError(
          429,
          'DEMO_WRITE_LIMIT',
          'This workspace has used its 48 write attempts. Reset to continue.',
        );
    }
    res.locals.workspaceId = id;
    next();
  };
}
