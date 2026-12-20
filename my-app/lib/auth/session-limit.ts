/**
 * How long a sign-in lasts: 8 hours from the moment someone signs in, however
 * busy they are in between. After that the app asks them to sign in again.
 *
 * Auth.js on its own keeps a session for 30 days and moves the end date on
 * each time the session is read, so someone who opened the app every few
 * days never had to sign in again. Testers rightly called that too long for a
 * tool that changes databases.
 *
 * Nothing here touches the database or Node-only APIs: the edge proxy runs
 * this check too (auth.config.ts), as well as the node side (auth.ts).
 */

export const SESSION_HOURS = 8;
export const SESSION_SECONDS = SESSION_HOURS * 60 * 60;

/** Seconds since 1970, the unit Auth.js uses for its own times. */
function nowInSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * The time check for the jwt callback. At sign-in it stamps the token with
 * the time. On every later read it answers null, which Auth.js treats as
 * signed out, once that stamp is SESSION_HOURS old. A token with no stamp was
 * made before this limit existed, so it ends too, and its owner signs in once
 * more.
 */
export function withSignInLimit<T extends { signedInAt?: number; [claim: string]: unknown }>(
  token: T,
  signingIn: boolean,
  now: number = nowInSeconds()
): T | null {
  if (signingIn) return { ...token, signedInAt: now };
  if (typeof token.signedInAt !== "number") return null;
  if (now - token.signedInAt >= SESSION_SECONDS) return null;
  return token;
}
