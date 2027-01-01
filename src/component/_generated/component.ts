/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    connection: {
      activateAdditionalAccounts: FunctionReference<
        "mutation",
        "internal",
        { organization: string },
        null,
        Name
      >;
      additionalAccountsActive: FunctionReference<
        "query",
        "internal",
        { organization: string },
        boolean,
        Name
      >;
      clearGrants: FunctionReference<
        "mutation",
        "internal",
        { limit?: number },
        { deleted: number; done: boolean },
        Name
      >;
      completeSetupStep: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          sshPublicKey?: string;
          step: string;
        },
        | { status: "completed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      configurePasskeySigner: FunctionReference<
        "mutation",
        "internal",
        { key: string; organization: string; signer: string },
        null,
        Name
      >;
      connect: FunctionReference<
        "action",
        "internal",
        {
          blob: string;
          method?: string;
          organization: string;
          reach: Array<string>;
          requested: Array<{ provider: string; resourceType: string }>;
        },
        | {
            account: { id: string; name: string };
            connection: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      connectShared: FunctionReference<
        "action",
        "internal",
        {
          blob: string;
          method?: string;
          owner: string;
          requested: Array<{ provider: string; resourceType: string }>;
          uses: Array<{ organization: string; reach: Array<string> }>;
        },
        | {
            account: { id: string; name: string };
            connection: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      disconnect: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          forgetUnreadable?: boolean;
          organization: string;
        },
        | { notEnded?: string; status: "disconnected" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      exportSealed: FunctionReference<
        "query",
        "internal",
        { connection: string; organization: string },
        {
          account: { id: string; name: string };
          expiresAt: number | null;
          keyVersion: number;
          organization: string;
          reach: Array<string>;
          refreshable: boolean;
          resources: Array<{ provider: string; resourceType: string }>;
          sealed: string;
          system: string;
          uses?: Array<{ organization: string; reach: Array<string> }>;
        } | null,
        Name
      >;
      forOrganization: FunctionReference<
        "query",
        "internal",
        { organization: string },
        Array<{
          account: { id: string; name: string };
          connection: string;
          expiresAt: number | null;
          method?: string;
          resources: Array<{ provider: string; resourceType: string }>;
          setup: Array<
            | {
                _tag: "OrganizationPasskey";
                completedAt?: number;
                instructions: string;
                rpId: string;
                signerConfigured: boolean;
                step: string;
                url?: string;
              }
            | {
                _tag: "OrganizationSshKey";
                canAutomate?: boolean;
                completedAt?: number;
                instructions: string;
                keyTitle: string;
                sshPublicKey?: string;
                step: string;
                url?: string;
              }
          >;
          status:
            | { _tag: "Connected" }
            | { _tag: "SetupIncomplete"; missing: Array<string> }
            | { _tag: "SignInExpired" };
        }>,
        Name
      >;
      importSealed: FunctionReference<
        "action",
        "internal",
        {
          account: { id: string; name: string };
          expiresAt: number | null;
          fromSystem: string;
          keyVersion: number;
          method?: string;
          organization: string;
          reach: Array<string>;
          refreshable: boolean;
          resources: Array<{ provider: string; resourceType: string }>;
          sealed: string;
          uses?: Array<{ organization: string; reach: Array<string> }>;
        },
        | {
            account: { id: string; name: string };
            connection: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      issue: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          grant: { instance: string; permission: string; resourceType: string };
          job: {
            environment: string | null;
            idToken: string | null;
            repository: { id: string; name: string; owner: string };
            step: "context" | "build" | "deploy";
          };
          organization: string;
        },
        | {
            expiresAt: number | null;
            status: "issued";
            variables: Record<string, string>;
          }
        | { reason: string; status: "unavailable" }
        | { reason: string; status: "refused" },
        Name
      >;
      migrateFilesystems: FunctionReference<
        "mutation",
        "internal",
        { connection: string; organization: string },
        { grants: number; resources: number },
        Name
      >;
      ofOrganization: FunctionReference<
        "query",
        "internal",
        { organization: string },
        | { connection: string; status: "connected" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      options: FunctionReference<
        "query",
        "internal",
        {},
        Array<{
          canonicalType?: string;
          description: string;
          deviceCodeHasUserCode?: boolean;
          id: string;
          inputs: Array<{
            description?: string;
            file?: boolean;
            input:
              { _tag: "FreeText" } | { _tag: "Choice"; options: Array<string> };
            label?: string;
            multiline?: boolean;
            name: string;
            optional?: boolean;
            secret?: boolean;
          }>;
          instructions?: string;
          label: string;
          setupSteps?: Array<
            | {
                _tag: "OrganizationPasskey";
                methods?: Array<string>;
                rpId: string;
                step: string;
              }
            | {
                _tag: "OrganizationSshKey";
                canAutomate?: boolean;
                host?: string;
                methods?: Array<string>;
                step: string;
              }
          >;
          signInHost?: string;
          steps: Array<{ kind: "device-code" | "oauth-pkce" | "done" }>;
        }>,
        Name
      >;
      pollSetupStep: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          requestId: string;
          sshPublicKey?: string;
          step: string;
        },
        | {
            requestId: string;
            status: "waiting";
            step:
              | {
                  expiresAt: number;
                  kind: "device-code";
                  pollAfterMs: number;
                  userCode: string;
                  verificationUrl: string;
                  verificationUrlComplete?: string;
                }
              | {
                  authorizationUrl: string;
                  expiresAt: number;
                  kind: "oauth-pkce";
                  pollAfterMs: number;
                };
          }
        | { status: "completed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      request: FunctionReference<
        "query",
        "internal",
        {
          method?: string;
          replacing?: { connection: string; organization: string };
          requested: Array<{ provider: string; resourceType: string }>;
        },
        | {
            request: {
              parameters: Record<string, string>;
              scopes: Array<string>;
            };
            status: "ready";
            warning: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      schema: FunctionReference<
        "query",
        "internal",
        {},
        Array<{
          provider: string;
          resourceTypes: Array<{
            changes: any;
            description: string;
            events?: Array<{ description: string; name: string; payload: any }>;
            idParts?: Array<string>;
            label: string;
            module: string;
            name: string;
            operations: Array<{
              args: Record<string, { fieldType: any; optional: boolean }>;
              authorizeAt?: "createdIn";
              execution?: "action" | "mutation" | "query";
              idArguments: Array<{
                argument: string;
                permission: string;
                resourceType: string;
              }>;
              name: string;
              requires: string;
              returns: any;
              watchable?: boolean;
            }>;
            parent: any;
            permissionCapabilities?: Record<string, Array<string>>;
            permissions: Array<string>;
            requires: {
              create: string;
              get: string;
              list: string;
              remove: string;
              update: string;
            };
            resource: any;
            setup?: {
              args: Record<string, { fieldType: any; optional: boolean }>;
              authorizeAt?: "createdIn";
              requires: string;
              resourceArguments: Array<{
                argument: string;
                optional: boolean;
                provider: string;
                resourceType: string;
              }>;
              returns: any;
            };
            spec: any;
          }>;
        }>,
        Name
      >;
      setupSteps: FunctionReference<
        "query",
        "internal",
        {},
        Array<
          | {
              _tag: "OrganizationPasskey";
              methods?: Array<string>;
              rpId: string;
              step: string;
            }
          | {
              _tag: "OrganizationSshKey";
              canAutomate?: boolean;
              host?: string;
              methods?: Array<string>;
              step: string;
            }
        >,
        Name
      >;
      startSetupStep: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          sshPublicKey?: string;
          step: string;
        },
        | {
            requestId: string;
            status: "waiting";
            step:
              | {
                  expiresAt: number;
                  kind: "device-code";
                  pollAfterMs: number;
                  userCode: string;
                  verificationUrl: string;
                  verificationUrlComplete?: string;
                }
              | {
                  authorizationUrl: string;
                  expiresAt: number;
                  kind: "oauth-pkce";
                  pollAfterMs: number;
                };
          }
        | { status: "completed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      status: FunctionReference<
        "query",
        "internal",
        { connection: string; organization: string },
        | {
            account: { id: string; name: string };
            expiresAt: number | null;
            status: "connected";
          }
        | { status: "missing" },
        Name
      >;
      types: FunctionReference<
        "query",
        "internal",
        {},
        Array<{ permissions: Array<string>; provider: string; type: string }>,
        Name
      >;
    };
    filesystems: {
      create: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          spec: { name: string; pool: string; region: string; sizeGib: number };
        },
        | {
            resource: {
              id: string;
              name: string;
              pool: string;
              region: string;
              sizeGib: number;
              state: "creating" | "ready";
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      createFresh: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          id: string;
          organization: string;
          region: string;
          sizeGib: number;
        },
        | { region: string; shareId: string; status: "created" }
        | { reason: string; status: "refused" }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        { connection: string; id: string; organization: string },
        | {
            resource: {
              id: string;
              name: string;
              pool: string;
              region: string;
              sizeGib: number;
              state: "creating" | "ready";
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      getExact: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          id: string;
          organization: string;
          shareId: string;
        },
        | {
            ready: boolean;
            region: string;
            shareId: string;
            status: "found";
            vpcIds: Array<string>;
          }
        | { status: "missing" }
        | { reason: string; status: "refused" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        { connection: string; organization: string; parent: { pool: string } },
        | {
            resources: Array<{
              id: string;
              name: string;
              pool: string;
              region: string;
              sizeGib: number;
              state: "creating" | "ready";
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        { connection: string; id: string; organization: string },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      removeExact: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          id: string;
          organization: string;
          shareId: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "refused" }
        | { reason: string; status: "refused" },
        Name
      >;
      resolve: FunctionReference<
        "action",
        "internal",
        { connection: string; name: string; organization: string },
        | { immutableId: string; status: "resolved" }
        | { status: "not_found" }
        | { reason: string; status: "refused" },
        Name
      >;
      setup: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          id: string;
          organization: string;
          region: string;
          sizeGib: number;
        },
        | {
            resource: {
              id: string;
              immutableId: string;
              name: string;
              pool: string;
              region: string;
              sizeGib: number;
              state: "creating" | "ready";
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          changes: { sizeGib?: number };
          connection: string;
          id: string;
          organization: string;
        },
        | {
            resource: {
              id: string;
              name: string;
              pool: string;
              region: string;
              sizeGib: number;
              state: "creating" | "ready";
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
    reports: {
      report: FunctionReference<
        "action",
        "internal",
        {
          exitCode: number | null;
          outputBase64: string;
          secret: string;
          timedOut: boolean;
          worker: string;
        },
        any,
        Name
      >;
    };
    workers: {
      create: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          spec: {
            command: Array<string>;
            cpus: number;
            environment: Record<string, string>;
            filesystems: Array<{
              filesystem: string;
              immutableId?: string;
              path: string;
              readOnly?: boolean;
            }>;
            image: string;
            memoryGib: number;
            name: string;
            network:
              | { kind: "none" }
              | {
                  addresses: Array<string>;
                  kind: "addresses";
                  ports?: Array<number>;
                }
              | { kind: "internet" };
            pool: string;
            timeoutSeconds?: number;
          };
        },
        | {
            resource: {
              createdAt: number;
              endedAt: number | null;
              exitCode: number | null;
              id: string;
              image?: string;
              machines: number;
              name: string;
              output: string | null;
              pool: string;
              state:
                "starting" | "running" | "succeeded" | "failed" | "timedOut";
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      createBound: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          id: string;
          organization: string;
          owner: string;
          spec: {
            command: Array<string>;
            cpus: number;
            environment: Record<string, string>;
            filesystems: Array<{
              filesystem: string;
              immutableId?: string;
              path: string;
              readOnly?: boolean;
            }>;
            image: string;
            memoryGib: number;
            name: string;
            network:
              | { kind: "none" }
              | {
                  addresses: Array<string>;
                  kind: "addresses";
                  ports?: Array<number>;
                }
              | { kind: "internet" };
            pool: string;
            timeoutSeconds?: number;
          };
        },
        | {
            resource: {
              createdAt: number;
              endedAt: number | null;
              exitCode: number | null;
              id: string;
              image?: string;
              machines: number;
              name: string;
              output: string | null;
              pool: string;
              state:
                "starting" | "running" | "succeeded" | "failed" | "timedOut";
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        { connection: string; id: string; organization: string },
        | {
            resource: {
              createdAt: number;
              endedAt: number | null;
              exitCode: number | null;
              id: string;
              image?: string;
              machines: number;
              name: string;
              output: string | null;
              pool: string;
              state:
                "starting" | "running" | "succeeded" | "failed" | "timedOut";
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      getBound: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          id: string;
          organization: string;
          owner: string;
          worker: string;
        },
        | {
            resource: {
              createdAt: number;
              endedAt: number | null;
              exitCode: number | null;
              id: string;
              image?: string;
              machines: number;
              name: string;
              output: string | null;
              pool: string;
              state:
                "starting" | "running" | "succeeded" | "failed" | "timedOut";
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" }
        | { reason: string; status: "refused" },
        Name
      >;
      getPlacement: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          id: string;
          organization: string;
          worker: string;
        },
        | { dropletId: number; region: string; status: "found"; vpcId: string }
        | { status: "missing" }
        | { reason: string; status: "refused" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        { connection: string; organization: string; parent: { pool: string } },
        | {
            resources: Array<{
              createdAt: number;
              endedAt: number | null;
              exitCode: number | null;
              id: string;
              image?: string;
              machines: number;
              name: string;
              output: string | null;
              pool: string;
              state:
                "starting" | "running" | "succeeded" | "failed" | "timedOut";
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        { connection: string; id: string; organization: string },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      removeBound: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          id: string;
          organization: string;
          owner: string;
          worker: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" }
        | { reason: string; status: "refused" },
        Name
      >;
      resolve: FunctionReference<
        "action",
        "internal",
        { connection: string; name: string; organization: string },
        | { immutableId: string; status: "resolved" }
        | { status: "not_found" }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          changes: {
            command?: Array<string>;
            environment?: Record<string, string>;
            image?: string;
          };
          connection: string;
          id: string;
          organization: string;
        },
        | {
            resource: {
              createdAt: number;
              endedAt: number | null;
              exitCode: number | null;
              id: string;
              image?: string;
              machines: number;
              name: string;
              output: string | null;
              pool: string;
              state:
                "starting" | "running" | "succeeded" | "failed" | "timedOut";
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
  };
