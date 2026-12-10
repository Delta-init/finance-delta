import { Types } from "mongoose";
import type { ActivityLogRow } from "@delta/shared";
import { User } from "../user/user.model";
import { ActivityLog } from "./activity-log.model";

export interface ActivityLogQuery {
  page: number;
  pageSize: number;
  search?: string;
  type?: string;
  action?: string;
  /** A user's id, or "portal" for every change the other portals made. */
  actor?: string;
  result?: "ok" | "refused";
  from?: string;
  to?: string;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * An organization's lines: its own, and the ones that belong to none — a portal's call whose answer does not say where
 * it landed, a refused sign-in. Those are few and would otherwise be seen by nobody.
 */
function filterOf(orgId: string, q: Partial<ActivityLogQuery>): Record<string, unknown> {
  const and: Record<string, unknown>[] = [{ organizationId: { $in: [new Types.ObjectId(orgId), null] } }];
  if (q.type) and.push({ type: q.type });
  if (q.action) and.push({ action: q.action });
  if (q.actor === "portal") and.push({ actorKind: "portal" });
  else if (q.actor && Types.ObjectId.isValid(q.actor)) and.push({ actorId: new Types.ObjectId(q.actor) });
  if (q.result) and.push({ ok: q.result === "ok" });
  if (q.from || q.to) {
    // Dubai days, like every other list.
    and.push({
      createdAt: {
        ...(q.from ? { $gte: new Date(`${q.from}T00:00:00+04:00`) } : {}),
        ...(q.to ? { $lt: new Date(new Date(`${q.to}T00:00:00+04:00`).getTime() + 86_400_000) } : {}),
      },
    });
  }
  return { $and: and };
}

async function namesOf(ids: Types.ObjectId[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const users = await User.find({ _id: { $in: ids } }).select("name email").lean();
  return new Map(users.map((u) => [String(u._id), (u.name as string) || (u.email as string) || ""]));
}

/** The Logs page, newest first. */
export async function listActivityLogs(orgId: string, q: ActivityLogQuery) {
  const filter = filterOf(orgId, q) as { $and: Record<string, unknown>[] };
  if (q.search?.trim()) {
    const term = q.search.trim();
    const re = new RegExp(escape(term), "i");
    // A person's name is on the user, not the line: the people it matches, then their lines.
    const people = await User.find({ $or: [{ name: re }, { email: re }] }).select("_id").limit(200).lean();
    filter.$and.push({
      $or: [{ ref: re }, { about: re }, { path: re }, { actorName: re }, { error: re }, ...(people.length ? [{ actorId: { $in: people.map((p) => p._id) } }] : [])],
    });
  }
  const [docs, total] = await Promise.all([
    ActivityLog.find(filter).sort({ createdAt: -1, _id: -1 }).skip((q.page - 1) * q.pageSize).limit(q.pageSize).lean(),
    ActivityLog.countDocuments(filter),
  ]);
  const names = await namesOf(docs.map((d) => d.actorId).filter((id): id is Types.ObjectId => !!id));
  const rows: ActivityLogRow[] = docs.map((d) => ({
    id: String(d._id),
    at: (d.createdAt as Date).toISOString(),
    type: d.type as ActivityLogRow["type"],
    action: d.action as ActivityLogRow["action"],
    path: d.path,
    step: d.step ?? "",
    method: d.method,
    actorKind: d.actorKind as ActivityLogRow["actorKind"],
    actorId: d.actorId ? String(d.actorId) : null,
    actorName: d.actorId ? names.get(String(d.actorId)) || "Someone no longer here" : d.actorName || (d.actorKind === "portal" ? "Portal" : "Not signed in"),
    ref: d.ref ?? "",
    about: d.about ?? "",
    recordId: d.recordId ?? "",
    ok: d.ok,
    status: d.status,
    error: d.error ?? "",
  }));
  return { rows, meta: { page: q.page, pageSize: q.pageSize, total, pageCount: Math.max(1, Math.ceil(total / q.pageSize)) } };
}

/** Everyone with a line in the log, for the "By" filter. */
export async function activityLogPeople(orgId: string): Promise<{ id: string; name: string }[]> {
  const ids = (await ActivityLog.distinct("actorId", { ...filterOf(orgId, {}), actorId: { $ne: null } })) as Types.ObjectId[];
  const names = await namesOf(ids);
  return ids
    .map((id) => ({ id: String(id), name: names.get(String(id)) || "Someone no longer here" }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
