import { Types } from "mongoose";
import {
  hasPermission,
  type CreateOrganizationInput, type InviteMemberInput, type UpdateUserOrganizationsInput, type UserOrganizationItem,
} from "@delta/shared";
import { AppError } from "../../lib/http";
import { hashPassword } from "../../lib/password";
import { Organization } from "../organization/organization.model";
import { User } from "../user/user.model";
import { Role } from "../role/role.model";
import { seedDefaultRoles } from "../role/role.service";
import { recordsNaming } from "../user/user.service";

export interface OrgListItem {
  id: string;
  name: string;
  legalName: string;
  baseCurrency: string;
  memberCount: number;
  createdAt: string;
}

export interface MemberListItem {
  id: string;
  name: string;
  email: string;
  roleKey: string;
  roleName: string;
  status: string;
  memberStatus: string;
}

export async function listOrganizations(): Promise<OrgListItem[]> {
  const orgs = await Organization.find().sort({ createdAt: -1 });

  const results: OrgListItem[] = await Promise.all(
    orgs.map(async (org) => {
      const memberCount = await User.countDocuments({
        "memberships.organizationId": org._id,
        "memberships.status": "active",
      });
      return {
        id: org._id.toString(),
        name: org.name,
        legalName: (org.legalName as string | undefined) ?? "",
        baseCurrency: (org.baseCurrency as string | undefined) ?? "AED",
        memberCount,
        createdAt: (org as unknown as { createdAt: Date }).createdAt.toISOString(),
      };
    }),
  );
  return results;
}

export async function createOrganization(input: CreateOrganizationInput): Promise<OrgListItem> {
  const org = await Organization.create({
    name: input.name,
    legalName: input.legalName ?? "",
    baseCurrency: input.baseCurrency ?? "AED",
  });

  await seedDefaultRoles(org._id.toString());

  return {
    id: org._id.toString(),
    name: org.name,
    legalName: (org.legalName as string | undefined) ?? "",
    baseCurrency: (org.baseCurrency as string | undefined) ?? "AED",
    memberCount: 0,
    createdAt: (org as unknown as { createdAt: Date }).createdAt.toISOString(),
  };
}

export async function listMembers(orgId: string): Promise<MemberListItem[]> {
  const users = await User.find({ "memberships.organizationId": new Types.ObjectId(orgId) });

  const results: MemberListItem[] = [];
  for (const u of users) {
    const membership = u.memberships.find((m) => m.organizationId.equals(orgId));
    if (!membership) continue;
    const role = await Role.findById(membership.roleId).select("key name");
    results.push({
      id: u._id.toString(),
      name: u.name,
      email: u.email,
      roleKey: role?.key ?? "",
      roleName: role?.name ?? "",
      status: u.status,
      memberStatus: membership.status,
    });
  }
  return results;
}

export async function inviteMember(orgId: string, input: InviteMemberInput): Promise<MemberListItem> {
  const role = await Role.findOne({ _id: input.roleId, organizationId: orgId });
  if (!role) throw new AppError("VALIDATION_ERROR", "Invalid role for this organization");

  const existing = await User.findOne({ email: input.email.toLowerCase() });
  if (existing) {
    const alreadyMember = existing.memberships.some((m) => m.organizationId.equals(orgId));
    if (alreadyMember) throw new AppError("CONFLICT", "User is already a member of this organization");

    existing.memberships.push({
      organizationId: new Types.ObjectId(orgId),
      roleId: role._id,
      status: "active",
    });
    await existing.save();
    return {
      id: existing._id.toString(),
      name: existing.name,
      email: existing.email,
      roleKey: role.key,
      roleName: role.name,
      status: existing.status,
      memberStatus: "active",
    };
  }

  if (!input.password) throw new AppError("VALIDATION_ERROR", "Password required for new users");

  const user = await User.create({
    name: input.name,
    email: input.email,
    passwordHash: await hashPassword(input.password),
    isSuperAdmin: false,
    status: "active",
    memberships: [{ organizationId: new Types.ObjectId(orgId), roleId: role._id, status: "active" }],
  });

  return {
    id: user._id.toString(),
    name: user.name,
    email: user.email,
    roleKey: role.key,
    roleName: role.name,
    status: "active",
    memberStatus: "active",
  };
}

export interface RoleListItem { id: string; key: string; name: string }

export async function listOrgRoles(orgId: string): Promise<RoleListItem[]> {
  const roles = await Role.find({ organizationId: orgId }).sort({ name: 1 }).select("key name");
  return roles.map((r) => ({ id: r._id.toString(), key: r.key, name: r.name }));
}

export async function removeMember(orgId: string, userId: string): Promise<void> {
  const user = await User.findById(userId);
  if (!user) throw new AppError("NOT_FOUND", "User not found");

  const idx = user.memberships.findIndex((m) => m.organizationId.equals(orgId));
  if (idx === -1) throw new AppError("NOT_FOUND", "User is not a member of this organization");

  user.memberships.splice(idx, 1);
  await user.save();
}

async function findUser(userId: string) {
  const user = Types.ObjectId.isValid(userId) ? await User.findById(userId) : null;
  if (!user) throw new AppError("NOT_FOUND", "User not found");
  return user;
}

/** Every organization, with what this person is in each and the roles they could hold there. */
export async function listUserOrganizations(userId: string): Promise<UserOrganizationItem[]> {
  const user = await findUser(userId);
  const orgs = await Organization.find().select("name").sort({ name: 1 });
  // Only these organizations' roles: a live database also holds old ones that belong to none.
  const roles = await Role.find({ organizationId: { $in: orgs.map((o) => o._id) } })
    .select("organizationId key name permissions").sort({ name: 1 });
  return orgs.map((org) => {
    const m = user.memberships.find((x) => String(x.organizationId) === org._id.toString());
    return {
      id: org._id.toString(),
      name: org.name,
      member: m?.status === "active",
      roleId: m?.roleId?.toString() ?? "",
      suspended: m?.status === "suspended",
      roles: roles
        .filter((r) => r.organizationId.equals(org._id))
        .map((r) => ({
          id: r._id.toString(), key: r.key, name: r.name,
          canSwitch: hasPermission(r.permissions ?? [], "organization:switch"),
        })),
    };
  });
}

/**
 * Change which organizations somebody works in, and their role in each.
 *
 * Everything is checked before anything is written, so a bad role in one organization doesn't leave the others half
 * done. Taking somebody out of an organization whose invoices or expenses carry their name stops their access and
 * keeps the membership, as removing a user there would ask for: those records still need to say who it was.
 */
export async function updateUserOrganizations(
  userId: string,
  input: UpdateUserOrganizationsInput,
): Promise<UserOrganizationItem[]> {
  const user = await findUser(userId);

  for (const { organizationId, roleId } of input.set) {
    const org = await Organization.findById(organizationId).select("name");
    if (!org) throw new AppError("NOT_FOUND", "Organization not found");
    const role = await Role.exists({ _id: roleId, organizationId });
    if (!role) throw new AppError("VALIDATION_ERROR", `Invalid role for ${org.name}`);
  }
  const named = new Set<string>();
  for (const organizationId of input.remove) {
    const { invoices, expenses } = await recordsNaming(organizationId, userId);
    if (invoices + expenses > 0) named.add(organizationId.toLowerCase());
  }

  for (const { organizationId, roleId } of input.set) {
    const m = user.memberships.find((x) => x.organizationId.equals(organizationId));
    if (m) {
      m.roleId = new Types.ObjectId(roleId);
      m.status = "active";
    } else {
      user.memberships.push({
        organizationId: new Types.ObjectId(organizationId), roleId: new Types.ObjectId(roleId), status: "active",
      });
    }
  }
  for (const organizationId of input.remove) {
    const idx = user.memberships.findIndex((x) => x.organizationId.equals(organizationId));
    if (idx === -1) continue;
    if (named.has(organizationId.toLowerCase())) user.memberships[idx]!.status = "suspended";
    else user.memberships.splice(idx, 1);
  }

  // Suspending is how an account is closed; one that belongs nowhere could never sign in, and no list would show it.
  if (!user.isSuperAdmin && !user.memberships.some((m) => m.status === "active")) {
    throw new AppError("CONFLICT", `${user.name} has to belong to at least one organization. Suspend the account instead.`);
  }
  await user.save();
  return listUserOrganizations(userId);
}
