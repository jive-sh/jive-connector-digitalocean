import { makeFunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import { Effect, Option, Result, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import type { ConnectorSystem, SystemCtx, SystemFailure } from "jive-abstract-connector";
import { compute } from "jive-abstract-resource-provider-compute";
import type { Doc } from "./_generated/dataModel";
import { bootScript, refusalOfContainer, type MountedVolume } from "./bootScript";
import { blobOfCredential, consentOfBlob, credentialFor, credentialOfBlob, OFFERED_TYPES, resourcesCoveredBy, type DigitalOceanCredential, type SealedCredential } from "./credential";
import { DigitalOceanApi, DigitalOceanRequestFailed, type Share } from "./digitalOceanApi/interface";
import { digitalOceanApiLayer } from "./digitalOceanApi/impl";
import { firewallRules, refusalOfPolicy } from "./network";
import { DEADLINE_GRACE_MS, hasEnded } from "./records";
import { DigitalOceanSignIn, SignInFailed } from "./signIn/interface";
import { digitalOceanSignInLayer } from "./signIn/impl";
import { digitalOceanIdentity } from "../identity";
import { digitalOceanOAuth } from "../oauth";
import { sha256Hex } from "./hashing";
import { cheapestSize } from "./sizes";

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
type VolumeResource = Infer<typeof compute.resourceTypes.volume.resource>;
type WorkerSpec = Infer<typeof compute.resourceTypes.worker.spec>;
type Caller = { readonly holder: string; readonly organization: string };

interface Refusal {
  readonly status: "refused";
  readonly reason: string;
}
const refused = (reason: string): Refusal => ({ status: "refused", reason });
const systemFailure = (message: string): SystemFailure => ({ _tag: "SystemFailure", message });

const records = {
  find: makeFunctionReference<"query", { organization: string; worker: string }, Doc<"workers"> | null>("records:find"),
  withMachines: makeFunctionReference<"query", { organization: string }, Array<Doc<"workers">>>("records:withMachines"),
  inPool: makeFunctionReference<"query", { organization: string; pool: string }, Array<Doc<"workers">>>("records:inPool"),
  insert: makeFunctionReference<"mutation", { organization: string; worker: string; tag: string; caller: Caller; account: string; region: string; reportSecretHash: string; deadline: number; now: number }, string | null>("records:insert"),
  attachMachine: makeFunctionReference<"mutation", { tag: string; dropletId?: number; firewallId?: string }, null>("records:attachMachine"),
  end: makeFunctionReference<"mutation", { tag: string; state: WorkerResource["state"]; exitCode: number | null; now: number }, null>("records:end"),
  running: makeFunctionReference<"mutation", { tag: string }, null>("records:running"),
  machineRemoved: makeFunctionReference<"mutation", { tag: string; now: number }, null>("records:machineRemoved"),
  outputText: makeFunctionReference<"action", { output: string }, string | null>("records:outputText"),
};
const connectionsOf = makeFunctionReference<"query", { organization: string }, Array<{ connection: string; account: { id: string } }>>("connection:forOrganization");
const authorized = makeFunctionReference<"query", Record<string, unknown>, { status: string; reason?: string }>("connection:authorized");

/** Convex's own calls as Effects; the component's functions never fail for the system's reasons, so a throw is a defect. */
const run = <A>(call: () => Promise<A>): Effect.Effect<A> => Effect.promise(call);

const hex = (bytes: Uint8Array): string => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const sha256 = (text: string): Effect.Effect<string> => Effect.promise(() => sha256Hex(text));
const randomHex = (bytes: number): string => hex(crypto.getRandomValues(new Uint8Array(bytes)));

/** The tag every droplet one organization's workers run on carries, so a sweep finds them without a record. */
export const organizationTag = (organization: string): Effect.Effect<string> => Effect.map(sha256(organization), (hash) => `jive-org-${hash.slice(0, 16)}`);
const dropletName = (worker: string): string => `jive-${worker.replace("/", "-")}`;
/** A volume's share at DigitalOcean: one per `<pool>/<name>`. */
export const shareName = (volume: string): string => `jive-${volume.replace("/", "-")}`;

const volumeOf = (share: Share, id: string): VolumeResource => {
  const [pool, name] = id.split("/") as [string, string];
  return { id, pool, name, sizeGib: share.sizeGib, region: share.region, state: share.status === "ACTIVE" ? "ready" : "creating" };
};

/**
 * Removes a worker's droplets and firewall, whatever is recorded of them: its recorded ids, and anything carrying its
 * own tag (a droplet created just before its id could be recorded). Done once DigitalOcean answers that they are gone.
 */
function* removeMachine(input: { readonly ctx: SystemCtx; readonly token: string; readonly record: Doc<"workers">; readonly failure?: string }) {
  const { ctx, token, record, failure } = input;
  const api = yield* DigitalOceanApi;
  const tagged = yield* api.dropletsTagged({ token, tag: record.tag });
  const droplets = new Set([...(record.dropletId === null ? [] : [record.dropletId]), ...tagged.map(({ id }) => id)]);
  for (const id of droplets) yield* api.deleteDroplet({ token, id });
  const firewalls = (yield* api.firewalls(token)).filter(({ id, name }) => id === record.firewallId || name === record.tag);
  for (const { id } of firewalls) yield* api.deleteFirewall({ token, id });
  // The worker's own tag, made for its firewall, goes once nothing carries it.
  yield* api.deleteTag({ token, name: record.tag });
  const now = Date.now();
  if (!hasEnded(record.state)) {
    yield* run(() => ctx.runMutation(records.end, { tag: record.tag, state: now >= record.deadline ? "timedOut" : "failed", exitCode: null, now, ...(failure === undefined ? {} : { failure }) }));
  }
  yield* run(() => ctx.runMutation(records.machineRemoved, { tag: record.tag, now }));
}

/**
 * THE SWEEP, run by every call on workers: removes the machine of each of the organization's workers that has ended
 * or is past its deadline, and every droplet with the organization's tag that no live worker owns. So a machine whose
 * report and scheduled removal both failed still goes with the next call.
 */
function* sweep(input: { readonly ctx: SystemCtx; readonly credential: DigitalOceanCredential; readonly organization: string }) {
  const { ctx, credential, organization } = input;
  const token = credential.accessToken;
  const api = yield* DigitalOceanApi;
  const now = Date.now();
  const open = (yield* run(() => ctx.runQuery(records.withMachines, { organization }))).filter(({ account }) => account === credential.account);
  for (const record of open) {
    if (hasEnded(record.state) || now > record.deadline + DEADLINE_GRACE_MS) yield* removeMachine({ ctx, token, record });
  }
  const live = new Set(open.filter((record) => !hasEnded(record.state) && now <= record.deadline + DEADLINE_GRACE_MS).map(({ tag }) => tag));
  const tag = yield* organizationTag(organization);
  for (const droplet of yield* api.dropletsTagged({ token, tag })) {
    if (!droplet.tags.some((one) => live.has(one))) yield* api.deleteDroplet({ token, id: droplet.id });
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

/** Each volume a worker mounts, if the caller may mount it and its share is ready; else why not. */
function* mountedVolumes(input: { readonly ctx: SystemCtx; readonly credential: DigitalOceanCredential; readonly caller: Caller; readonly spec: WorkerSpec }) {
  const { ctx, credential, caller, spec } = input;
  const token = credential.accessToken;
  const api = yield* DigitalOceanApi;
  if (spec.volumes.length === 0) return { volumes: [] as Array<MountedVolume & { readonly share: Share }> };
  // The grant is checked on the connection whose token this is: the one connected as this team.
  const found = (yield* run(() => ctx.runQuery(connectionsOf, { organization: caller.organization }))).find(({ account }) => account.id === credential.account);
  if (found === undefined) return refused("the organization has no compute connection for this DigitalOcean team");
  const authorizedMounts: Array<{ readonly id: string; readonly volume: string; readonly path: string }> = [];
  for (const { volume, path } of spec.volumes) {
    const parsed = compute.resourceTypes.volume.id.parse(volume);
    if (parsed === null) return refused(`"${volume}" is no volume id`);
    const allowed = yield* run(() => ctx.runQuery(authorized, {
      connection: found.connection, caller, grant: { resourceType: "volume", instance: parsed.id, permission: "mount" }, names: "resource", reach: parsed.reach,
    }));
    if (allowed.status !== "allowed") return refused(`${caller.holder} may not mount ${volume}${allowed.reason === undefined ? "" : `: ${allowed.reason}`}`);
    authorizedMounts.push({ id: parsed.id, volume, path });
  }
  const shares = yield* api.shares({ token, region: Option.none() });
  const volumes: Array<MountedVolume & { readonly share: Share }> = [];
  for (const { id, volume, path } of authorizedMounts) {
    const share = shares.find(({ name }) => name === shareName(id));
    if (share === undefined || share.status !== "ACTIVE" || share.host === null || share.mountPath === null) return refused(`the volume ${volume} isn't ready`);
    volumes.push({ host: share.host, exportPath: share.mountPath, containerPath: path, share });
  }
  if (new Set(volumes.map(({ share }) => share.region)).size > 1) return refused("a worker's volumes must all be in one region");
  return { volumes };
}

/** Starts a worker: its record first, then its firewall, then its droplet. Anything made before a failure is removed. */
function* createWorker(input: { readonly ctx: SystemCtx; readonly credential: DigitalOceanCredential; readonly caller: Caller; readonly spec: WorkerSpec; readonly reportUrl: Option.Option<string> }) {
  const { ctx, credential, caller, spec, reportUrl } = input;
  const token = credential.accessToken;
  const api = yield* DigitalOceanApi;
  const organization = caller.organization;
  const worker = `${spec.pool}/${spec.name}`;
  yield* sweep({ ctx, credential, organization });
  const existing = yield* run(() => ctx.runQuery(records.find, { organization, worker }));
  if (existing !== null && existing.account !== credential.account) return refused(`a worker ${worker} was started through another DigitalOcean connection`);
  if (existing !== null) return { status: "ready" as const, resource: yield* workerOf({ ctx, token, record: existing }) };

  if (Option.isNone(reportUrl)) return refused("the component's WORKER_REPORT_URL isn't set, so no worker could report its result");
  if (!(spec.timeoutSeconds > 0 && spec.timeoutSeconds <= MAX_TIMEOUT_SECONDS)) return refused(`a worker's timeout must be from 1 to ${MAX_TIMEOUT_SECONDS} seconds`);
  if (!(spec.cpus > 0 && spec.memoryGib > 0)) return refused("a worker needs some CPUs and memory");
  const policyRefusal = refusalOfPolicy(spec.network);
  if (policyRefusal !== null) return refused(policyRefusal);
  const containerRefusal = refusalOfContainer({ image: spec.image, environment: spec.environment, volumes: spec.volumes.map(({ path }) => ({ host: "", exportPath: "", containerPath: path })) });
  if (containerRefusal !== null) return refused(containerRefusal);

  const mounted = yield* mountedVolumes({ ctx, credential, caller, spec });
  if ("status" in mounted) return mounted;
  const region = mounted.volumes[0]?.share.region ?? credential.region;
  const size = cheapestSize({ sizes: yield* api.sizes(token), region, cpus: spec.cpus, memoryGib: spec.memoryGib });
  if (Option.isNone(size)) return refused(`DigitalOcean has no size with ${spec.cpus} CPUs and ${spec.memoryGib} GiB in ${region}`);
  const vpcId = mounted.volumes[0] === undefined ? Option.none<string>() : Option.fromNullishOr(mounted.volumes[0].share.vpcIds[0]);

  const tag = `jive-worker-${randomHex(12)}`;
  const secret = randomHex(32);
  const now = Date.now();
  const deadline = now + spec.timeoutSeconds * 1000;
  // Only the secret's hash is kept: the secret itself goes to the droplet alone.
  const reportSecretHash = yield* sha256(secret);
  const inserted = yield* run(() => ctx.runMutation(records.insert, { organization, worker, tag, caller, account: credential.account, region, reportSecretHash, deadline, now }));
  if (inserted === null) return refused(`a worker ${worker} was started at the same time`);

  const started = yield* pipe(Effect.gen(function* () {
    const userData = bootScript({
      workerId: tag, image: spec.image, command: spec.command, environment: spec.environment,
      volumes: mounted.volumes.map(({ host, exportPath, containerPath }) => ({ host, exportPath, containerPath })),
      network: spec.network, deadline, reportUrl: reportUrl.value, reportSecret: secret,
    });
    const rules = firewallRules({ policy: spec.network, volumeHosts: mounted.volumes.map(({ host }) => host) });
    yield* api.createTag({ token, name: tag });
    const firewall = yield* api.createFirewall({ token, name: tag, tags: [tag], inbound: rules.inbound, outbound: rules.outbound });
    yield* run(() => ctx.runMutation(records.attachMachine, { tag, firewallId: firewall.id }));
    const droplet = yield* api.createDroplet({
      token, name: dropletName(worker), region, size: size.value.slug, image: DROPLET_IMAGE,
      tags: [WORKER_TAG, yield* organizationTag(organization), tag], userData, vpcId,
    });
    yield* run(() => ctx.runMutation(records.attachMachine, { tag, dropletId: droplet.id }));
  }), Effect.result);
  const record = yield* run(() => ctx.runQuery(records.find, { organization, worker }));
  if (Result.isFailure(started)) {
    if (record !== null) yield* removeMachine({ ctx, token, record, failure: started.failure.message });
    return refused(`the worker couldn't be started: ${started.failure.message}`);
  }
  return { status: "ready" as const, resource: yield* workerOf({ ctx, token, record: record! }) };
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
}): ConnectorSystem<readonly [typeof compute], SealedCredential> {
  const withApi = <A>(body: () => Effect.fn.Return<A, DigitalOceanRequestFailed | SignInFailed, DigitalOceanApi | DigitalOceanSignIn>): Effect.Effect<A, SystemFailure> => Effect.suspend(() => pipe(
    Effect.gen(body),
    Effect.mapError((failure) => failure._tag === "SignInFailed" ? { _tag: "SystemFailure" as const, message: "signing in to DigitalOcean failed", code: failure.code } : systemFailure(failure.message)),
    Effect.provide(digitalOceanApiLayer(input.apiUrl())),
    Effect.provide(digitalOceanSignInLayer(input.oauthUrl())),
    Effect.provide(FetchHttpClient.layer),
  ));
  const credentialOf = (credential: SealedCredential) => ({
    blob: blobOfCredential(credential), expiresAt: credential.expiresAt, refreshable: true,
  });
  return {
    system: digitalOceanIdentity.system,
    // The previous fixed sign-in asked for all API permissions the two resource types exercise.
    legacyResources: OFFERED_TYPES,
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
    exchange: ({ blob, requested }) => withApi(function* () {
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
    end: ({ token }) => withApi(function* () {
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
        create: ({ token: sealed, ctx, caller, spec }) => withApi(function* () {
          return yield* createWorker({ ctx, credential: yield* teamOf(sealed), caller, spec, reportUrl: input.reportUrl() });
        }),
        get: ({ token: sealed, ctx, caller, id }) => withApi(function* () {
          const credential = yield* teamOf(sealed);
          yield* sweep({ ctx, credential, organization: caller.organization });
          const record = yield* run(() => ctx.runQuery(records.find, { organization: caller.organization, worker: id }));
          if (record === null || record.account !== credential.account) return { status: "missing" as const };
          return { status: "found" as const, resource: yield* workerOf({ ctx, token: credential.accessToken, record }) };
        }),
        list: ({ token: sealed, ctx, caller, parent }) => withApi(function* () {
          const credential = yield* teamOf(sealed);
          yield* sweep({ ctx, credential, organization: caller.organization });
          const inPool = yield* run(() => ctx.runQuery(records.inPool, { organization: caller.organization, pool: parent.pool }));
          const workers: Array<WorkerResource> = [];
          for (const record of inPool.filter(({ account }) => account === credential.account)) workers.push(yield* workerOf({ ctx, token: credential.accessToken, record }));
          return workers;
        }),
        update: () => Effect.succeed(refused("a worker's machine is never changed while it runs; start another worker")),
        remove: ({ token: sealed, ctx, caller, id }) => withApi(function* () {
          const credential = yield* teamOf(sealed);
          const record = yield* run(() => ctx.runQuery(records.find, { organization: caller.organization, worker: id }));
          if (record === null || record.account !== credential.account) return { status: "missing" as const };
          if (record.machineRemovedAt === null) yield* removeMachine({ ctx, token: credential.accessToken, record });
          return { status: "removed" as const };
        }),
      },
      volume: {
        create: ({ token: credential, spec }) => withApi(function* () {
          const api = yield* DigitalOceanApi;
          const token = credential.accessToken;
          const id = `${spec.pool}/${spec.name}`;
          if (!(Number.isInteger(spec.sizeGib) && spec.sizeGib >= MIN_SHARE_GIB)) return refused(`a DigitalOcean share is at least ${MIN_SHARE_GIB} GiB`);
          const existing = (yield* api.shares({ token, region: Option.some(spec.region) })).find(({ name }) => name === shareName(id));
          if (existing !== undefined) return { status: "ready" as const, resource: volumeOf(existing, id) };
          const vpc = yield* api.defaultVpc({ token, region: spec.region });
          if (Option.isNone(vpc)) return refused(`${spec.region} has no default VPC network yet, so no share can be made there`);
          const share = yield* api.createShare({ token, name: shareName(id), region: spec.region, sizeGib: spec.sizeGib, vpcIds: [vpc.value] });
          return { status: "ready" as const, resource: volumeOf(share, id) };
        }),
        get: ({ token: credential, id }) => withApi(function* () {
          const share = (yield* (yield* DigitalOceanApi).shares({ token: credential.accessToken, region: Option.none() })).find(({ name }) => name === shareName(id));
          return share === undefined ? { status: "missing" as const } : { status: "found" as const, resource: volumeOf(share, id) };
        }),
        list: ({ token: credential, parent }) => withApi(function* () {
          const prefix = shareName(`${parent.pool}/`);
          const shares = yield* (yield* DigitalOceanApi).shares({ token: credential.accessToken, region: Option.none() });
          return shares.filter(({ name }) => name.startsWith(prefix)).map((share) => volumeOf(share, `${parent.pool}/${share.name.slice(prefix.length)}`));
        }),
        update: ({ token: credential, id, changes }) => withApi(function* () {
          const api = yield* DigitalOceanApi;
          const share = (yield* api.shares({ token: credential.accessToken, region: Option.none() })).find(({ name }) => name === shareName(id));
          if (share === undefined) return { status: "missing" as const };
          if (changes.sizeGib === undefined || changes.sizeGib === share.sizeGib) return { status: "ready" as const, resource: volumeOf(share, id) };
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
