import type { NextFunction, Request, Response } from "express";
import { Types } from "mongoose";
import { describeActivity } from "@delta/shared";
import { logger } from "../../lib/logger";
import { ActivityLog } from "./activity-log.model";

/** The record's own number or name in an answer, by the first of these it carries. */
const REF_KEYS = [
  "invoiceNumber", "taxInvoiceNumber", "receiptNumber", "billNumber", "expenseNumber", "voucherNumber", "quotationNumber", "orderNumber",
  "creditNoteNumber", "poNumber", "requestNumber", "number", "code",
] as const;
const ABOUT_KEYS = ["customerName", "vendorName", "employeeName", "studentName", "payeeName", "name", "title", "email"] as const;

const text = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 200) : "");
const objectId = (v: unknown) => (typeof v === "string" && Types.ObjectId.isValid(v) && v.length === 24 ? new Types.ObjectId(v) : null);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The answer's record: `data` itself, or the one record inside it ({ invoice: {...} }). */
function pick(data: unknown, keys: readonly string[]): string {
  if (!isRecord(data)) return "";
  for (const k of keys) if (text(data[k])) return text(data[k]);
  for (const v of Object.values(data)) {
    if (!isRecord(v)) continue;
    for (const k of keys) if (text(v[k])) return text(v[k]);
  }
  return "";
}

/** Which portal is calling, as far as the request says. */
function portalName(req: Request, area: string): string {
  const said = isRecord(req.body) ? text(req.body.source) || text(req.body.portal) : "";
  if (said) return said.slice(0, 60);
  if (area === "lms") return "LMS";
  if (area === "service") return "Root";
  return text(req.headers["x-delta-client"]) || "Portal";
}

/**
 * Logs every change as its request ends: who (set by `authenticate` by then), what (the route), and whether it went
 * through. Before every route, and never in a request's way — the line is written after the answer has gone, and a
 * line that cannot be written is a warning in the server's own log, nothing more.
 */
export function activityLogger(req: Request, res: Response, next: NextFunction): void {
  let route: ReturnType<typeof describeActivity> = null;
  try {
    route = describeActivity(req.method, req.path);
  } catch {
    route = null;
  }
  if (!route) return next();

  // What the answer says, kept only long enough to read the record's number off it.
  let answer: unknown;
  const json = res.json.bind(res);
  res.json = ((body: unknown) => {
    answer = body;
    return json(body);
  }) as typeof res.json;

  res.on("finish", () => {
    try {
      const body: Record<string, unknown> = isRecord(req.body) ? req.body : {};
      const described = describeActivity(req.method, req.path, body.decision ?? body.action) ?? route!;
      const area = described.path.split("/")[0] ?? "";
      const data = isRecord(answer) ? answer.data : undefined;
      const failure = isRecord(answer) && isRecord(answer.error) ? text(answer.error.message) : "";
      const ok = res.statusCode < 400;

      const signedIn = isRecord(data) && isRecord(data.user) ? data.user : null;
      const actorId = objectId(req.auth?.userId) ?? (signedIn ? objectId(signedIn.id ?? signedIn._id) : null);
      const portal = described.type === "portals";
      // Nobody known and nothing let in: a stranger knocking (an unsigned call, an expired session) is not a change.
      if (!actorId && area !== "auth" && (!portal || res.statusCode === 401 || res.statusCode === 503)) return;
      const orgId =
        objectId(req.auth?.organizationId) ??
        (isRecord(data) ? objectId(data.organizationId) : null) ??
        (signedIn ? objectId(signedIn.organizationId) : null);

      void ActivityLog.create({
        organizationId: orgId,
        type: described.type,
        action: described.action,
        method: req.method.toUpperCase(),
        path: described.path,
        step: described.step,
        actorKind: actorId ? "user" : portal ? "portal" : "unknown",
        actorId,
        // A refused sign-in keeps the address it was tried with — never the password.
        actorName: actorId ? "" : portal ? portalName(req, area) : area === "auth" ? text(body.email).toLowerCase() : "",
        recordId: described.recordId,
        ref: pick(data, REF_KEYS),
        about: described.type === "sign_in" ? "" : pick(data, ABOUT_KEYS),
        ok,
        status: res.statusCode,
        error: ok ? "" : failure.slice(0, 300),
      }).catch((err: unknown) => logger.warn(`Activity log: a line could not be written — ${err instanceof Error ? err.message : String(err)}`));
    } catch (err) {
      logger.warn(`Activity log: a line could not be made — ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  next();
}
