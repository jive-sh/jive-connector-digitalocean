import { makeFunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Effect, Option, pipe } from "effect";
import type { SystemFailure } from "jive-abstract-connector";
import { workerState } from "jive-resource-provider-compute";
import { connector, system } from "./connector";
import { DEADLINE_GRACE_MS, hasEnded } from "./workerScope";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type QueryCtx } from "./_generated/server";

/**
 * The workers table's reads and writes. Only this component's own code calls them: the system's code through `ctx`,
 * the report, and the scheduled removals.
 */

type State = Infer<typeof workerState>;

const byTag = (ctx: Pick<QueryCtx, "db">, tag: string) => ctx.db.query("workers").withIndex("by_tag", (q) => q.eq("tag", tag)).unique();
const cleanupTarget = ({ tag, connection }: { tag: string; connection?: string }) =>
  connection === undefined ? { tag } : { tag, connection };

export const find = internalQuery({
  args: { organization: v.string(), worker: v.string() },
  handler: (ctx, { organization, worker }) =>
    ctx.db.query("workers").withIndex("by_organization_and_worker", (q) => q.eq("organization", organization).eq("worker", worker)).unique(),
});

export const ofTag = internalQuery({ args: { tag: v.string() }, handler: (ctx, { tag }) => byTag(ctx, tag) });

const shareReceipt = { organization: v.string(), connection: v.string(), holder: v.string(), filesystem: v.string(), shareId: v.string() };
const freshShare = (ctx: Pick<QueryCtx, "db">, shareId: string) =>
  ctx.db.query("freshShares").withIndex("by_share", (q) => q.eq("shareId", shareId)).unique();

export const recordFreshShare = internalMutation({
  args: { ...shareReceipt, region: v.string() },
  handler: async (ctx, receipt) => {
    if (await freshShare(ctx, receipt.shareId) !== null) return false;
    await ctx.db.insert("freshShares", receipt);
    return true;
  },
});

export const recordedFreshShare = internalQuery({
  args: shareReceipt,
  handler: async (ctx, { shareId, organization, connection, holder, filesystem }) => {
    const receipt = await freshShare(ctx, shareId);
    return receipt !== null && receipt.organization === organization && receipt.connection === connection
      && receipt.holder === holder && receipt.filesystem === filesystem ? receipt.region : null;
  },
});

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
    connection: v.optional(v.string()), account: v.string(), region: v.string(), reportSecretHash: v.string(), deadline: v.number(), now: v.number(),
  },
  handler: async (ctx, args): Promise<Id<"workers"> | null> => {
    const existing = await ctx.db.query("workers").withIndex("by_organization_and_worker", (q) => q.eq("organization", args.organization).eq("worker", args.worker)).unique();
    if (existing !== null) return null;
    const id = await ctx.db.insert("workers", {
      organization: args.organization, worker: args.worker, tag: args.tag, caller: args.caller, account: args.account, region: args.region,
      ...(args.connection === undefined ? {} : { connection: args.connection, provisioning: true }),
      dropletId: null, firewallId: null, reportSecretHash: args.reportSecretHash, deadline: args.deadline,
      state: "starting", exitCode: null, output: null, createdAt: args.now, endedAt: null, machineRemovedAt: null,
    });
    // Whoever asks next, or nobody: at the deadline its machine is removed.
    await ctx.scheduler.runAt(args.deadline + DEADLINE_GRACE_MS, makeFunctionReference<"action">("records:removeMachine"), cleanupTarget(args));
    // Outlive the connector's call limit even if the action dies without a finalizer.
    if (args.connection !== undefined) {
      await ctx.scheduler.runAfter(60_000, makeFunctionReference<"mutation">("records:stopProvisioning"), {
        tag: args.tag, connection: args.connection, failure: "Worker creation was interrupted",
      });
    }
    return id;
  },
});

/** A stop request ends the task but leaves the creator responsible for handing off its last attachment.
 * A failed or interrupted creator has no more writes to wait for. Its recovery timer ignores completed starts. */
export const stopProvisioning = internalMutation({
  args: { tag: v.string(), connection: v.string(), failure: v.optional(v.string()) },
  handler: async (ctx, { tag, connection, failure }) => {
    const record = await byTag(ctx, tag);
    if (record?.connection !== connection || record.machineRemovedAt !== null || (failure !== undefined && !record.provisioning)) return;
    const now = Date.now();
    const waiting = record.provisioning && failure === undefined;
    const state: State = now >= record.deadline ? "timedOut" : "failed";
    await ctx.db.patch(record._id, {
      provisioning: waiting || undefined,
      // A recorded firewall means the creator was cleared to send the droplet POST.
      ...(failure !== undefined && record.firewallId !== null && record.dropletId === null ? { dropletPending: true } : {}),
      ...(hasEnded(record.state) ? {} : { state, endedAt: now, reportSecretHash: null, failure }),
    });
    if (!waiting) await ctx.scheduler.runAfter(0, makeFunctionReference<"action">("records:removeMachine"), cleanupTarget(record));
  },
});

export const attachMachine = internalMutation({
  args: { tag: v.string(), dropletId: v.optional(v.number()), firewallId: v.optional(v.string()) },
  handler: async (ctx, { tag, dropletId, firewallId }) => {
    const record = await byTag(ctx, tag);
    if (record === null) return false;
    const bound = record.connection !== undefined;
    const stopped = bound && hasEnded(record.state);
    await ctx.db.patch(record._id, {
      ...(dropletId === undefined ? {} : { dropletId, dropletPending: undefined }),
      ...(firewallId === undefined ? {} : { firewallId }),
      ...(bound && (stopped || dropletId !== undefined) ? { provisioning: undefined, machineRemovedAt: null } : {}),
    });
    if (stopped) await ctx.scheduler.runAfter(0, makeFunctionReference<"action">("records:removeMachine"), cleanupTarget(record));
    // A report can beat the droplet response. That task did start and has a result to return.
    return !stopped || (dropletId !== undefined && record.output !== null);
  },
});

/** Pin a verified late droplet before deletion so a partial cleanup can only retry that ID. */
export const identifyDroplet = internalMutation({
  args: { tag: v.string(), connection: v.string(), dropletId: v.number() },
  handler: async (ctx, { tag, connection, dropletId }) => {
    const record = await byTag(ctx, tag);
    if (record?.connection !== connection || record.machineRemovedAt !== null) return false;
    if (record.dropletId !== null) return record.dropletId === dropletId;
    if (!record.dropletPending) return false;
    await ctx.db.patch(record._id, { dropletId, dropletPending: undefined });
    return true;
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
  args: { tag: v.string(), now: v.number(), dropletId: v.union(v.number(), v.null()), firewallId: v.union(v.string(), v.null()) },
  handler: async (ctx, { tag, now, dropletId, firewallId }) => {
    const record = await byTag(ctx, tag);
    // A late attachment already queued its own cleanup. A stale listing cannot acknowledge it.
    if (record !== null && record.machineRemovedAt === null && !record.provisioning &&
      (record.connection === undefined || (record.dropletId === dropletId && record.firewallId === firewallId))) {
      await ctx.db.patch(record._id, { machineRemovedAt: now, dropletPending: undefined });
    }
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
    if (!record.provisioning) await ctx.scheduler.runAfter(0, makeFunctionReference<"action">("records:removeMachine"), cleanupTarget(record));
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

const CLEANUP_RETRY_DELAYS_MS = [60_000, 120_000, 240_000];

/** The report, deadline and retries identify one worker by its random tag. */
export const removeMachine = internalAction({
  args: { tag: v.string(), retry: v.optional(v.number()), connection: v.optional(v.string()) },
  handler: async (ctx, { tag, retry = 0, connection }): Promise<void> => {
    const record: Doc<"workers"> | null = await ctx.runQuery(makeFunctionReference<"query">("records:ofTag"), { tag });
    if (record === null || record.provisioning || record.machineRemovedAt !== null) return;
    if ((connection !== undefined || retry !== 0) && record.connection !== connection) return;
    if (record.connection !== undefined) {
      if (!hasEnded(record.state) && Date.now() < record.deadline) return;
      const outcome = await connector.maintainStoredResource(ctx, {
        connection: record.connection, organization: record.organization, resourceType: "worker", id: record.worker,
      }, ({ token }) => pipe(
        system.removeStoredWorker({ ctx, token, record }),
        // Leave time to persist the retry before runSystem interrupts its callback.
        Effect.timeoutOrElse({
          duration: "15 seconds",
          orElse: () => Effect.fail<SystemFailure>({ _tag: "SystemFailure", maybeCode: Option.some("transientRequest"), message: "DigitalOcean cleanup timed out" }),
        }),
        Effect.tapError((error) => {
          const delay = CLEANUP_RETRY_DELAYS_MS[retry];
          if (error._tag !== "SystemFailure" || !Option.contains(error.maybeCode, "transientRequest") || delay === undefined) return Effect.void;
          return Effect.promise(async () => {
            await ctx.scheduler.runAfter(delay, makeFunctionReference<"action">("records:removeMachine"), {
              tag, connection: record.connection, retry: retry + 1,
            });
          });
        }),
      ));
      if (outcome.status === "refused") console.warn(`Cleanup pending for ${record.worker} on its original connection: ${outcome.reason}`);
      return;
    }
    // A retry must never fall through to legacy team lookup if its attachment is missing.
    if (retry !== 0) return;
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
