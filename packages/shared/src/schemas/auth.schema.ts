import { z } from "zod";

export const loginSchema = z.object({
  email: z.string().email("Enter a valid email"),
  password: z.string().min(1, "Password is required"),
});
export type LoginInput = z.infer<typeof loginSchema>;

export const refreshSchema = z.object({
  refreshToken: z.string().min(1),
});
export type RefreshInput = z.infer<typeof refreshSchema>;

/** Shape returned to the client on a successful auth. */
export const authUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().email(),
  organizationId: z.string(),
  orgName: z.string().optional(),
  roleKey: z.string(),
  roleName: z.string(),
  permissions: z.array(z.string()),
  isSuperAdmin: z.boolean().optional().default(false),
  baseCurrency: z.string().optional().default("AED"),
});
export type AuthUser = z.infer<typeof authUserSchema>;

/** Minimal org info returned in the org-picker step. */
export const orgChoiceItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  baseCurrency: z.string(),
});
export type OrgChoiceItem = z.infer<typeof orgChoiceItemSchema>;

/** Returned when a user belongs to multiple orgs and must pick one. */
export const orgChoiceResultSchema = z.object({
  status: z.literal("choose_org"),
  orgs: z.array(orgChoiceItemSchema),
  pendingToken: z.string(),
});
export type OrgChoiceResult = z.infer<typeof orgChoiceResultSchema>;

/** Normal successful auth result. */
export const authSuccessSchema = z.object({
  user: authUserSchema,
  accessToken: z.string(),
  refreshToken: z.string(),
});
export type AuthSuccess = z.infer<typeof authSuccessSchema>;

export const authResultSchema = z.union([authSuccessSchema, orgChoiceResultSchema]);
export type AuthResult = z.infer<typeof authResultSchema>;

export const switchOrgSchema = z.object({
  organizationId: z.string().min(1, "Organization is required"),
});
export type SwitchOrgInput = z.infer<typeof switchOrgSchema>;

/** Platform-level org creation by super admin or org admin. */
export const createOrganizationSchema = z.object({
  name: z.string().min(1).max(100),
  legalName: z.string().max(200).optional(),
  baseCurrency: z.string().min(3).max(3).default("AED"),
});
export type CreateOrganizationInput = z.infer<typeof createOrganizationSchema>;

/** Invite an existing user to an org, or create & invite. */
export const inviteMemberSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1).max(100),
  roleId: z.string().min(1),
  password: z.string().min(6).optional(),
});
export type InviteMemberInput = z.infer<typeof inviteMemberSchema>;

/**
 * Which organizations somebody works in, and as what (2026-12-24) — a super admin's to change, from Edit user.
 * Only what changes is sent, so two people editing the same account don't undo each other.
 */
const objectIdSchema = z.string().regex(/^[0-9a-f]{24}$/i, "Not a valid id");
export const updateUserOrganizationsSchema = z
  .object({
    /** Belongs here, with this role: added, brought back, or given another role. */
    set: z.array(z.object({ organizationId: objectIdSchema, roleId: objectIdSchema })).max(200).default([]),
    /** No longer works here. */
    remove: z.array(objectIdSchema).max(200).default([]),
  })
  .refine((v) => {
    const ids = [...v.set.map((s) => s.organizationId), ...v.remove].map((id) => id.toLowerCase());
    return new Set(ids).size === ids.length;
  }, { message: "Each organization can be given once", path: ["set"] });
export type UpdateUserOrganizationsInput = z.infer<typeof updateUserOrganizationsSchema>;

/** One organization on the platform, and what this person is in it. */
export interface UserOrganizationItem {
  id: string;
  name: string;
  /** Works here now. */
  member: boolean;
  /** The role they hold, or held before their access here was stopped; "" when they never belonged. */
  roleId: string;
  /** Access stopped, membership kept: records here carry their name. */
  suspended: boolean;
  /** `canSwitch`: whether the role lets them move to another organization from here. */
  roles: { id: string; key: string; name: string; canSwitch: boolean }[];
}

/**
 * "I forgot my password".
 *
 * The response never varies, so this schema is the only place an unknown
 * address is treated differently from a known one — and it is not, it just
 * has to be an address.
 */
export const forgotPasswordSchema = z.object({
  email: z.string().email("Enter a valid email"),
});
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;

/** Spending a one-time link to set a password. */
export const resetPasswordSchema = z.object({
  token: z.string().min(1, "Missing token"),
  // Same floor as creating an account, so a link cannot be used to set a
  // weaker password than the account could have been given in the first place.
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(128),
});
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
