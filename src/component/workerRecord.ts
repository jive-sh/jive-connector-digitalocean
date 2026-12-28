import { Option, Struct } from "effect";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";

/** A row of the workers table as this component's code reads it: a column that can be null or missing is an `Option`. */
export interface WorkerRecord extends Pick<Doc<"workers">, "organization" | "worker" | "tag" | "caller" | "account" | "region" | "state" | "createdAt"> {
  /** The exact connection of a bound launch. None says nothing of which connection started the worker. */
  readonly maybeConnection: Option.Option<string>;
  readonly provisioning: boolean;
  readonly dropletPending: boolean;
  readonly maybeDropletId: Option.Option<number>;
  readonly maybeFirewallId: Option.Option<string>;
  readonly maybeReportSecretHash: Option.Option<string>;
  readonly maybeDeadline: Option.Option<number>;
  readonly maybeLaunchConfig: Option.Option<NonNullable<Doc<"workers">["launchConfig"]>>;
  readonly maybeExitCode: Option.Option<number>;
  readonly maybeFailure: Option.Option<string>;
  readonly maybeOutput: Option.Option<Id<"_storage">>;
  readonly maybeEndedAt: Option.Option<number>;
  readonly maybeMachineRemovedAt: Option.Option<number>;
}

const isSet = (maybeFlag: Option.Option<boolean>): boolean => Option.contains(maybeFlag, true);

export const workerRecordOf = (row: Doc<"workers">): WorkerRecord => ({
  ...Struct.pick(row, ["organization", "worker", "tag", "caller", "account", "region", "state", "createdAt"]),
  maybeConnection: Option.fromUndefinedOr(row.connection),
  provisioning: isSet(Option.fromUndefinedOr(row.provisioning)),
  dropletPending: isSet(Option.fromUndefinedOr(row.dropletPending)),
  maybeDropletId: Option.fromNullOr(row.dropletId),
  maybeFirewallId: Option.fromNullOr(row.firewallId),
  maybeReportSecretHash: Option.fromNullOr(row.reportSecretHash),
  maybeDeadline: Option.fromNullOr(row.deadline),
  maybeLaunchConfig: Option.fromUndefinedOr(row.launchConfig),
  maybeExitCode: Option.fromNullOr(row.exitCode),
  maybeFailure: Option.fromUndefinedOr(row.failure),
  maybeOutput: Option.fromNullOr(row.output),
  maybeEndedAt: Option.fromNullOr(row.endedAt),
  maybeMachineRemovedAt: Option.fromNullOr(row.machineRemovedAt),
});

/** The row of a worker's tag, as Convex answers a query with it. */
export const workerTagged = (ctx: Pick<QueryCtx, "db">, tag: string) =>
  ctx.db
    .query("workers")
    .withIndex("by_tag", (q) => q.eq("tag", tag))
    .unique();
export type FoundWorker = Awaited<ReturnType<typeof workerTagged>>;
