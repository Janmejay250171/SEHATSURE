import { AsyncLocalStorage } from 'async_hooks';
import { NextFunction, Request, Response } from 'express';
import { getUserFromRequest } from '../controllers/authController.js';
import { pilotAccessLogService } from '../services/pilotAccessLogService.js';

export const DEFAULT_PUBLIC_ORG_ID = 'org_default_public';

export interface OrgRequestContext {
  organizationId: string;
  actorUserId: string | null;
  isPilotRoute: boolean;
  skipAccessLog?: boolean;
}

const orgContextStorage = new AsyncLocalStorage<OrgRequestContext>();

declare global {
  namespace Express {
    interface Request {
      organizationId?: string;
      orgContext?: OrgRequestContext;
    }
  }
}

export function getOrgContext(): OrgRequestContext | undefined {
  return orgContextStorage.getStore();
}

export function getCurrentOrgId(explicitOrgId?: string | null): string {
  const fromExplicit = explicitOrgId?.trim();
  if (fromExplicit) return fromExplicit;
  return orgContextStorage.getStore()?.organizationId || DEFAULT_PUBLIC_ORG_ID;
}

export function isCurrentContextPilot(): boolean {
  return Boolean(orgContextStorage.getStore()?.isPilotRoute);
}

export function runWithOrgContext<T>(ctx: OrgRequestContext, fn: () => T): T {
  return orgContextStorage.run(ctx, fn);
}

/**
 * Normalizes and validates organizationId header values so tenants are cleanly isolated.
 */
function normalizeOrgHeader(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned.length > 0 ? cleaned.slice(0, 80) : null;
}

function classifyAccessAction(method: string, fullPath: string): { action: string; resourceId: string | null } {
  const cleanPath = fullPath.split('?')[0];
  const segments = cleanPath.split('/').filter(Boolean);
  const lastSeg = segments[segments.length - 1] || '';

  if (cleanPath.includes('/export/csv')) {
    return { action: 'EXPORT_CSV', resourceId: segments.includes('batch') ? segments[segments.indexOf('batch') + 1] || null : null };
  }
  if (cleanPath.includes('/bundles/batch')) {
    return {
      action: method === 'POST' ? 'ENQUEUE_BATCH_AUDIT' : 'VIEW_BATCH_JOB',
      resourceId: method === 'GET' && lastSeg !== 'batch' ? lastSeg : null
    };
  }
  if (cleanPath.includes('/reconcile-deductions')) {
    return { action: 'RECONCILE_DEDUCTIONS', resourceId: segments[segments.indexOf('bundles') + 1] || null };
  }
  if (cleanPath.includes('/audit')) {
    return { action: 'AUDIT_BUNDLE', resourceId: segments[segments.indexOf('bundles') + 1] || null };
  }
  if (cleanPath.includes('/bundles')) {
    if (method === 'POST') return { action: 'CREATE_BUNDLE', resourceId: null };
    if (method === 'PATCH') return { action: 'UPDATE_BUNDLE_STATUS', resourceId: segments[segments.indexOf('bundles') + 1] || null };
    return {
      action: lastSeg === 'bundles' ? 'LIST_BUNDLES' : 'VIEW_BUNDLE',
      resourceId: lastSeg === 'bundles' ? null : lastSeg
    };
  }
  if (cleanPath.includes('/documents')) {
    if (cleanPath.endsWith('/download')) return { action: 'DOWNLOAD_DOCUMENT', resourceId: segments[segments.indexOf('documents') + 1] || null };
    if (cleanPath.endsWith('/verify')) return { action: 'VERIFY_DOCUMENT', resourceId: segments[segments.indexOf('documents') + 1] || null };
    if (method === 'DELETE') return { action: 'DELETE_DOCUMENT', resourceId: lastSeg };
    return { action: lastSeg === 'documents' ? 'LIST_DOCUMENTS' : 'VIEW_DOCUMENT', resourceId: lastSeg === 'documents' ? null : lastSeg };
  }
  if (cleanPath.includes('/purge')) {
    return { action: 'PURGE_ORG_DATA', resourceId: null };
  }
  return { action: `${method}_${cleanPath}`, resourceId: null };
}

/**
 * Central Express middleware enforcing org-level isolation and automatic PilotAccessLog auditing.
 * Mounted centrally in server/src/index.ts — never duplicated route by route.
 */
export function enforceOrgIsolation(options: { isPilotRoute?: boolean } = {}) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const user = await getUserFromRequest(req);
      const headerOrg = normalizeOrgHeader(req.headers['x-organization-id']);
      const userOrg = normalizeOrgHeader((user as any)?.organizationId);

      // Authenticated user bound to an organization cannot override org via header
      const organizationId = userOrg || headerOrg || DEFAULT_PUBLIC_ORG_ID;
      const actorUserId = user?._id?.toString() || null;
      const url = req.originalUrl || req.path || '';
      const isPilotRoute =
        Boolean(options.isPilotRoute) ||
        url.includes('/bundles') ||
        url.includes('/pilot') ||
        organizationId !== DEFAULT_PUBLIC_ORG_ID;

      const ctx: OrgRequestContext = {
        organizationId,
        actorUserId,
        isPilotRoute,
        skipAccessLog: url.startsWith('/api/health')
      };

      req.organizationId = organizationId;
      req.orgContext = ctx;

      res.on('finish', () => {
        if (ctx.skipAccessLog) return;
        const { action, resourceId } = classifyAccessAction(req.method, req.originalUrl || req.path);
        const outcome =
          res.statusCode === 404
            ? 'NOT_FOUND'
            : res.statusCode === 401 || res.statusCode === 403
              ? 'DENIED'
              : res.statusCode >= 500
                ? 'ERROR'
                : 'SUCCESS';

        void pilotAccessLogService.record({
          organizationId,
          actorUserId,
          action,
          method: req.method,
          path: req.originalUrl || req.path,
          resourceId,
          statusCode: res.statusCode,
          outcome
        });
      });

      orgContextStorage.run(ctx, () => next());
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Central helper asserting that an entity belongs to the active organization,
 * returning HTTP 404 (not 403) on cross-org access so existence is never leaked.
 */
export function assertSameOrgOr404<T extends { organizationId?: string | null }>(
  entity: T | null | undefined,
  entityLabel: string,
  activeOrgId?: string | null
): T {
  const targetOrg = getCurrentOrgId(activeOrgId);
  if (!entity || (entity.organizationId || DEFAULT_PUBLIC_ORG_ID) !== targetOrg) {
    const err: any = new Error(`${entityLabel} not found.`);
    err.statusCode = 404;
    err.code = `${entityLabel.toUpperCase().replace(/\s+/g, '_')}_NOT_FOUND`;
    throw err;
  }
  return entity;
}
