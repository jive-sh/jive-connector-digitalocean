import { v } from "convex/values";
import { defineProvider, OPERATION_DEFAULTS } from "jive-abstract-connector";
import { compute } from "jive-resource-provider-compute";

const missing = v.object({ status: v.literal("missing") });
const refused = v.object({ status: v.literal("refused"), reason: v.string() });
const shareId = v.string();

const workerOperations = {
  getPlacement: {
    ...OPERATION_DEFAULTS,
    requires: "run",
    authorizeOn: "createdIn",
    args: { worker: v.string() },
    returns: v.union(
      v.object({
        status: v.literal("found"),
        dropletId: v.number(),
        region: v.string(),
        vpcId: v.string(),
      }),
      missing,
      refused,
    ),
  },
} as const;

const filesystemOperations = {
  createFresh: {
    ...OPERATION_DEFAULTS,
    requires: "administer",
    args: { region: v.string(), sizeGib: v.number() },
    returns: v.union(v.object({ status: v.literal("created"), shareId, region: v.string() }), refused),
  },
  getExact: {
    ...OPERATION_DEFAULTS,
    requires: "administer",
    args: { shareId },
    returns: v.union(
      v.object({
        status: v.literal("found"),
        shareId,
        region: v.string(),
        vpcIds: v.array(v.string()),
        ready: v.boolean(),
      }),
      missing,
      refused,
    ),
  },
  removeExact: {
    ...OPERATION_DEFAULTS,
    requires: "administer",
    args: { shareId },
    returns: v.union(v.object({ status: v.literal("removed") }), missing, refused),
  },
} as const;

type ComputeTypes = (typeof compute)["resourceTypes"];
type WithOperations<Type, Operations> = Omit<Type, "operations"> & { readonly operations: Operations };
/** Named by the compute provider's own type, so the published declaration doesn't reach into that package's dependencies. */
type ScopedCompute = Omit<typeof compute, "resourceTypes"> & {
  readonly resourceTypes: {
    readonly worker: WithOperations<ComputeTypes["worker"], ComputeTypes["worker"]["operations"] & typeof workerOperations>;
    readonly filesystem: WithOperations<ComputeTypes["filesystem"], typeof filesystemOperations>;
  };
};

/** DigitalOcean readback for an operator's scoped proof, through the ordinary resource grant checks. */
export const scopedCompute: ScopedCompute = defineProvider({
  ...compute,
  resourceTypes: {
    worker: { ...compute.resourceTypes.worker, operations: { ...compute.resourceTypes.worker.operations, ...workerOperations } },
    filesystem: { ...compute.resourceTypes.filesystem, operations: filesystemOperations },
  },
});
