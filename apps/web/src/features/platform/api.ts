"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CreateOrganizationInput, InviteMemberInput, UpdateUserOrganizationsInput, UserOrganizationItem } from "@delta/shared";
import { api } from "@/lib/api";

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

export interface OrgRoleItem { id: string; key: string; name: string }

/** Platform org list is super-admin only; pass enabled=false for normal users
 *  so the query doesn't fire a guaranteed 403 (and its error toast). */
export function usePlatformOrgs(enabled = true) {
  return useQuery({
    queryKey: ["platform", "organizations"],
    queryFn: () => api.get<OrgListItem[]>("platform/organizations"),
    enabled,
  });
}

export function useCreateOrg() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateOrganizationInput) =>
      api.post<OrgListItem>("platform/organizations", input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["platform", "organizations"] }),
  });
}

export function usePlatformMembers(orgId: string) {
  return useQuery({
    queryKey: ["platform", "members", orgId],
    queryFn: () => api.get<MemberListItem[]>(`platform/organizations/${orgId}/members`),
    enabled: !!orgId,
  });
}

export function useOrgRoles(orgId: string) {
  return useQuery({
    queryKey: ["platform", "roles", orgId],
    queryFn: () => api.get<OrgRoleItem[]>(`platform/organizations/${orgId}/roles`),
    enabled: !!orgId,
  });
}

export function useInviteMember(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: InviteMemberInput) =>
      api.post<MemberListItem>(`platform/organizations/${orgId}/members`, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["platform", "members", orgId] }),
  });
}

export function useRemoveMember(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) =>
      api.del(`platform/organizations/${orgId}/members/${userId}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["platform", "members", orgId] }),
  });
}

/** Every organization and what one person is in it. Super admins only, like the rest of the platform routes. */
export function useUserOrganizations(userId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["platform", "user-organizations", userId],
    queryFn: () => api.get<UserOrganizationItem[]>(`platform/users/${userId}/organizations`),
    enabled,
    // Always as it is now: ticks are worked out against it.
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
}

export function useUpdateUserOrganizations() {
  const qc = useQueryClient();
  return useMutation({
    meta: { skipToast: true },
    mutationFn: ({ userId, input }: { userId: string; input: UpdateUserOrganizationsInput }) =>
      api.patch<UserOrganizationItem[]>(`platform/users/${userId}/organizations`, input),
    onSuccess: (data, { userId }) => {
      qc.setQueryData(["platform", "user-organizations", userId], data);
      void qc.invalidateQueries({ queryKey: ["platform", "members"] });
      void qc.invalidateQueries({ queryKey: ["platform", "organizations"] });
      // Their own switcher, when the account edited is the one signed in.
      void qc.invalidateQueries({ queryKey: ["my-orgs"] });
    },
  });
}
