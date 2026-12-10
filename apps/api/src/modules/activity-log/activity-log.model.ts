import { Schema, model } from "mongoose";
import { ACTIVITY_ACTIONS, ACTIVITY_ACTOR_KINDS, ACTIVITY_TYPES } from "@delta/shared";

/**
 * One change made through the API (the user, 2026-12-10 — the Logs page). Written by the request itself as it ends
 * (activity-log.middleware.ts), never by the route. Kept forever, like the email log. Never holds what was typed:
 * no request body, so no password and no client's details beyond the record's own number and name.
 */
const activityLogSchema = new Schema(
  {
    /** Null for a portal's call whose answer does not say which organization it landed in, and a refused sign-in. */
    organizationId: { type: Schema.Types.ObjectId, default: null },
    type: { type: String, enum: ACTIVITY_TYPES, required: true },
    action: { type: String, enum: ACTIVITY_ACTIONS, required: true },
    method: { type: String, required: true },
    path: { type: String, required: true },
    step: { type: String, default: "" },
    actorKind: { type: String, enum: ACTIVITY_ACTOR_KINDS, required: true },
    actorId: { type: Schema.Types.ObjectId, ref: "User", default: null },
    /** A portal's name, or the address a refused sign-in was tried with; a person's name is read from the user. */
    actorName: { type: String, default: "" },
    recordId: { type: String, default: "" },
    ref: { type: String, default: "" },
    about: { type: String, default: "" },
    ok: { type: Boolean, required: true },
    status: { type: Number, required: true },
    error: { type: String, default: "" },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

activityLogSchema.index({ organizationId: 1, createdAt: -1 });
activityLogSchema.index({ organizationId: 1, type: 1, createdAt: -1 });
activityLogSchema.index({ organizationId: 1, actorId: 1, createdAt: -1 });

export const ActivityLog = model("ActivityLog", activityLogSchema);
