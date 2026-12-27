import { env } from "cloudflare:workers";
import { createAuth, lookupMembership } from "./auth-config";

const runtimeAuth = createAuth(env);

export const auth = runtimeAuth.auth;
export const issuer = runtimeAuth.issuer;
export const resource = runtimeAuth.resource;
export const getOrganizationAdapter = runtimeAuth.getOrganizationAdapter;
export const findMembership = (userId: string, organizationId: string) =>
  lookupMembership(env.AUTH_DB, userId, organizationId);
