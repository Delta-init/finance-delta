import { Router } from "express";
import { createOrganizationSchema, inviteMemberSchema, updateUserOrganizationsSchema } from "@delta/shared";
import { authenticate } from "../../middleware/auth";
import { requireSuperAdmin } from "../../middleware/rbac";
import { validateBody } from "../../middleware/validate";
import * as c from "./platform.controller";

const router = Router();
router.use(authenticate, requireSuperAdmin);

router.get("/organizations", c.listOrgs);
router.post("/organizations", validateBody(createOrganizationSchema), c.createOrg);
router.get("/organizations/:orgId/roles", c.listOrgRoles);
router.get("/organizations/:orgId/members", c.listMembers);
router.post("/organizations/:orgId/members", validateBody(inviteMemberSchema), c.inviteMember);
router.delete("/organizations/:orgId/members/:userId", c.removeMember);

// One person's organizations, all at once: Edit user (2026-12-24).
router.get("/users/:userId/organizations", c.listUserOrganizations);
router.patch("/users/:userId/organizations", validateBody(updateUserOrganizationsSchema), c.updateUserOrganizations);

export default router;
