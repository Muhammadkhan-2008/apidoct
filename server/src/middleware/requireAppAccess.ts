import type { Request, Response, NextFunction } from 'express';
import { checkApiToken, extractApiToken } from '../routes/proxy.js';
import { validateSession } from '../services/auth.js';

/** For addresses used by the dashboard and by API clients: a session or an API key. */
export function requireAppAccess(req: Request, res: Response, next: NextFunction): void {
  const token = extractApiToken(req);
  if (validateSession(token)) {
    next();
    return;
  }
  const access = checkApiToken(token);
  if (!access.ok) {
    res.status(access.status).json({ error: { message: access.message, type: access.type } });
    return;
  }
  next();
}
