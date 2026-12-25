import type { Request, Response, NextFunction } from 'express';

/**
 * On a hosted gateway nobody needs a key back: a provider's or the gateway's own. With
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
      message: 'Keys cannot be read back on this server (KEYS_WRITE_ONLY). Make a new provider key at the provider; the key of this gateway is set where it is hosted.',
      type: 'keys_write_only',
    },
  });
}
