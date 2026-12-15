import { v } from "convex/values";
import { defineProvider } from "jive-abstract-connector";
import { compute } from "jive-abstract-resource-provider-compute";

const missing = v.object({ status: v.literal("missing") });
const refused = v.object({ status: v.literal("refused"), reason: v.string() });
const shareId = v.string();

/** DigitalOcean readback for an operator's scoped proof, through the ordinary resource grant checks. */
export const scopedCompute = defineProvider({
  ...compute,
  resourceTypes: {
    worker: {
      ...compute.resourceTypes.worker,
      operations: {
        ...compute.resourceTypes.worker.operations,
        getPlacement: {
          requires: "run",
          authorizeAt: "createdIn",
          args: { worker: v.string() },
          returns: v.union(v.object({
            status: v.literal("found"), dropletId: v.number(), region: v.string(), vpcId: v.string(),
          }), missing, refused),
        },
      },
    },
    filesystem: {
      ...compute.resourceTypes.filesystem,
      operations: {
        createFresh: {
          requires: "administer",
          args: { region: v.string(), sizeGib: v.number() },
          returns: v.union(v.object({ status: v.literal("created"), shareId, region: v.string() }), refused),
        },
        getExact: {
          requires: "administer",
          args: { shareId },
          returns: v.union(v.object({
            status: v.literal("found"), shareId, region: v.string(), vpcIds: v.array(v.string()), ready: v.boolean(),
          }), missing, refused),
        },
        removeExact: {
          requires: "administer",
          args: { shareId },
          returns: v.union(v.object({ status: v.literal("removed") }), missing, refused),
        },
      },
    },
  },
});
