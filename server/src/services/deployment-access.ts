import { getUnifiedApiKey, setSetting } from '../db/index.js';
import { createUser, userCount } from './auth.js';

// Hosts without a persistent disk (Render's free plan) start with an empty
// database after every sleep. The owner's account and the gateway key come from
// the host's secret settings there, never from a file in the repository.

const MIN_KEY_LENGTH = 32;
const MIN_PASSWORD_LENGTH = 12;

/** Apply UNIFIED_API_KEY, and ADMIN_EMAIL + ADMIN_PASSWORD while no account exists. */
export function applyDeploymentAccessFromEnv(): void {
  const key = process.env.UNIFIED_API_KEY?.trim();
  if (key && key.length < MIN_KEY_LENGTH) {
    console.warn(`[deployment] UNIFIED_API_KEY is shorter than ${MIN_KEY_LENGTH} characters and was not used.`);
  } else if (key && key !== getUnifiedApiKey()) {
    setSetting('unified_api_key', key);
  }

  const email = process.env.ADMIN_EMAIL?.trim();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password || userCount() > 0) return;
  if (password.length < MIN_PASSWORD_LENGTH) {
    console.warn(`[deployment] ADMIN_PASSWORD is shorter than ${MIN_PASSWORD_LENGTH} characters, so no account was created.`);
    return;
  }
  createUser(email, password);
  console.log('[deployment] Created the owner account from ADMIN_EMAIL and ADMIN_PASSWORD.');
}
