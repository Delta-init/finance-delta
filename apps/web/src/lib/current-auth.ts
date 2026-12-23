import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { Session } from "next-auth";
import { auth } from "@/auth";
import { demoAuth } from "@/demo-auth";
import { DEMO_MARK } from "@/lib/demo";

/** The session a page is for: the demo's own when it is the demo (lib/demo.ts), else the live one. */
export async function currentAuth(): Promise<Session | null> {
  return (await cookies()).get(DEMO_MARK)?.value === "1" ? demoAuth() : auth();
}

/** The same, for pages nobody signed out may see. */
export async function requireAuth(): Promise<Session> {
  const session = await currentAuth();
  if (session?.user) return session;
  redirect((await cookies()).get(DEMO_MARK)?.value === "1" ? "/sso?demo=1" : "/login");
}
