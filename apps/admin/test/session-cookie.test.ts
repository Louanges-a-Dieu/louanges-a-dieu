import { afterEach, describe, expect, it, vi } from 'vitest';

import { SESSION_MAX_AGE, sessionCookie } from '../src/lib/session-cookie';

afterEach(() => vi.unstubAllEnvs());

describe('cookies de session', () => {
  it('en production : HttpOnly, Secure, SameSite, 30 jours au plus', () => {
    vi.stubEnv('NODE_ENV', 'production');
    // Options par défaut de @supabase/ssr.
    expect(
      sessionCookie({ path: '/', sameSite: 'lax', httpOnly: false, maxAge: 400 * 86_400 }),
    ).toEqual({
      path: '/',
      sameSite: 'lax',
      httpOnly: true,
      secure: true,
      maxAge: SESSION_MAX_AGE,
    });
  });

  it('la déconnexion efface toujours le cookie', () => {
    expect(sessionCookie({ maxAge: 0 }).maxAge).toBe(0);
  });
});
