import { makeFunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { workerState } from "jive-abstract-resource-provider-compute";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type QueryCtx } from "./_generated/server";

/**
 * The workers table's reads and writes. Only this component's own code calls them: the system's code through `ctx`,
 * the report, and the scheduled removals.
 */

/** How long past its deadline a worker's removal is tried, so a droplet that is just reporting can still report. */
export const DEADLINE_GRACE_MS = 60_000;

type State = Infer<typeof workerState>;
const ENDED: ReadonlyArray<State> = ["succeeded", "failed", "timedOut"];
export const hasEnded = (state: State): boolean => ENDED.includes(state);

const byTag = (ctx: Pick<QueryCtx, "db">, tag: string) => ctx.db.query("workers").withIndex("by_tag", (q) => q.eq("tag", tag)).unique();

export const find = internalQuery({
  args: { organization: v.string(), worker: v.string() },
  handler: (ctx, { organization, worker }) =>
    ctx.db.query("workers").withIndex("by_organization_and_worker", (q) => q.eq("organization", organization).eq("worker", worker)).unique(),
});

export const ofTag = internalQuery({ args: { tag: v.string() }, handler: (ctx, { tag }) => byTag(ctx, tag) });

/** The organization's workers whose machines aren't confirmed gone: what the sweep checks. */
export const withMachines = internalQuery({
  args: { organization: v.string() },
  handler: (ctx, { organization }) =>
    ctx.db.query("workers").withIndex("by_organization_and_machine_removed", (q) => q.eq("organization", organization).eq("machineRemovedAt", null)).collect(),
});

export const inPool = internalQuery({
  args: { organization: v.string(), pool: v.string() },
  handler: async (ctx, { organization, pool }) =>
    (await ctx.db.query("workers").withIndex("by_organization_and_worker", (q) => q.eq("organization", organization)).collect())
      .filter(({ worker }) => worker.startsWith(`${pool}/`)),
});

/** The record of a worker about to be started; null when one of that id already exists, which is never replaced. */
export const insert = internalMutation({
  args: {
    organization: v.string(), worker: v.string(), tag: v.string(), caller: v.object({ holder: v.string(), organization: v.string() }),
    account: v.string(), region: v.string(), reportSecretHash: v.string(), deadline: v.number(), now: v.number(),
  },
  handler: async (ctx, args): Promise<Id<"workers"> | null> => {
    const existing = await ctx.db.query("workers").withIndex("by_organization_and_worker", (q) => q.eq("organization", args.organization).eq("worker", args.worker)).unique();
    if (existing !== null) return null;
    const id = await ctx.db.insert("workers", {
      organization: args.organization, worker: args.worker, tag: args.tag, caller: args.caller, account: args.account, region: args.region,
      dropletId: null, firewallId: null, reportSecretHash: args.reportSecretHash, deadline: args.deadline,
      state: "starting", exitCode: null, output: null, createdAt: args.now, endedAt: null, machineRemovedAt: null,
    });
    // Whoever asks next, or nobody: at the deadline its machine is removed.
    await ctx.scheduler.runAt(args.deadline + DEADLINE_GRACE_MS, makeFunctionReference<"action">("records:removeMachine"), { tag: args.tag });
    return id;
  },
});

export const attachMachine = internalMutation({
  args: { tag: v.string(), dropletId: v.optional(v.number()), firewallId: v.optional(v.string()) },
  handler: async (ctx, { tag, dropletId, firewallId }) => {
    const record = await byTag(ctx, tag);
    if (record === null) return;
    await ctx.db.patch(record._id, {
      ...(dropletId === undefined ? {} : { dropletId }),
      ...(firewallId === undefined ? {} : { firewallId }),
    });
  },
});

/** Ends a worker that hasn't ended; an ended one keeps how it ended. */
export const end = internalMutation({
  args: { tag: v.string(), state: workerState, exitCode: v.union(v.number(), v.null()), now: v.number(), failure: v.optional(v.string()) },
  handler: async (ctx, { tag, state, exitCode, now, failure }) => {
    const record = await byTag(ctx, tag);
    if (record === null || hasEnded(record.state)) return;
    await ctx.db.patch(record._id, { state, exitCode, endedAt: now, reportSecretHash: null, ...(failure === undefined ? {} : { failure }) });
  },
});

export const running = internalMutation({
  args: { tag: v.string() },
  handler: async (ctx, { tag }) => {
    const record = await byTag(ctx, tag);
    if (record !== null && record.state === "starting") await ctx.db.patch(record._id, { state: "running" });
  },
});

export const machineRemoved = internalMutation({
  args: { tag: v.string(), now: v.number() },
  handler: async (ctx, { tag, now }) => {
    const record = await byTag(ctx, tag);
    if (record !== null && record.machineRemovedAt === null) await ctx.db.patch(record._id, { machineRemovedAt: now });
  },
});

/**
 * Takes a droplet's report: once, with the secret made for that worker, before its deadline. The secret is gone after,
 * so the same report can't be taken twice, and the worker's machine is removed at once.
 */
export const acceptReport = internalMutation({
  args: { tag: v.string(), secretHash: v.string(), exitCode: v.union(v.number(), v.null()), timedOut: v.boolean(), output: v.id("_storage"), now: v.number() },
  handler: async (ctx, { tag, secretHash, exitCode, timedOut, output, now }): Promise<"accepted" | "refused"> => {
    const record = await byTag(ctx, tag);
    // Ending a worker clears its secret, so a report is taken once, and none after the worker ended otherwise.
    if (record === null || record.reportSecretHash === null) return "refused";
    if (!sameText(record.reportSecretHash, secretHash)) return "refused";
    if (now > record.deadline + DEADLINE_GRACE_MS) return "refused";
    const state: State = timedOut ? "timedOut" : exitCode === 0 ? "succeeded" : "failed";
    await ctx.db.patch(record._id, { state, exitCode: timedOut ? null : exitCode, output, endedAt: now, reportSecretHash: null });
    await ctx.scheduler.runAfter(0, makeFunctionReference<"action">("records:removeMachine"), { tag });
    return "accepted";
  },
});

/** Compares two hashes in time that doesn't depend on where they first differ. */
const sameText = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
};

/**
 * Removes a worker's machine, through the component's own gated `workers:remove` as the caller that created it, so the
 * grant is checked again; a worker past its deadline that hasn't ended ends `timedOut` there. A refusal (a grant taken
 * away since) leaves the machine to the next call's sweep.
 */
export const removeMachine = internalAction({
  args: { tag: v.string() },
  handler: async (ctx, { tag }): Promise<void> => {
    const record: Doc<"workers"> | null = await ctx.runQuery(makeFunctionReference<"query">("records:ofTag"), { tag });
    if (record === null || record.machineRemovedAt !== null) return;
    const connections: Array<{ connection: string; account: { id: string } }> = await ctx.runQuery(makeFunctionReference<"query">("connection:forOrganization"), { organization: record.organization });
    const own = connections.find(({ account }) => account.id === record.account);
    if (own === undefined) return;
    const removed = await ctx.runAction(makeFunctionReference<"action">("workers:remove"), { connection: own.connection, caller: record.caller, id: record.worker });
    if (removed.status === "refused") console.warn(`the machine of ${record.worker} wasn't removed: ${removed.reason}`);
  },
});

/** The text of a stored output. */
export const outputText = internalAction({
  args: { output: v.id("_storage") },
  handler: async (ctx, { output }): Promise<string | null> => {
    const blob = await ctx.storage.get(output);
    return blob === null ? null : await blob.text();
  },
});
