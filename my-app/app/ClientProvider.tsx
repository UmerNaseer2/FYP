"use client";

import { SessionProvider } from "next-auth/react";

export default function ClientProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  // A sign-in lasts 8 hours from the moment it happened (lib/auth/session-limit.ts).
  // Reading the session every 5 minutes lets a tab that stays open notice the
  // end and go to the sign-in page, instead of showing a signed-in shell whose
  // every request is refused.
  return <SessionProvider refetchInterval={5 * 60}>{children}</SessionProvider>;
}