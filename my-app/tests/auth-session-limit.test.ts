import { authConfig } from "../auth.config";
import { SESSION_HOURS, SESSION_SECONDS, withSignInLimit } from "../lib/auth/session-limit";

/**
 * A sign-in lasts 8 hours from the moment it happens, however busy the
 * person is. Auth.js alone would keep it for 30 days and move the end date
 * on at every visit, which testers rightly called too long.
 */

// Auth.js's providers ship as ES modules, which Jest's CommonJS runtime
// cannot load, and auth.config.ts imports both.
jest.mock("next-auth/providers/microsoft-entra-id", () => ({
  __esModule: true,
  default: () => ({ id: "microsoft-entra-id" }),
}));
jest.mock("next-auth/providers/github", () => ({
  __esModule: true,
  default: () => ({ id: "github" }),
}));

const SIGN_IN = 1_800_000_000;
const HOUR = 60 * 60;

describe("the 8 hour sign-in limit", () => {
  it("is 8 hours", () => {
    expect(SESSION_HOURS).toBe(8);
    expect(SESSION_SECONDS).toBe(8 * HOUR);
  });

  it("stamps the time at sign-in", () => {
    expect(withSignInLimit({ profileId: 4 }, true, SIGN_IN)).toEqual({ profileId: 4, signedInAt: SIGN_IN });
  });

  it("keeps the sign-in for just under 8 hours, however often it is read", () => {
    const token = { profileId: 4, signedInAt: SIGN_IN };
    expect(withSignInLimit(token, false, SIGN_IN + HOUR)).toBe(token);
    expect(withSignInLimit(token, false, SIGN_IN + 8 * HOUR - 1)).toBe(token);
  });

  it("ends it at 8 hours, even for someone busy all day", () => {
    const token = { profileId: 4, signedInAt: SIGN_IN };
    expect(withSignInLimit(token, false, SIGN_IN + 8 * HOUR)).toBeNull();
    expect(withSignInLimit(token, false, SIGN_IN + 30 * 24 * HOUR)).toBeNull();
  });

  it("ends a sign-in from before the limit existed, which has no stamp", () => {
    expect(withSignInLimit({ profileId: 4 }, false, SIGN_IN)).toBeNull();
  });

  it("starts a fresh 8 hours when someone signs in again", () => {
    const old = { profileId: 4, signedInAt: SIGN_IN };
    const later = SIGN_IN + 9 * HOUR;
    expect(withSignInLimit(old, true, later)).toEqual({ profileId: 4, signedInAt: later });
  });

  it("gives the cookie the same 8 hour life", () => {
    expect(authConfig.session).toEqual({ strategy: "jwt", maxAge: 8 * HOUR });
  });

  it("checks the limit in the edge proxy as well", () => {
    const jwt = authConfig.callbacks.jwt as (params: {
      token: Record<string, unknown>;
      user?: { id?: string };
    }) => Record<string, unknown> | null;
    expect(jwt({ token: { profileId: 4 } })).toBeNull();
    expect(jwt({ token: { profileId: 4 }, user: { id: "4" } })).toEqual({
      profileId: 4,
      signedInAt: expect.any(Number),
    });
    const fresh = { profileId: 4, signedInAt: Math.floor(Date.now() / 1000) - 60 };
    expect(jwt({ token: fresh })).toBe(fresh);
  });
});
