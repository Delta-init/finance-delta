import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { AppError, asyncHandler, ok } from "../lib/http";
import { ssoLogin } from "../modules/auth/auth.service";
import { User } from "../modules/user/user.model";
import { readPath } from "./inside";
import { DEMO_ADMIN } from "./people";

/*
 * Signing in to the demo (demo/inside.ts) — used in the demo's own process only. Every visitor is the same made-up
 * super admin: they may add, change and delete as one, and it is all thrown away when the demo closes. What they may
 * not do is lock the next visitor out: that account, its password and its role stay as they are.
 */
const spent = new Map<string, number>();

/** Root's pass for one opening → a normal session as the demo's super admin, in the demo's own company. */
export const demoSignIn = asyncHandler(async (req: Request, res: Response) => {
  let jti = "";
  try {
    const p = jwt.verify(String((req.body as { ssoToken?: unknown })?.ssoToken ?? ""), process.env.DEMO_LAUNCH_KEY || "", { algorithms: ["HS256"], audience: "portal-demo" }) as { jti?: string };
    jti = p.jti ?? "";
  } catch { /* refused below */ }
  for (const [k, at] of spent) if (Date.now() - at > 600_000) spent.delete(k);
  if (!jti || spent.has(jti)) throw new AppError("UNAUTHENTICATED", "Invalid or expired sign-in link");
  spent.set(jti, Date.now());
  // Whichever organization the last visitor was left in.
  await User.updateOne({ _id: DEMO_ADMIN.id }, { $set: { lastOrganizationId: DEMO_ADMIN.orgId } });
  ok(res, await ssoLogin(DEMO_ADMIN.email));
});

const KEPT = new RegExp(`^/api/v1/(users/${DEMO_ADMIN.id}|roles/${DEMO_ADMIN.roleId}|platform/organizations/[^/]+/members/${DEMO_ADMIN.id}|auth/(forgot|reset)-password)(/|$)`, "i");

export function demoGuard(req: Request, res: Response, next: NextFunction): void {
  // Read as the routes read it: an id written with %-codes is the same id, and one that cannot be read goes nowhere.
  const path = readPath(req.path);
  if (path === null) { res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "That address cannot be read" } }); return; }
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && KEPT.test(path)) {
    res.status(403).json({ error: { code: "FORBIDDEN", message: "The demo's own account stays as it is, so the next visitor can sign in. Everything else can be changed." } });
    return;
  }
  next();
}
