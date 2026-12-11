import type { BetterAuthOptions } from "better-auth";
import { jwt } from "better-auth/plugins";
import { organization } from "better-auth/plugins/organization";
import { mcp } from "@better-auth/mcp";
import type { TenantStore } from "./tenant-store";

export const organizationOptions = {
  creatorRole: "admin",
  allowUserToCreateOrganization: false,
  organizationLimit: 1,
  schema: {
    organization: {
      additionalFields: {
        isPersonal: {
          type: "boolean",
          required: false,
          defaultValue: false,
          input: false,
        },
        personalOwnerId: {
          type: "string",
          required: false,
          input: false,
        },
      },
    },
  },
} as const;

export function buildAuthOptions(
  database: NonNullable<BetterAuthOptions["database"]>,
  baseURL: string,
  tenants: TenantStore,
) {
  return {
    database,
    baseURL,
    emailAndPassword: {
      enabled: true,
    },
    rateLimit: {
      enabled: true,
      storage: "database",
    },
    databaseHooks: {
      user: {
        create: {
          /**
           * Best effort: an after hook that throws would fail the sign-up
           * response even though the user row already committed. The OAuth
           * flow calls `ensurePersonalCompany` again, so a missed company is
           * repaired on the next sign-in instead of being lost.
           */
          after: async (user) => {
            try {
              const result = await tenants.ensurePersonalCompany(user.id, user.name);
              if (!result.ok) {
                console.error(
                  `[auth] personal company not confirmed for user ${user.id}: ${result.reason}`,
                );
              }
            } catch (error) {
              console.error(`[auth] personal company creation failed for user ${user.id}:`, error);
            }
          },
        },
      },
    },
    plugins: [
      organization(organizationOptions),
      jwt(),
      mcp({
        resource: new URL("/mcp", baseURL).toString(),
        loginPage: "/login",
        consentPage: "/consent",
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationRequirePKCE: true,
        clientRegistrationDefaultApplicationType: "infer",
        rateLimit: { register: { window: 60, max: 5 } },
        postLogin: {
          page: "/login",
          /**
           * The value becomes the consent's reference id, which the access
           * token later carries as `org_id`. It is returned only after the
           * company and membership were both read back from D1.
           */
          consentReferenceId: async ({ user }) => {
            const result = await tenants.ensurePersonalCompany(user.id, user.name);
            return result.ok ? result.organizationId : undefined;
          },
          // One personal company per user, so there is nothing to choose.
          shouldRedirect: async () => false,
        },
        /**
         * A company claim is added only when the token's reference id still
         * names exactly one membership. Otherwise the token stays valid but
         * company-less, and /mcp refuses it.
         */
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user || !referenceId) return {};
          const memberships = await tenants.findMemberships(user.id, referenceId);
          return memberships.length === 1 ? { org_id: referenceId } : {};
        },
      }),
    ],
  } satisfies BetterAuthOptions;
}
