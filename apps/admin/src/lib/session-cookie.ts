import type { CookieOptions } from '@supabase/ssr';

/** Durée de vie maximale d'un cookie de session sans visite (30 jours). */
export const SESSION_MAX_AGE = 30 * 24 * 60 * 60;

/**
 * Protection des cookies de session. Par défaut, @supabase/ssr les laisse
 * lisibles par JavaScript, sans « Secure », pendant 400 jours. Le navigateur ne
 * parle jamais à Supabase ici (tout passe par le serveur) : ils peuvent donc
 * être HttpOnly. SameSite=Lax : jamais joints à un formulaire d'un autre site.
 * La suppression (`maxAge: 0`) est conservée.
 */
export function sessionCookie(options: CookieOptions): CookieOptions {
  return {
    ...options,
    path: '/',
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: Math.min(options.maxAge ?? SESSION_MAX_AGE, SESSION_MAX_AGE),
  };
}
