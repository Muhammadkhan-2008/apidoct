import type { Request, Response, NextFunction } from 'express';
import { isManagementToken } from '../lib/management-token.js';
import { validateSession, type SessionUser } from '../services/auth.js';

const MANAGEMENT_USER: SessionUser = { userId: 0, email: '' };

// Gate the /api/* admin surface behind a dashboard session (#35, item #2).
// The token is the opaque session token issued by /api/auth/login|setup, sent
// as `Authorization: Bearer <token>`. The /v1 proxy is NOT gated by this — it
// keeps its own unified-API-key auth for app clients.
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const user = dashboardUser(req);
  if (!user) {
    res.status(401).json({ error: { message: 'Authentication required', type: 'authentication_error' } });
    return;
  }
  (req as Request & { user?: SessionUser }).user = user;
  next();
}

/** Who is calling the dashboard's API, or null for a stranger. */
export function dashboardUser(req: Request): SessionUser | null {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '')
    ?? (req.headers['x-dashboard-token'] as string | undefined);
  return isManagementToken(token) ? MANAGEMENT_USER : validateSession(token);
}
