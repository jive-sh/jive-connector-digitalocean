import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { connectionTables } from "jive-abstract-connector";
import { network, workerState } from "jive-resource-provider-compute";

// The component's own tables; an installing app can't read them, and a credential is stored only sealed.
export default defineSchema({
  ...connectionTables,

  freshShares: defineTable({
    organization: v.string(),
    connection: v.string(),
    holder: v.string(),
    filesystem: v.string(),
    shareId: v.string(),
    region: v.string(),
  }).index("by_share", ["shareId"]),

  /**
   * Every worker this component started: the one record of its machine and its result, written before anything is
   * created at DigitalOcean, so no droplet it makes is ever without one.
   */
  workers: defineTable({
    organization: v.string(),
    /** The worker's id, `<pool>/<name>`. */
    worker: v.string(),
    /** The tag its droplet and firewall carry, unique to it: what the report and the sweep find it by. */
    tag: v.string(),
    /** The creator, including the stable holder supplied by the organization. */
    caller: v.object({ holder: v.string(), organization: v.string() }),
    /** Only bound launches record an exact connection. Never infer it for an existing worker. */
    connection: v.optional(v.string()),
    /** Bound cleanup waits for the last provisioning write, or recovery after an interrupted start. */
    provisioning: v.optional(v.boolean()),
    /** The droplet POST may have succeeded without returning an ID. Keep its firewall until resolved. */
    dropletPending: v.optional(v.boolean()),
    /** The DigitalOcean team whose connection started it: its machine is read and removed only through that connection. */
    account: v.string(),
    region: v.string(),
    dropletId: v.union(v.number(), v.null()),
    firewallId: v.union(v.string(), v.null()),
    /** sha256 of the one-time report secret, hex. Null once a report used it. */
    reportSecretHash: v.union(v.string(), v.null()),
    /** Milliseconds since the epoch; null for persistent workers with no timeout expiry. */
    deadline: v.union(v.number(), v.null()),
    /** Launch configuration saved for in-place `update`; absent on pre-0.6.0 worker records. */
    launchConfig: v.optional(
      v.object({
        image: v.string(),
        command: v.array(v.string()),
        sealedEnvironment: v.object({ sealed: v.string(), keyVersion: v.number() }),
        size: v.string(),
        network,
        filesystems: v.array(v.object({ filesystem: v.string(), path: v.string(), readOnly: v.boolean(), immutableId: v.optional(v.string()) })),
      }),
    ),
    state: workerState,
    exitCode: v.union(v.number(), v.null()),
    /** Why a worker that failed to start failed, in DigitalOcean's words where it refused; absent otherwise. */
    failure: v.optional(v.string()),
    /** The end of the task's output, as a file in the component's storage. */
    output: v.union(v.id("_storage"), v.null()),
    createdAt: v.number(),
    endedAt: v.union(v.number(), v.null()),
    /** When its droplet and firewall were confirmed gone. */
    machineRemovedAt: v.union(v.number(), v.null()),
  })
    .index("by_organization_and_worker", ["organization", "worker"])
    .index("by_tag", ["tag"])
    .index("by_organization_and_machine_removed", ["organization", "machineRemovedAt"]),
});
