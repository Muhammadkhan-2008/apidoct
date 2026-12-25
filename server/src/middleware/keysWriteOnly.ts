import type { Request, Response, NextFunction } from 'express';

/**
 * On a hosted gateway nobody needs a provider key back. With
 * KEYS_WRITE_ONLY=true keys can be added, tested and removed, but no address
 * hands one out: not to the owner, and so not to someone with the owner's
 * password or session either.
 */
export function refuseReadingKeys(_req: Request, res: Response, next: NextFunction): void {
  if (process.env.KEYS_WRITE_ONLY !== 'true') {
    next();
    return;
  }
  res.status(403).json({
    error: {
      message: 'Provider keys cannot be read back on this server (KEYS_WRITE_ONLY). Make a new key at the provider instead.',
      type: 'keys_write_only',
    },
  });
}
