import { v } from "convex/values";
import { Option } from "effect";
import { digitalOceanIdentity } from "../identity";
import { mutation } from "./_generated/server";
import { connector } from "./connector";

export const {
  status,
  forOrganization,
  types,
  schema,
  options,
  setupSteps,
  forget,
  allow,
  issue,
  sealedOf,
  beginRefresh,
  reseal,
  releaseRefresh,
  expireSignIn,
  recordSetupStep,
  configurePasskeySigner,
  passkeySignerOf,
} = connector.connection;
export const completeSetupStep: typeof connector.connection.completeSetupStep = connector.connection.completeSetupStep;
export const startSetupStep: typeof connector.connection.startSetupStep = connector.connection.startSetupStep;
export const pollSetupStep: typeof connector.connection.pollSetupStep = connector.connection.pollSetupStep;
export const store: typeof connector.connection.store = connector.connection.store;
export const ofOrganization: typeof connector.connection.ofOrganization = connector.connection.ofOrganization;
export const activateAdditionalAccounts: typeof connector.connection.activateAdditionalAccounts = connector.connection.activateAdditionalAccounts;
export const additionalAccountsActive: typeof connector.connection.additionalAccountsActive = connector.connection.additionalAccountsActive;
export const connect: typeof connector.connection.connect = connector.connection.connect;
export const connectShared: typeof connector.connection.connectShared = connector.connection.connectShared;
export const request: typeof connector.connection.request = connector.connection.request;
export const exportSealed: typeof connector.connection.exportSealed = connector.connection.exportSealed;
export const importSealed: typeof connector.connection.importSealed = connector.connection.importSealed;
export const disconnect: typeof connector.connection.disconnect = connector.connection.disconnect;
export const authorized: typeof connector.connection.authorized = connector.connection.authorized;

/**
 * The installing app calls this once per connection, as its stored owner. A shared sign-in has one resource
 * selection for all its uses, so all their grants must change in the same transaction. Never replay allow(),
 * which replaces a holder's grants, or materialize the implicit selection of a pre-0.10 connection.
 */
export const migrateFilesystems = mutation({
  args: { connection: v.string(), organization: v.string() },
  returns: v.object({ grants: v.number(), resources: v.number() }),
  handler: async (ctx, { connection, organization }) => {
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("connections", connection));
    const maybeRow = Option.isNone(maybeId) ? Option.none() : Option.fromNullOr(await ctx.db.get(maybeId.value));
    if (Option.isNone(maybeRow) || maybeRow.value.organization !== organization || maybeRow.value.system !== digitalOceanIdentity.system) {
      throw new Error("No DigitalOcean connection belongs to this owner under that ID.");
    }
    const row = maybeRow.value;
    /** None for a connection older than 0.10, which selects every type without saying so. */
    const maybeResources = Option.fromUndefinedOr(row.resources);

    const MIGRATION_LIMIT = 4096;
    const grants = await ctx.db
      .query("grants")
      .withIndex("by_connection_and_holder", (q) => q.eq("connection", row._id))
      .take(MIGRATION_LIMIT);
    if (grants.length === MIGRATION_LIMIT) {
      throw new Error("This connection has too many grants to migrate in a single transaction.");
    }
    const legacy = grants.filter((grant) => grant.resourceType === "volume");
    const selecting = (resourceType: string) =>
      Option.match(maybeResources, {
        onNone: () => 0,
        onSome: (resources) => resources.filter((ref) => ref.provider === "compute" && ref.resourceType === resourceType).length,
      });
    const selected = selecting("volume");
    if (selected === 0 && legacy.length === 0) return { grants: 0, resources: 0 };

    // A partially converted selection could enable previously dormant grants. Never merge two sets of rights.
    if (selecting("filesystem") > 0 || grants.some((grant) => grant.resourceType === "filesystem")) {
      throw new Error("This connection has both legacy and current filesystem records. Check its grants before migrating.");
    }
    if (Option.isSome(maybeResources) && selected > 0) {
      await ctx.db.patch(row._id, {
        resources: maybeResources.value.map((ref) =>
          ref.provider === "compute" && ref.resourceType === "volume" ? { ...ref, resourceType: "filesystem" } : ref,
        ),
      });
    }
    for (const grant of legacy) await ctx.db.patch(grant._id, { resourceType: "filesystem" });
    return { grants: legacy.length, resources: selected };
  },
});
