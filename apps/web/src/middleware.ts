import NextAuth from "next-auth";
import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { authConfig } from "@/auth.config";
import { DEMO_MARK, DEMO_SESSION } from "@/lib/demo";

// Use the edge-safe config in middleware (no Credentials provider bundled here).
const { auth } = NextAuth(authConfig);

/** Protects the authenticated app + portal segments; redirects to /login. */
const live = auth((req) => {
  const isLoggedIn = !!req.auth;
  const { pathname } = req.nextUrl;

  const isProtected =
    pathname.startsWith("/dashboard") || pathname.startsWith("/admin");

  if (isProtected && !isLoggedIn) {
    const url = new URL("/login", req.nextUrl.origin);
    url.searchParams.set("callbackUrl", pathname);
    return NextResponse.redirect(url);
  }

  // Already signed in → keep users out of the login page.
  if (pathname === "/login" && isLoggedIn) {
    return NextResponse.redirect(new URL("/dashboard", req.nextUrl.origin));
  }

  return NextResponse.next();
});

const LIVE_SESSION = /^(__Secure-)?authjs\.session-token(\.\d+)?$/;

/** A browser marked as in the demo (lib/demo.ts) goes by the demo's sign-in; every other request as it always did. */
export default function middleware(req: NextRequest, event: NextFetchEvent) {
  if (req.cookies.get(DEMO_MARK)?.value !== "1") return (live as unknown as (r: NextRequest, e: NextFetchEvent) => Response | Promise<Response>)(req, event);
  const { pathname } = req.nextUrl, names = req.cookies.getAll().map((c) => c.name);
  // The login page, or a live person coming in from a bookmark or another site: live again.
  const fromOutside = ["none", "cross-site"].includes(req.headers.get("sec-fetch-site") ?? "") && names.some((n) => LIVE_SESSION.test(n));
  if (pathname === "/login" || fromOutside) {
    const again = NextResponse.redirect(req.nextUrl);
    again.cookies.set(DEMO_MARK, "", { path: "/", maxAge: 0, ...(req.nextUrl.protocol === "https:" ? { sameSite: "none" as const, secure: true } : {}) });
    return again;
  }
  // Whether that sign-in is still good is the page's to say (lib/current-auth.ts).
  if (!/^\/(dashboard|admin)/.test(pathname) || names.some((n) => n === DEMO_SESSION || n.startsWith(`${DEMO_SESSION}.`))) return NextResponse.next();
  return NextResponse.redirect(new URL("/sso?demo=1", req.nextUrl.origin));
}

export const config = {
  matcher: [
    "/dashboard/:path*", "/admin/:path*", "/login",
    // Every other page only while the browser is marked as in the demo.
    { source: "/((?!api/|_next/|sso|.*\\.).*)", has: [{ type: "cookie", key: "finance-demo", value: "1" }] },
  ],
};
