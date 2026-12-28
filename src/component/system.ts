import { makeFunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import { Array as Arr, Effect, Equal, Option, Record, Result, Schema, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  openCredential,
  sealCredential,
  signInExpired,
  type ConnectorSystem,
  type SystemCall,
  type SystemCtx,
  type SystemError,
  type SystemFailure,
} from "jive-abstract-connector";
import { compute } from "jive-resource-provider-compute";
import { bootScript, refusalOfContainer, type MountedFilesystem } from "./bootScript";
import {
  blobOfCredential,
  consentOfBlob,
  credentialFor,
  credentialOfBlob,
  EVERY_RESOURCE_TYPE,
  resourcesCoveredBy,
  type DigitalOceanCredential,
  type SealedCredential,
} from "./credential";
import { DigitalOceanApi, DigitalOceanRequestFailed, type Firewall, type Share } from "./digitalOceanApi/interface";
import { digitalOceanApiLayer } from "./digitalOceanApi/impl";
import { firewallRules, refusalOfPolicy } from "./network";
import { DigitalOceanSignIn, signInFailed, type SignInFailed } from "./signIn/interface";
import { digitalOceanSignInLayer } from "./signIn/impl";
import { digitalOceanIdentity } from "../identity";
import { digitalOceanOAuth } from "../oauth";
import { sha256Hex } from "./hashing";
import { records } from "./recordFunctions";
import { workerRecordOf, type WorkerRecord } from "./workerRecord";
import { cheapestSize } from "./sizes";
import { scopedCompute } from "./scopedCompute";
import {
  DEADLINE_GRACE_MS,
  hasEnded,
  poolScope,
  belongsToPool,
  dropletName,
  hasScopeTags,
  isWorkerIn,
  matchesMachine,
  organizationTag,
  workerScope,
  type WorkerScope,
} from "./workerScope";
export { organizationTag } from "./workerScope";

/**
 * The droplet image a worker boots: DigitalOcean's Ubuntu 24.04 with Docker from its Marketplace, so the boot script
 * starts the task without installing anything.
 */
export const DROPLET_IMAGE = "docker-20-04";
/** Every worker droplet carries it, so a person can see in DigitalOcean's console what Jive started. */
export const WORKER_TAG = "jive-worker";
/** The longest a timed worker may run. */
const MAX_TIMEOUT_SECONDS = 24 * 60 * 60;
/** How long an unresolved droplet POST on a persistent worker waits before an empty listing settles cleanup. */
const PERSISTENT_PENDING_SETTLE_MS = 5 * 60_000;
/** DigitalOcean's smallest network file share. */
const MIN_SHARE_GIB = 50;

type WorkerResource = Infer<typeof compute.resourceTypes.worker.resource>;
type FilesystemResource = Infer<typeof compute.resourceTypes.filesystem.resource>;
type WorkerSpec = Infer<typeof compute.resourceTypes.worker.spec>;
type WorkerChanges = Infer<typeof compute.resourceTypes.worker.changes>;
type Caller = { readonly holder: string; readonly organization: string };

const environmentBinding = (organization: string, worker: string): string => JSON.stringify(["worker-env", organization, worker]);
const decodeEnvironment = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)));
const sameStringList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((item, index) => Option.contains(Arr.get(b, index), item));
const sameEnvironment = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Equal.equals(Record.get(a, key), Record.get(b, key)));
};

interface Refusal {
  readonly status: "refused";
  readonly reason: string;
}
const refused = (reason: string): Refusal => ({ status: "refused", reason });

type FreshShareReceipt = {
  readonly organization: string;
  readonly connection: string;
  readonly holder: string;
  readonly filesystem: string;
  readonly shareId: string;
};

const authorized = makeFunctionReference<"query", Record<string, unknown>, unknown>("connection:authorized");
const Authorized = Schema.Union([
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
  Schema.Struct({ status: Schema.Literal("allowed"), maybeImmutableIds: Schema.OptionFromNullOr(Schema.Array(Schema.String)) }).pipe(
    Schema.encodeKeys({ maybeImmutableIds: "immutableIds" }),
  ),
]);

/** Convex's own calls as Effects; the component's functions never fail for the system's reasons, so a throw is a defect. */
const run = <A>(call: () => Promise<A>): Effect.Effect<A> => Effect.promise(call);
/** The text a function answers with, or none for its null. */
const runForText = (call: () => Promise<unknown>): Effect.Effect<Option.Option<string>> =>
  pipe(run(call), Effect.flatMap(Schema.decodeUnknownEffect(Schema.OptionFromNullOr(Schema.String))), Effect.orDie);

/** What Convex takes as null where there is none. */
const encodeEnding = Schema.encodeSync(Schema.Struct({ exitCode: Schema.OptionFromNullOr(Schema.Number) }));
const encodeMachine = Schema.encodeSync(
  Schema.Struct({ dropletId: Schema.OptionFromNullOr(Schema.Number), firewallId: Schema.OptionFromNullOr(Schema.String) }),
);
const encodeResult = Schema.encodeSync(
  Schema.Struct({
    exitCode: Schema.OptionFromNullOr(Schema.Number),
    output: Schema.OptionFromNullOr(Schema.String),
    endedAt: Schema.OptionFromNullOr(Schema.Number),
  }),
);

/** The pool and name of an id the component parsed: the compute provider's workers and filesystems have both. */
const partsOf = Schema.decodeUnknownSync(Schema.Struct({ pool: Schema.String, name: Schema.String }));
/** The same of a stored worker's id. A name isn't checked when its worker is made outside a scoped pool, so more may follow it. */
const segmentsOf = Schema.decodeUnknownSync(Schema.TupleWithRest(Schema.Tuple([Schema.String, Schema.String]), [Schema.String]));

const hex = (bytes: Uint8Array): string => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const sha256 = (text: string): Effect.Effect<string> => Effect.promise(() => sha256Hex(text));
const randomHex = (bytes: number): string => hex(crypto.getRandomValues(new Uint8Array(bytes)));

/** A filesystem's share at DigitalOcean: one per `<pool>/<name>`. */
export const shareName = (filesystem: string): string => `jive-${filesystem.replace("/", "-")}`;

const filesystemOf = (share: Share, { pool, name }: { readonly pool: string; readonly name: string }): FilesystemResource => {
  return { id: `${pool}/${name}`, pool, name, sizeGib: share.sizeGib, region: share.region, state: share.status === "ACTIVE" ? "ready" : "creating" };
};

/**
 * Removes a worker's droplets and firewall, whatever is recorded of them: its recorded ids, and anything carrying its
 * own tag (a droplet created just before its id could be recorded). Done once DigitalOcean answers that they are gone.
 */
function* removeMachine(input: {
  readonly ctx: SystemCtx;
  readonly token: string;
  readonly record: WorkerRecord;
  readonly maybeScope: Option.Option<WorkerScope>;
  readonly maybeFailure: Option.Option<string>;
}) {
  const { ctx, token, record, maybeFailure } = input;
  let maybeScope = input.maybeScope;
  const api = yield* DigitalOceanApi;
  if (Option.isSome(record.maybeConnection)) {
    const maybeParsed = compute.resourceTypes.worker.id.parseId(record.worker);
    if (Option.isNone(maybeParsed) || record.caller.organization !== record.organization || !record.caller.holder) return false;
    if ((yield* api.account(token)).teamId !== record.account) return false;
    maybeScope = Option.some(yield* poolScope({ organization: record.organization, pool: maybeParsed.value.reach }));
  }
  const scoped = Option.isSome(maybeScope);
  const settleAfter = Option.getOrElse(record.maybeDeadline, () => record.createdAt + PERSISTENT_PENDING_SETTLE_MS);
  const awaitingDroplet = record.dropletPending && Date.now() < settleAfter + DEADLINE_GRACE_MS;
  const tagged = yield* api.dropletsTagged({ token, tag: record.tag, allPages: scoped });
  // An empty listing before the deadline check cannot settle an unanswered POST. Leave protection in place.
  if (awaitingDroplet && tagged.length === 0) {
    return yield* Effect.fail(
      new DigitalOceanRequestFailed({
        purpose: "remove the worker",
        detail: "droplet creation is unresolved, removal is pending",
        kind: "transientRequest",
      }),
    );
  }
  const droplets = new Set(tagged.map(({ id }) => id));
  function* findFirewalls() {
    const firewalls = yield* api.firewalls({ token, allPages: scoped });
    return firewalls.filter(
      ({ id, name, tags }) => Option.contains(record.maybeFirewallId, id) || name === record.tag || (scoped && tags.includes(record.tag)),
    );
  }
  let maybeVerifiedFirewalls = Option.none<ReadonlyArray<Firewall>>();
  let maybeDropletId = record.maybeDropletId;
  if (Option.isSome(maybeScope)) {
    const found = yield* findFirewalls();
    maybeVerifiedFirewalls = Option.some(found);
    if (!matchesMachine({ scope: maybeScope.value, record, droplets: tagged, firewalls: found })) return false;
    // A tag listing cannot distinguish a deleted droplet from a machine whose tags changed.
    if (
      Option.isSome(record.maybeDropletId) &&
      !droplets.has(record.maybeDropletId.value) &&
      Option.isSome(yield* api.getDroplet({ token, id: record.maybeDropletId.value }))
    )
      return false;
    const maybeOnly = tagged.length === 1 ? Arr.head(tagged) : Option.none();
    if (Option.isSome(record.maybeConnection) && record.dropletPending && Option.isSome(maybeOnly)) {
      const target = { tag: record.tag, connection: record.maybeConnection.value, dropletId: maybeOnly.value.id };
      if (!(yield* run(() => ctx.runMutation(records.identifyDroplet, target)))) return false;
      maybeDropletId = Option.some(target.dropletId);
    }
  } else if (Option.isSome(record.maybeDropletId)) droplets.add(record.maybeDropletId.value);
  for (const id of droplets) yield* api.deleteDroplet({ token, id });
  const firewalls = Option.isSome(maybeVerifiedFirewalls) ? maybeVerifiedFirewalls.value : yield* findFirewalls();
  for (const { id } of firewalls) yield* api.deleteFirewall({ token, id });
  // The worker's own tag, made for its firewall, goes once nothing carries it.
  yield* api.deleteTag({ token, name: record.tag });
  const now = Date.now();
  if (!hasEnded(record.state)) {
    yield* run(() =>
      ctx.runMutation(records.end, {
        tag: record.tag,
        state: Option.exists(record.maybeDeadline, (deadline) => now >= deadline) ? "timedOut" : "failed",
        ...encodeEnding({ exitCode: Option.none() }),
        now,
        ...Option.match(maybeFailure, { onNone: () => ({}), onSome: (failure) => ({ failure }) }),
      }),
    );
  }
  yield* run(() =>
    ctx.runMutation(records.machineRemoved, { tag: record.tag, now, ...encodeMachine({ dropletId: maybeDropletId, firewallId: record.maybeFirewallId }) }),
  );
  return true;
}

/**
 * Create, get and list retry missed removals and clean up orphan droplets. A scoped call narrows both selections.
 */
function* sweep(input: {
  readonly ctx: SystemCtx;
  readonly credential: DigitalOceanCredential;
  readonly organization: string;
  readonly maybeScope: Option.Option<WorkerScope>;
}) {
  const { ctx, credential, organization, maybeScope } = input;
  const token = credential.accessToken;
  const api = yield* DigitalOceanApi;
  const now = Date.now();
  const accountRecords = (yield* run(() => ctx.runQuery(records.withMachines, { organization })))
    .map(workerRecordOf)
    .filter((record) => record.account === credential.account);
  // Bound workers have an exact cleanup connection. A team-wide sweep cannot act on their behalf.
  const open = accountRecords.filter(
    (record) => Option.isNone(record.maybeConnection) && !Option.exists(maybeScope, (scope) => !belongsToPool({ record, scope })),
  );
  const recordedIds = new Set(Arr.getSomes(accountRecords.map((record) => record.maybeDropletId)));
  const isPastDeadline = (record: WorkerRecord): boolean => Option.exists(record.maybeDeadline, (deadline) => now > deadline + DEADLINE_GRACE_MS);
  for (const record of open) {
    if (hasEnded(record.state) || isPastDeadline(record)) yield* removeMachine({ ctx, token, record, maybeScope, maybeFailure: Option.none() });
  }
  const live = new Set(open.filter((record) => !hasEnded(record.state) && !isPastDeadline(record)).map(({ tag }) => tag));
  const tag = Option.isSome(maybeScope) ? maybeScope.value.poolTag : yield* organizationTag(organization);
  for (const droplet of yield* api.dropletsTagged({ token, tag, allPages: Option.isSome(maybeScope) })) {
    if (droplet.tags.some((one) => live.has(one))) continue;
    if (recordedIds.has(droplet.id)) continue;
    const workerTags = droplet.tags.filter((one) => one.startsWith("jive-worker-"));
    if (Option.isSome(maybeScope) && (workerTags.length !== 1 || !hasScopeTags({ tags: droplet.tags, scope: maybeScope.value, allowLegacy: false }))) continue;
    // A concurrent create inserts its record before spawning, possibly after our initial snapshot.
    if (workerTags.length > 1) continue;
    const maybeTag = Arr.head(workerTags);
    if (Option.isSome(maybeTag) && Option.isSome(Option.fromNullOr(yield* run(() => ctx.runQuery(records.ofTag, { tag: maybeTag.value }))))) continue;
    yield* api.deleteDroplet({ token, id: droplet.id });
  }
}

/**
 * A worker as `get` answers it; a starting one whose droplet is up is running. `machines` is read from DigitalOcean
 * each time: the droplets carrying the worker's own tag, which every droplet made for it carries from creation.
 */
function* workerOf(input: {
  readonly ctx: SystemCtx;
  readonly token: string;
  readonly record: WorkerRecord;
}): Effect.fn.Return<WorkerResource, DigitalOceanRequestFailed, DigitalOceanApi> {
  const { ctx, token, record } = input;
  let state = record.state;
  if (state === "starting" && Option.isSome(record.maybeDropletId)) {
    const api = yield* DigitalOceanApi;
    const maybeDroplet = yield* api.getDroplet({ token, id: record.maybeDropletId.value });
    if (Option.exists(maybeDroplet, ({ status }) => status === "active")) {
      yield* run(() => ctx.runMutation(records.running, { tag: record.tag }));
      state = "running";
    }
  }
  const { maybeOutput } = record;
  const maybeText = Option.isNone(maybeOutput) ? Option.none() : yield* runForText(() => ctx.runAction(records.outputText, { output: maybeOutput.value }));
  const machines = (yield* (yield* DigitalOceanApi).dropletsTagged({ token, tag: record.tag, allPages: false })).length;
  const [pool, name] = segmentsOf(record.worker.split("/"));
  return {
    id: record.worker,
    pool,
    name,
    ...Option.match(record.maybeLaunchConfig, { onNone: () => ({}), onSome: ({ image }) => ({ image }) }),
    state,
    machines,
    createdAt: record.createdAt,
    ...encodeResult({ exitCode: record.maybeExitCode, output: maybeText, endedAt: record.maybeEndedAt }),
  };
}

/** Each filesystem a worker mounts, if the caller may mount it and its share is ready; else why not. */
function* mountedFilesystems(input: {
  readonly ctx: SystemCtx;
  readonly connection: string;
  readonly token: string;
  readonly caller: Caller;
  readonly filesystems: WorkerSpec["filesystems"];
  readonly namedOnly: boolean;
}) {
  const { ctx, connection, token, caller, filesystems: requestedFilesystems } = input;
  const api = yield* DigitalOceanApi;
  const filesystems: Array<MountedFilesystem & { readonly share: Share }> = [];
  if (requestedFilesystems.length === 0) return { filesystems };
  const authorizedMounts: Array<{
    readonly id: string;
    readonly path: string;
    readonly readOnly: boolean;
    readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
  }> = [];
  for (const { filesystem, path, readOnly = false } of requestedFilesystems) {
    const maybeParsed = compute.resourceTypes.filesystem.id.parseId(filesystem);
    if (Option.isNone(maybeParsed)) return refused(`"${filesystem}" is no filesystem id`);
    const parsed = maybeParsed.value;
    const allowed = yield* pipe(
      run(() =>
        ctx.runQuery(authorized, {
          connection,
          caller,
          grant: { resourceType: "filesystem", instance: parsed.id, permission: "mount" },
          names: "resource",
          reach: parsed.reach,
          namedOnly: input.namedOnly,
        }),
      ),
      Effect.flatMap(Schema.decodeUnknownEffect(Authorized)),
      Effect.orDie,
    );
    if (allowed.status !== "allowed") return refused(`${caller.holder} may not mount ${filesystem}: ${allowed.reason}`);
    authorizedMounts.push({ id: parsed.id, path, readOnly, maybeImmutableIds: allowed.maybeImmutableIds });
  }
  const shares = yield* api.shares({ token, maybeRegion: Option.none() });
  for (const { id, path, readOnly, maybeImmutableIds } of authorizedMounts) {
    const maybeMount = pipe(
      Arr.findFirst(shares, ({ name }) => name === shareName(id)),
      Option.filter(({ status }) => status === "ACTIVE"),
      Option.flatMap((share) => Option.all({ share: Option.some(share), host: share.maybeHost, exportPath: share.maybeMountPath })),
    );
    if (Option.isNone(maybeMount)) return refused(`the filesystem ${id} isn't ready`);
    const { share } = maybeMount.value;
    if (Option.exists(maybeImmutableIds, (pinned) => !share.id || !pinned.includes(share.id))) {
      return refused(`the DigitalOcean share for ${id} does not match the mount grant`);
    }
    filesystems.push({ ...maybeMount.value, containerPath: path, readOnly });
  }
  if (new Set(filesystems.map(({ share }) => share.region)).size > 1) return refused("a worker's filesystems must all be in one region");
  return { filesystems };
}

interface WorkerAccess {
  readonly ctx: SystemCtx;
  readonly connection: string;
  readonly caller: Caller;
  readonly credential: DigitalOceanCredential;
  /** The pool a bound call names, whose workers are the only ones it may touch; none for a call on a worker's own id. */
  readonly maybeBoundPool: Option.Option<string>;
}

/** A pool grant never confers ownership of another holder's worker or a legacy record. */
function* findWorker(
  input: WorkerAccess & { readonly worker: string; readonly creating: boolean },
): Effect.fn.Return<Refusal | { readonly status: "missing" } | { readonly status: "found"; readonly record: WorkerRecord }> {
  const { ctx, caller, connection, credential, worker, maybeBoundPool, creating } = input;
  if (Option.exists(maybeBoundPool, (pool) => !isWorkerIn(pool, worker))) {
    return refused("the worker ID must name a worker in the bound pool");
  }
  const maybeRecord = Option.map(
    Option.fromNullOr(yield* run(() => ctx.runQuery(records.find, { organization: caller.organization, worker }))),
    workerRecordOf,
  );
  if (Option.isNone(maybeRecord)) return { status: "missing" };
  const record = maybeRecord.value;
  const exactConnection = Option.isSome(maybeBoundPool) || Option.isSome(record.maybeConnection);
  const checkCreator = Option.isSome(maybeBoundPool) || (creating && Option.isSome(record.maybeConnection));
  if (
    record.account !== credential.account ||
    (exactConnection && !Option.contains(record.maybeConnection, connection)) ||
    (checkCreator && (record.caller.holder !== caller.holder || record.caller.organization !== caller.organization))
  ) {
    return refused("the worker belongs to another creator or connection");
  }
  return { status: "found", record };
}

/** Starts a worker: its record first, then its firewall, then its droplet. Anything made before a failure is removed. */
function* createWorker(
  input: WorkerAccess & {
    readonly spec: WorkerSpec;
    readonly maybeReportUrl: Option.Option<string>;
    readonly maybeConnectionKey: Option.Option<string>;
    readonly maybeScope: Option.Option<WorkerScope>;
  },
) {
  const { ctx, connection, credential, caller, spec, maybeReportUrl, maybeConnectionKey, maybeScope, maybeBoundPool } = input;
  const token = credential.accessToken;
  const api = yield* DigitalOceanApi;
  const organization = caller.organization;
  const worker = `${spec.pool}/${spec.name}`;
  const bound = Option.isSome(maybeBoundPool);
  if (bound && !caller.holder) return refused("a bound worker requires a creator");
  if (Option.exists(maybeBoundPool, (pool) => spec.pool !== pool)) return refused("the worker spec must name the bound pool");
  if (Option.isSome(maybeScope) && Option.isNone(compute.resourceTypes.worker.id.parseId(worker))) return refused("invalid worker name");
  if (
    Option.isSome(maybeScope) &&
    spec.filesystems.some(({ filesystem }) => !Option.exists(compute.resourceTypes.filesystem.id.parseId(filesystem), ({ reach }) => reach === spec.pool))
  ) {
    return refused(`workers in ${spec.pool} may mount only filesystems in that pool`);
  }
  if (!bound) yield* sweep({ ctx, credential, organization, maybeScope });
  const existing = yield* findWorker({ ...input, worker, creating: true });
  if (existing.status === "refused") return existing;
  if (existing.status === "found") return { status: "ready" as const, resource: yield* workerOf({ ctx, token, record: existing.record }) };

  if (Option.isNone(maybeReportUrl)) return refused("the component's WORKER_REPORT_URL isn't set, so no worker could report its result");
  const maybeTimeoutSeconds = Option.fromUndefinedOr(spec.timeoutSeconds);
  if (Option.exists(maybeTimeoutSeconds, (seconds) => !(seconds > 0 && seconds <= MAX_TIMEOUT_SECONDS)))
    return refused(`a worker's timeout must be from 1 to ${MAX_TIMEOUT_SECONDS} seconds`);
  if (!(spec.cpus > 0 && spec.memoryGib > 0)) return refused("a worker needs some CPUs and memory");
  const maybePolicyRefusal = refusalOfPolicy(spec.network);
  if (Option.isSome(maybePolicyRefusal)) return refused(maybePolicyRefusal.value);
  const maybeContainerRefusal = refusalOfContainer({
    image: spec.image,
    environment: spec.environment,
    filesystems: spec.filesystems.map(({ path }) => ({ containerPath: path })),
  });
  if (Option.isSome(maybeContainerRefusal)) return refused(maybeContainerRefusal.value);

  const mounted = yield* mountedFilesystems({ ctx, connection, token, caller, filesystems: spec.filesystems, namedOnly: bound });
  if ("status" in mounted) return mounted;
  const maybeShare = Option.map(Arr.head(mounted.filesystems), ({ share }) => share);
  const region = Option.match(maybeShare, { onNone: () => credential.region, onSome: (share) => share.region });
  const maybeSize = cheapestSize({ sizes: yield* api.sizes(token), region, cpus: spec.cpus, memoryGib: spec.memoryGib });
  if (Option.isNone(maybeSize)) return refused(`DigitalOcean has no size with ${spec.cpus} CPUs and ${spec.memoryGib} GiB in ${region}`);
  const maybeVpcId = Option.flatMap(maybeShare, ({ vpcIds }) => Arr.head(vpcIds));

  const sealedEnvironment = yield* run(() => sealCredential(maybeConnectionKey, JSON.stringify(spec.environment), environmentBinding(organization, worker)));
  if (typeof sealedEnvironment === "string") return refused("the component's CONNECTION_KEY is not usable");

  const tag = `jive-worker-${randomHex(12)}`;
  const secret = randomHex(32);
  const now = Date.now();
  const maybeDeadline = Option.map(maybeTimeoutSeconds, (seconds) => now + seconds * 1000);
  // Only the secret's hash is kept: the secret itself goes to the droplet alone.
  const reportSecretHash = yield* sha256(secret);
  const launchConfig = {
    image: spec.image,
    command: spec.command,
    sealedEnvironment,
    size: maybeSize.value.slug,
    network: spec.network,
    filesystems: spec.filesystems.map(({ filesystem, path, readOnly = false }) => ({ filesystem, path, readOnly })),
  };
  const maybeInserted = yield* runForText(() =>
    ctx.runMutation(records.insert, {
      organization,
      worker,
      tag,
      caller,
      account: credential.account,
      region,
      reportSecretHash,
      ...Option.match(maybeDeadline, { onNone: () => ({}), onSome: (deadline) => ({ deadline }) }),
      launchConfig,
      now,
      ...(bound ? { connection } : {}),
    }),
  );
  if (Option.isNone(maybeInserted)) return refused(`a worker ${worker} was started at the same time`);

  const maybeMachineScope = Option.isNone(maybeBoundPool) ? maybeScope : Option.some(yield* poolScope({ organization, pool: maybeBoundPool.value }));
  const started = yield* pipe(
    Effect.gen(function* () {
      const userData = bootScript({
        workerId: tag,
        image: spec.image,
        command: spec.command,
        environment: spec.environment,
        filesystems: mounted.filesystems,
        network: spec.network,
        maybeDeadline,
        reportUrl: maybeReportUrl.value,
        reportSecret: secret,
      });
      const rules = firewallRules({ policy: spec.network, filesystemHosts: mounted.filesystems.map(({ host }) => host) });
      yield* api.createTag({ token, name: tag });
      const firewall = yield* api.createFirewall({ token, name: tag, tags: [tag], inbound: rules.inbound, outbound: rules.outbound });
      if (!(yield* run(() => ctx.runMutation(records.attachMachine, { tag, firewallId: firewall.id })))) return false;
      const droplet = yield* api.createDroplet({
        token,
        name: dropletName(worker),
        region,
        size: maybeSize.value.slug,
        image: DROPLET_IMAGE,
        tags: Option.isSome(maybeMachineScope)
          ? [WORKER_TAG, maybeMachineScope.value.organizationTag, tag, maybeMachineScope.value.poolTag]
          : [WORKER_TAG, yield* organizationTag(organization), tag],
        userData,
        maybeVpcId,
      });
      return yield* run(() => ctx.runMutation(records.attachMachine, { tag, dropletId: droplet.id }));
    }),
    Effect.result,
  );
  if (Result.isFailure(started) && bound) {
    yield* run(() => ctx.runMutation(records.stopProvisioning, { tag, connection, failure: started.failure.message }));
    return refused(`the worker couldn't be started: ${started.failure.message}`);
  }
  if (Result.isSuccess(started) && !started.success) return refused("the worker stopped during creation");
  const created = yield* findWorker({ ...input, worker, creating: true });
  if (created.status !== "found" || created.record.tag !== tag) return refused("could not verify the newly created worker");
  const { record } = created;
  if (Result.isFailure(started)) {
    yield* removeMachine({ ctx, token, record, maybeScope, maybeFailure: Option.some(started.failure.message) });
    return refused(`the worker couldn't be started: ${started.failure.message}`);
  }
  return { status: "ready" as const, resource: yield* workerOf({ ctx, token, record }) };
}

/**
 * Updates an active worker's container `image`, `command` or `environment` in place by reprovisioning its droplet
 * under the same worker ID, Cloud Firewall, tag, region, size, network policy and mounts.
 */
function* updateWorker(
  input: WorkerAccess & {
    readonly worker: string;
    readonly pool: string;
    readonly changes: WorkerChanges;
    readonly maybeReportUrl: Option.Option<string>;
    readonly maybeConnectionKey: Option.Option<string>;
    readonly maybeScope: Option.Option<WorkerScope>;
  },
) {
  const { ctx, connection, credential, caller, worker, pool, changes, maybeReportUrl, maybeConnectionKey, maybeScope } = input;
  const token = credential.accessToken;
  const api = yield* DigitalOceanApi;
  const found = yield* findWorker({ ...input, worker, creating: false });
  if (found.status !== "found") return found;
  const { record } = found;
  if (record.provisioning) return refused("worker creation or update is still in progress");
  if (hasEnded(record.state) || Option.isSome(record.maybeMachineRemovedAt)) return refused("an ended worker cannot be updated; start another worker");
  if (Option.exists(record.maybeDeadline, (deadline) => Date.now() >= deadline)) return refused("a worker past its deadline cannot be updated");
  if (Option.isNone(record.maybeLaunchConfig)) return refused("this worker cannot be updated in place; start another worker");

  const current = record.maybeLaunchConfig.value;
  const maybeNewImage = Option.fromUndefinedOr(changes.image);
  const maybeNewCommand = Option.fromUndefinedOr(changes.command);
  const maybeNewEnvironment = Option.fromUndefinedOr(changes.environment);
  const nextImage = Option.getOrElse(maybeNewImage, () => current.image);
  const nextCommand = Option.getOrElse(maybeNewCommand, () => current.command);
  const imageChanged = nextImage !== current.image;
  const commandChanged = !sameStringList(nextCommand, current.command);

  const openSavedEnvironment = function* () {
    const opened = yield* run(() => openCredential(maybeConnectionKey, current.sealedEnvironment, environmentBinding(record.organization, record.worker)));
    if (typeof opened === "string") return Option.none<Record<string, string>>();
    return decodeEnvironment(opened.plaintext);
  };

  let nextEnvironment: Record<string, string>;
  if (Option.isNone(maybeNewEnvironment)) {
    if (!imageChanged && !commandChanged) return { status: "ready" as const, resource: yield* workerOf({ ctx, token, record }) };
    const maybeSaved = yield* openSavedEnvironment();
    if (Option.isNone(maybeSaved)) return refused("the worker's saved environment could not be opened; provide environment in changes or recreate the worker");
    nextEnvironment = maybeSaved.value;
  } else {
    nextEnvironment = maybeNewEnvironment.value;
    const maybeSaved = yield* openSavedEnvironment();
    const environmentChanged = Option.match(maybeSaved, { onNone: () => true, onSome: (saved) => !sameEnvironment(saved, nextEnvironment) });
    if (!imageChanged && !commandChanged && !environmentChanged) return { status: "ready" as const, resource: yield* workerOf({ ctx, token, record }) };
  }

  if (Option.isNone(maybeReportUrl)) return refused("the component's WORKER_REPORT_URL isn't set, so no worker could report its result");
  const maybeContainerRefusal = refusalOfContainer({
    image: nextImage,
    environment: nextEnvironment,
    filesystems: current.filesystems.map(({ path }) => ({ containerPath: path })),
  });
  if (Option.isSome(maybeContainerRefusal)) return refused(maybeContainerRefusal.value);
  if (
    Option.isSome(maybeScope) &&
    current.filesystems.some(({ filesystem }) => !Option.exists(compute.resourceTypes.filesystem.id.parseId(filesystem), ({ reach }) => reach === pool))
  ) {
    return refused(`workers in ${pool} may mount only filesystems in that pool`);
  }

  const bound = Option.isSome(record.maybeConnection);
  const mounted = yield* mountedFilesystems({ ctx, connection, token, caller, filesystems: current.filesystems, namedOnly: bound });
  if ("status" in mounted) return mounted;
  if (mounted.filesystems.some(({ share }) => share.region !== record.region)) return refused("a worker's filesystems must remain in its region");
  const maybeVpcId = Option.flatMap(Arr.head(mounted.filesystems), ({ share }) => Arr.head(share.vpcIds));

  const sealedEnvironment = yield* run(() =>
    sealCredential(maybeConnectionKey, JSON.stringify(nextEnvironment), environmentBinding(record.organization, record.worker)),
  );
  if (typeof sealedEnvironment === "string") return refused("the component's CONNECTION_KEY is not usable");

  const secret = randomHex(32);
  const reportSecretHash = yield* sha256(secret);
  const builtUserData = yield* pipe(
    Effect.try({
      try: () =>
        bootScript({
          workerId: record.tag,
          image: nextImage,
          command: nextCommand,
          environment: nextEnvironment,
          filesystems: mounted.filesystems,
          network: current.network,
          maybeDeadline: record.maybeDeadline,
          reportUrl: maybeReportUrl.value,
          reportSecret: secret,
        }),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }),
    Effect.result,
  );
  if (Result.isFailure(builtUserData)) return refused(builtUserData.failure);

  const maybeMachineScope = bound ? Option.some(yield* poolScope({ organization: record.organization, pool })) : maybeScope;
  const scoped = Option.isSome(maybeMachineScope);
  const tagged = yield* api.dropletsTagged({ token, tag: record.tag, allPages: scoped });
  const firewalls = (yield* api.firewalls({ token, allPages: scoped })).filter(
    ({ id, name, tags }) => Option.contains(record.maybeFirewallId, id) || name === record.tag || (scoped && tags.includes(record.tag)),
  );
  if (Option.isSome(maybeMachineScope) && !matchesMachine({ scope: maybeMachineScope.value, record, droplets: tagged, firewalls })) {
    return refused(`could not verify the DigitalOcean machine for ${worker}`);
  }
  if (firewalls.length === 0) return refused(`the Cloud Firewall for ${worker} is missing; recreate the worker`);

  const began = yield* run(() => ctx.runMutation(records.beginUpdate, { tag: record.tag, reportSecretHash }));
  if (!began) return refused("the worker changed while preparing the update");

  const dropletsToDelete = new Set(tagged.map(({ id }) => id));
  if (Option.isSome(record.maybeDropletId)) dropletsToDelete.add(record.maybeDropletId.value);
  const deleted = yield* pipe(
    Effect.gen(function* () {
      for (const id of dropletsToDelete) yield* api.deleteDroplet({ token, id });
    }),
    Effect.result,
  );
  if (Result.isFailure(deleted)) {
    yield* run(() =>
      ctx.runMutation(records.cancelUpdate, {
        tag: record.tag,
        ...Option.match(record.maybeReportSecretHash, { onNone: () => ({}), onSome: (hash) => ({ reportSecretHash: hash }) }),
      }),
    );
    return refused(`the worker couldn't be updated: ${deleted.failure.message}`);
  }

  const createdDroplet = yield* pipe(
    Effect.gen(function* () {
      return yield* api.createDroplet({
        token,
        name: dropletName(worker),
        region: record.region,
        size: current.size,
        image: DROPLET_IMAGE,
        tags: Option.isSome(maybeMachineScope)
          ? [WORKER_TAG, maybeMachineScope.value.organizationTag, record.tag, maybeMachineScope.value.poolTag]
          : [WORKER_TAG, yield* organizationTag(record.organization), record.tag],
        userData: builtUserData.success,
        maybeVpcId,
      });
    }),
    Effect.result,
  );
  if (Result.isFailure(createdDroplet)) {
    if (Option.isSome(record.maybeConnection)) {
      const boundConnection = record.maybeConnection.value;
      yield* run(() =>
        ctx.runMutation(records.stopProvisioning, {
          tag: record.tag,
          connection: boundConnection,
          failure: createdDroplet.failure.message,
          dropletDeleted: true,
        }),
      );
    } else {
      yield* run(() => ctx.runMutation(records.cancelUpdate, { tag: record.tag }));
      yield* removeMachine({
        ctx,
        token,
        record: { ...record, maybeDropletId: Option.none() },
        maybeScope,
        maybeFailure: Option.some(createdDroplet.failure.message),
      });
    }
    return refused(`the worker couldn't be updated: ${createdDroplet.failure.message}`);
  }

  const nextLaunchConfig = {
    ...current,
    image: nextImage,
    command: nextCommand,
    sealedEnvironment,
  };
  const finished = yield* run(() =>
    ctx.runMutation(records.finishUpdate, { tag: record.tag, dropletId: createdDroplet.success.id, launchConfig: nextLaunchConfig }),
  );
  if (!finished) return refused("the worker stopped during update");
  const updated = yield* findWorker({ ...input, worker, creating: false });
  if (updated.status !== "found") return refused("could not verify the updated worker");
  return { status: "ready" as const, resource: yield* workerOf({ ctx, token, record: updated.record }) };
}

/**
 * The credential with its team: as sealed, or, for one 0.2.0 sealed without it, the team DigitalOcean answers its own
 * token with, so a worker is only ever kept to the team the token acts as.
 */
function* teamOf(sealed: SealedCredential): Effect.fn.Return<DigitalOceanCredential, DigitalOceanRequestFailed, DigitalOceanApi> {
  const { maybeAccount, ...credential } = sealed;
  if (Option.isSome(maybeAccount)) return { ...credential, account: maybeAccount.value };
  const { teamId } = yield* (yield* DigitalOceanApi).account(sealed.accessToken);
  return { ...credential, account: teamId };
}

/** A filesystem's share, in whatever region it is. */
function* shareOf({
  credential,
  id,
}: {
  readonly credential: SealedCredential;
  readonly id: string;
}): Effect.fn.Return<Option.Option<Share>, DigitalOceanRequestFailed, DigitalOceanApi> {
  const shares = yield* (yield* DigitalOceanApi).shares({ token: credential.accessToken, maybeRegion: Option.none() });
  return Arr.findFirst(shares, ({ name }) => name === shareName(id));
}

/** The DigitalOcean system, against its API and OAuth endpoints at the addresses given when a call is made. */
export function digitalOceanSystem(input: {
  readonly apiUrl: () => string;
  readonly oauthUrl: () => string;
  /** Where a worker's droplet posts its result: the installing app's route to `reports:report`. */
  readonly reportUrl: () => Option.Option<string>;
  readonly scopedPool: () => Option.Option<string>;
  readonly connectionKey: () => Option.Option<string>;
}): ConnectorSystem<readonly [typeof scopedCompute], SealedCredential> & {
  removeStoredWorker(input: { ctx: SystemCtx; token: SealedCredential; record: WorkerRecord }): Effect.Effect<void, SystemError>;
} {
  type Failure = DigitalOceanRequestFailed | SignInFailed;
  type Body<A> = () => Effect.fn.Return<A, Failure, DigitalOceanApi | DigitalOceanSignIn>;
  const failureOf = (failure: Failure): SystemFailure =>
    failure._tag === "SignInFailed"
      ? { _tag: "SystemFailure", maybeCode: Option.some(failure.code), message: "signing in to DigitalOcean failed" }
      : { _tag: "SystemFailure", maybeCode: failure.kind === "transientRequest" ? Option.some(failure.kind) : Option.none(), message: failure.message };
  const endsSignIn = (failure: Failure): boolean => (failure._tag === "SignInFailed" ? failure.signInExpired : failure.kind === "signInExpired");
  const provided = <A>(body: Body<A>): Effect.Effect<A, Failure> =>
    Effect.suspend(() =>
      pipe(
        Effect.gen(body),
        Effect.provide(digitalOceanApiLayer(input.apiUrl())),
        Effect.provide(digitalOceanSignInLayer(input.oauthUrl())),
        Effect.provide(FetchHttpClient.layer),
      ),
    );
  /** A connection's call: DigitalOcean refusing its token or its renewal is an expired sign-in. */
  const withApi = <A>(body: Body<A>): Effect.Effect<A, SystemError> =>
    Effect.mapError(provided(body), (failure) => (endsSignIn(failure) ? signInExpired : failureOf(failure)));
  /** Signing in, and ending a sign-in. */
  const outsideConnection = <A>(body: Body<A>): Effect.Effect<A, SystemFailure> => Effect.mapError(provided(body), failureOf);
  const credentialOf = (credential: SealedCredential) => ({
    blob: blobOfCredential(credential),
    maybeExpiresAt: Option.some(credential.expiresAt),
    refreshable: true,
  });
  type Call = SystemCall<SealedCredential>;
  type ShareTarget = Call & { readonly id: string; readonly shareId: string; readonly parts: Readonly<Record<string, string>> };
  const receiptFor = ({ caller, connection, id, shareId }: Pick<ShareTarget, "caller" | "connection" | "id" | "shareId">): FreshShareReceipt => ({
    organization: caller.organization,
    connection,
    holder: caller.holder,
    filesystem: id,
    shareId,
  });
  function* exactShare({ ctx, token, id, parts, shareId, caller, connection, maybeImmutableIds }: ShareTarget): Effect.fn.Return<
    | Refusal
    | { readonly status: "missing" }
    | {
        readonly share: Share;
        readonly target: { readonly token: string; readonly id: string; readonly region: string };
      },
    DigitalOceanRequestFailed,
    DigitalOceanApi
  > {
    const maybeScope = yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool: partsOf(parts).pool });
    if (Option.isNone(maybeScope)) return refused("an exact filesystem operation requires the configured worker pool");
    if (Option.exists(maybeImmutableIds, (pinned) => !pinned.includes(shareId))) return refused("the share does not match the filesystem grant");
    const maybeRegion = yield* runForText(() => ctx.runQuery(records.recordedFreshShare, receiptFor({ caller, connection, id, shareId })));
    if (Option.isNone(maybeRegion)) return refused("this caller did not create the share through this connection");
    const region = maybeRegion.value;
    const api = yield* DigitalOceanApi;
    const target = { token: token.accessToken, id: shareId, region };
    const maybeFound = yield* api.getShare(target);
    if (Option.isNone(maybeFound)) return { status: "missing" as const };
    const share = maybeFound.value;
    if (share.id !== shareId || share.name !== shareName(id) || share.region !== region) {
      return refused("DigitalOcean did not return the recorded share identity");
    }
    if (share.status === "DELETED") return { status: "missing" as const };
    return { share, target };
  }
  /** The pool each bound operation is on, as `WorkerAccess` has it. */
  interface Bound {
    readonly maybeBoundPool: Option.Option<string>;
  }
  const UNBOUND: Bound = { maybeBoundPool: Option.none() };
  const boundTo = (pool: string): Bound => ({ maybeBoundPool: Option.some(pool) });
  const create = ({ ctx, connection, caller, token, spec, maybeBoundPool }: Call & Bound & { readonly spec: WorkerSpec }) =>
    withApi(function* () {
      const maybeScope = yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool: spec.pool });
      return yield* createWorker({
        ctx,
        connection,
        credential: yield* teamOf(token),
        caller,
        spec,
        maybeReportUrl: input.reportUrl(),
        maybeConnectionKey: input.connectionKey(),
        maybeScope,
        maybeBoundPool,
      });
    });
  type Target = Call & Bound & { readonly worker: string; readonly pool: string };
  const get = ({ ctx, connection, caller, token, worker, pool, maybeBoundPool }: Target) =>
    withApi(function* () {
      const credential = yield* teamOf(token);
      if (Option.isNone(maybeBoundPool)) {
        const maybeScope = yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool });
        yield* sweep({ ctx, credential, organization: caller.organization, maybeScope });
      }
      const found = yield* findWorker({ ctx, connection, caller, credential, worker, maybeBoundPool, creating: false });
      if (found.status !== "found") return { status: "missing" as const };
      return { status: "found" as const, resource: yield* workerOf({ ctx, token: credential.accessToken, record: found.record }) };
    });
  const remove = ({ ctx, connection, caller, token, worker, pool, maybeBoundPool }: Target) =>
    withApi(function* () {
      const credential = yield* teamOf(token);
      const found = yield* findWorker({ ctx, connection, caller, credential, worker, maybeBoundPool, creating: false });
      if (found.status !== "found") return { status: "missing" as const };
      const { record } = found;
      if (record.provisioning) {
        yield* run(() => ctx.runMutation(records.stopProvisioning, { tag: record.tag, connection }));
        return refused("worker creation is still in progress, removal is queued");
      }
      const maybeScope = Option.isNone(record.maybeConnection)
        ? yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool })
        : Option.none<WorkerScope>();
      if (
        Option.isNone(record.maybeMachineRemovedAt) &&
        !(yield* removeMachine({ ctx, token: credential.accessToken, record, maybeScope, maybeFailure: Option.none() }))
      ) {
        return refused(`could not verify the DigitalOcean machine for ${worker}`);
      }
      return { status: "removed" as const };
    });
  return {
    system: digitalOceanIdentity.system,
    removeStoredWorker: ({ ctx, token, record }) =>
      withApi(function* () {
        if (
          Option.isNone(record.maybeConnection) ||
          Option.exists(token.maybeAccount, (account) => account !== record.account) ||
          !(yield* removeMachine({ ctx, token: token.accessToken, record, maybeScope: Option.none(), maybeFailure: Option.none() }))
        ) {
          return yield* Effect.fail(
            new DigitalOceanRequestFailed({ purpose: "remove the worker", detail: "the recorded identity could not be verified", kind: "final" }),
          );
        }
      }),
    // The previous fixed sign-in asked for all API permissions the two resource types exercise.
    legacyResources: EVERY_RESOURCE_TYPE,
    setupSteps: [],
    credentialFor: (input) => {
      const { request, warning } = credentialFor(input);
      return { request: { scopes: [...request.scopes], parameters: {} }, warning };
    },
    refusals: {
      refused: "DigitalOcean refused the sign-in",
      unreachable: "DigitalOcean's sign-in couldn't be reached",
      malformed: "DigitalOcean answered the sign-in with something Jive can't read",
      teamLookupNotRevoked: "DigitalOcean could not verify the team or end the new sign-in.",
      scopeMismatch: "DigitalOcean granted different permissions than requested. Start a new sign-in and approve the requested permissions.",
      scopeMismatchNotRevoked: "DigitalOcean granted different permissions than requested and could not end the sign-in.",
    },
    // The gate turns a throw here into fixed words, so nothing of the blob gets out.
    tokenOf: (blob) => Option.getOrThrowWith(credentialOfBlob(blob), () => new Error("not a credential this connector stored")),
    secretsOf: ({ accessToken, refreshToken }) => [accessToken, refreshToken],
    exchange: ({ blob, requested }) =>
      outsideConnection(function* () {
        const maybeConsent = consentOfBlob(blob);
        if (Option.isNone(maybeConsent)) return yield* Effect.fail(signInFailed("malformed"));
        const {
          code,
          verifier,
          redirectUri,
          inputs: { region },
        } = maybeConsent.value;
        const { clientId } = digitalOceanOAuth;
        const signIn = yield* DigitalOceanSignIn;
        const tokens = yield* signIn.exchangeCode({ clientId, redirectUri, code, codeVerifier: verifier });
        const granted = new Set(tokens.scopes);
        const {
          request: { scopes },
        } = credentialFor({ requested });
        // Extra permissions also change the warning the person approved.
        if (granted.size !== scopes.length || scopes.some((scope) => !granted.has(scope))) {
          yield* pipe(
            signIn.revoke({ accessToken: tokens.accessToken }),
            Effect.mapError(() => signInFailed("scopeMismatchNotRevoked")),
          );
          return yield* Effect.fail(signInFailed("scopeMismatch"));
        }
        const api = yield* DigitalOceanApi;
        const account = yield* pipe(
          Effect.gen(() => api.account(tokens.accessToken)),
          Effect.tapError(() =>
            pipe(
              signIn.revoke({ accessToken: tokens.accessToken }),
              Effect.mapError(() => signInFailed("teamLookupNotRevoked")),
            ),
          ),
        );
        const credential = {
          clientId,
          maybeAccount: Option.some(account.teamId),
          region,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: tokens.expiresAt,
        };
        return {
          credential: credentialOf(credential),
          account: { id: account.teamId, name: `DigitalOcean team ${account.teamName}` },
          covers: resourcesCoveredBy(granted),
        };
      }),
    end: ({ token }) =>
      outsideConnection(function* () {
        yield* (yield* DigitalOceanSignIn).revoke({ accessToken: token.accessToken });
      }),
    refresh: ({ blob }) =>
      withApi(function* () {
        const maybeCredential = credentialOfBlob(blob);
        if (Option.isNone(maybeCredential)) return yield* Effect.fail(signInFailed("malformed"));
        const credential = maybeCredential.value;
        const tokens = yield* (yield* DigitalOceanSignIn).refresh({ clientId: credential.clientId, refreshToken: credential.refreshToken });
        // A credential sealed by 0.2.0 has no team id: the refreshed token learns it, and it is sealed in from now on. If
        // that lookup fails, the rotated tokens are sealed anyway (the old refresh token no longer works), and the next
        // worker call learns the team.
        const renewed = { ...credential, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt };
        const maybeAccount = yield* pipe(
          Effect.gen(() => teamOf(renewed)),
          Effect.map(({ account }) => account),
          Effect.option,
        );
        return credentialOf({ ...renewed, maybeAccount });
      }),
    // A task's machine gets nothing of the account: its one-time report secret is all it holds.
    issue: () => Effect.succeed({ status: "unavailable" as const, reason: "a compute connection makes no credential for a job" }),
    resources: {
      worker: {
        getPlacement: ({ ctx, connection, caller, token, id: pool, worker }) =>
          withApi(function* () {
            const maybeScope = yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool });
            if (Option.isNone(maybeScope)) return refused("worker placement requires the configured worker pool");
            const credential = yield* teamOf(token);
            const found = yield* findWorker({ ctx, connection, caller, credential, worker, ...boundTo(pool), creating: false });
            if (found.status !== "found" || Option.isNone(found.record.maybeDropletId) || Option.isSome(found.record.maybeMachineRemovedAt))
              return { status: "missing" as const };
            const { record } = found;
            const maybeDroplet = yield* (yield* DigitalOceanApi).getDroplet({ token: credential.accessToken, id: found.record.maybeDropletId.value });
            if (Option.isNone(maybeDroplet)) return { status: "missing" as const };
            const droplet = maybeDroplet.value;
            const maybeVpcId = Option.filter(droplet.maybeVpcId, (id) => id !== "");
            if (!matchesMachine({ scope: maybeScope.value, record, droplets: [droplet], firewalls: [] }) || Option.isNone(maybeVpcId)) {
              return refused("DigitalOcean did not return the recorded worker's identity and VPC");
            }
            return { status: "found" as const, dropletId: droplet.id, region: droplet.region, vpcId: maybeVpcId.value };
          }),
        create: (call) => create({ ...call, ...UNBOUND }),
        createBound: (call) => create({ ...call, ...boundTo(call.id) }),
        get: (call) => get({ ...call, ...UNBOUND, worker: call.id, pool: partsOf(call.parts).pool }),
        getBound: (call) => get({ ...call, ...boundTo(call.id), pool: call.id }),
        remove: (call) => remove({ ...call, ...UNBOUND, worker: call.id, pool: partsOf(call.parts).pool }),
        removeBound: (call) => remove({ ...call, ...boundTo(call.id), pool: call.id }),
        list: ({ token: sealed, ctx, connection, caller, parent }) =>
          withApi(function* () {
            const credential = yield* teamOf(sealed);
            const maybeScope = yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool: parent.pool });
            yield* sweep({ ctx, credential, organization: caller.organization, maybeScope });
            const inPool = (yield* run(() => ctx.runQuery(records.inPool, { organization: caller.organization, pool: parent.pool }))).map(workerRecordOf);
            const workers: Array<WorkerResource> = [];
            for (const record of inPool) {
              if (record.account !== credential.account || Option.exists(record.maybeConnection, (own) => own !== connection)) continue;
              workers.push(yield* workerOf({ ctx, token: credential.accessToken, record }));
            }
            return workers;
          }),
        update: ({ ctx, connection, caller, token, id, parts, changes }) =>
          withApi(function* () {
            const { pool } = partsOf(parts);
            const maybeScope = yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool });
            return yield* updateWorker({
              ctx,
              connection,
              caller,
              credential: yield* teamOf(token),
              ...UNBOUND,
              worker: id,
              pool,
              changes,
              maybeReportUrl: input.reportUrl(),
              maybeConnectionKey: input.connectionKey(),
              maybeScope,
            });
          }),
      },
      filesystem: {
        createFresh: ({ ctx, connection, caller, token, maybeImmutableIds, id, parts, region, sizeGib }) =>
          withApi(function* () {
            const maybeScope = yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool: partsOf(parts).pool });
            if (Option.isNone(maybeScope)) return refused("fresh filesystem creation requires the configured worker pool");
            if (Option.isSome(maybeImmutableIds)) return refused("a new filesystem requires an administer grant which does not pin an existing share");
            if (!(Number.isInteger(sizeGib) && sizeGib >= MIN_SHARE_GIB)) return refused(`a DigitalOcean share is at least ${MIN_SHARE_GIB} GiB`);
            const api = yield* DigitalOceanApi;
            const accessToken = token.accessToken;
            const maybeVpcId = yield* api.defaultVpc({ token: accessToken, region });
            if (Option.isNone(maybeVpcId)) return refused(`${region} has no default VPC network yet, so no share can be made there`);
            // The POST is the uniqueness check. A name match from a list or an ambiguous POST never yields a receipt.
            const name = shareName(id);
            const share = yield* api.createShare({ token: accessToken, name, region, sizeGib, vpcIds: [maybeVpcId.value], fresh: true });
            if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(share.id) || share.name !== name || share.region !== region) {
              return refused("DigitalOcean did not return a new share with the requested identity");
            }
            const recorded = yield* run(() =>
              ctx.runMutation(records.recordFreshShare, { ...receiptFor({ caller, connection, id, shareId: share.id }), region }),
            );
            if (!recorded) return refused("the returned share already has a creation record");
            return { status: "created" as const, shareId: share.id, region };
          }),
        getExact: (input) =>
          withApi(function* () {
            const found = yield* exactShare(input);
            if ("status" in found) return found;
            const { share } = found;
            const ready = share.status === "ACTIVE" && Option.isSome(share.maybeHost) && Option.isSome(share.maybeMountPath) && share.vpcIds.length > 0;
            return { status: "found" as const, shareId: share.id, region: share.region, vpcIds: [...share.vpcIds], ready };
          }),
        removeExact: (input) =>
          withApi(function* () {
            const found = yield* exactShare(input);
            if ("status" in found) return found;
            const api = yield* DigitalOceanApi;
            yield* api.deleteShare(found.target);
            const remaining = yield* exactShare(input);
            return "status" in remaining && remaining.status === "missing"
              ? { status: "removed" as const }
              : refused("DigitalOcean has not confirmed removal of the recorded share");
          }),
        create: ({ token: credential, spec }) =>
          withApi(function* () {
            const api = yield* DigitalOceanApi;
            const token = credential.accessToken;
            const name = shareName(`${spec.pool}/${spec.name}`);
            if (!(Number.isInteger(spec.sizeGib) && spec.sizeGib >= MIN_SHARE_GIB)) return refused(`a DigitalOcean share is at least ${MIN_SHARE_GIB} GiB`);
            const maybeExisting = Arr.findFirst(yield* api.shares({ token, maybeRegion: Option.some(spec.region) }), (share) => share.name === name);
            if (Option.isSome(maybeExisting)) return { status: "ready" as const, resource: filesystemOf(maybeExisting.value, spec) };
            const maybeVpcId = yield* api.defaultVpc({ token, region: spec.region });
            if (Option.isNone(maybeVpcId)) return refused(`${spec.region} has no default VPC network yet, so no share can be made there`);
            const share = yield* api.createShare({ token, name, region: spec.region, sizeGib: spec.sizeGib, vpcIds: [maybeVpcId.value], fresh: false });
            return { status: "ready" as const, resource: filesystemOf(share, spec) };
          }),
        get: ({ token: credential, id, parts }) =>
          withApi(function* () {
            const maybeShare = yield* shareOf({ credential, id });
            return Option.match(maybeShare, {
              onNone: () => ({ status: "missing" as const }),
              onSome: (share) => ({ status: "found" as const, resource: filesystemOf(share, partsOf(parts)) }),
            });
          }),
        list: ({ token: credential, parent }) =>
          withApi(function* () {
            const prefix = shareName(`${parent.pool}/`);
            const shares = yield* (yield* DigitalOceanApi).shares({ token: credential.accessToken, maybeRegion: Option.none() });
            return shares
              .filter(({ name }) => name.startsWith(prefix))
              .map((share) => filesystemOf(share, { pool: parent.pool, name: share.name.slice(prefix.length) }));
          }),
        update: ({ token: credential, id, parts, changes }) =>
          withApi(function* () {
            const api = yield* DigitalOceanApi;
            const maybeShare = yield* shareOf({ credential, id });
            if (Option.isNone(maybeShare)) return { status: "missing" as const };
            const share = maybeShare.value;
            const maybeSizeGib = Option.filter(Option.fromUndefinedOr(changes.sizeGib), (sizeGib) => sizeGib !== share.sizeGib);
            if (Option.isNone(maybeSizeGib)) return { status: "ready" as const, resource: filesystemOf(share, partsOf(parts)) };
            if (maybeSizeGib.value < share.sizeGib) return refused("a DigitalOcean share only grows");
            yield* api.resizeShare({ token: credential.accessToken, id: share.id, region: share.region, sizeGib: maybeSizeGib.value });
            return { status: "inProgress" as const, retryAfterSeconds: 15 };
          }),
        remove: ({ token: credential, id }) =>
          withApi(function* () {
            const maybeShare = yield* shareOf({ credential, id });
            if (Option.isNone(maybeShare)) return { status: "missing" as const };
            yield* (yield* DigitalOceanApi).deleteShare({ token: credential.accessToken, id: maybeShare.value.id, region: maybeShare.value.region });
            return { status: "removed" as const };
          }),
      },
    },
  };
}
