import { timingSafeStringEqual } from '../routes/proxy.js';

const MIN_LENGTH = 32;

/**
 * MANAGEMENT_TOKEN lets another server of the owner (Kite Cloud's admin page)
 * use the dashboard's API without an account here. It opens what a session
 * opens, except everything that asks for the owner's password.
 */
export function isManagementToken(token: string | undefined): boolean {
  const expected = process.env.MANAGEMENT_TOKEN?.trim();
  if (!token || !expected || expected.length < MIN_LENGTH) return false;
  return timingSafeStringEqual(token, expected);
}
