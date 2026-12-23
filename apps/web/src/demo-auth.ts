import NextAuth, { CredentialsSignin } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import type { AuthSuccess } from "@delta/shared";
import { API_URL, sessionCallbacks, userFrom } from "@/auth";
import { authConfig } from "@/auth.config";
import { DEMO_AUTH_PATH, DEMO_SESSION } from "@/lib/demo";

/** The demo's server is still starting: the page asks again (app/sso/page.tsx). */
class DemoStarting extends CredentialsSignin { code = "demo_starting"; }

const secure = process.env.NODE_ENV === "production";
const options = { httpOnly: true, sameSite: secure ? ("none" as const) : ("lax" as const), path: "/", secure };

/**
 * The demo's sign-in (lib/demo.ts): one way in, the pass Root's demo signs, and cookies of its own names, so it never
 * reads, replaces or signs out a live session in the same browser. Gone after half a day.
 */
export const { handlers: demoHandlers, auth: demoAuth } = NextAuth({
  ...authConfig,
  basePath: DEMO_AUTH_PATH,
  session: { strategy: "jwt", maxAge: 12 * 60 * 60 },
  cookies: {
    sessionToken: { name: DEMO_SESSION, options },
    callbackUrl: { name: `${secure ? "__Secure-" : ""}finance-demo.callback-url`, options },
    csrfToken: { name: `${secure ? "__Host-" : ""}finance-demo.csrf-token`, options },
  },
  providers: [
    Credentials({
      id: "sso",
      name: "Root portal demo",
      credentials: { ssoToken: {} },
      async authorize(raw) {
        const ssoToken = String((raw as { ssoToken?: unknown })?.ssoToken ?? "").trim();
        if (!ssoToken) return null;
        const res = await fetch(`${API_URL}/in-demo/auth/sso-login`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${ssoToken}` },
          body: JSON.stringify({ ssoToken }),
        });
        if (res.status === 503) throw new DemoStarting();
        if (!res.ok) return null;
        return userFrom(((await res.json()) as { data: AuthSuccess }).data);
      },
    }),
  ],
  callbacks: sessionCallbacks,
});
