import { makeFunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { network, workerState } from "jive-resource-provider-compute";
import type { Doc } from "./_generated/dataModel";
import type { FoundWorker } from "./workerRecord";

/**
 * What the functions of records.ts take, and each function by its name. The system's code calls them this way because
 * records.ts imports that code. An answer that can be null is unknown here, and its caller decodes it.
 */

const tag = v.string();
const now = v.number();

export const launchConfigValidator = v.object({
  image: v.string(),
  command: v.array(v.string()),
  sealedEnvironment: v.object({ sealed: v.string(), keyVersion: v.number() }),
  size: v.string(),
  network,
  filesystems: v.array(v.object({ filesystem: v.string(), path: v.string(), readOnly: v.boolean(), immutableId: v.optional(v.string()) })),
});

export const findArgs = v.object({ organization: v.string(), worker: v.string() });
export const tagArgs = v.object({ tag });
export const withMachinesArgs = v.object({ organization: v.string() });
export const inPoolArgs = v.object({ organization: v.string(), pool: v.string() });
export const insertArgs = v.object({
  organization: v.string(),
  worker: v.string(),
  tag,
  caller: v.object({ holder: v.string(), organization: v.string() }),
  connection: v.optional(v.string()),
  account: v.string(),
  region: v.string(),
  reportSecretHash: v.string(),
  deadline: v.optional(v.number()),
  launchConfig: v.optional(launchConfigValidator),
  now,
});
export const beginUpdateArgs = v.object({ tag, reportSecretHash: v.string() });
export const finishUpdateArgs = v.object({ tag, dropletId: v.number(), launchConfig: launchConfigValidator });
export const cancelUpdateArgs = v.object({ tag, reportSecretHash: v.optional(v.string()) });
export const stopProvisioningArgs = v.object({
  tag,
  connection: v.string(),
  failure: v.optional(v.string()),
  dropletDeleted: v.optional(v.boolean()),
});
export const attachMachineArgs = v.object({ tag, dropletId: v.optional(v.number()), firewallId: v.optional(v.string()) });
export const identifyDropletArgs = v.object({ tag, connection: v.string(), dropletId: v.number() });
export const endArgs = v.object({ tag, state: workerState, exitCode: v.union(v.number(), v.null()), now, failure: v.optional(v.string()) });
export const machineRemovedArgs = v.object({ tag, now, dropletId: v.union(v.number(), v.null()), firewallId: v.union(v.string(), v.null()) });
export const acceptReportArgs = v.object({
  tag,
  secretHash: v.string(),
  exitCode: v.union(v.number(), v.null()),
  timedOut: v.boolean(),
  output: v.id("_storage"),
  now,
});
export const removeMachineArgs = v.object({ tag, retry: v.optional(v.number()), connection: v.optional(v.string()) });
export const outputTextArgs = v.object({ output: v.id("_storage") });
export const freshShareArgs = v.object({
  organization: v.string(),
  connection: v.string(),
  shareId: v.string(),
  filesystem: v.optional(v.string()),
});
export const recordFreshShareArgs = v.object({
  organization: v.string(),
  connection: v.string(),
  holder: v.string(),
  filesystem: v.string(),
  shareId: v.string(),
  region: v.string(),
});

export const records = {
  ofTag: makeFunctionReference<"query", Infer<typeof tagArgs>, FoundWorker>("records:ofTag"),
  find: makeFunctionReference<"query", Infer<typeof findArgs>, FoundWorker>("records:find"),
  withMachines: makeFunctionReference<"query", Infer<typeof withMachinesArgs>, Array<Doc<"workers">>>("records:withMachines"),
  inPool: makeFunctionReference<"query", Infer<typeof inPoolArgs>, Array<Doc<"workers">>>("records:inPool"),
  /** Answers the new row's id, or null when a worker of that id already exists. */
  insert: makeFunctionReference<"mutation", Infer<typeof insertArgs>, unknown>("records:insert"),
  beginUpdate: makeFunctionReference<"mutation", Infer<typeof beginUpdateArgs>, boolean>("records:beginUpdate"),
  finishUpdate: makeFunctionReference<"mutation", Infer<typeof finishUpdateArgs>, boolean>("records:finishUpdate"),
  cancelUpdate: makeFunctionReference<"mutation", Infer<typeof cancelUpdateArgs>, void>("records:cancelUpdate"),
  attachMachine: makeFunctionReference<"mutation", Infer<typeof attachMachineArgs>, boolean>("records:attachMachine"),
  identifyDroplet: makeFunctionReference<"mutation", Infer<typeof identifyDropletArgs>, boolean>("records:identifyDroplet"),
  stopProvisioning: makeFunctionReference<"mutation", Infer<typeof stopProvisioningArgs>, void>("records:stopProvisioning"),
  end: makeFunctionReference<"mutation", Infer<typeof endArgs>, void>("records:end"),
  running: makeFunctionReference<"mutation", Infer<typeof tagArgs>, void>("records:running"),
  machineRemoved: makeFunctionReference<"mutation", Infer<typeof machineRemovedArgs>, void>("records:machineRemoved"),
  acceptReport: makeFunctionReference<"mutation", Infer<typeof acceptReportArgs>, "accepted" | "refused">("records:acceptReport"),
  removeMachine: makeFunctionReference<"action", Infer<typeof removeMachineArgs>, void>("records:removeMachine"),
  /** Answers the text, or null when the file is gone. */
  outputText: makeFunctionReference<"action", Infer<typeof outputTextArgs>, unknown>("records:outputText"),
  recordFreshShare: makeFunctionReference<"mutation", Infer<typeof recordFreshShareArgs>, boolean>("records:recordFreshShare"),
  /** Answers `{ filesystem, region }` of the recorded share, or null when this connection didn't make it. */
  recordedFreshShare: makeFunctionReference<"query", Infer<typeof freshShareArgs>, unknown>("records:recordedFreshShare"),
};
