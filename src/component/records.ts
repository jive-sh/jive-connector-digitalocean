import { makeFunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import { Array as Arr, Effect, Equal, Option, Schema, Struct, pipe } from "effect";
import type { SystemFailure } from "jive-abstract-connector";
import { connector, system } from "./connector";
import {
  acceptReportArgs,
  attachMachineArgs,
  beginUpdateArgs,
  cancelUpdateArgs,
  endArgs,
  findArgs,
  finishUpdateArgs,
  freshShareArgs,
  identifyDropletArgs,
  inPoolArgs,
  insertArgs,
  machineRemovedArgs,
  outputTextArgs,
  recordFreshShareArgs,
  records,
  removeMachineArgs,
  stopProvisioningArgs,
  tagArgs,
  withMachinesArgs,
} from "./recordFunctions";
import { workerRecordOf, workerTagged, type WorkerRecord } from "./workerRecord";
import { DEADLINE_GRACE_MS, hasEnded } from "./workerScope";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type QueryCtx } from "./_generated/server";

/**
 * The workers table's reads and writes. Only this component's own code calls them: the system's code through `ctx`,
 * the report, and the scheduled removals.
 */

type State = WorkerRecord["state"];

/** The columns that hold null until there is something to say. A write that leaves one empty takes it from here. */
const EMPTY = Schema.encodeSync(
  Schema.Struct({
    dropletId: Schema.OptionFromNullOr(Schema.Number),
    firewallId: Schema.OptionFromNullOr(Schema.String),
    reportSecretHash: Schema.OptionFromNullOr(Schema.String),
    deadline: Schema.OptionFromNullOr(Schema.Number),
    exitCode: Schema.OptionFromNullOr(Schema.Number),
    output: Schema.OptionFromNullOr(Schema.Never),
    endedAt: Schema.OptionFromNullOr(Schema.Number),
    machineRemovedAt: Schema.OptionFromNullOr(Schema.Number),
  }),
)({
  dropletId: Option.none(),
  firewallId: Option.none(),
  reportSecretHash: Option.none(),
  deadline: Option.none(),
  exitCode: Option.none(),
  output: Option.none(),
  endedAt: Option.none(),
  machineRemovedAt: Option.none(),
});
const encodeRemoval = Schema.encodeSync(Schema.Tuple([Schema.Literal("machineRemovedAt"), Schema.OptionFromNullOr(Schema.Number)]));

/** A worker's row, which a write that clears a field needs whole, and what it says. */
interface Found {
  readonly row: Doc<"workers">;
  readonly record: WorkerRecord;
}
const foundByTag = async (ctx: Pick<QueryCtx, "db">, tag: string): Promise<Option.Option<Found>> =>
  Option.map(Option.fromNullOr(await workerTagged(ctx, tag)), (row) => ({ row, record: workerRecordOf(row) }));

const cleanupTarget = ({ tag, maybeConnection }: Pick<WorkerRecord, "tag" | "maybeConnection">): Infer<typeof removeMachineArgs> =>
  Option.match(maybeConnection, { onNone: () => ({ tag }), onSome: (connection) => ({ tag, connection }) });
const failureField = (maybeFailure: Option.Option<string>) => Option.match(maybeFailure, { onNone: () => ({}), onSome: (failure) => ({ failure }) });

export const find = internalQuery({
  args: findArgs.fields,
  handler: (ctx, { organization, worker }) =>
    ctx.db
      .query("workers")
      .withIndex("by_organization_and_worker", (q) => q.eq("organization", organization).eq("worker", worker))
      .unique(),
});

export const ofTag = internalQuery({ args: tagArgs.fields, handler: (ctx, { tag }) => workerTagged(ctx, tag) });

const freshShare = async (ctx: Pick<QueryCtx, "db">, shareId: string): Promise<Option.Option<Doc<"freshShares">>> =>
  Option.fromNullOr(
    await ctx.db
      .query("freshShares")
      .withIndex("by_share", (q) => q.eq("shareId", shareId))
      .unique(),
  );

export const recordFreshShare = internalMutation({
  args: recordFreshShareArgs.fields,
  handler: async (ctx, receipt) => {
    if (Option.isSome(await freshShare(ctx, receipt.shareId))) return false;
    await ctx.db.insert("freshShares", receipt);
    return true;
  },
});

export const recordedFreshShare = internalQuery({
  args: freshShareArgs.fields,
  handler: async (ctx, { shareId, organization, connection, ...args }) => {
    const maybeFilesystem = Option.fromUndefinedOr(args.filesystem);
    const maybeReceipt = Option.filter(
      await freshShare(ctx, shareId),
      (receipt) =>
        receipt.organization === organization &&
        receipt.connection === connection &&
        Option.match(maybeFilesystem, { onNone: () => true, onSome: (filesystem) => receipt.filesystem === filesystem }),
    );
    if (Option.isNone(maybeReceipt)) return;
    return { filesystem: maybeReceipt.value.filesystem, region: maybeReceipt.value.region };
  },
});

const MAX_WORKERS_LIST = 512;

/** The organization's workers whose machines aren't confirmed gone: what the sweep checks. */
export const withMachines = internalQuery({
  args: withMachinesArgs.fields,
  handler: (ctx, { organization }) =>
    ctx.db
      .query("workers")
      .withIndex("by_organization_and_machine_removed", (q) => q.eq("organization", organization).eq(...encodeRemoval(["machineRemovedAt", Option.none()])))
      .take(MAX_WORKERS_LIST),
});

export const inPool = internalQuery({
  args: inPoolArgs.fields,
  handler: (ctx, { organization, pool }) =>
    ctx.db
      .query("workers")
      .withIndex("by_organization_and_worker", (q) => q.eq("organization", organization).gte("worker", `${pool}/`).lt("worker", `${pool}0`))
      .take(MAX_WORKERS_LIST),
});

/** The record of a worker about to be started; nothing when one of that id already exists, which is never replaced. */
export const insert = internalMutation({
  args: insertArgs.fields,
  handler: async (ctx, args) => {
    const maybeExisting = Option.fromNullOr(
      await ctx.db
        .query("workers")
        .withIndex("by_organization_and_worker", (q) => q.eq("organization", args.organization).eq("worker", args.worker))
        .unique(),
    );
    if (Option.isSome(maybeExisting)) return;
    const maybeConnection = Option.fromUndefinedOr(args.connection);
    const maybeDeadline = Option.fromUndefinedOr(args.deadline);
    const maybeLaunchConfig = Option.fromUndefinedOr(args.launchConfig);
    const id = await ctx.db.insert("workers", {
      ...EMPTY,
      organization: args.organization,
      worker: args.worker,
      tag: args.tag,
      caller: args.caller,
      account: args.account,
      region: args.region,
      ...Option.match(maybeConnection, { onNone: () => ({}), onSome: (connection) => ({ connection, provisioning: true }) }),
      reportSecretHash: args.reportSecretHash,
      ...Option.match(maybeDeadline, { onNone: () => ({}), onSome: (deadline) => ({ deadline }) }),
      ...Option.match(maybeLaunchConfig, { onNone: () => ({}), onSome: (launchConfig) => ({ launchConfig }) }),
      state: "starting",
      createdAt: args.now,
    });
    // Whoever asks next, or nobody: at the deadline its machine is removed. Persistent workers have no deadline.
    if (Option.isSome(maybeDeadline)) {
      await ctx.scheduler.runAt(maybeDeadline.value + DEADLINE_GRACE_MS, records.removeMachine, cleanupTarget({ tag: args.tag, maybeConnection }));
    }
    // Outlive the connector's call limit even if the action dies without a finalizer.
    if (Option.isSome(maybeConnection)) {
      await ctx.scheduler.runAfter(60_000, records.stopProvisioning, {
        tag: args.tag,
        connection: maybeConnection.value,
        failure: "Worker creation was interrupted",
      });
    }
    return id;
  },
});

/** Marks an active worker as updating and rotates its report secret so the replaced droplet cannot report after shutdown. */
export const beginUpdate = internalMutation({
  args: beginUpdateArgs.fields,
  handler: async (ctx, { tag, reportSecretHash }) => {
    const maybeFound = await foundByTag(ctx, tag);
    if (Option.isNone(maybeFound)) return false;
    const { row, record } = maybeFound.value;
    if (
      record.provisioning ||
      hasEnded(record.state) ||
      Option.isSome(record.maybeMachineRemovedAt) ||
      Option.exists(record.maybeDeadline, (deadline) => Date.now() >= deadline)
    ) {
      return false;
    }
    await ctx.db.patch(row._id, { provisioning: true, reportSecretHash });
    return true;
  },
});

/** Commits a replacement droplet and launch config after an in-place update. */
export const finishUpdate = internalMutation({
  args: finishUpdateArgs.fields,
  handler: async (ctx, { tag, dropletId, launchConfig }) => {
    const maybeFound = await foundByTag(ctx, tag);
    if (Option.isNone(maybeFound)) return false;
    const { row, record } = maybeFound.value;
    const stopped = hasEnded(record.state);
    await ctx.db.replace(row._id, {
      ...Struct.omit(row, ["provisioning", "dropletPending"]),
      dropletId,
      launchConfig,
      ...(stopped ? Struct.pick(EMPTY, ["machineRemovedAt"]) : { state: "starting" as const }),
    });
    if (stopped) await ctx.scheduler.runAfter(0, records.removeMachine, cleanupTarget(record));
    return !stopped;
  },
});

/** Releases an in-place update lock and restores the previous report secret if old-droplet deletion failed. */
export const cancelUpdate = internalMutation({
  args: cancelUpdateArgs.fields,
  handler: async (ctx, { tag, ...args }) => {
    const maybeFound = await foundByTag(ctx, tag);
    if (Option.isNone(maybeFound)) return;
    const { row, record } = maybeFound.value;
    const maybeSecretHash = Option.fromUndefinedOr(args.reportSecretHash);
    const stopped = hasEnded(record.state);
    await ctx.db.replace(row._id, {
      ...Struct.omit(row, ["provisioning"]),
      ...(!stopped && Option.isSome(maybeSecretHash) ? { reportSecretHash: maybeSecretHash.value } : {}),
    });
    if (stopped) await ctx.scheduler.runAfter(0, records.removeMachine, cleanupTarget(record));
  },
});

/** A stop request ends the task but leaves the creator responsible for handing off its last attachment.
 * A failed or interrupted creator has no more writes to wait for. Its recovery timer ignores completed starts. */
export const stopProvisioning = internalMutation({
  args: stopProvisioningArgs.fields,
  handler: async (ctx, { tag, connection, ...args }) => {
    const maybeFailure = Option.fromUndefinedOr(args.failure);
    const maybeFound = await foundByTag(ctx, tag);
    if (Option.isNone(maybeFound)) return;
    const { row, record } = maybeFound.value;
    if (
      !Option.contains(record.maybeConnection, connection) ||
      Option.isSome(record.maybeMachineRemovedAt) ||
      (Option.isSome(maybeFailure) && !record.provisioning)
    )
      return;
    const now = Date.now();
    const waiting = record.provisioning && Option.isNone(maybeFailure);
    const cleared = Option.contains(Option.fromUndefinedOr(args.dropletDeleted), true);
    const hasDropletId = !cleared && Option.isSome(record.maybeDropletId);
    const state: State = Option.exists(record.maybeDeadline, (deadline) => now >= deadline) ? "timedOut" : "failed";
    await ctx.db.replace(row._id, {
      ...Struct.omit(row, ["provisioning"]),
      ...(waiting ? { provisioning: true } : {}),
      ...(cleared ? Struct.pick(EMPTY, ["dropletId"]) : {}),
      // A recorded firewall means the creator was cleared to send the droplet POST.
      ...(Option.isSome(maybeFailure) && Option.isSome(record.maybeFirewallId) && !hasDropletId ? { dropletPending: true } : {}),
      ...(hasEnded(record.state) ? {} : { state, endedAt: now, ...Struct.pick(EMPTY, ["reportSecretHash"]), ...failureField(maybeFailure) }),
    });
    if (!waiting) await ctx.scheduler.runAfter(0, records.removeMachine, cleanupTarget(record));
  },
});

export const attachMachine = internalMutation({
  args: attachMachineArgs.fields,
  handler: async (ctx, { tag, ...args }) => {
    const maybeDropletId = Option.fromUndefinedOr(args.dropletId);
    const maybeFirewallId = Option.fromUndefinedOr(args.firewallId);
    const maybeFound = await foundByTag(ctx, tag);
    if (Option.isNone(maybeFound)) return false;
    const { row, record } = maybeFound.value;
    const bound = Option.isSome(record.maybeConnection);
    const stopped = bound && hasEnded(record.state);
    const settled = bound && (stopped || Option.isSome(maybeDropletId));
    await ctx.db.replace(row._id, {
      ...Struct.omit(row, ["provisioning", "dropletPending"]),
      ...(record.provisioning && !settled ? { provisioning: true } : {}),
      ...Option.match(maybeDropletId, { onNone: () => Struct.pick(row, ["dropletPending"]), onSome: (dropletId) => ({ dropletId }) }),
      ...Option.match(maybeFirewallId, { onNone: () => ({}), onSome: (firewallId) => ({ firewallId }) }),
      ...(settled ? Struct.pick(EMPTY, ["machineRemovedAt"]) : {}),
    });
    if (stopped) await ctx.scheduler.runAfter(0, records.removeMachine, cleanupTarget(record));
    // A report can beat the droplet response. That task did start and has a result to return.
    return !stopped || (Option.isSome(maybeDropletId) && Option.isSome(record.maybeOutput));
  },
});

/** Pin a verified late droplet before deletion so a partial cleanup can only retry that ID. */
export const identifyDroplet = internalMutation({
  args: identifyDropletArgs.fields,
  handler: async (ctx, { tag, connection, dropletId }) => {
    const maybeFound = await foundByTag(ctx, tag);
    if (Option.isNone(maybeFound)) return false;
    const { row, record } = maybeFound.value;
    if (!Option.contains(record.maybeConnection, connection) || Option.isSome(record.maybeMachineRemovedAt)) return false;
    if (Option.isSome(record.maybeDropletId)) return record.maybeDropletId.value === dropletId;
    if (!record.dropletPending) return false;
    await ctx.db.replace(row._id, { ...Struct.omit(row, ["dropletPending"]), dropletId });
    return true;
  },
});

/** Ends a worker that hasn't ended; an ended one keeps how it ended. */
export const end = internalMutation({
  args: endArgs.fields,
  handler: async (ctx, { tag, state, now, ...args }) => {
    const maybeFound = await foundByTag(ctx, tag);
    if (Option.isNone(maybeFound) || hasEnded(maybeFound.value.record.state)) return;
    await ctx.db.patch(maybeFound.value.row._id, {
      state,
      endedAt: now,
      ...Struct.pick(EMPTY, ["reportSecretHash"]),
      ...Struct.pick(args, ["exitCode"]),
      ...failureField(Option.fromUndefinedOr(args.failure)),
    });
  },
});

export const running = internalMutation({
  args: tagArgs.fields,
  handler: async (ctx, { tag }) => {
    const maybeFound = await foundByTag(ctx, tag);
    if (Option.isSome(maybeFound) && maybeFound.value.record.state === "starting") await ctx.db.patch(maybeFound.value.row._id, { state: "running" });
  },
});

export const machineRemoved = internalMutation({
  args: machineRemovedArgs.fields,
  handler: async (ctx, { tag, now, ...args }) => {
    const maybeFound = await foundByTag(ctx, tag);
    if (Option.isNone(maybeFound)) return;
    const { row, record } = maybeFound.value;
    // A late attachment already queued its own cleanup. A stale listing cannot acknowledge it.
    if (
      Option.isNone(record.maybeMachineRemovedAt) &&
      !record.provisioning &&
      (Option.isNone(record.maybeConnection) ||
        (Equal.equals(record.maybeDropletId, Option.fromNullOr(args.dropletId)) && Equal.equals(record.maybeFirewallId, Option.fromNullOr(args.firewallId))))
    ) {
      await ctx.db.replace(row._id, { ...Struct.omit(row, ["dropletPending"]), machineRemovedAt: now });
    }
  },
});

/**
 * Takes a droplet's report: once, with the secret made for that worker, before its deadline. The secret is gone after,
 * so the same report can't be taken twice, and the worker's machine is removed at once.
 */
export const acceptReport = internalMutation({
  args: acceptReportArgs.fields,
  handler: async (ctx, { tag, secretHash, timedOut, output, now, ...args }): Promise<"accepted" | "refused"> => {
    const maybeFound = await foundByTag(ctx, tag);
    if (Option.isNone(maybeFound)) return "refused";
    const { row, record } = maybeFound.value;
    // Ending a worker clears its secret, so a report is taken once, and none after the worker ended otherwise.
    if (!Option.exists(record.maybeReportSecretHash, (kept) => sameText(kept, secretHash))) return "refused";
    if (Option.exists(record.maybeDeadline, (deadline) => now > deadline + DEADLINE_GRACE_MS)) return "refused";
    if (timedOut && Option.isNone(record.maybeDeadline)) return "refused";
    const state: State = timedOut ? "timedOut" : Option.contains(Option.fromNullOr(args.exitCode), 0) ? "succeeded" : "failed";
    await ctx.db.patch(row._id, {
      state,
      ...Struct.pick(timedOut ? EMPTY : args, ["exitCode"]),
      output,
      endedAt: now,
      ...Struct.pick(EMPTY, ["reportSecretHash"]),
    });
    if (!record.provisioning) await ctx.scheduler.runAfter(0, records.removeMachine, cleanupTarget(record));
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

/** What the cleanup reads of an account the organization can use, and of what removing a worker through it came to. */
const accountsOf = makeFunctionReference<
  "query",
  { organization: string },
  ReadonlyArray<{ readonly connection: string; readonly account: { readonly id: string } }>
>("connection:forOrganization");
const removeWorker = makeFunctionReference<
  "action",
  { connection: string; organization: string; id: string },
  { readonly status: "removed" | "missing" } | { readonly status: "refused"; readonly reason: string }
>("workers:remove");

/** The report, deadline and retries identify one worker by its random tag. */
export const removeMachine = internalAction({
  args: removeMachineArgs.fields,
  handler: async (ctx, { tag, retry = 0, ...args }): Promise<void> => {
    const maybeRecord = Option.map(Option.fromNullOr(await ctx.runQuery(records.ofTag, { tag })), workerRecordOf);
    if (Option.isNone(maybeRecord)) return;
    const record = maybeRecord.value;
    if (record.provisioning || Option.isSome(record.maybeMachineRemovedAt)) return;
    const maybeAsked = Option.fromUndefinedOr(args.connection);
    if ((Option.isSome(maybeAsked) || retry !== 0) && !Equal.equals(record.maybeConnection, maybeAsked)) return;
    if (!hasEnded(record.state) && !Option.exists(record.maybeDeadline, (deadline) => Date.now() >= deadline)) return;
    if (Option.isSome(record.maybeConnection)) {
      const connection = record.maybeConnection.value;
      const outcome = await connector.maintainStoredResource(
        ctx,
        {
          connection,
          organization: record.organization,
          resourceType: "worker",
          id: record.worker,
        },
        ({ token }) =>
          pipe(
            system.removeStoredWorker({ ctx, token, record }),
            // Leave time to persist the retry before runSystem interrupts its callback.
            Effect.timeoutOrElse({
              duration: "15 seconds",
              orElse: () =>
                Effect.fail<SystemFailure>({ _tag: "SystemFailure", maybeCode: Option.some("transientRequest"), message: "DigitalOcean cleanup timed out" }),
            }),
            Effect.tapError((error) => {
              const maybeDelay = Arr.get(CLEANUP_RETRY_DELAYS_MS, retry);
              if (error._tag !== "SystemFailure" || !Option.contains(error.maybeCode, "transientRequest") || Option.isNone(maybeDelay)) return Effect.void;
              return Effect.promise(async () => {
                await ctx.scheduler.runAfter(maybeDelay.value, records.removeMachine, { tag, connection, retry: retry + 1 });
              });
            }),
          ),
      );
      if (outcome.status === "refused") console.warn(`Cleanup pending for ${record.worker} on its original connection: ${outcome.reason}`);
      return;
    }
    // A retry must never fall through to legacy team lookup if its attachment is missing.
    if (retry !== 0) return;
    const connections = await ctx.runQuery(accountsOf, { organization: record.organization });
    const maybeOwn = Arr.findFirst(connections, ({ account }) => account.id === record.account);
    if (Option.isNone(maybeOwn)) return;
    const removed = await ctx.runAction(removeWorker, { connection: maybeOwn.value.connection, organization: record.organization, id: record.worker });
    if (removed.status === "refused") console.warn(`the machine of ${record.worker} wasn't removed: ${removed.reason}`);
  },
});

/** The text of a stored output; nothing when its file is gone. */
export const outputText = internalAction({
  args: outputTextArgs.fields,
  handler: async (ctx, { output }) => {
    const maybeFile = Option.fromNullOr(await ctx.storage.get(output));
    if (Option.isNone(maybeFile)) return;
    return await maybeFile.value.text();
  },
});
