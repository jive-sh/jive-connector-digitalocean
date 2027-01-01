import { Array as Arr, Option, Schema, Struct } from "effect";
import { HttpServerResponse } from "effect/http";
import { $ } from "bun";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { openCredential, sealCredential } from "jive-abstract-connector";
import { digitalOceanOAuth } from "../src/oauth";
import { NFS_REGIONS } from "../src/regions";
import { OUTPUT_LIMIT } from "../src/component/bootScript";
import { credentialFor, EVERY_RESOURCE_TYPE } from "../src/component/credential";
import schema from "../src/component/schema";
import { workerRecordOf, type WorkerRecord } from "../src/component/workerRecord";
import type { Doc } from "../src/component/_generated/dataModel";
import type { DatabaseReader } from "../src/component/_generated/server";
import {
  ACCESS_TOKEN,
  CODE,
  LEAK,
  NO_PAUSE,
  OTHER_ACCESS_TOKEN,
  OTHER_CODE,
  REDIRECT_URI,
  REFRESH_TOKEN,
  SHARED_CODE,
  VERIFIER,
  cloud,
  resetCloud,
  serveDigitalOcean,
} from "./fakeDigitalOcean";

/** The component's own functions on an in-memory Convex: the gate in front of DigitalOcean's API, and that API's fake behind it. */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/workers.ts": () => import("../src/component/workers"),
  "/convex/filesystems.ts": () => import("../src/component/filesystems"),
  "/convex/records.ts": () => import("../src/component/records"),
  "/convex/reports.ts": () => import("../src/component/reports"),
};
const ENVIRONMENT = ["CONNECTION_KEY", "WORKER_REPORT_URL", "WORKER_SCOPED_POOL", "DIGITALOCEAN_API_URL", "DIGITALOCEAN_OAUTH_URL"] as const;
const before = ENVIRONMENT.map((name) => ({ name, maybeValue: Option.fromUndefinedOr(process.env[name]) }));

const ORGANIZATION = "org-acme";
const WORKER = { provider: "compute", resourceType: "worker" };
const FILESYSTEM = { provider: "compute", resourceType: "filesystem" };
const OWNER = "workflow:decomp-compile";
const MOUNT_ID = "decomp/compiler-cache";
const SPEC = {
  pool: "decomp",
  name: "run-1",
  image: "ghcr.io/open-empires/gate-compile:1.0.0",
  command: ["compile", "--batch", "20"],
  environment: { JIVE_STEP: "compile" },
  cpus: 4,
  memoryGib: 8,
  filesystems: [],
  network: { kind: "none" },
  timeoutSeconds: 600,
};
type Args = Record<string, unknown>;

/** An object as it crosses to the component or back, where a field can be null, from its JSON. */
const wire = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
const NO_MACHINE = Schema.encodeSync(Schema.Struct({ dropletId: Schema.OptionFromNullOr(Schema.Number), firewallId: Schema.OptionFromNullOr(Schema.String) }))({
  dropletId: Option.none(),
  firewallId: Option.none(),
});

/** The item there, or a failure that says there is none. */
const at = <A>(list: ReadonlyArray<A>, index: number): A => Option.getOrThrow(Arr.get(list, index));
const first = <A>(list: ReadonlyArray<A>): A => at(list, 0);
const last = <A>(list: ReadonlyArray<A>): A => at(list, list.length - 1);
const firstTwo = <A>(list: ReadonlyArray<A>) => [at(list, 0), at(list, 1)] as const;
const the = <A>(list: ReadonlyArray<A>, wanted: (one: A) => boolean): A => Option.getOrThrow(Arr.findFirst(list, wanted));
const known = Option.getOrThrow;
const isRemoved = ({ maybeMachineRemovedAt }: WorkerRecord): boolean => Option.isSome(maybeMachineRemovedAt);

let server: ReturnType<typeof serveDigitalOcean>;
let t: TestConvex<typeof schema>;
let connection: string;

const action = (name: string, args: Args) => t.action(makeFunctionReference<"action", Args, unknown>(name), args);
const query = (name: string, args: Args) => t.query(makeFunctionReference<"query", Args, unknown>(name), args);
const mutation = (name: string, args: Args) => t.mutation(makeFunctionReference<"mutation", Args, unknown>(name), args);
/** The id of the connection a sign-in answered with; throws for a refusal, naming it. */
const connectedAs = (answer: unknown): string =>
  Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(answer).connection;
const accounts = async () =>
  Schema.decodeUnknownSync(
    Schema.Array(
      Schema.Struct({
        connection: Schema.String,
        account: Schema.Struct({ id: Schema.String }),
        status: Schema.Unknown,
      }),
    ),
  )(await query("connection:forOrganization", { organization: ORGANIZATION }));
const createdShare = (answer: unknown): string =>
  Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("created"), shareId: Schema.String }))(answer).shareId;
const connectionIn = (ctx: { readonly db: Pick<DatabaseReader, "normalizeId"> }, id: string) => known(Option.fromNullOr(ctx.db.normalizeId("connections", id)));
const create = (spec: Args = {}, organization = ORGANIZATION) => action("workers:create", { connection, organization, spec: { ...SPEC, ...spec } });
const get = (id = "decomp/run-1", organization = ORGANIZATION) => action("workers:get", { connection, organization, id });
/** Every worker's row as the component reads it, by the order it was made in. */
const workers = async () =>
  (await t.run((ctx) => ctx.db.query("workers").withIndex("by_creation_time").take(256))).map((row) => ({ _id: row._id, ...workerRecordOf(row) }));
/** What a worker's droplet would post, read off the user data the fake was given. */
const reportOf = (droplet: { userData: string }) => ({
  worker: at(known(Option.fromNullOr(/^WORKER='([^']+)'$/m.exec(droplet.userData))), 1),
  secret: at(known(Option.fromNullOr(/^echo '([0-9a-f]{64})' > \/run\/jive\/secret$/m.exec(droplet.userData))), 1),
});
const DONE = { exitCode: 0, timedOut: false, output: "compiled 20 units\n" };
const report = (body: { worker: string; secret: string }, { output, ...outcome }: { readonly output: string } & Args = DONE) =>
  action("reports:report", { ...body, ...outcome, outputBase64: btoa(output) });

beforeAll(() => {
  server = serveDigitalOcean();
});
afterAll(async () => {
  await server.stop(true);
  for (const { name, maybeValue } of before)
    if (Option.isNone(maybeValue)) delete process.env[name];
    else process.env[name] = maybeValue.value;
});
beforeEach(async () => {
  resetCloud();
  delete process.env["WORKER_SCOPED_POOL"];
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
  process.env["WORKER_REPORT_URL"] = "https://acme.convex.site/jive/worker-report";
  process.env["DIGITALOCEAN_API_URL"] = `${server.url.origin}/v2`;
  process.env["DIGITALOCEAN_OAUTH_URL"] = `${server.url.origin}/oauth`;
  t = convexTest(schema, modules);
  const blob = consent({});
  connection = connectedAs(await action("connection:connect", { organization: ORGANIZATION, reach: ["decomp"], blob, requested: EVERY_RESOURCE_TYPE }));
  cloud.writes = [];
});

/** What the Jive server hands `connection:connect` once the code reaches its callback, with `changes` applied. */
const CONSENT = { code: CODE, verifier: VERIFIER, redirectUri: REDIRECT_URI, inputs: { region: "atl1" } };
const consent = (changes: Args) => JSON.stringify({ ...CONSENT, ...changes });

describe("connecting", () => {
  test("exchanges the consent code inside the component, seals the tokens, and names the team", async () => {
    expect(await query("connection:status", { connection, organization: ORGANIZATION })).toMatchObject({
      status: "connected",
      account: { id: "team-uuid", name: "DigitalOcean team Acme" },
    });
    const stored = JSON.stringify(await t.run((ctx) => ctx.db.query("connections").withIndex("by_creation_time").take(256)));
    expect(stored).not.toContain(ACCESS_TOKEN);
    expect(stored).not.toContain(REFRESH_TOKEN);
  });

  test("refuses a scope mismatch, revokes the new token and leaves the saved connection alone", async () => {
    const before = await query("connection:status", { connection, organization: ORGANIZATION });
    const workerScopes = credentialFor({ requested: [WORKER] }).request.scopes.join(" ");
    for (const { maybeScopes, requested } of [
      { maybeScopes: Option.some(workerScopes), requested: EVERY_RESOURCE_TYPE },
      { maybeScopes: Option.some(`${workerScopes} billing:read`), requested: [WORKER] },
      { maybeScopes: Option.none(), requested: [WORKER] },
    ]) {
      cloud.maybeConsentScopes = maybeScopes;
      const answer = await action("connection:connect", {
        organization: ORGANIZATION,
        reach: ["decomp"],
        blob: consent({ code: OTHER_CODE }),
        requested,
      });
      expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining("granted different permissions") });
    }
    expect(cloud.revoked).toEqual(Array(3).fill(OTHER_ACCESS_TOKEN));
    expect(await query("connection:status", { connection, organization: ORGANIZATION })).toEqual(before);
  });

  test("refuses a sign-in that got another permission in place of one asked for", async () => {
    const [, ...rest] = digitalOceanOAuth.scopes;
    cloud.maybeConsentScopes = Option.some([...rest, "billing:read"].join(" "));
    expect(
      await action("connection:connect", { organization: "org-other", reach: ["x"], blob: consent({ code: OTHER_CODE }), requested: EVERY_RESOURCE_TYPE }),
    ).toMatchObject({ status: "refused", reason: expect.stringContaining("granted different permissions") });
    expect(cloud.revoked).toEqual([OTHER_ACCESS_TOKEN]);
  });

  test.each([
    { name: "a call", variable: "DIGITALOCEAN_API_URL", path: "/v2" },
    { name: "a sign-in", variable: "DIGITALOCEAN_OAUTH_URL", path: "/oauth" },
  ])("sends $name only over HTTPS or to 127.0.0.1", async ({ variable, path }) => {
    // The fake answers at this address too, so only the check on the address can refuse it.
    process.env[variable] = `${server.url.origin.replace("127.0.0.1", "localhost")}${path}`;
    cloud.requests = 0;
    const run = () =>
      variable === "DIGITALOCEAN_API_URL"
        ? create()
        : action("connection:connect", { organization: "org-other", reach: ["x"], blob: consent({}), requested: EVERY_RESOURCE_TYPE });
    expect(await run()).toMatchObject({ status: "refused" });
    expect(cloud.requests).toBe(0);
  });

  test("reports a failed revocation without saving the mismatched credential", async () => {
    const before = await query("connection:status", { connection, organization: ORGANIZATION });
    cloud.maybeConsentScopes = Option.some("");
    cloud.maybeFailing = Option.some("POST /oauth/revoke");
    const answer = await action("connection:connect", {
      organization: ORGANIZATION,
      reach: ["decomp"],
      blob: consent({ code: OTHER_CODE }),
      requested: [WORKER],
    });
    expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining("could not end the sign-in") });
    expect(await query("connection:status", { connection, organization: ORGANIZATION })).toEqual(before);
  });

  test("revokes the new token if team verification fails and preserves the saved connection", async () => {
    const before = await query("connection:status", { connection, organization: ORGANIZATION });
    cloud.maybeFailing = Option.some("GET /v2/account");
    const answer = await action("connection:connect", {
      organization: ORGANIZATION,
      reach: ["decomp"],
      blob: consent({ code: OTHER_CODE }),
      requested: EVERY_RESOURCE_TYPE,
    });
    expect(answer).toMatchObject({ status: "refused" });
    expect(cloud.revoked).toEqual([OTHER_ACCESS_TOKEN]);
    expect(await query("connection:status", { connection, organization: ORGANIZATION })).toEqual(before);
  });

  test("the shared request names the filesystem being dropped, then the replacement stores only worker access", async () => {
    const requested = [WORKER];
    const replacing = { connection, organization: ORGANIZATION };
    const providers = Schema.decodeUnknownSync(
      Schema.Array(Schema.Struct({ resourceTypes: Schema.Array(Schema.Struct({ name: Schema.String, label: Schema.NonEmptyString })) })),
    )(await query("connection:schema", {}));
    const filesystem = the(
      providers.flatMap((provider) => provider.resourceTypes),
      ({ name }) => name === FILESYSTEM.resourceType,
    );
    const { request, warning } = credentialFor({ requested });
    expect(await query("connection:request", { requested, replacing })).toEqual({
      status: "ready",
      request: { scopes: request.scopes, parameters: {} },
      warning: `${warning} If you replace this sign-in, you’ll lose access to ${filesystem.label}.`,
    });
    expect(await query("connection:request", { requested: [], replacing })).toMatchObject({ status: "refused" });
    cloud.maybeConsentScopes = Option.some(request.scopes.join(" "));
    expect(await action("connection:connect", { organization: ORGANIZATION, reach: ["decomp"], blob: consent({}), requested })).toMatchObject({
      status: "connected",
      connection,
    });
    expect(await query("connection:forOrganization", { organization: ORGANIZATION })).toMatchObject([{ connection, resources: requested }]);
    cloud.maybeFailing = Option.some("GET /v2/nfs");
    expect(await create({ filesystems: [{ filesystem: MOUNT_ID, path: "/cache" }] })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("isn't enabled on this connection"),
    });
    expect(cloud.droplets).toEqual([]);
  });

  test("a code DigitalOcean refuses connects nothing, and its words don't come back", async () => {
    const blob = consent({ code: "stolen" });
    const answer = await action("connection:connect", { organization: "org-other", reach: ["x"], blob, requested: EVERY_RESOURCE_TYPE });
    expect(answer).toMatchObject({ status: "refused" });
    expect(JSON.stringify(answer)).not.toContain(LEAK);
  });

  test.each([
    { name: "a verifier other than the one the sign-in started with", brought: { ...CONSENT, verifier: "guessed-verifier" } },
    { name: "a redirect other than the server's callback", brought: { ...CONSENT, redirectUri: "https://attacker.example/callback" } },
    { name: "a region outside the declared choices", brought: { ...CONSENT, inputs: { region: "sfo2" } } },
    { name: "no inputs", brought: Struct.omit(CONSENT, ["inputs"]) },
  ])("$name connects nothing", async ({ brought }) => {
    const answer = await action("connection:connect", {
      organization: "org-other",
      reach: ["x"],
      blob: JSON.stringify(brought),
      requested: EVERY_RESOURCE_TYPE,
    });
    expect(answer).toMatchObject({ status: "refused" });
  });

  test("disconnecting revokes the access token at DigitalOcean", async () => {
    expect(await action("connection:disconnect", { connection, organization: ORGANIZATION })).toMatchObject({ status: "disconnected" });
    expect(cloud.revoked).toEqual([ACCESS_TOKEN]);
  });

  test("makes no credential for a job", async () => {
    const job = wire('{"repository":{"id":"r1","owner":"acme","name":"site"},"environment":null,"step":"deploy","idToken":null}');
    const answer = await action("connection:issue", {
      connection,
      organization: ORGANIZATION,
      grant: { resourceType: "worker", permission: "run", instance: "decomp/run-1" },
      job,
    });
    expect(answer).toMatchObject({ status: "unavailable" });
    expect(JSON.stringify(answer)).not.toContain(ACCESS_TOKEN);
  });
});

describe("a connection 0.2.0 sealed, whose credential has no team id", () => {
  const LEGACY_ORGANIZATION = "org-legacy";
  const binding = JSON.stringify([LEGACY_ORGANIZATION, "digitalocean"]);
  /** Stores the credential exactly as 0.2.0 sealed it: no `account`. */
  const storeLegacy = async (expiresAt: number, accessToken = ACCESS_TOKEN): Promise<string> => {
    const blob = JSON.stringify({ accessToken, refreshToken: REFRESH_TOKEN, expiresAt, clientId: digitalOceanOAuth.clientId, region: "atl1" });
    const sealed = await sealCredential(Option.fromUndefinedOr(process.env["CONNECTION_KEY"]), blob, binding);
    if (typeof sealed === "string") throw new Error(sealed);
    return await t.run((ctx) =>
      ctx.db.insert("connections", {
        organization: LEGACY_ORGANIZATION,
        system: "digitalocean",
        account: { id: "team-uuid", name: "DigitalOcean team Acme" },
        reach: ["decomp"],
        sealed: sealed.sealed,
        keyVersion: sealed.keyVersion,
        expiresAt,
        refreshable: true,
        connectedAt: Date.now(),
        refreshLockedUntil: 0,
      }),
    );
  };
  const sealedBlob = async (id: string) => {
    const row = the(await t.run((ctx) => ctx.db.query("connections").withIndex("by_creation_time").take(256)), ({ _id }) => _id === id);
    const opened = await openCredential(Option.fromUndefinedOr(process.env["CONNECTION_KEY"]), row, binding);
    if (typeof opened === "string") throw new Error(opened);
    return { row, credential: wire(opened.plaintext) };
  };

  test("still starts, reads and removes workers, keeping them to the team DigitalOcean names for its token", async () => {
    const legacy = await storeLegacy(Date.now() + 3_600_000);
    expect(await action("workers:create", { connection: legacy, organization: LEGACY_ORGANIZATION, spec: SPEC })).toMatchObject({ status: "ready" });
    expect(first(await workers())).toMatchObject({ organization: LEGACY_ORGANIZATION, account: "team-uuid" });
    expect(await action("workers:get", { connection: legacy, organization: LEGACY_ORGANIZATION, id: "decomp/run-1" })).toMatchObject({ status: "found" });
    expect(await action("workers:remove", { connection: legacy, organization: LEGACY_ORGANIZATION, id: "decomp/run-1" })).toMatchObject({ status: "removed" });
    expect(cloud.droplets).toEqual([]);
  });

  test("is refused when what it sealed holds no token", async () => {
    const legacy = await storeLegacy(Date.now() + 3_600_000, "");
    cloud.requests = 0;
    expect(await action("workers:create", { connection: legacy, organization: LEGACY_ORGANIZATION, spec: SPEC })).toMatchObject({
      status: "refused",
      reason: "the credential can't be read",
    });
    expect(cloud.requests).toBe(0);
  });

  test("keeps the rotated refresh token sealed when the team lookup after the refresh fails, and learns the team later", async () => {
    const legacy = await storeLegacy(Date.now() - 1);
    cloud.maybeFailing = Option.some("GET /v2/account");
    expect(await action("workers:create", { connection: legacy, organization: LEGACY_ORGANIZATION, spec: SPEC })).toMatchObject({ status: "refused" });
    const { credential: afterFailure } = await sealedBlob(legacy);
    expect(afterFailure["refreshToken"]).toBe(cloud.refreshToken);
    expect(afterFailure["refreshToken"]).not.toBe(REFRESH_TOKEN);
    expect(afterFailure).not.toHaveProperty("account");
    cloud.maybeFailing = Option.none();
    expect(await action("workers:create", { connection: legacy, organization: LEGACY_ORGANIZATION, spec: SPEC })).toMatchObject({ status: "ready" });
    expect(the(await workers(), ({ organization }) => organization === LEGACY_ORGANIZATION)).toMatchObject({ account: "team-uuid" });
  });

  test("seals the team id in on its next refresh, and its tokens stay sealed", async () => {
    const legacy = await storeLegacy(Date.now() - 1);
    expect(await action("workers:create", { connection: legacy, organization: LEGACY_ORGANIZATION, spec: SPEC })).toMatchObject({ status: "ready" });
    const { row, credential } = await sealedBlob(legacy);
    expect(credential).toMatchObject({ account: "team-uuid", accessToken: ACCESS_TOKEN });
    expect(JSON.stringify(row)).not.toContain(ACCESS_TOKEN);
    expect(JSON.stringify(row)).not.toContain(REFRESH_TOKEN);
  });
});

describe("several DigitalOcean teams in one organization", () => {
  /** Connects the organization's second team. */
  const connectOtherTeam = async (): Promise<string> =>
    connectedAs(
      await action("connection:connect", {
        organization: ORGANIZATION,
        reach: ["decomp"],
        blob: consent({ code: OTHER_CODE }),
        requested: EVERY_RESOURCE_TYPE,
      }),
    );

  test("forOrganization lists every connected team", async () => {
    const other = await connectOtherTeam();
    expect((await accounts()).map(({ connection: id, account }) => ({ id, account: account.id })).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      [
        { id: connection, account: "team-uuid" },
        { id: other, account: "team-other-uuid" },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
  });

  test("another team's connection neither sees, lists nor removes a worker, and calls DigitalOcean for none of it", async () => {
    expect(await create()).toMatchObject({ status: "ready" });
    const other = await connectOtherTeam();
    cloud.writes = [];
    expect(await action("workers:get", { connection: other, organization: ORGANIZATION, id: "decomp/run-1" })).toMatchObject({ status: "missing" });
    expect(await action("workers:list", { connection: other, organization: ORGANIZATION, parent: { pool: "decomp" } })).toMatchObject({
      status: "listed",
      resources: [],
    });
    expect(await action("workers:remove", { connection: other, organization: ORGANIZATION, id: "decomp/run-1" })).toMatchObject({ status: "missing" });
    expect(cloud.writes).toEqual([]);
    expect(first(await workers())).toMatchObject({ account: "team-uuid", maybeMachineRemovedAt: Option.none() });
    expect(await action("workers:create", { connection: other, organization: ORGANIZATION, spec: SPEC })).toMatchObject({ status: "refused" });
  });

  test("another team's sweep leaves a worker past its deadline to its own team, which removes it", async () => {
    expect(await create()).toMatchObject({ status: "ready" });
    const record = first(await workers());
    await t.run((ctx) => ctx.db.patch(record._id, { deadline: Date.now() - 120_000 }));
    const other = await connectOtherTeam();
    expect(await action("workers:list", { connection: other, organization: ORGANIZATION, parent: { pool: "decomp" } })).toMatchObject({ status: "listed" });
    expect(first(await workers())).toMatchObject({ maybeMachineRemovedAt: Option.none() });
    expect(cloud.droplets).toHaveLength(1);
    await get();
    expect(isRemoved(first(await workers()))).toBe(true);
    expect(cloud.droplets).toEqual([]);
  });

  test("the scheduled removal goes through the worker's own team's connection when the organization has two", async () => {
    expect(await create()).toMatchObject({ status: "ready" });
    await connectOtherTeam();
    const record = first(await workers());
    await t.run((ctx) => ctx.db.patch(record._id, { deadline: Date.now() - 1 }));
    await action("records:removeMachine", { tag: record.tag });
    expect(first(await workers())).toMatchObject({ state: "timedOut" });
    expect(isRemoved(first(await workers()))).toBe(true);
    expect(cloud.droplets).toEqual([]);
  });
});

describe("starting a worker", () => {
  test("makes its record, then a firewall bound to its own tag, then its droplet, in the cheapest size that fits", async () => {
    const answer = await create();
    expect(answer).toMatchObject({
      status: "ready",
      resource: { id: "decomp/run-1", state: "starting", machines: 1, ...wire('{"exitCode":null,"output":null}') },
    });
    const droplet = first(cloud.droplets);
    const firewall = first(cloud.firewalls);
    const record = first(await workers());
    expect(droplet).toMatchObject({ name: "jive-decomp-run-1", region: "atl1", size: "s-4vcpu-8gb", image: "docker-20-04" });
    expect(droplet.tags).toContain("jive-worker");
    expect(droplet.tags).toContain(record.tag);
    expect(firewall).toMatchObject({ name: record.tag, tags: [record.tag], inbound: [] });
    expect(cloud.writes.indexOf("POST /v2/firewalls")).toBeLessThan(cloud.writes.indexOf("POST /v2/droplets"));
    expect(record).toMatchObject({ maybeDropletId: Option.some(droplet.id), maybeFirewallId: Option.some(firewall.id), state: "starting" });
  });

  test("keeps only the report secret's hash; the secret is in the droplet's user data alone", async () => {
    await create();
    const { secret } = reportOf(first(cloud.droplets));
    const records = JSON.stringify(await workers());
    expect(records).not.toContain(secret);
    expect(records).toContain(new Bun.CryptoHasher("sha256").update(secret).digest("hex"));
  });

  test("runs a kind of none with no network for the container, and a firewall that lets the host only pull and report", async () => {
    await create();
    expect(first(cloud.droplets).userData).toContain("'--network' 'none'");
    expect(first(cloud.firewalls).outbound).toMatchObject([
      { protocol: "tcp", ports: "443" },
      { protocol: "udp", ports: "53" },
      { protocol: "tcp", ports: "53" },
    ]);
  });

  test("is refused for another organization, and DigitalOcean is asked to make nothing", async () => {
    expect(await create({}, "org-other")).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
  });

  test("is refused outside the connection's reach", async () => {
    expect(await create({ pool: "billing" })).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
  });

  test.each([
    { name: "an image that is a flag", spec: { image: "--privileged" } },
    { name: "an image with a second word", spec: { image: "alpine --privileged" } },
    { name: "an environment name a shell would read", spec: { environment: { "A;rm": "x" } } },
    { name: "a value with a line break", spec: { environment: { A: "x\nB=y" } } },
    { name: "a timeout of nothing", spec: { timeoutSeconds: 0 } },
    { name: "a network address that is a word", spec: { network: { kind: "addresses", addresses: ["example.com"] } } },
  ])("refuses $name before anything is made", async ({ spec }) => {
    expect(await create(spec)).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    expect(await workers()).toEqual([]);
  });

  test.each([
    { name: "no CPUs", spec: { cpus: 0 }, reason: "a worker needs some CPUs and memory" },
    { name: "no memory", spec: { memoryGib: 0 }, reason: "a worker needs some CPUs and memory" },
    { name: "more than DigitalOcean's largest size has", spec: { cpus: 64 }, reason: "DigitalOcean has no size with 64 CPUs and 8 GiB in atl1" },
    { name: "a longer timeout than a day", spec: { timeoutSeconds: 24 * 60 * 60 + 1 }, reason: "a worker's timeout must be from 1 to 86400 seconds" },
    { name: "a mount that names no filesystem", spec: { filesystems: [{ filesystem: "cache", path: "/cache" }] }, reason: '"cache" is no filesystem id' },
  ])("is refused with $name", async ({ spec, reason }) => {
    cloud.shares.push({ ...share });
    expect(await create(spec)).toEqual({ status: "refused", reason });
    expect(cloud.writes).toEqual([]);
    expect(await workers()).toEqual([]);
  });

  test("is refused while no address takes its report", async () => {
    delete process.env["WORKER_REPORT_URL"];
    expect(await create()).toMatchObject({ status: "refused", reason: expect.stringContaining("WORKER_REPORT_URL isn't set") });
    expect(cloud.writes).toEqual([]);
  });

  test("of a name already used answers that worker, and starts no second machine", async () => {
    await create();
    expect(await create()).toMatchObject({ status: "ready", resource: { id: "decomp/run-1" } });
    expect(cloud.droplets).toHaveLength(1);
  });

  test("repeats DigitalOcean's words without any long hex run in them", async () => {
    cloud.maybeFailing = Option.some("POST /v2/droplets");
    cloud.failingSecret = " " + "ab".repeat(32);
    const answer = await create();
    expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining(LEAK) });
    expect(JSON.stringify(answer)).not.toContain("ab".repeat(32));
  });

  test.each([
    {
      name: "nothing",
      answer: () => HttpServerResponse.toWeb(HttpServerResponse.empty({ status: 204 })),
      reason: "it answered nothing where an answer was expected",
    },
    { name: "something that is no JSON", answer: () => new Response("<html>", { status: 200 }), reason: "its answer is not JSON" },
    { name: "JSON of another shape", answer: () => Response.json({ droplets: "none" }), reason: "its answer is not in the shape Jive reads" },
    { name: "HTTP 404", answer: () => Response.json({ message: LEAK }, { status: 404 }), reason: "it answered HTTP 404" },
    { name: "a refusal with no words", answer: () => new Response("", { status: 503 }), reason: "it answered HTTP 503" },
  ])("is refused when DigitalOcean answers $name", async ({ answer, reason }) => {
    cloud.maybeEveryCall = Option.some(answer);
    expect(await create()).toEqual({ status: "refused", reason: expect.stringMatching(new RegExp(`: ${reason}$`)) });
    expect(await workers()).toEqual([]);
  });

  test("that fails at DigitalOcean removes its firewall, ends failed, and says why in DigitalOcean's words", async () => {
    cloud.maybeFailing = Option.some("POST /v2/droplets");
    const answer = await create();
    expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining(`HTTP 500: ${LEAK}`) });
    expect(known(first(await workers()).maybeFailure)).toContain(`HTTP 500: ${LEAK}`);
    expect(cloud.tags).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(cloud.droplets).toEqual([]);
    const record = first(await workers());
    expect(record).toMatchObject({ state: "failed" });
    expect(isRemoved(record)).toBe(true);
  });
});

describe("a worker's report", () => {
  test("is taken once: the result is kept, the droplet and firewall are removed at once, and get still answers it", async () => {
    await create();
    const body = reportOf(first(cloud.droplets));
    expect(await report(body, { ...DONE, output: "20 built, 0 refused\n" })).toEqual({ status: "accepted" });
    // The removal the report scheduled to run at once; the one scheduled at the deadline is still to come and is skipped.
    await t.finishAllScheduledFunctions(() => {});
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(await get()).toMatchObject({ status: "found", resource: { state: "succeeded", exitCode: 0, output: "20 built, 0 refused\n", machines: 0 } });
    expect(await report(body)).toEqual({ status: "refused" });
  });

  test("of a failing task ends it failed with its exit code", async () => {
    await create();
    await report(reportOf(first(cloud.droplets)), { ...DONE, exitCode: 2 });
    expect(await get()).toMatchObject({ resource: { state: "failed", exitCode: 2 } });
  });

  test("with another secret, or for another worker, is refused and changes nothing", async () => {
    await create();
    await create({ name: "run-2" });
    const own = reportOf(first(cloud.droplets));
    const second = reportOf(at(cloud.droplets, 1));
    expect(await report({ worker: own.worker, secret: "0".repeat(64) })).toEqual({ status: "refused" });
    expect(await report({ worker: own.worker, secret: second.secret })).toEqual({ status: "refused" });
    expect(await report({ worker: "jive-worker-unknown", secret: own.secret })).toEqual({ status: "refused" });
    expect(await t.run((ctx) => ctx.db.system.query("_storage").withIndex("by_creation_time").take(256))).toEqual([]);
    expect(cloud.droplets).toHaveLength(2);
    expect(await get()).toMatchObject({ resource: { state: "starting" } });
  });

  test("of a task stopped at its deadline ends it timed out, with no exit code even if one was sent", async () => {
    await create();
    expect(await report(reportOf(first(cloud.droplets)), { ...DONE, exitCode: 137, timedOut: true })).toEqual({ status: "accepted" });
    expect(await get()).toMatchObject({ resource: { state: "timedOut", output: DONE.output, ...wire('{"exitCode":null}') } });
  });

  test("of a machine that couldn't run the task ends it failed, with no exit code", async () => {
    await create();
    expect(await report(reportOf(first(cloud.droplets)), { ...DONE, ...wire('{"exitCode":null}') })).toEqual({ status: "accepted" });
    expect(await get()).toMatchObject({ resource: { state: "failed", ...wire('{"exitCode":null}') } });
  });

  test("keeps the last 64 KiB of the output, and refuses what is no base64 or is longer than that", async () => {
    await create();
    const body = reportOf(first(cloud.droplets));
    for (const outputBase64 of ["not base64!", btoa("x".repeat(OUTPUT_LIMIT + 8))]) {
      expect(await action("reports:report", { ...body, exitCode: 0, timedOut: false, outputBase64 })).toEqual({ status: "refused" });
    }
    expect(first(await workers())).toMatchObject({ state: "starting", maybeOutput: Option.none() });
    expect(await report(body, { ...DONE, output: `c${"x".repeat(OUTPUT_LIMIT)}` })).toEqual({ status: "accepted" });
    expect(await get()).toMatchObject({ resource: { output: "x".repeat(OUTPUT_LIMIT) } });
  });

  test("after the deadline is refused", async () => {
    await create();
    const body = reportOf(first(cloud.droplets));
    await t.run(async (ctx) => {
      for (const record of await ctx.db.query("workers").withIndex("by_creation_time").take(256))
        await ctx.db.patch(record._id, { deadline: Date.now() - 120_000 });
    });
    expect(await report(body)).toEqual({ status: "refused" });
  });
});

test("unscoped removal deletes the droplet even when it cannot list firewalls", async () => {
  await create();
  const record = first(await workers());
  cloud.writes = [];
  cloud.maybeFailing = Option.some("GET /v2/firewalls");
  const remove = () => action("workers:remove", { connection, organization: ORGANIZATION, id: "decomp/run-1" });
  expect(await remove()).toMatchObject({ status: "refused", reason: expect.stringContaining("list firewalls") });
  expect(cloud.writes).toEqual([`DELETE /v2/droplets/${known(record.maybeDropletId)}`]);
  expect(cloud.droplets).toEqual([]);
  expect(isRemoved(first(await workers()))).toBe(false);

  cloud.maybeFailing = Option.none();
  expect(await remove()).toEqual({ status: "removed" });
  expect(cloud.firewalls).toEqual([]);
  expect(cloud.tags).toEqual([]);
});

describe("a worker past its deadline", () => {
  test("has its removal scheduled when it starts, for just after its deadline", async () => {
    await create({ timeoutSeconds: 600 });
    const record = first(await workers());
    const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256));
    expect(scheduled.map(({ name, args, scheduledTime }) => ({ name, args, scheduledTime }))).toContainEqual({
      name: "records:removeMachine",
      args: [{ tag: record.tag }],
      scheduledTime: known(record.maybeDeadline) + 60_000,
    });
  });

  test("that was removed can't report afterwards", async () => {
    await create();
    const body = reportOf(first(cloud.droplets));
    await action("workers:remove", { connection, organization: ORGANIZATION, id: "decomp/run-1" });
    expect(await report(body)).toEqual({ status: "refused" });
  });

  test("is ended timedOut and its machine removed by the removal scheduled when it started", async () => {
    await create();
    expect(cloud.tags).toHaveLength(1);
    const record = first(await workers());
    await t.run((ctx) => ctx.db.patch(record._id, { deadline: Date.now() - 1 }));
    await action("records:removeMachine", { tag: record.tag });
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(cloud.tags).toEqual([]);
    expect(await get()).toMatchObject({ resource: { state: "timedOut", ...wire('{"exitCode":null}') } });
  });

  test("is removed by the next call's sweep when its scheduled removal never ran", async () => {
    await create();
    await create({ name: "run-2" });
    const expired = first(await workers());
    await t.run((ctx) => ctx.db.patch(expired._id, { deadline: Date.now() - 120_000 }));
    await get("decomp/run-2");
    expect(cloud.droplets.map(({ name }) => name)).toEqual(["jive-decomp-run-2"]);
    expect(await get()).toMatchObject({ resource: { state: "timedOut" } });
  });
});

describe("the sweep", () => {
  test("removes a droplet of the organization's that no live worker owns, and no one else's", async () => {
    await create();
    const organizationTag = the(first(cloud.droplets).tags, (tag) => tag.startsWith("jive-org-"));
    cloud.droplets.push({
      id: 1,
      name: "orphan",
      region: "atl1",
      size: "s-4vcpu-8gb",
      image: "x",
      tags: ["jive-worker", organizationTag, "jive-worker-gone"],
      userData: "",
      maybeVpcId: Option.none(),
      status: "active",
    });
    cloud.droplets.push({
      id: 2,
      name: "agentic-workspace",
      region: "sfo2",
      size: "s-4vcpu-8gb",
      image: "x",
      tags: [],
      userData: "",
      maybeVpcId: Option.none(),
      status: "active",
    });
    cloud.droplets.push({
      id: 3,
      name: "another-orgs",
      region: "atl1",
      size: "s-4vcpu-8gb",
      image: "x",
      tags: ["jive-worker", "jive-org-0000000000000000"],
      userData: "",
      maybeVpcId: Option.none(),
      status: "active",
    });
    await get();
    expect(cloud.droplets.map(({ name }) => name).sort()).toEqual(["agentic-workspace", "another-orgs", "jive-decomp-run-1"]);
  });
});

describe("removing a worker", () => {
  test("removes its machine at once and keeps its record, ended failed", async () => {
    await create();
    expect(await action("workers:remove", { connection, organization: ORGANIZATION, id: "decomp/run-1" })).toEqual({ status: "removed" });
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(await get()).toMatchObject({ resource: { state: "failed" } });
  });

  test("a droplet created just before its id was recorded is found by its tag and removed", async () => {
    await create();
    const record = first(await workers());
    await t.run((ctx) => ctx.db.patch(record._id, NO_MACHINE));
    await action("workers:remove", { connection, organization: ORGANIZATION, id: "decomp/run-1" });
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
  });
});

const share = {
  id: "nfs-1",
  name: "jive-decomp-compiler-cache",
  region: "atl1",
  sizeGib: 50,
  status: "ACTIVE",
  maybeHost: Option.some("10.10.0.5"),
  mountPath: "/123456/old-share-uuid",
  vpcIds: ["vpc-atl1"],
};

describe("a worker's record", () => {
  const TAG = "jive-worker-aaaaaaaaaaaaaaaaaaaaaaaa";
  const OTHER_CONNECTION = "another-connection";
  const insert = (changes: Args = {}) =>
    mutation("records:insert", {
      organization: ORGANIZATION,
      worker: "decomp/run-1",
      tag: TAG,
      caller: { holder: OWNER, organization: ORGANIZATION },
      connection,
      account: "team-uuid",
      region: "atl1",
      reportSecretHash: "hash",
      deadline: Date.now() + 600_000,
      now: Date.now(),
      ...changes,
    });
  type Row = Omit<Doc<"workers">, "_id" | "_creationTime">;
  /** The worker as `change` makes it of a bound one that is starting, with a firewall and a droplet of its own. */
  const stored = async (change: (row: Row) => Row) => {
    await insert();
    await t.run(async (ctx) => {
      const { _id, _creationTime, ...row } = first(await ctx.db.query("workers").withIndex("by_creation_time").take(256));
      await ctx.db.replace(_id, change({ ...row, dropletId: 7, firewallId: "fw-7" }));
    });
    return async () => first(await workers());
  };
  const settled = (row: Row): Row => Struct.omit(row, ["provisioning"]);
  const removals = async () =>
    (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256))).filter(
      ({ name, scheduledTime }) => name === "records:removeMachine" && scheduledTime <= Date.now() + 1000,
    );

  test("is made once for one id, and a second is told there is one", async () => {
    expect(await insert()).toEqual(expect.any(String));
    expect(Option.fromNullOr(await insert({ tag: "jive-worker-bbbbbbbbbbbbbbbbbbbbbbbb" }))).toEqual(Option.none());
    expect((await workers()).map(({ tag }) => tag)).toEqual([TAG]);
  });

  test("is stopped only through its own connection, and its machine waits for the creator's last write", async () => {
    const read = await stored((row) => row);
    await mutation("records:stopProvisioning", { tag: TAG, connection: OTHER_CONNECTION });
    expect(await read()).toMatchObject({ state: "starting", provisioning: true });
    await mutation("records:stopProvisioning", { tag: TAG, connection });
    expect(await read()).toMatchObject({ state: "failed", provisioning: true, maybeReportSecretHash: Option.none(), maybeFailure: Option.none() });
    expect(await removals()).toEqual([]);
    await mutation("records:stopProvisioning", { tag: TAG, connection, failure: "interrupted" });
    expect(await read()).toMatchObject({ state: "failed", provisioning: false });
    expect(await removals()).toHaveLength(1);
  });

  test("that ended keeps how it ended when its creation is given up, or it is ended again", async () => {
    const read = await stored((row) => ({ ...row, state: "succeeded", exitCode: 0, endedAt: 5 }));
    await mutation("records:stopProvisioning", { tag: TAG, connection, failure: "interrupted" });
    await mutation("records:end", { tag: TAG, state: "failed", exitCode: 1, now: 9, failure: "late" });
    expect(await read()).toMatchObject({
      state: "succeeded",
      provisioning: false,
      maybeExitCode: Option.some(0),
      maybeEndedAt: Option.some(5),
      maybeFailure: Option.none(),
    });
  });

  test("takes a late droplet only while one is awaited, through its own connection, and never another in its place", async () => {
    const read = await stored((row) => ({ ...row, ...NO_MACHINE, dropletPending: true }));
    const identify = (dropletId: number, asked = connection) => mutation("records:identifyDroplet", { tag: TAG, connection: asked, dropletId });
    expect(await identify(8, OTHER_CONNECTION)).toBe(false);
    expect(await identify(8)).toBe(true);
    expect(await read()).toMatchObject({ maybeDropletId: Option.some(8), dropletPending: false });
    expect(await identify(9)).toBe(false);
    expect(await identify(8)).toBe(true);
    expect(await read()).toMatchObject({ maybeDropletId: Option.some(8) });
  });

  test.each([
    { name: "that awaits none", change: (row: Row): Row => ({ ...row, ...NO_MACHINE }) },
    { name: "whose machine is removed", change: (row: Row): Row => ({ ...row, ...NO_MACHINE, dropletPending: true, machineRemovedAt: 5 }) },
  ])("$name takes no late droplet", async ({ change }) => {
    const read = await stored(change);
    expect(await mutation("records:identifyDroplet", { tag: TAG, connection, dropletId: 8 })).toBe(false);
    expect(await read()).toMatchObject({ maybeDropletId: Option.none() });
  });

  test("says its machine is removed only once its creation is over, and only of the machine that was seen", async () => {
    const read = await stored((row) => row);
    const removed = (dropletId: number, firewallId: string) => mutation("records:machineRemoved", { tag: TAG, now: 5, dropletId, firewallId });
    await removed(7, "fw-7");
    expect(isRemoved(await read())).toBe(false);
    await t.run(async (ctx) => {
      const { _id, _creationTime, ...row } = first(await ctx.db.query("workers").withIndex("by_creation_time").take(256));
      await ctx.db.replace(_id, settled(row));
    });
    await removed(8, "fw-7");
    await removed(7, "fw-8");
    expect(isRemoved(await read())).toBe(false);
    await removed(7, "fw-7");
    expect(await read()).toMatchObject({ maybeMachineRemovedAt: Option.some(5) });
  });

  test("keeps its machine while it runs inside its deadline, whatever job comes early", async () => {
    await stored((row) => ({ ...settled(row), state: "running" }));
    cloud.requests = 0;
    await action("records:removeMachine", { tag: TAG, connection });
    expect(cloud.requests).toBe(0);
  });
});

describe("workers bound to a named pool", () => {
  const worker = "decomp/run-1";
  const binding = () => ({ connection, organization: ORGANIZATION, id: SPEC.pool, owner: OWNER });
  const pauseRequest = () => {
    const arrival = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    return {
      arrived: arrival.promise,
      release: () => release.resolve(),
      pause: () => {
        arrival.resolve();
        return release.promise;
      },
    };
  };
  // Convex pins each mutation's clock to at least the last commit. A runAfter(0) handoff
  // can therefore be due several ticks beyond the test clock, even after its parent finished.
  const finishNextJob = async (name: "records:stopProvisioning" | "records:removeMachine") => {
    const jobs = () => t.run((ctx) => ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256));
    const next = first((await jobs()).filter((job) => job.name === name && job.state.kind === "pending").sort((a, b) => a.scheduledTime - b.scheduledTime));
    vi.advanceTimersByTime(Math.max(0, Math.ceil(next.scheduledTime - Date.now())) + 1);
    await t.finishInProgressScheduledFunctions();
    expect(the(await jobs(), (job) => job._id === next._id).state.kind).toBe("success");
  };
  const sharedConnection = async () => {
    const shared = connectedAs(
      await action("connection:connectShared", {
        owner: "sam",
        uses: [{ organization: ORGANIZATION, reach: [SPEC.pool, "inputs"] }],
        blob: consent({ code: SHARED_CODE }),
        requested: EVERY_RESOURCE_TYPE,
      }),
    );
    expect(shared).not.toBe(connection);
    return shared;
  };

  test("bound creation, retry, lookup and removal work without sweeping an expired sibling", async () => {
    expect(await create({ name: "sibling" })).toMatchObject({ status: "ready" });
    const sibling = first(await workers());
    await t.run((ctx) => ctx.db.patch(sibling._id, { deadline: Date.now() - 120_000 }));
    const original = structuredClone(first(cloud.droplets));
    cloud.dropletQueries = [];
    cloud.writes = [];
    const start = { ...binding(), spec: SPEC };
    const target = { ...binding(), worker };
    const created = wire(JSON.stringify(await action("workers:createBound", start)));
    expect(created).toMatchObject({ status: "ready", resource: { id: worker, machines: 1 } });
    const record = at(await workers(), 1);
    expect(record).toMatchObject({
      caller: { holder: OWNER, organization: ORGANIZATION },
      organization: ORGANIZATION,
      maybeConnection: Option.some(connection),
      worker,
    });
    expect(await action("workers:createBound", start)).toEqual(created);
    expect(await action("workers:getBound", target)).toEqual({ ...created, status: "found" });
    expect(await action("workers:removeBound", target)).toEqual({ status: "removed" });
    expect(await action("workers:removeBound", target)).toEqual({ status: "removed" });
    expect(await action("workers:getBound", target)).toMatchObject({ resource: { machines: 0, state: "failed" } });
    expect(cloud.dropletQueries).toEqual(Array(5).fill(record.tag));
    expect(cloud.writes).toEqual([
      "POST /v2/tags",
      "POST /v2/firewalls",
      "POST /v2/droplets",
      `DELETE /v2/droplets/${known(record.maybeDropletId)}`,
      `DELETE /v2/firewalls/${known(record.maybeFirewallId)}`,
      `DELETE /v2/tags/${record.tag}`,
    ]);
    expect(cloud.droplets).toEqual([original]);
    expect(cloud.tags).toEqual([sibling.tag]);
    expect(cloud.firewalls.map(({ id }) => id)).toEqual([known(sibling.maybeFirewallId)]);
  });

  test("the spec of a bound create names the bound pool", async () => {
    await t.run((ctx) => ctx.db.patch(connectionIn(ctx, connection), { reach: [SPEC.pool, "other"] }));
    expect(await action("workers:createBound", { ...binding(), spec: { ...SPEC, pool: "other" } })).toEqual({
      status: "refused",
      reason: "the worker spec must name the bound pool",
    });
    expect(cloud.writes).toEqual([]);
  });

  test("a bound worker requires a non-empty owner", async () => {
    for (const owner of ["", "   "]) {
      expect(await action("workers:createBound", { ...binding(), owner, spec: SPEC })).toMatchObject({ status: "refused" });
    }
    expect(cloud.writes).toEqual([]);
  });

  test("a listing through another connection of the same team leaves bound workers out", async () => {
    const shared = await sharedConnection();
    expect(await action("workers:createBound", { ...binding(), connection: shared, spec: SPEC })).toMatchObject({ status: "ready" });
    const list = (through: string) => action("workers:list", { connection: through, organization: ORGANIZATION, parent: { pool: SPEC.pool } });
    expect(await list(connection)).toEqual({ status: "listed", resources: [] });
    expect(await list(shared)).toMatchObject({ status: "listed", resources: [{ id: worker }] });
  });

  test.each([
    {
      name: "a second droplet with its tag",
      recorded: true,
      change: () => {
        cloud.droplets.push({ ...first(cloud.droplets), id: 5 });
      },
    },
    {
      name: "a second droplet with its tag, where none is recorded",
      recorded: false,
      change: () => {
        cloud.droplets.push({ ...first(cloud.droplets), id: 5 });
      },
    },
    {
      name: "a second firewall with its tag",
      recorded: true,
      change: () => {
        cloud.firewalls.push({ ...first(cloud.firewalls), id: "fw-5" });
      },
    },
    {
      name: "a second firewall with its tag, where none is recorded",
      recorded: false,
      change: () => {
        cloud.firewalls.push({ ...first(cloud.firewalls), id: "fw-5" });
      },
    },
    {
      name: "another firewall than the recorded one",
      recorded: true,
      change: () => {
        first(cloud.firewalls).id = "fw-5";
      },
    },
  ])("$name leaves the whole machine alone, and the job says so", async ({ recorded, change }) => {
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "ready" });
    change();
    const record = first(await workers());
    if (!recorded) await t.run((ctx) => ctx.db.patch(record._id, NO_MACHINE));
    cloud.writes = [];
    expect(await action("workers:removeBound", { ...binding(), worker })).toEqual({
      status: "refused",
      reason: `could not verify the DigitalOcean machine for ${worker}`,
    });
    await t.run((ctx) => ctx.db.patch(record._id, { deadline: Date.now() - 120_000 }));
    const warned = vi.spyOn(console, "warn");
    await action("records:removeMachine", { tag: record.tag });
    expect(warned.mock.calls).toEqual([[expect.stringContaining(`Cleanup pending for ${worker}`)]]);
    warned.mockRestore();
    expect(cloud.writes).toEqual([]);
    expect(isRemoved(first(await workers()))).toBe(false);
  });

  test("another owner, pool or same-team connection cannot read, retry or stop the original bound worker", async () => {
    const shared = await sharedConnection();
    await t.run((ctx) => ctx.db.patch(connectionIn(ctx, connection), { reach: [SPEC.pool, "other"] }));
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "ready" });
    cloud.apiCredentials.clear();
    cloud.writes = [];
    for (const access of [
      { ...binding(), owner: "workflow:other" },
      { ...binding(), connection: shared },
      { ...binding(), id: "other" },
    ]) {
      expect(await action("workers:createBound", { ...access, spec: SPEC })).toMatchObject({ status: "refused" });
      expect(await action("workers:getBound", { ...access, worker })).toEqual({ status: "missing" });
      expect(await action("workers:removeBound", { ...access, worker })).toEqual({ status: "missing" });
    }
    expect(await action("workers:createBound", { ...binding(), spec: { ...SPEC, name: "bad/name" } })).toMatchObject({ status: "refused" });
    expect(await action("workers:getBound", { ...binding(), worker: "decomp/run-1/more" })).toEqual({ status: "missing" });
    expect([...cloud.apiCredentials]).toEqual([]);
    expect(await create()).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    expect(cloud.droplets).toHaveLength(1);
  });

  test("owner matching stays compatible with pre-0.9.0 stored WorkerRecord rows", async () => {
    const legacyOwner = "workflow:legacy-holder";
    expect(await action("workers:createBound", { ...binding(), owner: legacyOwner, spec: SPEC })).toMatchObject({ status: "ready" });
    expect(first(await workers()).caller).toEqual({ holder: legacyOwner, organization: ORGANIZATION });
    expect(await action("workers:getBound", { ...binding(), owner: "workflow:other", worker })).toEqual({ status: "missing" });
    expect(await action("workers:removeBound", { ...binding(), owner: "workflow:other", worker })).toEqual({ status: "missing" });
    expect(await action("workers:getBound", { ...binding(), owner: legacyOwner, worker })).toMatchObject({ status: "found", resource: { id: worker } });
    expect(await action("workers:removeBound", { ...binding(), owner: legacyOwner, worker })).toEqual({ status: "removed" });
  });

  test("direct APIs still work on unbound workers and a bound caller cannot adopt a legacy worker", async () => {
    expect(await create()).toMatchObject({ status: "ready" });
    expect(await create()).toMatchObject({ status: "ready", resource: { id: worker } });
    expect(cloud.droplets).toHaveLength(1);
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "refused" });
    expect(await action("workers:getBound", { ...binding(), worker })).toEqual({ status: "missing" });
    expect(await action("workers:removeBound", { ...binding(), worker })).toEqual({ status: "missing" });
    expect(await get()).toMatchObject({ status: "found", resource: { machines: 1 } });
    expect(await action("workers:remove", { connection, organization: ORGANIZATION, id: worker })).toEqual({ status: "removed" });
    const legacy = first(await workers());
    expect(legacy.maybeConnection).toEqual(Option.none());
  });

  test.each([
    { name: "accepted report", report: true, state: "succeeded" },
    { name: "deadline", report: false, state: "timedOut" },
  ])("$name cleans only the original worker when another same-team connection also exists", async (example) => {
    const original = await sharedConnection();
    const access = { ...binding(), connection: original };
    expect(await action("workers:createBound", { ...access, spec: SPEC })).toMatchObject({ status: "ready" });
    const record = first(await workers());
    expect(record.maybeConnection).toEqual(Option.some(original));
    const body = reportOf(first(cloud.droplets));
    for (const operation of ["workers:getBound", "workers:removeBound"]) {
      expect(await action(operation, { ...binding(), worker })).toEqual({ status: "missing" });
    }
    expect(await action("workers:createBound", { ...binding(), spec: { ...SPEC, name: "sibling" } })).toMatchObject({ status: "ready" });
    const sibling = at(await workers(), 1);
    await t.run((ctx) => ctx.db.patch(sibling._id, { deadline: Date.now() - 120_000 }));
    cloud.writes = [];
    cloud.dropletQueries = [];
    cloud.apiCredentials.clear();
    if (example.report) {
      expect(await report({ ...body, secret: "wrong" })).toEqual({ status: "refused" });
      expect(await report(body)).toEqual({ status: "accepted" });
      await t.finishAllScheduledFunctions(() => {});
      expect(await report(body)).toEqual({ status: "refused" });
    } else {
      const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256));
      expect(scheduled.map(({ name, args, scheduledTime }) => ({ name, args, scheduledTime }))).toContainEqual({
        name: "records:removeMachine",
        args: [{ tag: record.tag, connection: original }],
        scheduledTime: known(record.maybeDeadline) + 60_000,
      });
      await t.run((ctx) => ctx.db.patch(record._id, { deadline: Date.now() - 120_000 }));
      await action("records:removeMachine", { tag: record.tag });
    }
    await action("records:removeMachine", { tag: record.tag });
    expect([...cloud.apiCredentials]).toEqual(["shared"]);
    expect(cloud.dropletQueries).toEqual([record.tag]);
    expect(cloud.writes).toEqual([
      `DELETE /v2/droplets/${known(record.maybeDropletId)}`,
      `DELETE /v2/firewalls/${known(record.maybeFirewallId)}`,
      `DELETE /v2/tags/${record.tag}`,
    ]);
    expect(cloud.droplets.map(({ id }) => id)).toEqual([known(sibling.maybeDropletId)]);
    expect(cloud.firewalls.map(({ id }) => id)).toEqual([known(sibling.maybeFirewallId)]);
    expect(cloud.tags).toEqual([sibling.tag]);
    const [ended, untouched] = firstTwo(await workers());
    expect(ended.state).toBe(example.state);
    expect(isRemoved(ended)).toBe(true);
    expect(isRemoved(untouched)).toBe(false);
  });

  test.each(["recovered", "disconnected", "lost consent", "changed identity", "replaced attachment", "still failing"])(
    "the scheduled retry after a failed deadline delete respects the original attachment and retry limit (%s)",
    async (outcome) => {
      const original = await sharedConnection();
      vi.useFakeTimers({ now: Date.now() });
      try {
        expect(await action("workers:createBound", { ...binding(), connection: original, spec: SPEC })).toMatchObject({ status: "ready" });
        const record = first(await workers());
        const deletion = `DELETE /v2/droplets/${known(record.maybeDropletId)}`;
        cloud.maybeFailing = Option.some(deletion);
        cloud.writes = [];
        cloud.apiCredentials.clear();
        cloud.dropletQueries = [];
        vi.advanceTimersByTime(known(record.maybeDeadline) + 60_000 - Date.now());
        await t.finishInProgressScheduledFunctions();
        expect(cloud.writes).toEqual([deletion]);
        expect(isRemoved(first(await workers()))).toBe(false);
        const pending = () =>
          t.run(async (ctx) =>
            (await ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256)).filter(({ state }) => state.kind === "pending"),
          );
        expect(await pending()).toMatchObject([
          {
            name: "records:removeMachine",
            args: [{ tag: record.tag, connection: original, retry: 1 }],
            scheduledTime: Date.now() + 60_000,
          },
        ]);

        if (outcome !== "still failing") cloud.maybeFailing = Option.none();
        if (outcome === "disconnected") {
          await t.run((ctx) => ctx.db.delete(connectionIn(ctx, original)));
        }
        if (outcome === "lost consent") {
          await t.run((ctx) => ctx.db.patch(connectionIn(ctx, original), { resources: [FILESYSTEM], expiresAt: Date.now() - 1 }));
        }
        if (outcome === "changed identity") first(cloud.droplets).region = "nyc2";
        if (outcome === "replaced attachment") await t.run((ctx) => ctx.db.patch(record._id, { connection }));
        const requests = cloud.requests;
        vi.advanceTimersByTime(60_000);
        await t.finishInProgressScheduledFunctions();
        if (outcome === "still failing") {
          for (const delay of [120_000, 240_000]) {
            vi.advanceTimersByTime(delay);
            await t.finishInProgressScheduledFunctions();
          }
        }
        if (outcome === "recovered") {
          expect(cloud.writes).toEqual([deletion, deletion, `DELETE /v2/firewalls/${known(record.maybeFirewallId)}`, `DELETE /v2/tags/${record.tag}`]);
          expect(cloud.dropletQueries).toEqual([record.tag, record.tag]);
          expect(first(await workers())).toMatchObject({ state: "timedOut", maybeMachineRemovedAt: Option.some(expect.any(Number)) });
          expect(cloud.droplets).toEqual([]);
          expect(cloud.firewalls).toEqual([]);
          expect(cloud.tags).toEqual([]);
        } else {
          if (outcome === "disconnected" || outcome === "lost consent" || outcome === "replaced attachment") expect(cloud.requests).toBe(requests);
          if (outcome === "changed identity") expect(cloud.dropletQueries).toEqual([record.tag, record.tag]);
          expect(cloud.writes).toEqual(Array(outcome === "still failing" ? 4 : 1).fill(deletion));
          expect(isRemoved(first(await workers()))).toBe(false);
        }
        expect(await pending()).toEqual([]);
        expect([...cloud.apiCredentials]).toEqual(["shared"]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test("a deadline refreshes an expired original credential on cleanup", async () => {
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "ready" });
    const record = first(await workers());
    await t.run(async (ctx) => {
      await ctx.db.patch(record._id, { deadline: Date.now() - 120_000 });
      await ctx.db.patch(connectionIn(ctx, connection), { expiresAt: Date.now() - 1 });
    });
    expect(cloud.refreshToken).toBe(REFRESH_TOKEN);
    await action("records:removeMachine", { tag: record.tag });
    expect(cloud.refreshToken).not.toBe(REFRESH_TOKEN);
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(cloud.tags).toEqual([]);
    expect(first(await workers()).state).toBe("timedOut");
  });

  test.each([
    { name: "drops worker access", requested: [FILESYSTEM], reach: [SPEC.pool] },
    { name: "drops the original pool", requested: [WORKER], reach: ["other"] },
  ])("a replacement sign-in that $name blocks report and deadline cleanup before refresh", async ({ requested, reach }) => {
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "ready" });
    expect(await action("workers:createBound", { ...binding(), spec: { ...SPEC, name: "no-report" } })).toMatchObject({ status: "ready" });
    const records = await workers();
    const deadline = the(records, (record) => record.worker === "decomp/no-report");
    const body = reportOf(first(cloud.droplets));
    cloud.maybeConsentScopes = Option.some(credentialFor({ requested }).request.scopes.join(" "));
    expect(await action("connection:connect", { organization: ORGANIZATION, reach, blob: consent({}), requested })).toMatchObject({
      status: "connected",
      connection,
    });
    const stored = known(Option.fromNullOr(await t.run((ctx) => ctx.db.get(connectionIn(ctx, connection)))));
    expect(stored).toMatchObject({ reach, resources: requested });
    await t.run((ctx) => ctx.db.patch(stored._id, { expiresAt: Date.now() - 1 }));
    const beforeCleanup = cloud.requests;
    expect(await report(body)).toEqual({ status: "accepted" });
    await t.finishAllScheduledFunctions(() => {});
    await t.run((ctx) => ctx.db.patch(deadline._id, { deadline: Date.now() - 120_000 }));
    await action("records:removeMachine", { tag: deadline.tag });
    expect(cloud.requests).toBe(beforeCleanup);
    const [reported, pending] = firstTwo(await workers());
    expect(reported).toMatchObject({ state: "succeeded", maybeMachineRemovedAt: Option.none(), maybeConnection: Option.some(connection) });
    expect(pending).toMatchObject({ _id: deadline._id, maybeMachineRemovedAt: Option.none(), maybeConnection: Option.some(connection) });
    expect(cloud.droplets.map(({ id }) => id)).toEqual(records.map(({ maybeDropletId }) => known(maybeDropletId)));
    expect(cloud.firewalls.map(({ id }) => id)).toEqual(records.map(({ maybeFirewallId }) => known(maybeFirewallId)));
    expect(cloud.tags).toEqual(records.map(({ tag }) => tag));
  });

  test("a disconnected creator stays pending even when the same team has another connection and a direct sweep runs", async () => {
    const shared = await sharedConnection();
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "ready" });
    const record = first(await workers());
    await t.run((ctx) => ctx.db.patch(record._id, { deadline: Date.now() - 120_000 }));
    expect(await action("connection:disconnect", { connection, organization: ORGANIZATION })).toMatchObject({ status: "disconnected" });
    cloud.writes = [];
    cloud.apiCredentials.clear();
    await action("records:removeMachine", { tag: record.tag });
    expect([...cloud.apiCredentials]).toEqual([]);
    expect(await action("workers:create", { connection: shared, organization: ORGANIZATION, spec: SPEC })).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    expect(isRemoved(first(await workers()))).toBe(false);
  });

  test("without a configured test pool, deletion still requires the original team, pool tag, droplet and firewall", async () => {
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "ready" });
    const record = first(await workers());
    const droplet = first(cloud.droplets);
    const firewall = first(cloud.firewalls);
    const tags = droplet.tags;
    expect(tags.some((tag) => tag.startsWith("jive-pool-"))).toBe(true);
    cloud.writes = [];
    droplet.tags = tags.filter((tag) => !tag.startsWith("jive-pool-"));
    expect(await action("workers:removeBound", { ...binding(), worker })).toMatchObject({ status: "refused" });
    await t.run((ctx) => ctx.db.patch(record._id, { deadline: Date.now() - 120_000 }));
    const cleanup = () => action("records:removeMachine", { tag: record.tag });
    await cleanup();
    droplet.tags = tags.filter((tag) => tag !== record.tag);
    await cleanup();
    droplet.tags = tags;
    firewall.dropletIds = [droplet.id, droplet.id + 1];
    await cleanup();
    firewall.dropletIds = [];
    cloud.reportedTeamId = "team-other-uuid";
    await cleanup();
    cloud.reportedTeamId = "team-uuid";
    cloud.maybeFailing = Option.some("GET /v2/account");
    await cleanup();
    expect(cloud.writes).toEqual([]);
    expect(isRemoved(first(await workers()))).toBe(false);
    cloud.maybeFailing = Option.none();
    await cleanup();
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(cloud.tags).toEqual([]);
  });

  test.each(["beforeTagCreate", "beforeDropletCreate"])(
    "a stop during %s waits for the last attachment and cleans up on the original connection",
    async (stage) => {
      const original = await sharedConnection();
      const access = { ...binding(), connection: original };
      const gate = pauseRequest();
      cloud[stage] = gate.pause;
      const start = action("workers:createBound", { ...access, spec: SPEC });
      try {
        await gate.arrived;
        expect(await action("workers:removeBound", { ...access, worker })).toMatchObject({
          status: "refused",
          reason: expect.stringContaining("removal is queued"),
        });
        const pending = first(await workers());
        expect(pending).toMatchObject({ state: "failed", provisioning: true, maybeMachineRemovedAt: Option.none(), maybeDropletId: Option.none() });
        await action("records:removeMachine", { tag: pending.tag, connection: original });
        expect(cloud.writes.some((call) => call.startsWith("DELETE"))).toBe(false);
        cloud.apiCredentials.clear();
      } finally {
        gate.release();
      }
      expect(await start).toMatchObject({ status: "refused" });
      await t.finishAllScheduledFunctions(() => {});
      const ended = first(await workers());
      expect(ended).toMatchObject({ maybeConnection: Option.some(original), state: "failed", maybeMachineRemovedAt: Option.some(expect.any(Number)) });
      expect(Option.isSome(ended.maybeFirewallId)).toBe(true);
      if (stage === "beforeDropletCreate") expect(Option.isSome(ended.maybeDropletId)).toBe(true);
      else expect(cloud.writes).not.toContain("POST /v2/droplets");
      expect([...cloud.apiCredentials]).toEqual(["shared"]);
      expect(cloud.droplets).toEqual([]);
      expect(cloud.firewalls).toEqual([]);
      expect(cloud.tags).toEqual([]);
    },
  );

  test("an accepted report before attachment keeps its result and schedules removal on attachment", async () => {
    const gate = pauseRequest();
    cloud.afterDropletCreate = gate.pause;
    const start = action("workers:createBound", { ...binding(), spec: SPEC });
    try {
      await gate.arrived;
      expect(await report(reportOf(first(cloud.droplets)))).toEqual({ status: "accepted" });
      expect(first(await workers())).toMatchObject({ state: "succeeded", provisioning: true, maybeMachineRemovedAt: Option.none() });
    } finally {
      gate.release();
    }
    expect(await start).toMatchObject({ status: "ready", resource: { state: "succeeded", exitCode: 0 } });
    await t.finishAllScheduledFunctions(() => {});
    expect(first(await workers())).toMatchObject({ state: "succeeded", maybeMachineRemovedAt: Option.some(expect.any(Number)) });
    expect(cloud.droplets).toEqual([]);
  });

  test.each([
    { stage: "afterDropletCreate", recovery: "first lookup" },
    { stage: "beforeDropletCreate", recovery: "scheduled retry" },
    { stage: "beforeDropletCreate", recovery: "authorized stop" },
    { stage: "beforeDropletCreate", recovery: "retry after a failed delete" },
  ])("an interrupted create keeps the firewall until the droplet is removed by $recovery", async ({ stage, recovery }) => {
    const gate = pauseRequest();
    cloud[stage] = gate.pause;
    vi.useFakeTimers({ now: Date.now() });
    try {
      const start = action("workers:createBound", { ...binding(), spec: SPEC });
      await gate.arrived;
      vi.advanceTimersByTime(45_000);
      expect(await start).toMatchObject({ status: "refused" });
      expect(cloud.droplets).toHaveLength(stage === "beforeDropletCreate" ? 0 : 1);
      const starting = first(await workers());
      expect(starting).toMatchObject({ provisioning: true, maybeDropletId: Option.none(), maybeMachineRemovedAt: Option.none() });
      await finishNextJob("records:stopProvisioning");
      await finishNextJob("records:removeMachine");
      expect(Date.now()).toBeLessThan(known(starting.maybeDeadline));
      expect(cloud.dropletQueries).toEqual([starting.tag]);
      if (stage === "beforeDropletCreate") {
        const pending = first(await workers());
        expect(pending).toMatchObject({ state: "failed", dropletPending: true, maybeMachineRemovedAt: Option.none() });
        expect(cloud.firewalls).toMatchObject([{ id: known(pending.maybeFirewallId), tags: [pending.tag] }]);
        expect(cloud.tags).toEqual([pending.tag]);
        const stop = () => action("workers:removeBound", { ...binding(), worker });
        if (recovery === "authorized stop") expect(await stop()).toMatchObject({ status: "refused" });
        expect(cloud.writes.some((call) => call.startsWith("DELETE"))).toBe(false);
        // The server completes the abandoned POST even though the client has stopped listening.
        const created = pauseRequest();
        created.release();
        cloud.afterDropletCreate = created.pause;
        gate.release();
        await created.arrived;
        expect(cloud.droplets).toHaveLength(1);
        const droplet = first(cloud.droplets);
        expect(droplet.tags).toContain(pending.tag);
        expect(first(cloud.firewalls).tags).toEqual([pending.tag]);
        cloud.writes = [];
        cloud.dropletQueries = [];
        if (recovery === "authorized stop") {
          droplet.region = "nyc2";
          expect(await stop()).toMatchObject({ status: "refused" });
          expect(cloud.writes).toEqual([]);
          expect(isRemoved(first(await workers()))).toBe(false);
          droplet.region = pending.region;
          expect(await stop()).toEqual({ status: "removed" });
          expect(cloud.dropletQueries).toEqual([pending.tag, pending.tag]);
        } else if (recovery === "retry after a failed delete") {
          const originalId = droplet.id;
          cloud.maybeFailing = Option.some(`DELETE /v2/droplets/${originalId}`);
          await finishNextJob("records:removeMachine");
          expect(first(await workers())).toMatchObject({ maybeDropletId: Option.some(originalId), maybeMachineRemovedAt: Option.none() });
          expect(cloud.writes).toEqual([`DELETE /v2/droplets/${originalId}`]);
          cloud.maybeFailing = Option.none();
          cloud.writes = [];
          droplet.id = originalId + 1;
          await finishNextJob("records:removeMachine");
          expect(cloud.writes).toEqual([]);
          expect(cloud.tags).toEqual([pending.tag]);
          expect(first(cloud.firewalls).id).toBe(known(pending.maybeFirewallId));
          expect(isRemoved(first(await workers()))).toBe(false);
          droplet.id = originalId;
          await action("records:removeMachine", { tag: pending.tag, connection });
        } else {
          await finishNextJob("records:removeMachine");
          expect(cloud.dropletQueries).toEqual([pending.tag]);
        }
        expect(Date.now()).toBeLessThan(known(pending.maybeDeadline));
        expect(cloud.writes).toEqual([
          `DELETE /v2/droplets/${droplet.id}`,
          `DELETE /v2/firewalls/${known(pending.maybeFirewallId)}`,
          `DELETE /v2/tags/${pending.tag}`,
        ]);
      }
      expect(first(await workers())).toMatchObject({
        state: "failed",
        maybeDropletId: Option.some(expect.any(Number)),
        maybeMachineRemovedAt: Option.some(expect.any(Number)),
      });
      expect(cloud.droplets).toEqual([]);
      expect(cloud.firewalls).toEqual([]);
      expect(cloud.tags).toEqual([]);
    } finally {
      gate.release();
      vi.useRealTimers();
    }
  });

  test("a stalled cleanup retries only the original worker, even with an expired sibling", async () => {
    const original = await sharedConnection();
    const gate = pauseRequest();
    vi.useFakeTimers({ now: Date.now() });
    try {
      expect(await action("workers:createBound", { ...binding(), connection: original, spec: SPEC })).toMatchObject({ status: "ready" });
      expect(await action("workers:createBound", { ...binding(), spec: { ...SPEC, name: "sibling" } })).toMatchObject({ status: "ready" });
      const [record, sibling] = firstTwo(await workers());
      await t.run((ctx) => ctx.db.patch(sibling._id, { deadline: Date.now() - 120_000 }));
      cloud.beforeDropletList = gate.pause;
      cloud.writes = [];
      cloud.dropletQueries = [];
      cloud.apiCredentials.clear();
      expect(await report(reportOf(first(cloud.droplets)))).toEqual({ status: "accepted" });
      vi.advanceTimersByTime(1);
      await gate.arrived;
      vi.advanceTimersByTime(15_000);
      await t.finishInProgressScheduledFunctions();
      expect(cloud.writes).toEqual([]);
      expect(isRemoved(first(await workers()))).toBe(false);
      const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256));
      expect(scheduled.filter(({ state }) => state.kind === "pending").map(({ args, scheduledTime }) => ({ args, scheduledTime }))).toContainEqual({
        args: [{ tag: record.tag, connection: original, retry: 1 }],
        scheduledTime: Date.now() + 60_000,
      });
      cloud.beforeDropletList = NO_PAUSE;
      gate.release();
      vi.advanceTimersByTime(60_000);
      await t.finishInProgressScheduledFunctions();
      expect([...cloud.apiCredentials]).toEqual(["shared"]);
      expect(cloud.dropletQueries).toEqual([record.tag, record.tag]);
      expect(cloud.writes).toEqual([
        `DELETE /v2/droplets/${known(record.maybeDropletId)}`,
        `DELETE /v2/firewalls/${known(record.maybeFirewallId)}`,
        `DELETE /v2/tags/${record.tag}`,
      ]);
      expect(cloud.droplets.map(({ id }) => id)).toEqual([known(sibling.maybeDropletId)]);
      expect(first(await workers())).toMatchObject({ state: "succeeded", maybeMachineRemovedAt: Option.some(expect.any(Number)) });
    } finally {
      gate.release();
      vi.useRealTimers();
    }
  });

  test("an unresolved droplet POST keeps protection through empty retries until the deadline check", async () => {
    cloud.maybeFailing = Option.some("POST /v2/droplets");
    vi.useFakeTimers({ now: Date.now() });
    try {
      expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "refused" });
      const record = first(await workers());
      cloud.writes = [];
      for (let attempt = 0; attempt < 4; attempt++) {
        await finishNextJob("records:removeMachine");
        expect(Date.now()).toBeLessThan(known(record.maybeDeadline));
        expect(cloud.writes).toEqual([]);
        expect(first(cloud.firewalls).id).toBe(known(record.maybeFirewallId));
        expect(cloud.tags).toEqual([record.tag]);
        expect(first(await workers())).toMatchObject({ maybeConnection: Option.some(connection), state: "failed", maybeMachineRemovedAt: Option.none() });
      }
      expect(cloud.dropletQueries).toEqual(Array(4).fill(record.tag));
      await finishNextJob("records:removeMachine");
      expect(Date.now()).toBeGreaterThanOrEqual(known(record.maybeDeadline) + 60_000);
      expect(cloud.dropletQueries).toEqual(Array(5).fill(record.tag));
      expect(cloud.firewalls).toEqual([]);
      expect(cloud.tags).toEqual([]);
      expect(isRemoved(first(await workers()))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("direct creation and bound creation honor filesystems[].immutableId, refusing same-name replacements and out-of-reach shares", async () => {
    const spec = { filesystems: [{ filesystem: MOUNT_ID, path: "/cache", immutableId: share.id }] };
    cloud.shares.push({ ...share, id: "replacement" });
    expect(await create(spec)).toMatchObject({ status: "refused", reason: expect.stringContaining("immutableId") });
    expect(await action("workers:createBound", { ...binding(), spec: { ...SPEC, ...spec } })).toMatchObject({ status: "refused" });
    expect(await workers()).toEqual([]);
    expect(cloud.writes).toEqual([]);

    // An immutableId pointing to a share in another pool outside reach is refused before provisioning.
    cloud.shares.push({ ...share, id: "billing-uuid", name: "jive-billing-secret" });
    expect(
      await action("workers:createBound", {
        ...binding(),
        spec: { ...SPEC, filesystems: [{ filesystem: MOUNT_ID, path: "/cache", immutableId: "billing-uuid" }] },
      }),
    ).toMatchObject({ status: "refused" });
    expect(await workers()).toEqual([]);
    expect(cloud.writes).toEqual([]);

    // Once the exact immutableId share exists in the pool, bound creation mounts it directly.
    first(cloud.shares).id = share.id;
    expect(await action("workers:createBound", { ...binding(), spec: { ...SPEC, ...spec } })).toMatchObject({ status: "ready" });
    expect(first(cloud.droplets).userData).toContain("device=:/123456/old-share-uuid");
  });

  test("mounts enforce connection reach and honor read-only and default modes across pools", async () => {
    const shared = await sharedConnection();
    const filesystems = [
      { filesystem: "inputs/source", path: "/source", readOnly: true },
      { filesystem: MOUNT_ID, path: "/cache" },
    ];
    const start = { ...binding(), connection: shared, spec: { ...SPEC, filesystems } };
    cloud.shares.push({ ...share }, { ...share, id: "nfs-2", name: "jive-inputs-source" });
    // The direct connection only reaches ["decomp"], not "inputs".
    expect(await action("workers:createBound", { ...binding(), spec: { ...SPEC, filesystems } })).toMatchObject({
      status: "refused",
      reason: `the connection doesn't reach "inputs"`,
    });
    process.env["WORKER_SCOPED_POOL"] = SPEC.pool;
    expect(await action("workers:createBound", start)).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    process.env["WORKER_SCOPED_POOL"] = "jive-compute-test";
    expect(await action("workers:createBound", start)).toMatchObject({ status: "ready" });
    const script = first(cloud.droplets).userData;
    expect(script).toContain("nfsvers=4.1,ro");
    expect(script).toContain("target=/source,readonly,volume-nocopy");
    expect(script).toContain("nfsvers=4.1,rw");
    expect(script).toContain("target=/cache'");
  });
});

describe("WORKER_SCOPED_POOL", () => {
  const pool = "jive-compute-test";
  const id = `${pool}/run-1`;
  const list = () => action("workers:list", { connection, organization: ORGANIZATION, parent: { pool } });
  const remove = () => action("workers:remove", { connection, organization: ORGANIZATION, id });
  const startWrites = ["POST /v2/tags", "POST /v2/firewalls", "POST /v2/droplets"];
  const removeWrites = (record: WorkerRecord) => [
    `DELETE /v2/droplets/${known(record.maybeDropletId)}`,
    `DELETE /v2/firewalls/${known(record.maybeFirewallId)}`,
    `DELETE /v2/tags/${record.tag}`,
  ];

  beforeEach(async () => {
    process.env["WORKER_SCOPED_POOL"] = pool;
    await t.run((ctx) => ctx.db.patch(connectionIn(ctx, connection), { reach: ["decomp", pool, `${pool}-other`] }));
  });

  test("create, retry, get, list and remove leave an expired sibling pool and its firewall and tag intact", async () => {
    expect(await create({ pool: `${pool}-other` })).toMatchObject({ status: "ready" });
    const outside = first(await workers());
    await t.run((ctx) => ctx.db.patch(outside._id, { deadline: Date.now() - 120_000 }));
    const before = structuredClone({ droplets: cloud.droplets, firewalls: cloud.firewalls, tags: cloud.tags });
    cloud.writes = [];
    cloud.dropletQueries = [];
    expect(await create({ pool })).toMatchObject({ status: "ready" });
    const active = the(await workers(), (record) => record.worker === id);
    const poolTag = the(at(cloud.droplets, 1).tags, (tag) => tag.startsWith("jive-pool-"));
    expect(poolTag).toMatch(/^jive-pool-[a-f0-9]{64}$/);
    expect(first(cloud.droplets).tags).not.toContain(poolTag);
    expect(await create({ pool })).toMatchObject({ status: "ready", resource: { id, machines: 1 } });
    expect(await get(id)).toMatchObject({ status: "found", resource: { id, machines: 1 } });
    expect(await list()).toMatchObject({ status: "listed", resources: [{ id, machines: 1 }] });
    expect(cloud.dropletQueries).toEqual(Array(4).fill([poolTag, active.tag]).flat());
    expect(cloud.writes).toEqual(startWrites);
    expect(await remove()).toEqual({ status: "removed" });
    expect(await remove()).toEqual({ status: "removed" });
    expect(cloud.writes).toEqual([...startWrites, ...removeWrites(active)]);
    expect({ droplets: cloud.droplets, firewalls: cloud.firewalls, tags: cloud.tags }).toEqual(before);
    expect(isRemoved(the(await workers(), (record) => record._id === outside._id))).toBe(false);
    // The same configured mount still serves unscoped production calls.
    await get();
    expect(cloud.writes).toEqual([...startWrites, ...removeWrites(active), ...removeWrites(outside)]);
  });

  test("refuses a worker whose name no id may hold", async () => {
    expect(await create({ pool, name: "bad/name" })).toEqual({ status: "refused", reason: "invalid worker name" });
    expect(cloud.writes).toEqual([]);
  });

  test("cleans an ended machine and a proven orphan, leaving active, wrong-organization and legacy droplets alone", async () => {
    await create({ pool });
    await create({ pool, name: "ended" });
    const [active, ended] = firstTwo(await workers());
    const source = first(cloud.droplets);
    const org = the(source.tags, (tag) => tag.startsWith("jive-org-"));
    const scoped = the(source.tags, (tag) => tag.startsWith("jive-pool-"));
    expect(at(cloud.droplets, 1).tags).toContain(scoped);
    await t.run((ctx) => ctx.db.patch(ended._id, { state: "succeeded", endedAt: Date.now() }));
    const orphan = "jive-worker-aaaaaaaaaaaaaaaaaaaaaaaa";
    cloud.droplets.push(
      { ...source, id: 1, name: "unrelated-name", tags: ["jive-worker", org, scoped, orphan] },
      { ...source, id: 2, tags: ["jive-worker", "jive-org-other", scoped, orphan] },
      { ...source, id: 3, tags: ["jive-worker", org, orphan] },
      { ...source, id: 4, tags: ["jive-worker", org, scoped, "jive-pool-other", orphan] },
    );
    cloud.writes = [];
    expect(await get(id)).toMatchObject({ resource: { machines: 1 } });
    expect(cloud.writes).toEqual([...removeWrites(ended), "DELETE /v2/droplets/1"]);
    expect(cloud.droplets.map(({ id }) => id)).toEqual([known(active.maybeDropletId), 2, 3, 4]);
  });

  test("rechecks the unique tag for a worker inserted after the sweep read its records", async () => {
    await create({ pool });
    const active = first(await workers());
    const source = first(cloud.droplets);
    const tag = "jive-worker-bbbbbbbbbbbbbbbbbbbbbbbb";
    cloud.beforeDropletList = async () => {
      cloud.beforeDropletList = NO_PAUSE;
      await t.run(async (ctx) => {
        const fields = Struct.omit(first(await ctx.db.query("workers").withIndex("by_creation_time").take(256)), ["_id", "_creationTime"]);
        await ctx.db.insert("workers", { ...fields, worker: `${pool}/concurrent`, tag, ...NO_MACHINE });
      });
      cloud.droplets.push({ ...source, id: 7, name: "concurrent", tags: source.tags.map((one) => (one === active.tag ? tag : one)) });
    };
    cloud.writes = [];
    expect(await get(id)).toMatchObject({ status: "found" });
    expect(cloud.droplets).toHaveLength(2);
    expect(cloud.writes).toEqual([]);
  });

  test.each(["", "Decomp", "decomp/run-1", "decomp other"])(
    "that names no pool (%p) refuses every call it would scope, and nothing is swept, made or removed",
    async (configured) => {
      expect(await create({ pool })).toMatchObject({ status: "ready" });
      expect(await create({ pool: "decomp" })).toMatchObject({ status: "ready" });
      await t.run(async (ctx) => {
        for (const { _id } of await ctx.db.query("workers").withIndex("by_creation_time").take(256))
          await ctx.db.patch(_id, { deadline: Date.now() - 120_000 });
      });
      const filesystem = `${pool}/cache`;
      process.env["WORKER_SCOPED_POOL"] = configured;
      cloud.writes = [];
      cloud.dropletQueries = [];
      const call = { connection, organization: ORGANIZATION };
      const refusal = { status: "refused", reason: "DigitalOcean could not scope worker cleanup: WORKER_SCOPED_POOL must name one compute pool" };
      expect(await create({ pool, name: "run-2" })).toEqual(refusal);
      expect(await create({ name: "run-2" })).toEqual(refusal);
      expect(await get(id)).toEqual(refusal);
      expect(await list()).toEqual(refusal);
      expect(await remove()).toEqual(refusal);
      expect(await action("workers:getPlacement", { ...call, id: pool, worker: id })).toEqual(refusal);
      expect(await action("filesystems:createFresh", { ...call, id: filesystem, region: "nyc2", sizeGib: 50 })).toEqual(refusal);
      expect(await action("filesystems:getExact", { ...call, id: filesystem, shareId: "nfs-1" })).toEqual(refusal);
      expect(await action("filesystems:removeExact", { ...call, id: filesystem, shareId: "nfs-1" })).toEqual(refusal);
      expect(cloud.writes).toEqual([]);
      expect(cloud.dropletQueries).toEqual([]);
      expect(cloud.droplets).toHaveLength(2);
    },
  );

  test("placement requires a valid pool id within connection reach", async () => {
    expect(await action("workers:createBound", { connection, organization: ORGANIZATION, id: pool, owner: OWNER, spec: { ...SPEC, pool } })).toMatchObject({
      status: "ready",
    });
    first(cloud.droplets).maybeVpcId = Option.some("vpc-atl1");
    const placement = (named: string) => action("workers:getPlacement", { connection, organization: ORGANIZATION, id: named, worker: id });
    expect(await placement(pool)).toMatchObject({ status: "found", vpcId: "vpc-atl1" });

    cloud.apiCredentials.clear();
    expect(await placement(id)).toEqual({ status: "refused", reason: "that is no worker id" });
    await t.run((ctx) => ctx.db.patch(connectionIn(ctx, connection), { reach: ["decomp"] }));
    expect(await placement(pool)).toMatchObject({ status: "refused" });
    expect(cloud.apiCredentials.size).toBe(0);
  });

  test("refuses mounting an outside-pool share even when within reach, and allows mounting an in-pool share", async () => {
    cloud.shares.push(share, { ...share, id: "nfs-2", name: `jive-${pool}-cache` });
    const mount = { filesystem: `${pool}/cache`, path: "/cache", readOnly: true };
    expect(await create({ pool, filesystems: [{ ...mount, filesystem: MOUNT_ID }] })).toMatchObject({ status: "refused" });
    expect(await workers()).toEqual([]);
    expect(cloud.writes).toEqual([]);
    expect(await create({ pool, filesystems: [mount] })).toMatchObject({ status: "ready" });
    expect(cloud.writes).toEqual(startWrites);
    expect(first(cloud.droplets).userData).toContain("nfsvers=4.1,ro");
  });

  test("uses the same guard for scheduled removal, explicit removal and sweep when ownership changes", async () => {
    await create({ pool });
    const record = first(await workers());
    await t.run((ctx) => ctx.db.patch(record._id, { deadline: Date.now() - 120_000 }));
    cloud.writes = [];
    const droplet = first(cloud.droplets);
    const original = droplet.tags;
    droplet.tags = original.map((tag) => (tag === record.tag ? "jive-worker-cccccccccccccccccccccccc" : tag));
    await action("records:removeMachine", { tag: record.tag });
    expect(await remove()).toMatchObject({ status: "refused" });
    await get(id);
    droplet.tags = original;
    const firewall = first(cloud.firewalls);
    firewall.tags = ["production"];
    expect(await remove()).toMatchObject({ status: "refused" });
    firewall.tags = [record.tag];
    firewall.name = "production";
    await list();
    expect(cloud.writes).toEqual([]);
    expect(isRemoved(first(await workers()))).toBe(false);
    firewall.name = record.tag;
    await action("records:removeMachine", { tag: record.tag });
    expect(cloud.writes).toEqual(removeWrites(record));
  });

  test("a firewall may include the verified droplet ID but never an additional sibling", async () => {
    await create({ pool });
    await create({ pool: "decomp" });
    const [scoped, sibling] = firstTwo(await workers());
    const firewall = first(cloud.firewalls);
    // Put the target on the second page. Missing the page would bypass the attachment check.
    cloud.firewalls.unshift(
      ...Array.from({ length: 200 }, (_, index) => ({
        ...firewall,
        id: `other-${index}`,
        name: `other-${index}`,
        tags: ["other"],
      })),
    );
    firewall.dropletIds = [known(scoped.maybeDropletId), known(sibling.maybeDropletId)];
    cloud.writes = [];
    expect(await remove()).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    expect(isRemoved(first(await workers()))).toBe(false);
    firewall.dropletIds = [known(scoped.maybeDropletId)];
    expect(await remove()).toEqual({ status: "removed" });
    expect(cloud.writes).toEqual(removeWrites(scoped));
    expect(cloud.droplets.map(({ id }) => id)).toEqual([known(sibling.maybeDropletId)]);
  });

  test("a legacy worker survives retry and its accepted report removes only its verified machine", async () => {
    delete process.env["WORKER_SCOPED_POOL"];
    await create({ pool });
    const legacy = first(await workers());
    const droplet = first(cloud.droplets);
    const name = droplet.name;
    process.env["WORKER_SCOPED_POOL"] = pool;
    cloud.writes = [];
    expect(await create({ pool })).toMatchObject({ status: "ready", resource: { machines: 1 } });
    droplet.name = `${name}-other`;
    expect(await remove()).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    droplet.name = name;
    expect(await report(reportOf(droplet))).toEqual({ status: "accepted" });
    await t.finishAllScheduledFunctions(() => {});
    expect(cloud.writes).toEqual(removeWrites(legacy));
  });

  test("failed creation cleans up only the worker's verified firewall and tag", async () => {
    cloud.maybeFailing = Option.some("POST /v2/droplets");
    expect(await create({ pool })).toMatchObject({ status: "refused" });
    const record = first(await workers());
    expect(cloud.writes).toEqual([...startWrites, `DELETE /v2/firewalls/${known(record.maybeFirewallId)}`, `DELETE /v2/tags/${record.tag}`]);
    expect(isRemoved(record)).toBe(true);
  });
});

describe("scoped filesystem proof", () => {
  const pool = "jive-compute-test";
  const id = `${pool}/filesystem-proof`;
  const createFresh = () => action("filesystems:createFresh", { connection, organization: ORGANIZATION, id, region: "nyc2", sizeGib: 50 });
  const foreignShare = {
    id: "50000000-0000-4000-8000-000000000001",
    name: "jive-jive-compute-test-filesystem-proof",
    region: "nyc2",
    sizeGib: 50,
    status: "ACTIVE",
    maybeHost: Option.some("10.10.0.6"),
    mountPath: "/foreign",
    vpcIds: ["vpc-nyc2"],
  };
  const target = (shareId: string, filesystemId = id) => ({ connection, organization: ORGANIZATION, id: filesystemId, shareId });
  const receipts = () => t.run((ctx) => ctx.db.query("freshShares").withIndex("by_creation_time").take(256));

  beforeEach(async () => {
    process.env["WORKER_SCOPED_POOL"] = pool;
    await t.run((ctx) => ctx.db.patch(connectionIn(ctx, connection), { reach: [pool] }));
  });

  test.each([
    { timing: "already exists", duringCreate: false, status: 409 },
    { timing: "appears during the POST", duringCreate: true, status: 409 },
    { timing: "is returned with HTTP 200", duringCreate: true, status: 200 },
  ])("refuses ownership when a share $timing", async ({ duringCreate, status }) => {
    cloud.existingShareReplyStatus = status;
    if (duringCreate)
      cloud.beforeShareCreate = () => {
        cloud.shares.push({ ...foreignShare });
      };
    else cloud.shares.push({ ...foreignShare });
    expect(await createFresh()).toMatchObject({ status: "refused" });
    expect(await receipts()).toEqual([]);
    expect(await action("filesystems:removeExact", target(foreignShare.id))).toMatchObject({ status: "refused" });
    expect(cloud.shares).toEqual([foreignShare]);
    expect(cloud.writes).toEqual(["POST /v2/nfs"]);
  });

  test("createFresh refuses an opaque share UUID as id", async () => {
    const foreignCreate = await action("filesystems:createFresh", {
      connection,
      organization: ORGANIZATION,
      id: foreignShare.id,
      region: "nyc2",
      sizeGib: 50,
    });
    expect(foreignCreate).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
  });

  test("uses the recorded identity for readback (by canonical name and by share UUID) and never removes a same-name replacement", async () => {
    const answer = await createFresh();
    expect(answer).toMatchObject({ status: "created", region: "nyc2" });
    const shareId = createdShare(answer);
    const original = first(cloud.shares);
    expect(shareId).toBe(original.id);
    expect(await receipts()).toMatchObject([{ connection, organization: ORGANIZATION, holder: ORGANIZATION, filesystem: id, shareId }]);
    expect(await action("filesystems:getExact", target(shareId))).toMatchObject({ status: "found", ready: false, vpcIds: ["vpc-nyc2"] });
    // Accepting the NFS share UUID directly as `id` works too, while mismatched UUIDs are refused.
    expect(await action("filesystems:getExact", target(shareId, shareId))).toMatchObject({ status: "found", ready: false, vpcIds: ["vpc-nyc2"] });
    expect(await action("filesystems:getExact", target(shareId, foreignShare.id))).toMatchObject({ status: "refused" });
    // Compatible with pre-0.9.0 receipts that recorded a legacy holder string.
    await t.run(async (ctx) => {
      const stored = first(await ctx.db.query("freshShares").withIndex("by_creation_time").take(256));
      await ctx.db.patch(stored._id, { holder: "organization:acme" });
    });
    expect(await action("filesystems:getExact", target(shareId, shareId))).toMatchObject({ status: "found", ready: false, vpcIds: ["vpc-nyc2"] });

    // Reach is enforced on UUID lookups too.
    await t.run((ctx) => ctx.db.patch(connectionIn(ctx, connection), { reach: ["other"] }));
    cloud.apiCredentials.clear();
    expect(await action("filesystems:getExact", target(shareId, shareId))).toMatchObject({ status: "refused" });
    expect(await action("filesystems:removeExact", target(shareId, shareId))).toMatchObject({ status: "refused" });
    expect(cloud.apiCredentials.size).toBe(0);
    await t.run((ctx) => ctx.db.patch(connectionIn(ctx, connection), { reach: [pool] }));

    cloud.maybeShareReadback = Option.some({ ...foreignShare, status: "DELETED" });
    expect(await action("filesystems:getExact", target(shareId))).toMatchObject({ status: "refused" });
    expect(await action("filesystems:removeExact", target(shareId))).toMatchObject({ status: "refused" });
    expect(cloud.shares).toEqual([original]);
    cloud.maybeShareReadback = Option.none();
    cloud.shares = [{ ...foreignShare }];
    expect(await action("filesystems:getExact", target(shareId))).toEqual({ status: "missing" });
    expect(await action("filesystems:removeExact", target(shareId))).toEqual({ status: "missing" });
    expect(cloud.shares).toEqual([foreignShare]);
    expect(cloud.writes).toEqual(["POST /v2/nfs"]);
  });

  test("a share DigitalOcean calls deleted is missing", async () => {
    const shareId = createdShare(await createFresh());
    cloud.maybeShareReadback = Option.some({ ...first(cloud.shares), status: "DELETED" });
    cloud.writes = [];
    expect(await action("filesystems:getExact", target(shareId))).toEqual({ status: "missing" });
    expect(await action("filesystems:removeExact", target(shareId))).toEqual({ status: "missing" });
    expect(cloud.writes).toEqual([]);
  });

  test("a new share DigitalOcean made elsewhere, or that already has a record, gets none", async () => {
    cloud.existingShareReplyStatus = 201;
    cloud.shares.push({ ...foreignShare, region: "atl1" });
    expect(await createFresh()).toMatchObject({ status: "refused", reason: expect.stringContaining("did not return a new share with the requested identity") });
    expect(await receipts()).toEqual([]);
    cloud.shares = [];
    expect(await createFresh()).toMatchObject({ status: "created" });
    expect(await createFresh()).toMatchObject({ status: "refused", reason: "the returned share already has a creation record" });
    expect(await receipts()).toHaveLength(1);
  });

  test("refuses the receipt on a second connection to the same team", async () => {
    const shareId = createdShare(await createFresh());
    const shared = connectedAs(
      await action("connection:connectShared", {
        owner: "sam",
        uses: [{ organization: ORGANIZATION, reach: [pool] }],
        blob: consent({ code: SHARED_CODE }),
        requested: EVERY_RESOURCE_TYPE,
      }),
    );
    cloud.apiCredentials.clear();
    const targetOnShared = { ...target(shareId), connection: shared };
    expect(await action("filesystems:getExact", targetOnShared)).toMatchObject({ status: "refused" });
    expect(await action("filesystems:removeExact", targetOnShared)).toMatchObject({ status: "refused" });
    expect(cloud.apiCredentials.size).toBe(0);
    expect(cloud.shares).toHaveLength(1);
  });

  test("reads the bound worker's exact region and VPC and removes the recorded share by UUID", async () => {
    const shareId = createdShare(await createFresh());
    first(cloud.shares).status = "ACTIVE";
    const worker = `${pool}/${SPEC.name}`;
    const call = { connection, organization: ORGANIZATION, id: pool, owner: OWNER };
    const spec = { ...SPEC, pool, filesystems: [{ filesystem: id, path: "/proof", readOnly: true, immutableId: shareId }] };
    expect(await action("workers:createBound", { ...call, spec })).toMatchObject({ status: "ready" });
    const placement = await action("workers:getPlacement", { connection, organization: ORGANIZATION, id: pool, worker });
    const filesystem = await action("filesystems:getExact", target(shareId));
    expect(filesystem).toMatchObject({ status: "found", shareId, region: "nyc2", vpcIds: ["vpc-nyc2"], ready: true });
    const droplet = first(cloud.droplets);
    expect(placement).toEqual({ status: "found", dropletId: droplet.id, region: "nyc2", vpcId: "vpc-nyc2" });
    droplet.region = "atl1";
    expect(await action("workers:getPlacement", { connection, organization: ORGANIZATION, id: pool, worker })).toMatchObject({ status: "refused" });
    droplet.region = "nyc2";
    const { maybeVpcId } = droplet;
    for (const maybeMissing of [Option.none(), Option.some("")]) {
      droplet.maybeVpcId = maybeMissing;
      expect(await action("workers:getPlacement", { connection, organization: ORGANIZATION, id: pool, worker })).toMatchObject({ status: "refused" });
    }
    droplet.maybeVpcId = maybeVpcId;
    expect(await action("workers:removeBound", { ...call, worker })).toEqual({ status: "removed" });
    cloud.shares.push({ ...foreignShare, name: "keep-this-share" });
    expect(await action("filesystems:removeExact", target(shareId, shareId))).toEqual({ status: "removed" });
    expect(await action("filesystems:getExact", target(shareId, shareId))).toEqual({ status: "missing" });
    expect(cloud.shares).toEqual([{ ...foreignShare, name: "keep-this-share" }]);
    expect(cloud.writes.filter((call) => call.startsWith("DELETE /v2/nfs/"))).toEqual([`DELETE /v2/nfs/${shareId}`]);
  });

  test("refuses without reaching DigitalOcean when the mount is configured for another pool", async () => {
    const shareId = createdShare(await createFresh());
    cloud.writes = [];
    process.env["WORKER_SCOPED_POOL"] = "another-pool";
    cloud.apiCredentials.clear();
    expect(await createFresh()).toMatchObject({ status: "refused", reason: expect.stringContaining("requires the configured worker pool") });
    for (const operation of ["filesystems:getExact", "filesystems:removeExact"]) {
      expect(await action(operation, target(shareId))).toEqual({
        status: "refused",
        reason: "an exact filesystem operation requires the configured worker pool",
      });
    }
    expect(await action("workers:getPlacement", { connection, organization: ORGANIZATION, id: pool, worker: `${pool}/run-1` })).toEqual({
      status: "refused",
      reason: "worker placement requires the configured worker pool",
    });
    expect(cloud.apiCredentials.size).toBe(0);
    expect(cloud.writes).toEqual([]);
  });
});

describe("filesystems", () => {
  test("resolve maps canonical filesystem names to DigitalOcean NFS share UUIDs, and workers.resolve returns the canonical worker ID", async () => {
    cloud.shares.push({ ...share });
    expect(await action("filesystems:resolve", { connection, organization: ORGANIZATION, name: MOUNT_ID })).toEqual({
      status: "resolved",
      immutableId: share.id,
    });
    expect(await action("filesystems:resolve", { connection, organization: ORGANIZATION, name: "decomp/missing" })).toEqual({ status: "not_found" });
    cloud.apiCredentials.clear();
    expect(await action("filesystems:resolve", { connection, organization: ORGANIZATION, name: "billing/secret" })).toMatchObject({ status: "refused" });
    expect(await action("filesystems:resolve", { connection, organization: ORGANIZATION, name: "not-a-filesystem" })).toMatchObject({ status: "refused" });
    expect(cloud.apiCredentials.size).toBe(0);

    expect(await action("workers:resolve", { connection, organization: ORGANIZATION, name: "decomp/run-1" })).toEqual({
      status: "resolved",
      immutableId: "decomp/run-1",
    });
    expect(await action("workers:resolve", { connection, organization: ORGANIZATION, name: "billing/run-1" })).toMatchObject({ status: "refused" });
  });

  test("get, update and remove accept NFS share UUIDs directly and enforce connection reach on the resolved share", async () => {
    const shareUuid = "40000000-0000-4000-8000-000000001001";
    const outOfReachUuid = "40000000-0000-4000-8000-000000001002";
    const unmanagedUuid = "40000000-0000-4000-8000-000000001003";
    const missingUuid = "40000000-0000-4000-8000-999999999999";
    cloud.shares.push(
      { ...share, id: shareUuid },
      { ...share, id: outOfReachUuid, name: "jive-billing-secret" },
      { ...share, id: unmanagedUuid, name: "unmanaged-share" },
    );

    // Reading, growing, and removing an in-reach share by UUID.
    expect(await action("filesystems:get", { connection, organization: ORGANIZATION, id: shareUuid })).toEqual({
      status: "found",
      resource: { id: MOUNT_ID, pool: "decomp", name: "compiler-cache", sizeGib: 50, region: "atl1", state: "ready" },
    });
    expect(await action("filesystems:get", { connection, organization: ORGANIZATION, id: missingUuid })).toEqual({ status: "missing" });
    expect(await action("filesystems:update", { connection, organization: ORGANIZATION, id: shareUuid, changes: { sizeGib: 50 } })).toMatchObject({
      status: "ready",
      resource: { id: MOUNT_ID, sizeGib: 50 },
    });
    expect(await action("filesystems:update", { connection, organization: ORGANIZATION, id: shareUuid, changes: { sizeGib: 40 } })).toMatchObject({
      status: "refused",
    });
    expect(await action("filesystems:update", { connection, organization: ORGANIZATION, id: shareUuid, changes: { sizeGib: 100 } })).toMatchObject({
      status: "inProgress",
    });
    expect(first(cloud.shares).sizeGib).toBe(100);

    // Out-of-reach and unmanaged shares are refused on get, update, and remove without mutating DigitalOcean.
    cloud.writes = [];
    for (const blockedId of [outOfReachUuid, unmanagedUuid]) {
      expect(await action("filesystems:get", { connection, organization: ORGANIZATION, id: blockedId })).toMatchObject({ status: "refused" });
      expect(await action("filesystems:update", { connection, organization: ORGANIZATION, id: blockedId, changes: { sizeGib: 200 } })).toMatchObject({
        status: "refused",
      });
      expect(await action("filesystems:remove", { connection, organization: ORGANIZATION, id: blockedId })).toMatchObject({ status: "refused" });
    }
    expect(cloud.writes).toEqual([]);

    expect(await action("filesystems:remove", { connection, organization: ORGANIZATION, id: shareUuid })).toEqual({ status: "removed" });
    expect(cloud.shares.map(({ id }) => id)).toEqual([outOfReachUuid, unmanagedUuid]);
  });

  test("a shared connection to the same team uses its own credential and reach when mounting a share", async () => {
    process.env["WORKER_SCOPED_POOL"] = SPEC.pool;
    cloud.shares.push({ ...share });
    const selected = connectedAs(
      await action("connection:connectShared", {
        owner: "sam",
        uses: [{ organization: ORGANIZATION, reach: [SPEC.pool] }],
        blob: consent({ code: SHARED_CODE }),
        requested: EVERY_RESOURCE_TYPE,
      }),
    );
    expect(selected).not.toBe(connection);
    expect(await query("connection:forOrganization", { organization: ORGANIZATION })).toMatchObject([
      { connection, account: { id: "team-uuid" } },
      { connection: selected, account: { id: "team-uuid" } },
    ]);

    cloud.apiCredentials.clear();
    const spec = { ...SPEC, name: "shared-mount", filesystems: [{ filesystem: MOUNT_ID, path: "/cache" }] };
    const answer = await action("workers:create", { connection: selected, organization: ORGANIZATION, spec });
    expect(answer).toMatchObject({ status: "ready", resource: { id: `${SPEC.pool}/shared-mount`, state: "starting", machines: 1 } });
    expect([...cloud.apiCredentials]).toEqual(["shared"]);
    expect(cloud.droplets).toHaveLength(1);
    expect(first(cloud.droplets).userData.includes("type=volume,source=jive-volume-0,target=/cache")).toBe(true);
  });

  test("a worker mounts a ready share in the share's region and VPC, with NFS to its host and nothing else", async () => {
    expect(
      await action("filesystems:create", {
        connection,
        organization: ORGANIZATION,
        spec: { pool: "decomp", name: "compiler-cache", sizeGib: 50, region: "nyc2" },
      }),
    ).toMatchObject({ status: "ready", resource: { id: "decomp/compiler-cache", state: "creating" } });
    expect(await create({ filesystems: [{ filesystem: "decomp/compiler-cache", path: "/cache" }] })).toMatchObject({ status: "refused" });
    first(cloud.shares).status = "ACTIVE";
    expect(await create({ filesystems: [{ filesystem: "decomp/compiler-cache", path: "/cache" }] })).toMatchObject({ status: "ready" });
    const droplet = first(cloud.droplets);
    expect(droplet).toMatchObject({ region: "nyc2", maybeVpcId: Option.some("vpc-nyc2") });
    expect(droplet.userData).toContain("o=addr=10.10.0.5,nfsvers=4.1,rw");
    expect(droplet.userData).toContain("type=volume,source=jive-volume-0,target=/cache");
    expect(first(cloud.firewalls).outbound).toContainEqual({ protocol: "tcp", ports: "2049", destinations: { addresses: ["10.10.0.5/32"] } });
  });

  test("a worker may not mount a share that is active but has no address yet", async () => {
    cloud.shares.push({ ...share, maybeHost: Option.none() });
    expect(await create({ filesystems: [{ filesystem: MOUNT_ID, path: "/cache" }] })).toMatchObject({
      status: "refused",
      reason: `the filesystem ${MOUNT_ID} isn't ready`,
    });
    expect(cloud.writes).toEqual([]);
  });

  test("a worker's filesystems must all be in one region", async () => {
    const other = "decomp/other";
    cloud.shares.push({ ...share }, { ...share, id: "nfs-2", name: "jive-decomp-other", region: "nyc2" });
    expect(
      await create({
        filesystems: [
          { filesystem: MOUNT_ID, path: "/cache" },
          { filesystem: other, path: "/other" },
        ],
      }),
    ).toMatchObject({ status: "refused", reason: "a worker's filesystems must all be in one region" });
    expect(cloud.writes).toEqual([]);
  });

  test("isn't made in a region with no default network", async () => {
    const answer = await action("filesystems:create", {
      connection,
      organization: ORGANIZATION,
      spec: { pool: "decomp", name: "far", sizeGib: 50, region: "ams3" },
    });
    expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining("ams3 has no default VPC network yet") });
    expect(cloud.writes).toEqual([]);
  });

  test("a worker may not mount a share outside the connection's reach", async () => {
    cloud.shares.push({ ...share, name: "jive-billing-cache" });
    expect(await create({ filesystems: [{ filesystem: "billing/cache", path: "/cache" }] })).toMatchObject({ status: "refused" });
    expect(await create({ filesystems: [{ filesystem: "billing/cache", path: "/cache", readOnly: true }] })).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    expect(cloud.droplets).toEqual([]);
  });

  test("grows and is never shrunk, and is removed", async () => {
    const call = { connection, organization: ORGANIZATION };
    await action("filesystems:create", { ...call, spec: { pool: "decomp", name: "compiler-cache", sizeGib: 50, region: "atl1" } });
    expect(await action("filesystems:update", { ...call, id: "decomp/compiler-cache", changes: { sizeGib: 40 } })).toMatchObject({ status: "refused" });
    expect(await action("filesystems:update", { ...call, id: "decomp/compiler-cache", changes: { sizeGib: 100 } })).toMatchObject({ status: "inProgress" });
    expect(first(cloud.shares).sizeGib).toBe(100);
    expect(await action("filesystems:list", { ...call, parent: { pool: "decomp" } })).toMatchObject({
      status: "listed",
      resources: [{ id: "decomp/compiler-cache", sizeGib: 100 }],
    });
    expect(await action("filesystems:remove", { ...call, id: "decomp/compiler-cache" })).toEqual({ status: "removed" });
    expect(cloud.shares).toEqual([]);
  });

  test("a share under DigitalOcean's smallest isn't made", async () => {
    const answer = await action("filesystems:create", {
      connection,
      organization: ORGANIZATION,
      spec: { pool: "decomp", name: "small", sizeGib: 10, region: "atl1" },
    });
    expect(answer).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
  });
});

// Register the actual NFS options without attaching the fake endpoint. Run the generated worker commands
// on one local Docker volume so the second worker can read the first worker's output.
test.if(Option.contains(Option.fromUndefinedOr(process.env["GITHUB_ACTIONS"]), "true"))(
  "Docker accepts the NFS arguments and enforces worker writes by mount mode",
  async () => {
    cloud.shares.push({ ...share });
    const volume = "jive-ci-" + crypto.randomUUID();
    const driver = volume + "-nfs";
    try {
      for (const mode of [
        { name: "writer", mount: {}, access: "rw", command: "echo original > /cache/input && cat /cache/input" },
        {
          name: "reader",
          mount: { readOnly: true },
          access: "ro",
          command: "cat /cache/input; if touch /cache/forbidden; then exit 1; fi; test ! -e /cache/forbidden; cat /cache/input",
        },
      ]) {
        expect(
          await create({
            name: mode.name,
            image: "busybox:1.37.0",
            command: ["sh", "-ec", mode.command],
            filesystems: [{ filesystem: MOUNT_ID, path: "/cache", ...mode.mount }],
          }),
        ).toMatchObject({ status: "ready" });
        const lines = last(cloud.droplets).userData.split("\n");
        const register = the(lines, (line) => line.startsWith("docker volume create "));
        const run = the(lines, (line) => line.includes(" docker run "));
        expect(register).toContain(" jive-volume-0 ");
        expect(run).toContain("source=jive-volume-0,target=/cache");
        await $`bash -eu -c ${register.replace("jive-volume-0", driver)}`;
        const options = await $`docker volume inspect -f '{{.Options.type}} {{.Options.o}} {{.Options.device}}' ${driver}`.text();
        expect(options.trim()).toBe(`nfs4 addr=${known(share.maybeHost)},nfsvers=4.1,${mode.access} :${share.mountPath}`);
        await $`docker volume rm ${driver}`.quiet();
        const invocation = run.replace("jive-volume-0", volume).replace("/run/jive/task.env", "/dev/null").replace(' >> "$LOG"', "");
        const output = await $`bash -eu -c ${"remaining=90; " + invocation}`.text();
        expect(output).toContain("original");
        if (mode.access === "ro") expect(output).toContain("Read-only file system");
      }
    } finally {
      await $`docker volume rm ${driver} ${volume}`.quiet().nothrow();
    }
  },
  180_000,
);

describe("upgrading a mounted connector in place", () => {
  const migrate = (args: { connection: string; organization: string }) => mutation("connection:migrateFilesystems", args);
  const snapshot = () =>
    t.run(async (ctx) => ({
      connections: await ctx.db.query("connections").withIndex("by_creation_time").take(256),
      grants: await ctx.db.query("grants").withIndex("by_creation_time").take(256),
      uses: await ctx.db.query("connectionUses").withIndex("by_creation_time").take(256),
      workers: await ctx.db.query("workers").withIndex("by_creation_time").take(256),
      scheduled: await ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256),
    }));

  // Reconstruct the old stored `compute.volume` selection without touching grants.
  const storeOldNames = (connectionId: string) =>
    t.run(async (ctx) => {
      const id = connectionIn(ctx, connectionId);
      const maybeResources = Option.fromUndefinedOr(known(Option.fromNullOr(await ctx.db.get(id))).resources);
      if (Option.isSome(maybeResources)) {
        await ctx.db.patch(id, {
          resources: maybeResources.value.map((ref) => (ref.resourceType === "filesystem" ? { ...ref, resourceType: "volume" } : ref)),
        });
      }
    });

  const insertLegacyGrant = (connectionId: string, resourceType: string, instance: string) =>
    t.run((ctx) =>
      ctx.db.insert("grants", {
        connection: connectionIn(ctx, connectionId),
        holder: OWNER,
        organization: ORGANIZATION,
        resourceType,
        instance,
        permission: "mount",
        names: "resource",
      }),
    );

  test("migrateFilesystems updates row.resources without touching legacy grants and preserves active workers", async () => {
    cloud.shares.push({ ...share });
    const filesystems = [{ filesystem: MOUNT_ID, path: "/cache", immutableId: share.id }];
    expect(await create({ filesystems })).toMatchObject({ status: "ready" });
    const body = reportOf(first(cloud.droplets));
    await insertLegacyGrant(connection, "volume", MOUNT_ID);
    const expected = await snapshot();
    await storeOldNames(connection);
    cloud.writes = [];
    const owner = { connection, organization: ORGANIZATION };
    expect(await migrate(owner)).toEqual({ grants: 0, resources: 1 });
    expect(await migrate(owner)).toEqual({ grants: 0, resources: 0 });
    expect(await snapshot()).toEqual(expected);
    // Legacy grants rows are untouched by migrateFilesystems (drained separately by clearGrants).
    expect((await snapshot()).grants).toMatchObject([{ resourceType: "volume", instance: MOUNT_ID }]);
    expect(await query("connection:forOrganization", { organization: ORGANIZATION })).toMatchObject([{ connection, resources: [WORKER, FILESYSTEM] }]);
    expect(await action("filesystems:get", { connection, organization: ORGANIZATION, id: MOUNT_ID })).toMatchObject({
      status: "found",
      resource: { id: MOUNT_ID },
    });
    expect(await create({ filesystems })).toMatchObject({ status: "ready", resource: { id: "decomp/run-1" } });
    expect(cloud.droplets).toHaveLength(1);
    expect(cloud.writes).toEqual([]);
    expect(await create({ name: "reader", filesystems: [{ ...first(filesystems), readOnly: true }] })).toMatchObject({ status: "ready" });
    const script = last(cloud.droplets).userData;
    expect(script).toContain("--opt 'o=addr=10.10.0.5,nfsvers=4.1,ro' --opt 'device=:/123456/old-share-uuid'");
    expect(script).toContain("'--mount' 'type=volume,source=jive-volume-0,target=/cache,readonly,volume-nocopy'");
    expect(cloud.shares).toEqual([share]);
    expect(cloud.writes.filter((call) => call.includes("/nfs"))).toEqual([]);
    expect(await report(body)).toEqual({ status: "accepted" });
  });

  test("clearGrants drains legacy rows from the deprecated grants table in bounded batches", async () => {
    await insertLegacyGrant(connection, "volume", "decomp/a");
    await insertLegacyGrant(connection, "filesystem", "decomp/b");
    await insertLegacyGrant(connection, "worker", "decomp/c");
    expect(await mutation("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 2, done: false });
    expect(await mutation("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 1, done: true });
    expect(await mutation("connection:clearGrants", {})).toEqual({ deleted: 0, done: true });
    expect((await snapshot()).grants).toEqual([]);
  });

  test.each([
    { name: "implicit legacy selection", implicit: true, status: "found" },
    { name: "worker-only selection", implicit: false, status: "refused" },
  ])("retains the $name", async ({ implicit, status }) => {
    cloud.shares.push({ ...share });
    await t.run(async (ctx) => {
      const id = connectionIn(ctx, connection);
      const row = Struct.omit(known(Option.fromNullOr(await ctx.db.get(id))), ["resources"]);
      await ctx.db.replace(id, implicit ? row : { ...row, resources: [WORKER] });
    });
    const expected = await snapshot();
    await storeOldNames(connection);
    expect(await migrate({ connection, organization: ORGANIZATION })).toEqual({ resources: 0, grants: 0 });
    expect(await snapshot()).toEqual(expected);
    expect(await action("filesystems:get", { connection, organization: ORGANIZATION, id: MOUNT_ID })).toMatchObject({ status });
  });

  test("only the shared owner can migrate resources, preserving separate reach per organization", async () => {
    const uses = [
      { organization: "org-a", reach: ["decomp"] },
      { organization: "org-b", reach: ["other"] },
    ];
    const shared = connectedAs(await action("connection:connectShared", { owner: "sam", uses, blob: consent({}), requested: EVERY_RESOURCE_TYPE }));
    await storeOldNames(connection);
    const expected = await snapshot();
    await storeOldNames(shared);
    const before = await snapshot();
    await expect(migrate({ connection: shared, organization: "org-a" })).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    expect(await migrate({ connection: shared, organization: "account:sam" })).toEqual({ resources: 1, grants: 0 });
    expect(await snapshot()).toEqual(expected);
    cloud.shares.push({ ...share });
    for (const { organization } of uses) {
      expect(await action("filesystems:get", { connection: shared, organization, id: MOUNT_ID })).toMatchObject({
        status: organization === "org-a" ? "found" : "refused",
      });
    }
  });

  test("refuses to merge mixed volume and filesystem selections and never exposes the old type", async () => {
    await t.run(async (ctx) => {
      const id = connectionIn(ctx, connection);
      await ctx.db.patch(id, { resources: [WORKER, { provider: "compute", resourceType: "volume" }, FILESYSTEM] });
    });
    const before = await snapshot();
    await expect(migrate({ connection, organization: ORGANIZATION })).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    const legacy = { provider: "compute", resourceType: "volume" };
    expect(await query("connection:request", { requested: [legacy] })).toMatchObject({ status: "refused" });
    expect(await query("connection:schema", {})).toEqual([
      expect.objectContaining({
        provider: WORKER.provider,
        resourceTypes: [expect.objectContaining({ name: WORKER.resourceType }), expect.objectContaining({ name: FILESYSTEM.resourceType })],
      }),
    ]);
  });

  test("connection.schema describes the compute provider and its worker and filesystem resource types with permissionCapabilities", async () => {
    const ResourceType = Schema.Struct({
      name: Schema.String,
      module: Schema.String,
      permissions: Schema.Array(Schema.String),
      maybePermissionCapabilities: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
    }).pipe(Schema.encodeKeys({ maybePermissionCapabilities: "permissionCapabilities" }));
    const Provider = Schema.Struct({
      provider: Schema.String,
      resourceTypes: Schema.Array(ResourceType),
    });
    const decoded = Schema.decodeUnknownSync(Schema.Array(Provider))(await query("connection:schema", {}));
    expect(
      decoded.map(({ provider, resourceTypes }) => ({
        provider,
        resourceTypes: resourceTypes.map(({ name, module }) => ({ name, module })),
      })),
    ).toEqual([
      {
        provider: "compute",
        resourceTypes: [
          { name: "worker", module: "workers" },
          { name: "filesystem", module: "filesystems" },
        ],
      },
    ]);
    for (const resourceType of decoded.flatMap(({ resourceTypes }) => resourceTypes)) {
      const capabilities = known(resourceType.maybePermissionCapabilities);
      expect(Object.keys(capabilities).sort()).toEqual([...resourceType.permissions].sort());
      for (const entries of Object.values(capabilities)) {
        expect(entries.length).toBeGreaterThan(0);
        expect(entries.every((entry) => entry.trim().length > 0)).toBe(true);
      }
    }
  });

  test("connection.options and connection.setupSteps expose DigitalOcean's sign-in metadata", async () => {
    expect(await query("connection:setupSteps", {})).toEqual([]);
    expect(await query("connection:options", {})).toEqual([
      {
        id: "default",
        label: "DigitalOcean account (OAuth)",
        description: "Sign in with your DigitalOcean team via OAuth.",
        canonicalType: "account",
        signInHost: "cloud.digitalocean.com",
        inputs: [{ name: "region", input: { _tag: "Choice", options: [...NFS_REGIONS] } }],
        steps: [{ kind: "oauth-pkce" }, { kind: "done" }],
      },
    ]);
  });
});

describe("the account's status", () => {
  const status = async () => first(await accounts()).status;
  const endsSoon = () =>
    t.run(async (ctx) => {
      for (const one of await ctx.db.query("connections").withIndex("by_creation_time").take(256))
        await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 });
    });
  const signInAgain = () => action("connection:connect", { organization: ORGANIZATION, reach: ["decomp"], blob: consent({}), requested: EVERY_RESOURCE_TYPE });

  test("is expired once DigitalOcean refuses the token, until the person signs in again", async () => {
    expect(await status()).toEqual({ _tag: "Connected" });
    cloud.maybeEveryCall = Option.some(() => Response.json({ id: "Unauthorized", message: "Unable to authenticate you" }, { status: 401 }));
    expect(await create()).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await status()).toEqual({ _tag: "SignInExpired" });
    cloud.maybeEveryCall = Option.none();
    expect(await signInAgain()).toMatchObject({ status: "connected", connection });
    expect(await status()).toEqual({ _tag: "Connected" });
  });

  test.each([
    { name: "HTTP 400 invalid_grant", renewalAnswer: () => Response.json({ error: "invalid_grant" }, { status: 400 }) },
    { name: "HTTP 401 invalid_request, seen for a used refresh token", renewalAnswer: () => Response.json({ error: "invalid_request" }, { status: 401 }) },
  ])("is expired once a renewal gets $name", async ({ renewalAnswer }) => {
    await endsSoon();
    cloud.maybeRenewalAnswer = Option.some(renewalAnswer);
    expect(await create()).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await status()).toEqual({ _tag: "SignInExpired" });
  });

  test.each([
    { name: "HTTP 400 invalid_request, a malformed request", renewalAnswer: () => Response.json({ error: "invalid_request" }, { status: 400 }) },
    { name: "an outage", renewalAnswer: () => new Response("unavailable", { status: 503 }) },
  ])("stays connected when a renewal gets $name", async ({ renewalAnswer }) => {
    await endsSoon();
    cloud.maybeRenewalAnswer = Option.some(renewalAnswer);
    expect(await create()).toMatchObject({ status: "refused" });
    expect(await status()).toEqual({ _tag: "Connected" });
  });

  test.each([
    {
      name: "a missing permission",
      answer: () => Response.json({ id: "Forbidden", message: "You are not authorized to perform this operation" }, { status: 403 }),
    },
    { name: "a rate limit", answer: () => Response.json({ id: "too_many_requests" }, { status: 429 }) },
    { name: "an outage", answer: () => new Response("", { status: 503 }) },
  ])("stays connected after $name", async ({ answer }) => {
    cloud.maybeEveryCall = Option.some(answer);
    expect(await create()).toMatchObject({ status: "refused" });
    expect(await status()).toEqual({ _tag: "Connected" });
  });
});

describe("persistent workers and in-place updates", () => {
  const PERSISTENT_SPEC = Struct.omit(SPEC, ["timeoutSeconds"]);
  const createPersistent = (spec: Args = {}, organization = ORGANIZATION) =>
    action("workers:create", { connection, organization, spec: { ...PERSISTENT_SPEC, ...spec } });
  const update = (id: string, changes: Args, organization = ORGANIZATION) => action("workers:update", { connection, organization, id, changes });

  test("omitting timeoutSeconds starts a persistent droplet with no deadline, no scheduled timeout removal, and keeps it alive across sweeps", async () => {
    const answer = await createPersistent({ name: "warm-1", environment: { SECRET_TOKEN: "top-secret-value" } });
    expect(answer).toMatchObject({
      status: "ready",
      resource: { id: "decomp/warm-1", image: SPEC.image, state: "starting", machines: 1, ...wire('{"exitCode":null,"output":null}') },
    });
    const record = first(await workers());
    expect(record.maybeDeadline).toEqual(Option.none());
    const droplet = first(cloud.droplets);
    expect(droplet.userData).not.toContain("DEADLINE=");
    expect(droplet.userData).not.toContain("timeout ");
    expect(droplet.userData).toContain(`docker pull '${SPEC.image}'`);
    expect(droplet.userData).toContain("docker run '--rm' '--name' 'jive-task'");

    // Environment is stored sealed in the workers table, never in plaintext.
    const rawRows = JSON.stringify(await t.run((ctx) => ctx.db.query("workers").withIndex("by_creation_time").take(256)));
    expect(rawRows).not.toContain("top-secret-value");

    // No deadline removal job is scheduled.
    const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256));
    expect(scheduled.filter(({ name }) => name === "records:removeMachine")).toEqual([]);

    // Sweeps and early removeMachine calls leave the persistent worker alive.
    await get("decomp/warm-1");
    expect(cloud.droplets).toHaveLength(1);
    cloud.requests = 0;
    await action("records:removeMachine", { tag: record.tag });
    expect(cloud.droplets).toHaveLength(1);

    // A persistent worker refuses a timedOut report, still accepts a normal exit report, or can be removed explicitly.
    const body = reportOf(droplet);
    expect(await report(body, { ...DONE, timedOut: true })).toEqual({ status: "refused" });
    expect(cloud.droplets).toHaveLength(1);
    expect(await action("workers:remove", { connection, organization: ORGANIZATION, id: "decomp/warm-1" })).toEqual({ status: "removed" });
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(cloud.tags).toEqual([]);
  });

  test("a persistent worker accepts a normal exit report and cleans up its machine", async () => {
    await createPersistent({ name: "warm-exit" });
    const body = reportOf(first(cloud.droplets));
    expect(await report(body, { ...DONE, output: "clean shutdown\n" })).toEqual({ status: "accepted" });
    await t.finishAllScheduledFunctions(() => {});
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(await get("decomp/warm-exit")).toMatchObject({
      status: "found",
      resource: { id: "decomp/warm-exit", image: SPEC.image, state: "succeeded", exitCode: 0, output: "clean shutdown\n", machines: 0 },
    });
  });

  test("a persistent bound worker mounts read-only and read-write filesystems by immutableId without scheduling a deadline", async () => {
    const readShare = { ...share, id: "nfs-ro", name: "jive-decomp-sources", mountPath: "/123456/sources" };
    cloud.shares.push(readShare, { ...share });
    const spec = {
      ...PERSISTENT_SPEC,
      name: "warm-mounted",
      filesystems: [
        { filesystem: "decomp/sources", path: "/src", readOnly: true, immutableId: readShare.id },
        { filesystem: "decomp/compiler-cache", path: "/cache", immutableId: share.id },
      ],
    };
    expect(await action("workers:createBound", { connection, organization: ORGANIZATION, id: "decomp", owner: OWNER, spec })).toMatchObject({
      status: "ready",
      resource: { id: "decomp/warm-mounted", image: SPEC.image, state: "starting", machines: 1 },
    });
    const droplet = first(cloud.droplets);
    expect(droplet.userData).not.toContain("DEADLINE=");
    expect(droplet.userData).toContain("o=addr=10.10.0.5,nfsvers=4.1,ro");
    expect(droplet.userData).toContain("target=/src,readonly,volume-nocopy");
    expect(droplet.userData).toContain("o=addr=10.10.0.5,nfsvers=4.1,rw");
    expect(droplet.userData).toContain("target=/cache'");
    const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256));
    expect(scheduled.filter(({ name }) => name === "records:removeMachine")).toEqual([]);
    expect(await action("workers:removeBound", { connection, organization: ORGANIZATION, id: "decomp", owner: OWNER, worker: "decomp/warm-mounted" })).toEqual({
      status: "removed",
    });
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
  });

  test("update rolls a persistent worker's image in place, rotates its report secret, preserves sealed environment and mounts, and updates twice", async () => {
    const readShare = { ...share, id: "nfs-ro", name: "jive-decomp-sources", mountPath: "/123456/sources" };
    cloud.shares.push(readShare, { ...share });
    await createPersistent({
      name: "warm-1",
      command: ["serve", "--port", "8080"],
      environment: { WORKER_SECRET: "keep-me-sealed" },
      filesystems: [
        { filesystem: "decomp/sources", path: "/src", readOnly: true, immutableId: readShare.id },
        { filesystem: "decomp/compiler-cache", path: "/cache", immutableId: share.id },
      ],
    });
    const originalDroplet = first(cloud.droplets);
    const originalFirewall = first(cloud.firewalls);
    const originalReport = reportOf(originalDroplet);

    const nextImage = "ghcr.io/open-empires/gate-compile:2.0.0";
    cloud.writes = [];
    const updated = await update("decomp/warm-1", { image: nextImage });
    expect(updated).toMatchObject({
      status: "ready",
      resource: { id: "decomp/warm-1", image: nextImage, state: "starting", machines: 1 },
    });
    expect(cloud.droplets).toHaveLength(1);
    const replacement = first(cloud.droplets);
    expect(replacement.id).not.toBe(originalDroplet.id);
    expect(replacement.name).toBe(originalDroplet.name);
    expect(replacement.region).toBe(originalDroplet.region);
    expect(replacement.size).toBe(originalDroplet.size);
    expect(replacement.tags).toEqual(originalDroplet.tags);
    expect(cloud.firewalls).toEqual([originalFirewall]);
    expect(cloud.writes).toEqual([`DELETE /v2/droplets/${originalDroplet.id}`, "POST /v2/droplets"]);
    expect(replacement.userData).toContain(`docker pull '${nextImage}'`);
    expect(replacement.userData).toContain("'serve' '--port' '8080'");
    expect(replacement.userData).toContain(btoa("WORKER_SECRET=keep-me-sealed"));
    expect(replacement.userData).toContain("target=/src,readonly,volume-nocopy");
    expect(replacement.userData).toContain("target=/cache'");
    expect(replacement.userData).not.toContain("DEADLINE=");

    // Old droplet's secret is invalidated; replacement droplet's secret is active.
    expect(await report(originalReport)).toEqual({ status: "refused" });
    expect(cloud.droplets).toHaveLength(1);

    // No-op update with the same image makes zero DigitalOcean writes.
    cloud.writes = [];
    expect(await update("decomp/warm-1", { image: nextImage })).toMatchObject({ status: "ready", resource: { image: nextImage } });
    expect(cloud.writes).toEqual([]);

    // Second update changes image, command, and environment together.
    const thirdImage = "ghcr.io/open-empires/gate-compile:3.0.0";
    expect(await update("decomp/warm-1", { image: thirdImage, command: ["serve", "--v3"], environment: { MODE: "v3" } })).toMatchObject({
      status: "ready",
      resource: { id: "decomp/warm-1", image: thirdImage, state: "starting", machines: 1 },
    });
    const thirdDroplet = first(cloud.droplets);
    expect(thirdDroplet.userData).toContain(`docker pull '${thirdImage}'`);
    expect(thirdDroplet.userData).toContain("'serve' '--v3'");
    expect(thirdDroplet.userData).toContain(btoa("MODE=v3"));
    expect(thirdDroplet.userData).not.toContain(btoa("WORKER_SECRET=keep-me-sealed"));

    // New droplet's report works and cleans up the machine.
    expect(await report(reportOf(thirdDroplet), { ...DONE, output: "v3 done\n" })).toEqual({ status: "accepted" });
    await t.finishAllScheduledFunctions(() => {});
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(await get("decomp/warm-1")).toMatchObject({
      status: "found",
      resource: { image: thirdImage, state: "succeeded", output: "v3 done\n", machines: 0 },
    });
  });

  test("update refuses unsafe changes, enforces saved immutableId pins, and keeps bounded deadlines", async () => {
    cloud.shares.push({ ...share });
    await create({
      name: "timed-1",
      timeoutSeconds: 600,
      filesystems: [{ filesystem: "decomp/compiler-cache", path: "/cache", immutableId: share.id }],
    });
    const originalDroplet = first(cloud.droplets);

    // Unsafe image / env are refused before touching DigitalOcean.
    cloud.writes = [];
    expect(await update("decomp/timed-1", { image: "--privileged" })).toMatchObject({ status: "refused" });
    expect(await update("decomp/timed-1", { environment: { BAD: "line1\nline2" } })).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    expect(first(cloud.droplets).id).toBe(originalDroplet.id);

    // A same-name replacement share blocks update because the saved immutableId no longer matches.
    first(cloud.shares).id = "replacement";
    expect(await update("decomp/timed-1", { image: "ghcr.io/open-empires/gate-compile:2.0.0" })).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    first(cloud.shares).id = share.id;

    // Updating a bounded worker keeps its original deadline unchanged.
    const beforeDeadline = known(first(await workers()).maybeDeadline);
    expect(await update("decomp/timed-1", { image: "ghcr.io/open-empires/gate-compile:2.0.0" })).toMatchObject({
      status: "ready",
      resource: { id: "decomp/timed-1", image: "ghcr.io/open-empires/gate-compile:2.0.0" },
    });
    expect(known(first(await workers()).maybeDeadline)).toBe(beforeDeadline);
    expect(first(cloud.droplets).userData).toContain(`DEADLINE=${Math.floor(beforeDeadline / 1000)}`);

    // Ended workers cannot be updated.
    await action("workers:remove", { connection, organization: ORGANIZATION, id: "decomp/timed-1" });
    expect(await update("decomp/timed-1", { image: "ghcr.io/open-empires/gate-compile:3.0.0" })).toMatchObject({ status: "refused" });
  });

  test("update restores secret if old droplet deletion fails, and cleans up firewall and tag if replacement creation fails", async () => {
    await createPersistent({ name: "warm-fail" });
    const originalDroplet = first(cloud.droplets);
    const originalReport = reportOf(originalDroplet);

    // Failure during DELETE leaves the worker intact and able to report.
    cloud.maybeFailing = Option.some(`DELETE /v2/droplets/${originalDroplet.id}`);
    expect(await update("decomp/warm-fail", { image: "ghcr.io/open-empires/gate-compile:2.0.0" })).toMatchObject({ status: "refused" });
    cloud.maybeFailing = Option.none();
    expect(cloud.droplets.map(({ id }) => id)).toEqual([originalDroplet.id]);
    expect(first(await workers()).provisioning).toBe(false);

    // Failure during replacement POST removes the firewall and tag so no cloud resources leak.
    cloud.maybeFailing = Option.some("POST /v2/droplets");
    expect(await update("decomp/warm-fail", { image: "ghcr.io/open-empires/gate-compile:2.0.0" })).toMatchObject({ status: "refused" });
    cloud.maybeFailing = Option.none();
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(cloud.tags).toEqual([]);
    expect(isRemoved(first(await workers()))).toBe(true);
    expect(await report(originalReport)).toEqual({ status: "refused" });
  });

  test("update refuses pre-0.6.0 workers without saved launch configuration and preserves cross-team isolation", async () => {
    await createPersistent({ name: "legacy-warm" });
    const record = first(await workers());
    await t.run(async (ctx) => {
      const { _id, _creationTime, ...row } = first(await ctx.db.query("workers").withIndex("by_creation_time").take(256));
      await ctx.db.replace(_id, Struct.omit(row, ["launchConfig"]));
    });
    expect(await update("decomp/legacy-warm", { image: "ghcr.io/open-empires/gate-compile:2.0.0" })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("cannot be updated in place"),
    });
    expect(first(cloud.droplets).id).toBe(known(record.maybeDropletId));

    // Another team's connection cannot update this team's worker.
    const otherTeam = connectedAs(
      await action("connection:connect", {
        organization: ORGANIZATION,
        reach: ["decomp"],
        blob: consent({ code: OTHER_CODE }),
        requested: EVERY_RESOURCE_TYPE,
      }),
    );
    expect(
      await action("workers:update", {
        connection: otherTeam,
        organization: ORGANIZATION,
        id: "decomp/legacy-warm",
        changes: { image: "ghcr.io/open-empires/gate-compile:2.0.0" },
      }),
    ).toMatchObject({ status: "refused" });
  });
});

describe("a filesystem the organization's deploy sets up", () => {
  const DECLARED = { sizeGib: 100, region: "atl1" };
  const setUp = (args: Args = {}) => action("filesystems:setup", { connection, organization: ORGANIZATION, id: MOUNT_ID, ...DECLARED, ...args });
  const Made = Schema.Struct({ status: Schema.Literal("ready"), resource: Schema.Struct({ immutableId: Schema.String }) });
  /** The immutable id a `ready` answer names, or a failure that says the answer isn't one. */
  const madeId = (answer: unknown): string => Schema.decodeUnknownSync(Made)(answer).resource.immutableId;
  const posts = () => cloud.writes.filter((write) => write === "POST /v2/nfs");

  test("is made once, as declared, and answered with its share's id; a repeated deploy finds it and makes no second one", async () => {
    const made = await setUp();
    const resource = { id: MOUNT_ID, pool: "decomp", name: "compiler-cache", sizeGib: 100, region: "atl1", state: "creating" };
    expect(made).toEqual({ status: "ready", resource: { ...resource, immutableId: first(cloud.shares).id } });
    expect(cloud.shares).toMatchObject([{ name: "jive-decomp-compiler-cache", region: "atl1", sizeGib: 100, vpcIds: ["vpc-atl1"] }]);
    for (const state of ["CREATING", "ACTIVE"]) {
      first(cloud.shares).status = state;
      expect(madeId(await setUp())).toBe(madeId(made));
    }
    expect(cloud.shares).toHaveLength(1);
    expect(posts()).toEqual(["POST /v2/nfs"]);
  });

  test("after a lost answer, finds the share the earlier POST made, and makes no second one", async () => {
    // A share an earlier deploy's POST made, whose answer never reached it.
    cloud.shares.push({ ...share, sizeGib: 100 });
    expect(madeId(await setUp())).toBe(share.id);
    // A POST that fails though the share was made, or that another deploy's POST raced: the share listed after it is answered.
    cloud.shares = [];
    cloud.beforeShareCreate = () => {
      cloud.shares.push({ ...share, sizeGib: 100 });
    };
    expect(madeId(await setUp())).toBe(share.id);
    expect(cloud.shares).toHaveLength(1);
    expect(posts()).toEqual(["POST /v2/nfs"]);
  });

  test("a POST that fails and made nothing is refused, and the next deploy makes the share", async () => {
    cloud.maybeFailing = Option.some("POST /v2/nfs");
    expect(await setUp()).toMatchObject({ status: "refused" });
    expect(cloud.shares).toEqual([]);
    cloud.maybeFailing = Option.none();
    expect(madeId(await setUp())).toBe(first(cloud.shares).id);
    expect(cloud.shares).toHaveLength(1);
  });

  test.each([
    {
      name: "several shares have its name",
      shares: [{ ...share }, { ...share, id: "nfs-2", region: "nyc2" }],
      reason: "DigitalOcean has 2 shares named jive-decomp-compiler-cache, so which one is decomp/compiler-cache can't be told",
    },
    {
      name: "its share is in another region",
      shares: [{ ...share, sizeGib: 100, region: "nyc2" }],
      reason: "the share for decomp/compiler-cache is in nyc2, not in atl1 as declared, and no share is moved",
    },
    {
      name: "its share is smaller than declared",
      shares: [{ ...share }],
      reason: "the share for decomp/compiler-cache has 50 GiB, less than the 100 GiB declared: grow it with update",
    },
    {
      name: "DigitalOcean failed to make its share",
      shares: [{ ...share, sizeGib: 100, status: "FAILED" }],
      reason: "DigitalOcean failed to make the share for decomp/compiler-cache",
    },
  ])("is refused, making or changing nothing, where $name", async ({ shares, reason }) => {
    cloud.shares.push(...shares);
    expect(await setUp()).toEqual({ status: "refused", reason });
    expect(cloud.shares).toEqual(shares);
    expect(cloud.writes).toEqual([]);
  });

  test("is refused, making nothing, where the shares can't be listed", async () => {
    cloud.maybeFailing = Option.some("GET /v2/nfs");
    expect(await setUp()).toMatchObject({ status: "refused" });
    expect(cloud.shares).toEqual([]);
    expect(cloud.writes).toEqual([]);
  });

  test.each([
    { name: "without a size", declared: { region: "atl1" } },
    { name: "without a region", declared: { sizeGib: 100 } },
  ])("makes nothing $name", async ({ declared }) => {
    await expect(action("filesystems:setup", { connection, organization: ORGANIZATION, id: MOUNT_ID, ...declared })).rejects.toThrow();
    expect(cloud.shares).toEqual([]);
    expect(cloud.writes).toEqual([]);
  });

  test.each([
    { name: "smaller than DigitalOcean makes one", args: { sizeGib: 10 }, reason: "a DigitalOcean share is at least 50 GiB" },
    { name: "in a region with no default VPC", args: { region: "sfo3" }, reason: "sfo3 has no default VPC network yet, so no share can be made there" },
  ])("is refused, making nothing, $name", async ({ args, reason }) => {
    expect(await setUp(args)).toEqual({ status: "refused", reason });
    expect(cloud.shares).toEqual([]);
    expect(posts()).toEqual([]);
  });

  test("is refused, asking DigitalOcean nothing, outside the connection's reach", async () => {
    cloud.apiCredentials.clear();
    expect(await setUp({ id: "billing/cache" })).toMatchObject({ status: "refused" });
    expect(cloud.apiCredentials.size).toBe(0);
    expect(cloud.shares).toEqual([]);
  });

  test("with a test pool configured, makes shares only in that pool", async () => {
    process.env["WORKER_SCOPED_POOL"] = "jive-compute-test";
    expect(await setUp()).toEqual({ status: "refused", reason: "this connector makes filesystems only in the pool jive-compute-test" });
    expect(cloud.writes).toEqual([]);
  });

  test("never resizes, moves or removes a share it finds", async () => {
    cloud.shares.push({ ...share, sizeGib: 200 });
    expect(madeId(await setUp())).toBe(share.id);
    expect(cloud.shares).toEqual([{ ...share, sizeGib: 200 }]);
    expect(cloud.writes).toEqual([]);
  });

  test("reads every page of the team's shares before it decides the share is missing", async () => {
    const others = Arr.makeBy(250, (index) => ({ ...share, id: `other-${index}`, name: `jive-decomp-other-${index}` }));
    cloud.shares.push(...others, { ...share, sizeGib: 100 });
    expect(madeId(await setUp())).toBe(share.id);
    expect(posts()).toEqual([]);
  });

  test("where DigitalOcean makes a second share of one name for two deploys at one moment, the later to look says so", async () => {
    // Another deploy's POST lands between this one's listing and its own POST, and DigitalOcean makes both shares.
    cloud.makesSharesOfOneName = true;
    cloud.beforeShareCreate = () => {
      cloud.beforeShareCreate = () => {};
      cloud.shares.push({ ...share, sizeGib: 100 });
    };
    const twice = "DigitalOcean has 2 shares named jive-decomp-compiler-cache, so which one is decomp/compiler-cache can't be told";
    expect(await setUp()).toEqual({ status: "refused", reason: twice });
    expect(cloud.shares).toHaveLength(2);
    // Every later deploy says so too, and makes nothing more, until a person removes one of them.
    expect(await setUp()).toEqual({ status: "refused", reason: twice });
    expect(posts()).toEqual(["POST /v2/nfs"]);
  });
});
