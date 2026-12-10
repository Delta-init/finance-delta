import { Router } from "express";
import { z } from "zod";
import { ACTIVITY_ACTIONS, ACTIVITY_TYPES } from "@delta/shared";
import { authenticate } from "../../middleware/auth";
import { requirePermission } from "../../middleware/rbac";
import { parseQuery } from "../../middleware/validate";
import { asyncHandler, ok } from "../../lib/http";
import { activityLogPeople, listActivityLogs } from "./activity-log.service";

const router = Router();
router.use(authenticate);
// Administrators (their role has everything), and whoever a role gives it to.
router.use(requirePermission("activity_log:read"));

const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const query = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().max(200).optional(),
  type: z.enum(ACTIVITY_TYPES).optional(),
  action: z.enum(ACTIVITY_ACTIONS).optional(),
  actor: z.string().max(40).optional(),
  result: z.enum(["ok", "refused"]).optional(),
  from: DAY.optional(),
  to: DAY.optional(),
});

router.get("/", asyncHandler(async (req, res) => {
  const { rows, meta } = await listActivityLogs(req.auth!.organizationId, parseQuery(query, req.query));
  ok(res, rows, meta);
}));

router.get("/people", asyncHandler(async (req, res) => {
  ok(res, await activityLogPeople(req.auth!.organizationId));
}));

export default router;
