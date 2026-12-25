import type { CompanyFlow } from "./company-selection";
import type { BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import { organization } from "better-auth/plugins/organization";
import { mcp } from "@better-auth/mcp";
import type { TenantStore } from "./tenant-store";
import {
  DEFAULT_ORGANIZATION_CURRENCY,
  DEFAULT_ORGANIZATION_TIMEZONE,
  organizationCurrencySchema,
  organizationTimezoneSchema,
} from "./organization-settings";

export const organizationOptions = {
  requireEmailVerificationOnInvitation: true,
  creatorRole: "admin",
  allowUserToCreateOrganization: false,
  organizationLimit: 1,
  schema: {
    invitation: {
      additionalFields: {
        inviterMembershipId: { type: "string", required: false, input: false },
      },
    },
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
        // Legacy provisioning defaults. The validators use Standard Schema
        // (Zod 4), which Better Auth 1.7.30 supports for additional fields.
        currency: {
          type: "string",
          required: false,
          defaultValue: DEFAULT_ORGANIZATION_CURRENCY,
          validator: { input: organizationCurrencySchema },
        },
        timezone: {
          type: "string",
          required: false,
          defaultValue: DEFAULT_ORGANIZATION_TIMEZONE,
          validator: { input: organizationTimezoneSchema },
        },
      },
    },
  },
  organizationHooks: {
    beforeUpdateOrganization: async (input: {
      organization: Record<string, unknown>;
    }) => {
      const organization = input.organization;

      if ("currency" in organization || "timezone" in organization) {
        throw new APIError("BAD_REQUEST", { message: "Use update_company_settings." });
      }
    },
  },
} as const;

export function buildAuthOptions(
  database: NonNullable<BetterAuthOptions["database"]>,
  baseURL: string,
  tenants: TenantStore,
  flow?: CompanyFlow,
  checkClaim?: (userId: string, organizationId: string) => Promise<unknown>,
) {
  return {
    database,
    baseURL,
    // Browser sessions must not bypass the tenant-aware membership commands.
    disabledPaths: [
      "/organization/update",
      ...(flow?.phase === "picker" ? [] : ["/oauth2/continue"]),
      ...(flow?.phase === "consent" ? [] : ["/oauth2/consent"]),
      "/organization/invite-member", "/organization/accept-invitation",
      "/organization/reject-invitation", "/organization/cancel-invitation",
      "/organization/add-member", "/organization/remove-member",
      "/organization/update-member-role", "/organization/leave",
      "/organization/create", "/organization/delete", "/organization/set-active",
    ],
    emailAndPassword: {
      enabled: true,
    },
    rateLimit: {
      enabled: true,
      storage: "database",
    },
    advanced: {
      // In Workers the client IP is in cf-connecting-ip, which the edge sets.
      // Trusting x-forwarded-for instead would let a caller choose its bucket.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    databaseHooks: {
      user: {
        create: {
          /**
           * Best effort: an after hook that throws would fail the sign-up
           * response even though the user row already committed. OAuth only
           * reads current memberships. It must not recreate a removed role.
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
          page: "/choose-company",
          async shouldRedirect(input) {
            if (!flow) throw new APIError("FORBIDDEN");
            return flow.redirect(input);
          },
          async consentReferenceId(input) {
            if (!flow) throw new APIError("FORBIDDEN");
            return flow.reference(input);
          },
        },
        // Both code exchange and refresh use the provider's original reference.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user || !referenceId || !checkClaim) throw new APIError("FORBIDDEN");
          await checkClaim(user.id, referenceId);
          return { org_id: referenceId };
        },
      }),
    ],
  } satisfies BetterAuthOptions;
}
