import { makeFunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import { Effect, Option, Result, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { signInExpired, type ConnectorSystem, type SystemCall, type SystemCtx, type SystemError, type SystemFailure } from "jive-abstract-connector";
import { compute } from "jive-resource-provider-compute";
import type { Doc } from "./_generated/dataModel";
import { bootScript, refusalOfContainer, type MountedFilesystem } from "./bootScript";
import { blobOfCredential, consentOfBlob, credentialFor, credentialOfBlob, OFFERED_TYPES, resourcesCoveredBy, type DigitalOceanCredential, type SealedCredential } from "./credential";
import { DigitalOceanApi, DigitalOceanRequestFailed, type Firewall, type Share } from "./digitalOceanApi/interface";
import { digitalOceanApiLayer } from "./digitalOceanApi/impl";
import { firewallRules, refusalOfPolicy } from "./network";
import { DigitalOceanSignIn, SignInFailed } from "./signIn/interface";
import { digitalOceanSignInLayer } from "./signIn/impl";
import { digitalOceanIdentity } from "../identity";
import { digitalOceanOAuth } from "../oauth";
import { sha256Hex } from "./hashing";
import { cheapestSize } from "./sizes";
import { scopedCompute } from "./scopedCompute";
import { DEADLINE_GRACE_MS, hasEnded, poolScope, belongsToPool, dropletName, hasScopeTags, matchesMachine, organizationTag, workerScope, type WorkerScope } from "./workerScope";
export { organizationTag } from "./workerScope";

/**
 * The droplet image a worker boots: DigitalOcean's Ubuntu 24.04 with Docker from its Marketplace, so the boot script
 * starts the task without installing anything.
 */
export const DROPLET_IMAGE = "docker-20-04";
/** Every worker droplet carries it, so a person can see in DigitalOcean's console what Jive started. */
export const WORKER_TAG = "jive-worker";
/** The longest a worker may run. */
const MAX_TIMEOUT_SECONDS = 24 * 60 * 60;
/** DigitalOcean's smallest network file share. */
const MIN_SHARE_GIB = 50;

type WorkerResource = Infer<typeof compute.resourceTypes.worker.resource>;
type FilesystemResource = Infer<typeof compute.resourceTypes.filesystem.resource>;
type WorkerSpec = Infer<typeof compute.resourceTypes.worker.spec>;
type Caller = { readonly holder: string; readonly organization: string };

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

const records = {
  ofTag: makeFunctionReference<"query", { tag: string }, Doc<"workers"> | null>("records:ofTag"),
  find: makeFunctionReference<"query", { organization: string; worker: string }, Doc<"workers"> | null>("records:find"),
  withMachines: makeFunctionReference<"query", { organization: string }, Array<Doc<"workers">>>("records:withMachines"),
  inPool: makeFunctionReference<"query", { organization: string; pool: string }, Array<Doc<"workers">>>("records:inPool"),
  insert: makeFunctionReference<"mutation", { organization: string; worker: string; tag: string; caller: Caller; connection?: string; account: string; region: string; reportSecretHash: string; deadline: number; now: number }, string | null>("records:insert"),
  attachMachine: makeFunctionReference<"mutation", { tag: string; dropletId?: number; firewallId?: string }, boolean>("records:attachMachine"),
  identifyDroplet: makeFunctionReference<"mutation", { tag: string; connection: string; dropletId: number }, boolean>("records:identifyDroplet"),
  stopProvisioning: makeFunctionReference<"mutation", { tag: string; connection: string; failure?: string }, null>("records:stopProvisioning"),
  end: makeFunctionReference<"mutation", { tag: string; state: WorkerResource["state"]; exitCode: number | null; now: number }, null>("records:end"),
  running: makeFunctionReference<"mutation", { tag: string }, null>("records:running"),
  machineRemoved: makeFunctionReference<"mutation", { tag: string; now: number; dropletId: number | null; firewallId: string | null }, null>("records:machineRemoved"),
  outputText: makeFunctionReference<"action", { output: string }, string | null>("records:outputText"),
  recordFreshShare: makeFunctionReference<"mutation", FreshShareReceipt & { region: string }, boolean>("records:recordFreshShare"),
  recordedFreshShare: makeFunctionReference<"query", FreshShareReceipt, string | null>("records:recordedFreshShare"),
};
const authorized = makeFunctionReference<"query", Record<string, unknown>,
  Refusal | { status: "allowed"; immutableIds: string[] | null }>("connection:authorized");

/** Convex's own calls as Effects; the component's functions never fail for the system's reasons, so a throw is a defect. */
const run = <A>(call: () => Promise<A>): Effect.Effect<A> => Effect.promise(call);

const hex = (bytes: Uint8Array): string => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const sha256 = (text: string): Effect.Effect<string> => Effect.promise(() => sha256Hex(text));
const randomHex = (bytes: number): string => hex(crypto.getRandomValues(new Uint8Array(bytes)));

/** A filesystem's share at DigitalOcean: one per `<pool>/<name>`. */
export const shareName = (filesystem: string): string => `jive-${filesystem.replace("/", "-")}`;

const filesystemOf = (share: Share, id: string): FilesystemResource => {
  const [pool, name] = id.split("/") as [string, string];
  return { id, pool, name, sizeGib: share.sizeGib, region: share.region, state: share.status === "ACTIVE" ? "ready" : "creating" };
};

/**
 * Removes a worker's droplets and firewall, whatever is recorded of them: its recorded ids, and anything carrying its
 * own tag (a droplet created just before its id could be recorded). Done once DigitalOcean answers that they are gone.
 */
function* removeMachine(input: { readonly ctx: SystemCtx; readonly token: string; readonly record: Doc<"workers">; readonly maybeScope: Option.Option<WorkerScope>; readonly failure?: string }) {
  const { ctx, token, record, failure } = input;
  let maybeScope = input.maybeScope;
  const api = yield* DigitalOceanApi;
  if (record.connection !== undefined) {
    const pool = Option.getOrUndefined(compute.resourceTypes.worker.id.parseId(record.worker))?.reach;
    if (!pool || record.caller.organization !== record.organization || !record.caller.holder) return false;
    if ((yield* api.account(token)).teamId !== record.account) return false;
    maybeScope = Option.some(yield* poolScope({ organization: record.organization, pool }));
  }
  const scoped = Option.isSome(maybeScope);
  const awaitingDroplet = record.dropletPending && Date.now() < record.deadline + DEADLINE_GRACE_MS;
  const tagged = yield* api.dropletsTagged({ token, tag: record.tag, allPages: scoped });
  // An empty listing before the deadline check cannot settle an unanswered POST. Leave protection in place.
  if (awaitingDroplet && tagged.length === 0) {
    return yield* Effect.fail(new DigitalOceanRequestFailed({
      purpose: "remove the worker", detail: "droplet creation is unresolved, removal is pending", code: "transientRequest",
    }));
  }
  const droplets = new Set(tagged.map(({ id }) => id));
  function* findFirewalls() {
    const firewalls = yield* api.firewalls({ token, allPages: scoped });
    return firewalls.filter(({ id, name, tags }) =>
      id === record.firewallId || name === record.tag || (scoped && tags.includes(record.tag)));
  }
  let verifiedFirewalls: ReadonlyArray<Firewall> | undefined;
  let dropletId = record.dropletId;
  if (Option.isSome(maybeScope)) {
    verifiedFirewalls = yield* findFirewalls();
    if (!matchesMachine({ scope: maybeScope.value, record, droplets: tagged, firewalls: verifiedFirewalls })) return false;
    // A tag listing cannot distinguish a deleted droplet from a machine whose tags changed.
    if (record.dropletId !== null && !droplets.has(record.dropletId)
      && Option.isSome(yield* api.getDroplet({ token, id: record.dropletId }))) return false;
    if (record.connection !== undefined && record.dropletPending && tagged.length === 1) {
      const target = { tag: record.tag, connection: record.connection, dropletId: tagged[0]!.id };
      if (!(yield* run(() => ctx.runMutation(records.identifyDroplet, target)))) return false;
      dropletId = target.dropletId;
    }
  } else if (record.dropletId !== null) droplets.add(record.dropletId);
  for (const id of droplets) yield* api.deleteDroplet({ token, id });
  const firewalls = verifiedFirewalls ?? (yield* findFirewalls());
  for (const { id } of firewalls) yield* api.deleteFirewall({ token, id });
  // The worker's own tag, made for its firewall, goes once nothing carries it.
  yield* api.deleteTag({ token, name: record.tag });
  const now = Date.now();
  if (!hasEnded(record.state)) {
    yield* run(() => ctx.runMutation(records.end, { tag: record.tag, state: now >= record.deadline ? "timedOut" : "failed", exitCode: null, now, ...(failure === undefined ? {} : { failure }) }));
  }
  yield* run(() => ctx.runMutation(records.machineRemoved, { tag: record.tag, now, dropletId, firewallId: record.firewallId }));
  return true;
}

/**
 * Create, get and list retry missed removals and clean up orphan droplets. A scoped call narrows both selections.
 */
function* sweep(input: { readonly ctx: SystemCtx; readonly credential: DigitalOceanCredential; readonly organization: string; readonly maybeScope: Option.Option<WorkerScope> }) {
  const { ctx, credential, organization, maybeScope } = input;
  const token = credential.accessToken;
  const api = yield* DigitalOceanApi;
  const now = Date.now();
  const accountRecords = (yield* run(() => ctx.runQuery(records.withMachines, { organization })))
    .filter((record) => record.account === credential.account);
  // Bound workers have an exact cleanup connection. A team-wide sweep cannot act on their behalf.
  const open = accountRecords.filter((record) => record.connection === undefined
    && (Option.isNone(maybeScope) || belongsToPool({ record, scope: maybeScope.value })));
  const recordedIds = new Set(accountRecords.map((record) => record.dropletId));
  for (const record of open) {
    if (hasEnded(record.state) || now > record.deadline + DEADLINE_GRACE_MS) yield* removeMachine({ ctx, token, record, maybeScope });
  }
  const live = new Set(open.filter((record) => !hasEnded(record.state) && now <= record.deadline + DEADLINE_GRACE_MS).map(({ tag }) => tag));
  const tag = Option.isSome(maybeScope) ? maybeScope.value.poolTag : yield* organizationTag(organization);
  for (const droplet of yield* api.dropletsTagged({ token, tag, allPages: Option.isSome(maybeScope) })) {
    if (droplet.tags.some((one) => live.has(one))) continue;
    if (recordedIds.has(droplet.id)) continue;
    const workerTags = droplet.tags.filter((one) => one.startsWith("jive-worker-"));
    if (Option.isSome(maybeScope) && (workerTags.length !== 1 || !hasScopeTags({ tags: droplet.tags, scope: maybeScope.value }))) continue;
    // A concurrent create inserts its record before spawning, possibly after our initial snapshot.
    if (workerTags.length > 1) continue;
    if (workerTags.length === 1 && (yield* run(() => ctx.runQuery(records.ofTag, { tag: workerTags[0]! }))) !== null) continue;
    yield* api.deleteDroplet({ token, id: droplet.id });
  }
}

/**
 * A worker as `get` answers it; a starting one whose droplet is up is running. `machines` is read from DigitalOcean
 * each time: the droplets carrying the worker's own tag, which every droplet made for it carries from creation.
 */
function* workerOf(input: { readonly ctx: SystemCtx; readonly token: string; readonly record: Doc<"workers"> }): Effect.fn.Return<WorkerResource, DigitalOceanRequestFailed, DigitalOceanApi> {
  const { ctx, token, record } = input;
  let state = record.state;
  if (state === "starting" && record.dropletId !== null) {
    const api = yield* DigitalOceanApi;
    const droplet = yield* api.getDroplet({ token, id: record.dropletId });
    if (Option.isSome(droplet) && droplet.value.status === "active") {
      yield* run(() => ctx.runMutation(records.running, { tag: record.tag }));
      state = "running";
    }
  }
  const output = record.output === null ? null : yield* run(() => ctx.runAction(records.outputText, { output: record.output! }));
  const machines = (yield* (yield* DigitalOceanApi).dropletsTagged({ token, tag: record.tag })).length;
  const [pool, name] = record.worker.split("/") as [string, string];
  return { id: record.worker, pool, name, state, exitCode: record.exitCode, output, machines, createdAt: record.createdAt, endedAt: record.endedAt };
}

/** Each filesystem a worker mounts, if the caller may mount it and its share is ready; else why not. */
function* mountedFilesystems(input: { readonly ctx: SystemCtx; readonly connection: string; readonly token: string; readonly caller: Caller; readonly spec: WorkerSpec; readonly namedOnly: boolean }) {
  const { ctx, connection, token, caller, spec } = input;
  const api = yield* DigitalOceanApi;
  if (spec.filesystems.length === 0) return { filesystems: [] as Array<MountedFilesystem & { readonly share: Share }> };
  const authorizedMounts: Array<{ readonly id: string; readonly path: string; readonly readOnly: boolean; readonly immutableIds: string[] | null }> = [];
  for (const { filesystem, path, readOnly = false } of spec.filesystems) {
    const maybeParsed = compute.resourceTypes.filesystem.id.parseId(filesystem);
    if (Option.isNone(maybeParsed)) return refused(`"${filesystem}" is no filesystem id`);
    const parsed = maybeParsed.value;
    const allowed = yield* run(() => ctx.runQuery(authorized, {
      connection, caller, grant: { resourceType: "filesystem", instance: parsed.id, permission: "mount" }, names: "resource", reach: parsed.reach, namedOnly: input.namedOnly,
    }));
    if (allowed.status !== "allowed") return refused(`${caller.holder} may not mount ${filesystem}: ${allowed.reason}`);
    authorizedMounts.push({ id: parsed.id, path, readOnly, immutableIds: allowed.immutableIds });
  }
  const shares = yield* api.shares({ token, region: Option.none() });
  const filesystems: Array<MountedFilesystem & { readonly share: Share }> = [];
  for (const { id, path, readOnly, immutableIds } of authorizedMounts) {
    const share = shares.find(({ name }) => name === shareName(id));
    if (share === undefined || share.status !== "ACTIVE" || share.host === null || share.mountPath === null) return refused(`the filesystem ${id} isn't ready`);
    if (immutableIds !== null && (!share.id || !immutableIds.includes(share.id))) {
      return refused(`the DigitalOcean share for ${id} does not match the mount grant`);
    }
    filesystems.push({ host: share.host, exportPath: share.mountPath, containerPath: path, readOnly, share });
  }
  if (new Set(filesystems.map(({ share }) => share.region)).size > 1) return refused("a worker's filesystems must all be in one region");
  return { filesystems };
}

interface WorkerAccess {
  readonly ctx: SystemCtx;
  readonly connection: string;
  readonly caller: Caller;
  readonly credential: DigitalOceanCredential;
  readonly boundPool?: string;
}

/** A pool grant never confers ownership of another holder's worker or a legacy record. */
function* findWorker(input: WorkerAccess & { readonly worker: string; readonly creating?: boolean }) {
  const { ctx, caller, connection, credential, worker, boundPool, creating } = input;
  if (boundPool !== undefined && Option.getOrUndefined(compute.resourceTypes.worker.id.parseId(worker))?.reach !== boundPool) {
    return refused("the worker ID must name a worker in the bound pool");
  }
  const record = yield* run(() => ctx.runQuery(records.find, { organization: caller.organization, worker }));
  if (record === null) return null;
  const exactConnection = boundPool !== undefined || record.connection !== undefined;
  const checkCreator = boundPool !== undefined || (creating && record.connection !== undefined);
  if (record.account !== credential.account || (exactConnection && record.connection !== connection)
    || (checkCreator && (record.caller.holder !== caller.holder || record.caller.organization !== caller.organization))) {
    return refused("the worker belongs to another creator or connection");
  }
  return record;
}

/** Starts a worker: its record first, then its firewall, then its droplet. Anything made before a failure is removed. */
function* createWorker(input: WorkerAccess & { readonly spec: WorkerSpec; readonly reportUrl: Option.Option<string>; readonly maybeScope: Option.Option<WorkerScope> }) {
  const { ctx, connection, credential, caller, spec, reportUrl, maybeScope, boundPool } = input;
  const token = credential.accessToken;
  const api = yield* DigitalOceanApi;
  const organization = caller.organization;
  const worker = `${spec.pool}/${spec.name}`;
  if (boundPool !== undefined && !caller.holder) return refused("a bound worker requires a creator");
  if (boundPool !== undefined && spec.pool !== boundPool) return refused("the worker spec must name the bound pool");
  if (Option.isSome(maybeScope) && Option.isNone(compute.resourceTypes.worker.id.parseId(worker))) return refused("invalid worker name");
  if (Option.isSome(maybeScope) && spec.filesystems.some(({ filesystem }) =>
    Option.getOrUndefined(compute.resourceTypes.filesystem.id.parseId(filesystem))?.reach !== spec.pool)) {
    return refused(`workers in ${spec.pool} may mount only filesystems in that pool`);
  }
  if (boundPool === undefined) yield* sweep({ ctx, credential, organization, maybeScope });
  const existing = yield* findWorker({ ...input, worker, creating: true });
  if (existing !== null && "status" in existing) return existing;
  if (existing !== null) return { status: "ready" as const, resource: yield* workerOf({ ctx, token, record: existing }) };

  if (Option.isNone(reportUrl)) return refused("the component's WORKER_REPORT_URL isn't set, so no worker could report its result");
  if (!(spec.timeoutSeconds > 0 && spec.timeoutSeconds <= MAX_TIMEOUT_SECONDS)) return refused(`a worker's timeout must be from 1 to ${MAX_TIMEOUT_SECONDS} seconds`);
  if (!(spec.cpus > 0 && spec.memoryGib > 0)) return refused("a worker needs some CPUs and memory");
  const policyRefusal = refusalOfPolicy(spec.network);
  if (policyRefusal !== null) return refused(policyRefusal);
  const containerRefusal = refusalOfContainer({ image: spec.image, environment: spec.environment, filesystems: spec.filesystems.map(({ path }) => ({ host: "", exportPath: "", containerPath: path })) });
  if (containerRefusal !== null) return refused(containerRefusal);

  const mounted = yield* mountedFilesystems({ ctx, connection, token, caller, spec, namedOnly: boundPool !== undefined });
  if ("status" in mounted) return mounted;
  const region = mounted.filesystems[0]?.share.region ?? credential.region;
  const size = cheapestSize({ sizes: yield* api.sizes(token), region, cpus: spec.cpus, memoryGib: spec.memoryGib });
  if (Option.isNone(size)) return refused(`DigitalOcean has no size with ${spec.cpus} CPUs and ${spec.memoryGib} GiB in ${region}`);
  const vpcId = mounted.filesystems[0] === undefined ? Option.none<string>() : Option.fromNullishOr(mounted.filesystems[0].share.vpcIds[0]);

  const tag = `jive-worker-${randomHex(12)}`;
  const secret = randomHex(32);
  const now = Date.now();
  const deadline = now + spec.timeoutSeconds * 1000;
  // Only the secret's hash is kept: the secret itself goes to the droplet alone.
  const reportSecretHash = yield* sha256(secret);
  const inserted = yield* run(() => ctx.runMutation(records.insert, {
    organization, worker, tag, caller, account: credential.account, region, reportSecretHash, deadline, now,
    ...(boundPool === undefined ? {} : { connection }),
  }));
  if (inserted === null) return refused(`a worker ${worker} was started at the same time`);

  const machineScope = boundPool === undefined ? maybeScope : Option.some(yield* poolScope({ organization, pool: boundPool }));
  const started = yield* pipe(Effect.gen(function* () {
    const userData = bootScript({
      workerId: tag, image: spec.image, command: spec.command, environment: spec.environment,
      filesystems: mounted.filesystems,
      network: spec.network, deadline, reportUrl: reportUrl.value, reportSecret: secret,
    });
    const rules = firewallRules({ policy: spec.network, filesystemHosts: mounted.filesystems.map(({ host }) => host) });
    yield* api.createTag({ token, name: tag });
    const firewall = yield* api.createFirewall({ token, name: tag, tags: [tag], inbound: rules.inbound, outbound: rules.outbound });
    if (!(yield* run(() => ctx.runMutation(records.attachMachine, { tag, firewallId: firewall.id })))) return false;
    const droplet = yield* api.createDroplet({
      token, name: dropletName(worker), region, size: size.value.slug, image: DROPLET_IMAGE,
      tags: Option.isSome(machineScope)
        ? [WORKER_TAG, machineScope.value.organizationTag, tag, machineScope.value.poolTag]
        : [WORKER_TAG, yield* organizationTag(organization), tag],
      userData, vpcId,
    });
    return yield* run(() => ctx.runMutation(records.attachMachine, { tag, dropletId: droplet.id }));
  }), Effect.result);
  if (Result.isFailure(started) && boundPool !== undefined) {
    yield* run(() => ctx.runMutation(records.stopProvisioning, { tag, connection, failure: started.failure.message }));
    return refused(`the worker couldn't be started: ${started.failure.message}`);
  }
  if (Result.isSuccess(started) && !started.success) return refused("the worker stopped during creation");
  const record = yield* findWorker({ ...input, worker, creating: true });
  if (record === null || "status" in record || record.tag !== tag) return refused("could not verify the newly created worker");
  if (Result.isFailure(started)) {
    yield* removeMachine({ ctx, token, record, maybeScope, failure: started.failure.message });
    return refused(`the worker couldn't be started: ${started.failure.message}`);
  }
  return { status: "ready" as const, resource: yield* workerOf({ ctx, token, record }) };
}

/**
 * The credential with its team: as sealed, or, for one 0.2.0 sealed without it, the team DigitalOcean answers its own
 * token with, so a worker is only ever kept to the team the token acts as.
 */
function* teamOf(sealed: SealedCredential): Effect.fn.Return<DigitalOceanCredential, DigitalOceanRequestFailed, DigitalOceanApi> {
  if (sealed.account !== undefined) return { ...sealed, account: sealed.account };
  const account = yield* (yield* DigitalOceanApi).account(sealed.accessToken);
  return { ...sealed, account: account.teamId };
}

/** The DigitalOcean system, against its API and OAuth endpoints at the addresses given when a call is made. */
export function digitalOceanSystem(input: {
  readonly apiUrl: () => string;
  readonly oauthUrl: () => string;
  /** Where a worker's droplet posts its result: the installing app's route to `reports:report`. */
  readonly reportUrl: () => Option.Option<string>;
  readonly scopedPool: () => Option.Option<string>;
}): ConnectorSystem<readonly [typeof scopedCompute], SealedCredential> & {
  removeStoredWorker(input: { ctx: SystemCtx; token: SealedCredential; record: Doc<"workers"> }): Effect.Effect<void, SystemError>;
} {
  type Failure = DigitalOceanRequestFailed | SignInFailed;
  type Body<A> = () => Effect.fn.Return<A, Failure, DigitalOceanApi | DigitalOceanSignIn>;
  const failureOf = (failure: Failure): SystemFailure => ({
    _tag: "SystemFailure", maybeCode: Option.fromUndefinedOr(failure.code),
    message: failure._tag === "SignInFailed" ? "signing in to DigitalOcean failed" : failure.message,
  });
  const provided = <A>(body: Body<A>): Effect.Effect<A, Failure> => Effect.suspend(() => pipe(
    Effect.gen(body),
    Effect.provide(digitalOceanApiLayer(input.apiUrl())),
    Effect.provide(digitalOceanSignInLayer(input.oauthUrl())),
    Effect.provide(FetchHttpClient.layer),
  ));
  /** A connection's call: DigitalOcean refusing its token or its renewal is an expired sign-in. */
  const withApi = <A>(body: Body<A>): Effect.Effect<A, SystemError> =>
    Effect.mapError(provided(body), (failure) => failure.signInExpired === true ? signInExpired : failureOf(failure));
  /** Signing in, and ending a sign-in. */
  const outsideConnection = <A>(body: Body<A>): Effect.Effect<A, SystemFailure> => Effect.mapError(provided(body), failureOf);
  const credentialOf = (credential: SealedCredential) => ({
    blob: blobOfCredential(credential), maybeExpiresAt: Option.some(credential.expiresAt), refreshable: true,
  });
  type Call = SystemCall<SealedCredential>;
  type ShareTarget = Call & { readonly id: string; readonly shareId: string; readonly parts: Readonly<Record<string, string>> };
  const receiptFor = ({ caller, connection, id, shareId }: Pick<ShareTarget, "caller" | "connection" | "id" | "shareId">): FreshShareReceipt =>
    ({ organization: caller.organization, connection, holder: caller.holder, filesystem: id, shareId });
  function* exactShare({ ctx, token, id, parts, shareId, caller, connection, maybeImmutableIds }: ShareTarget): Effect.fn.Return<
    Refusal | { readonly status: "missing" } | {
      readonly share: Share;
      readonly target: { readonly token: string; readonly id: string; readonly region: string };
    }, DigitalOceanRequestFailed, DigitalOceanApi
  > {
    const maybeScope = yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool: parts["pool"]! });
    if (Option.isNone(maybeScope)) return refused("an exact filesystem operation requires the configured worker pool");
    if (Option.exists(maybeImmutableIds, (pinned) => !pinned.includes(shareId))) return refused("the share does not match the filesystem grant");
    const region = yield* run(() => ctx.runQuery(records.recordedFreshShare, receiptFor({ caller, connection, id, shareId })));
    if (region === null) return refused("this caller did not create the share through this connection");
    const api = yield* DigitalOceanApi;
    const target = { token: token.accessToken, id: shareId, region };
    const found = yield* api.getShare(target);
    if (Option.isNone(found)) return { status: "missing" as const };
    const share = found.value;
    if (share.id !== shareId || share.name !== shareName(id) || share.region !== region) {
      return refused("DigitalOcean did not return the recorded share identity");
    }
    if (share.status === "DELETED") return { status: "missing" as const };
    return { share, target };
  }
  const create = ({ ctx, connection, caller, token, spec, boundPool }: Call & { readonly spec: WorkerSpec; readonly boundPool?: string }) =>
    withApi(function* () {
      const maybeScope = yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool: spec.pool });
      return yield* createWorker({ ctx, connection, credential: yield* teamOf(token), caller, spec, reportUrl: input.reportUrl(), maybeScope, boundPool });
    });
  type Target = Call & { readonly worker: string; readonly pool: string; readonly boundPool?: string };
  const get = ({ ctx, connection, caller, token, worker, pool, boundPool }: Target) => withApi(function* () {
    const credential = yield* teamOf(token);
    if (boundPool === undefined) {
      const maybeScope = yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool });
      yield* sweep({ ctx, credential, organization: caller.organization, maybeScope });
    }
    const record = yield* findWorker({ ctx, connection, caller, credential, worker, boundPool });
    if (record === null || "status" in record) return { status: "missing" as const };
    return { status: "found" as const, resource: yield* workerOf({ ctx, token: credential.accessToken, record }) };
  });
  const remove = ({ ctx, connection, caller, token, worker, pool, boundPool }: Target) => withApi(function* () {
    const credential = yield* teamOf(token);
    const record = yield* findWorker({ ctx, connection, caller, credential, worker, boundPool });
    if (record === null || "status" in record) return { status: "missing" as const };
    if (record.provisioning) {
      yield* run(() => ctx.runMutation(records.stopProvisioning, { tag: record.tag, connection }));
      return refused("worker creation is still in progress, removal is queued");
    }
    const maybeScope = record.connection === undefined
      ? yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool })
      : Option.none<WorkerScope>();
    if (record.machineRemovedAt === null && !(yield* removeMachine({ ctx, token: credential.accessToken, record, maybeScope }))) {
      return refused(`could not verify the DigitalOcean machine for ${worker}`);
    }
    return { status: "removed" as const };
  });
  return {
    system: digitalOceanIdentity.system,
    removeStoredWorker: ({ ctx, token, record }) => withApi(function* () {
      if (record.connection === undefined || (token.account !== undefined && token.account !== record.account)
        || !(yield* removeMachine({ ctx, token: token.accessToken, record, maybeScope: Option.none() }))) {
        return yield* Effect.fail(new DigitalOceanRequestFailed({ purpose: "remove the worker", detail: "the recorded identity could not be verified" }));
      }
    }),
    // The previous fixed sign-in asked for all API permissions the two resource types exercise.
    legacyResources: OFFERED_TYPES,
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
    exchange: ({ blob, requested }) => outsideConnection(function* () {
      const consent = consentOfBlob(blob);
      if (Option.isNone(consent)) return yield* Effect.fail(new SignInFailed({ code: "malformed" }));
      const { code, verifier, redirectUri, inputs: { region } } = consent.value;
      const { clientId } = digitalOceanOAuth;
      const signIn = yield* DigitalOceanSignIn;
      const tokens = yield* signIn.exchangeCode({ clientId, redirectUri, code, codeVerifier: verifier });
      const granted = new Set(tokens.scopes);
      const { request: { scopes } } = credentialFor({ requested });
      // Extra permissions also change the warning the person approved.
      if (granted.size !== scopes.length || scopes.some((scope) => !granted.has(scope))) {
        yield* pipe(signIn.revoke({ accessToken: tokens.accessToken }),
          Effect.mapError(() => new SignInFailed({ code: "scopeMismatchNotRevoked" })));
        return yield* Effect.fail(new SignInFailed({ code: "scopeMismatch" }));
      }
      const api = yield* DigitalOceanApi;
      const account = yield* pipe(Effect.gen(() => api.account(tokens.accessToken)),
        Effect.tapError(() => pipe(signIn.revoke({ accessToken: tokens.accessToken }),
          Effect.mapError(() => new SignInFailed({ code: "teamLookupNotRevoked" })))));
      const credential = { clientId, account: account.teamId, region, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt };
      return {
        credential: credentialOf(credential),
        account: { id: account.teamId, name: `DigitalOcean team ${account.teamName}` },
        covers: resourcesCoveredBy(granted),
      };
    }),
    end: ({ token }) => outsideConnection(function* () {
      yield* (yield* DigitalOceanSignIn).revoke({ accessToken: token.accessToken });
    }),
    refresh: ({ blob }) => withApi(function* () {
      const credential = credentialOfBlob(blob);
      if (Option.isNone(credential)) return yield* Effect.fail(new SignInFailed({ code: "malformed" }));
      const tokens = yield* (yield* DigitalOceanSignIn).refresh({ clientId: credential.value.clientId, refreshToken: credential.value.refreshToken });
      // A credential sealed by 0.2.0 has no team id: the refreshed token learns it, and it is sealed in from now on. If
      // that lookup fails, the rotated tokens are sealed anyway (the old refresh token no longer works), and the next
      // worker call learns the team.
      const renewed = { ...credential.value, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt };
      const withTeam = yield* pipe(Effect.gen(() => teamOf(renewed)), Effect.orElseSucceed(() => renewed));
      return credentialOf(withTeam);
    }),
    // A task's machine gets nothing of the account: its one-time report secret is all it holds.
    issue: () => Effect.succeed({ status: "unavailable" as const, reason: "a compute connection makes no credential for a job" }),
    resources: {
      worker: {
        getPlacement: ({ ctx, connection, caller, token, id: pool, worker }) => withApi(function* () {
          const maybeScope = yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool });
          if (Option.isNone(maybeScope)) return refused("worker placement requires the configured worker pool");
          const credential = yield* teamOf(token);
          const record = yield* findWorker({ ctx, connection, caller, credential, worker, boundPool: pool });
          if (record === null || "status" in record || record.dropletId === null || record.machineRemovedAt !== null) return { status: "missing" as const };
          const found = yield* (yield* DigitalOceanApi).getDroplet({ token: credential.accessToken, id: record.dropletId });
          if (Option.isNone(found)) return { status: "missing" as const };
          const droplet = found.value;
          if (!matchesMachine({ scope: maybeScope.value, record, droplets: [droplet], firewalls: [] }) || !droplet.vpcId) {
            return refused("DigitalOcean did not return the recorded worker's identity and VPC");
          }
          return { status: "found" as const, dropletId: droplet.id, region: droplet.region, vpcId: droplet.vpcId };
        }),
        create,
        createBound: (call) => create({ ...call, boundPool: call.id }),
        get: (call) => get({ ...call, worker: call.id, pool: call.parts["pool"]! }),
        getBound: (call) => get({ ...call, pool: call.id, boundPool: call.id }),
        remove: (call) => remove({ ...call, worker: call.id, pool: call.parts["pool"]! }),
        removeBound: (call) => remove({ ...call, pool: call.id, boundPool: call.id }),
        list: ({ token: sealed, ctx, connection, caller, parent }) => withApi(function* () {
          const credential = yield* teamOf(sealed);
          const maybeScope = yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool: parent.pool });
          yield* sweep({ ctx, credential, organization: caller.organization, maybeScope });
          const inPool = yield* run(() => ctx.runQuery(records.inPool, { organization: caller.organization, pool: parent.pool }));
          const workers: Array<WorkerResource> = [];
          for (const record of inPool) {
            if (record.account !== credential.account || (record.connection !== undefined && record.connection !== connection)) continue;
            workers.push(yield* workerOf({ ctx, token: credential.accessToken, record }));
          }
          return workers;
        }),
        update: () => Effect.succeed(refused("a worker's machine is never changed while it runs; start another worker")),
      },
      filesystem: {
        createFresh: ({ ctx, connection, caller, token, maybeImmutableIds, id, parts, region, sizeGib }) => withApi(function* () {
          const maybeScope = yield* workerScope({ maybeConfigured: input.scopedPool(), organization: caller.organization, pool: parts["pool"]! });
          if (Option.isNone(maybeScope)) return refused("fresh filesystem creation requires the configured worker pool");
          if (Option.isSome(maybeImmutableIds)) return refused("a new filesystem requires an administer grant which does not pin an existing share");
          if (!(Number.isInteger(sizeGib) && sizeGib >= MIN_SHARE_GIB)) return refused(`a DigitalOcean share is at least ${MIN_SHARE_GIB} GiB`);
          const api = yield* DigitalOceanApi;
          const accessToken = token.accessToken;
          const vpc = yield* api.defaultVpc({ token: accessToken, region });
          if (Option.isNone(vpc)) return refused(`${region} has no default VPC network yet, so no share can be made there`);
          // The POST is the uniqueness check. A name match from a list or an ambiguous POST never yields a receipt.
          const name = shareName(id);
          const share = yield* api.createShare({ token: accessToken, name, region, sizeGib, vpcIds: [vpc.value], fresh: true });
          if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(share.id) || share.name !== name || share.region !== region) {
            return refused("DigitalOcean did not return a new share with the requested identity");
          }
          const recorded = yield* run(() => ctx.runMutation(records.recordFreshShare, { ...receiptFor({ caller, connection, id, shareId: share.id }), region }));
          if (!recorded) return refused("the returned share already has a creation record");
          return { status: "created" as const, shareId: share.id, region };
        }),
        getExact: (input) => withApi(function* () {
          const found = yield* exactShare(input);
          if ("status" in found) return found;
          const { share } = found;
          const ready = share.status === "ACTIVE" && share.host !== null && share.mountPath !== null && share.vpcIds.length > 0;
          return { status: "found" as const, shareId: share.id, region: share.region, vpcIds: [...share.vpcIds], ready };
        }),
        removeExact: (input) => withApi(function* () {
          const found = yield* exactShare(input);
          if ("status" in found) return found;
          const api = yield* DigitalOceanApi;
          yield* api.deleteShare(found.target);
          const remaining = yield* exactShare(input);
          return "status" in remaining && remaining.status === "missing"
            ? { status: "removed" as const }
            : refused("DigitalOcean has not confirmed removal of the recorded share");
        }),
        create: ({ token: credential, spec }) => withApi(function* () {
          const api = yield* DigitalOceanApi;
          const token = credential.accessToken;
          const id = `${spec.pool}/${spec.name}`;
          if (!(Number.isInteger(spec.sizeGib) && spec.sizeGib >= MIN_SHARE_GIB)) return refused(`a DigitalOcean share is at least ${MIN_SHARE_GIB} GiB`);
          const existing = (yield* api.shares({ token, region: Option.some(spec.region) })).find(({ name }) => name === shareName(id));
          if (existing !== undefined) return { status: "ready" as const, resource: filesystemOf(existing, id) };
          const vpc = yield* api.defaultVpc({ token, region: spec.region });
          if (Option.isNone(vpc)) return refused(`${spec.region} has no default VPC network yet, so no share can be made there`);
          const share = yield* api.createShare({ token, name: shareName(id), region: spec.region, sizeGib: spec.sizeGib, vpcIds: [vpc.value] });
          return { status: "ready" as const, resource: filesystemOf(share, id) };
        }),
        get: ({ token: credential, id }) => withApi(function* () {
          const share = (yield* (yield* DigitalOceanApi).shares({ token: credential.accessToken, region: Option.none() })).find(({ name }) => name === shareName(id));
          return share === undefined ? { status: "missing" as const } : { status: "found" as const, resource: filesystemOf(share, id) };
        }),
        list: ({ token: credential, parent }) => withApi(function* () {
          const prefix = shareName(`${parent.pool}/`);
          const shares = yield* (yield* DigitalOceanApi).shares({ token: credential.accessToken, region: Option.none() });
          return shares.filter(({ name }) => name.startsWith(prefix)).map((share) => filesystemOf(share, `${parent.pool}/${share.name.slice(prefix.length)}`));
        }),
        update: ({ token: credential, id, changes }) => withApi(function* () {
          const api = yield* DigitalOceanApi;
          const share = (yield* api.shares({ token: credential.accessToken, region: Option.none() })).find(({ name }) => name === shareName(id));
          if (share === undefined) return { status: "missing" as const };
          if (changes.sizeGib === undefined || changes.sizeGib === share.sizeGib) return { status: "ready" as const, resource: filesystemOf(share, id) };
          if (changes.sizeGib < share.sizeGib) return refused("a DigitalOcean share only grows");
          yield* api.resizeShare({ token: credential.accessToken, id: share.id, region: share.region, sizeGib: changes.sizeGib });
          return { status: "inProgress" as const, retryAfterSeconds: 15 };
        }),
        remove: ({ token: credential, id }) => withApi(function* () {
          const api = yield* DigitalOceanApi;
          const share = (yield* api.shares({ token: credential.accessToken, region: Option.none() })).find(({ name }) => name === shareName(id));
          if (share === undefined) return { status: "missing" as const };
          yield* api.deleteShare({ token: credential.accessToken, id: share.id, region: share.region });
          return { status: "removed" as const };
        }),
      },
    },
  };
}
