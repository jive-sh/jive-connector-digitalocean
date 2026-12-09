import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { open, seal } from "jive-abstract-connector";
import { digitalOceanOAuth } from "../src/oauth";
import { credentialFor, OFFERED_TYPES } from "../src/component/credential";
import schema from "../src/component/schema";
import { ACCESS_TOKEN, CODE, LEAK, OTHER_ACCESS_TOKEN, OTHER_CODE, REDIRECT_URI, REFRESH_TOKEN, VERIFIER, cloud, resetCloud, serveDigitalOcean } from "./fakeDigitalOcean";

/** The component's own functions on an in-memory Convex: the gate in front of DigitalOcean's API, and that API's fake behind it. */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/workers.ts": () => import("../src/component/workers"),
  "/convex/volumes.ts": () => import("../src/component/volumes"),
  "/convex/records.ts": () => import("../src/component/records"),
  "/convex/reports.ts": () => import("../src/component/reports"),
};
const ENVIRONMENT = ["CONNECTION_KEY", "WORKER_REPORT_URL", "DIGITALOCEAN_API_URL", "DIGITALOCEAN_OAUTH_URL"] as const;
const before = new Map(ENVIRONMENT.map((name) => [name, process.env[name]]));

const ORGANIZATION = "org-acme";
const WORKER = { provider: "compute", resourceType: "worker" };
const VOLUME = { provider: "compute", resourceType: "volume" };
const WORKFLOW = { holder: "workflow:decomp-compile", organization: ORGANIZATION };
const RUN = { resourceType: "worker", instance: "*", permission: "run" };
const MOUNT = { resourceType: "volume", instance: "decomp/compiler-cache", permission: "mount" };
const ADMINISTER_VOLUMES = { resourceType: "volume", instance: "*", permission: "administer" };
const SPEC = {
  pool: "decomp", name: "run-1", image: "ghcr.io/open-empires/gate-compile:1.0.0", command: ["compile", "--batch", "20"],
  environment: { JIVE_STEP: "compile" }, cpus: 4, memoryGib: 8, volumes: [] as Array<{ volume: string; path: string }>,
  network: { kind: "none" as const }, timeoutSeconds: 600,
};

let server: ReturnType<typeof serveDigitalOcean>;
let t: TestConvex<typeof schema>;
let connection: string;

const action = (name: string, args: Record<string, unknown>): Promise<any> => t.action(makeFunctionReference<"action">(name), args);
const query = (name: string, args: Record<string, unknown>): Promise<any> => t.query(makeFunctionReference<"query">(name), args);
const allow = (grants: ReadonlyArray<Record<string, string>>, holder = WORKFLOW.holder) =>
  t.mutation(makeFunctionReference<"mutation">("connection:allow"), { connection, organization: ORGANIZATION, holder, grants: [...grants] });
const create = (spec: Partial<typeof SPEC> = {}, caller = WORKFLOW) => action("workers:create", { connection, caller, spec: { ...SPEC, ...spec } });
const get = (id = "decomp/run-1", caller = WORKFLOW) => action("workers:get", { connection, caller, id });
const workerRecords = () => t.run((ctx) => ctx.db.query("workers").collect());
/** What a worker's droplet would post, read off the user data the fake was given. */
const reportOf = (droplet: { userData: string }) => ({
  worker: droplet.userData.match(/^WORKER='([^']+)'$/m)![1]!,
  secret: droplet.userData.match(/^echo '([0-9a-f]{64})' > \/run\/jive\/secret$/m)![1]!,
});
const report = (body: { worker: string; secret: string }, outcome: { exitCode: number | null; timedOut: boolean; output?: string } = { exitCode: 0, timedOut: false }) =>
  action("reports:report", { ...body, exitCode: outcome.exitCode, timedOut: outcome.timedOut, outputBase64: btoa(outcome.output ?? "compiled 20 units\n") });

beforeAll(() => { server = serveDigitalOcean(); });
afterAll(() => {
  server.stop(true);
  for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
});
beforeEach(async () => {
  resetCloud();
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
  process.env["WORKER_REPORT_URL"] = "https://acme.convex.site/jive/worker-report";
  process.env["DIGITALOCEAN_API_URL"] = `http://127.0.0.1:${server.port}/v2`;
  process.env["DIGITALOCEAN_OAUTH_URL"] = `http://127.0.0.1:${server.port}/oauth`;
  t = convexTest(schema, modules);
  const blob = consent({});
  const answer = await action("connection:connect", { organization: ORGANIZATION, reach: ["decomp"], blob, requested: OFFERED_TYPES });
  if (answer.status !== "connected") throw new Error(JSON.stringify(answer));
  connection = answer.connection;
  cloud.writes = [];
});

/** What the Jive server hands `connection:connect` once the code reaches its callback, with `changes` applied. */
const consent = (changes: { code?: string; verifier?: string; redirectUri?: string; inputs?: unknown }) =>
  JSON.stringify({ code: CODE, verifier: VERIFIER, redirectUri: REDIRECT_URI, inputs: { region: "atl1" }, ...changes });

describe("connecting", () => {
  test("exchanges the consent code inside the component, seals the tokens, and names the team", async () => {
    expect(await query("connection:status", { connection, organization: ORGANIZATION })).toMatchObject({ status: "connected", account: { id: "team-uuid", name: "DigitalOcean team Acme" } });
    const stored = JSON.stringify(await t.run((ctx) => ctx.db.query("connections").collect()));
    expect(stored).not.toContain(ACCESS_TOKEN);
    expect(stored).not.toContain(REFRESH_TOKEN);
  });

  test("refuses a scope mismatch, revokes the new token and leaves the saved connection alone", async () => {
    const before = await query("connection:status", { connection, organization: ORGANIZATION });
    const workerScopes = credentialFor({ requested: [WORKER] }).request.scopes.join(" ");
    for (const scope of [workerScopes, `${workerScopes} billing:read`, undefined]) {
      cloud.consentScopes = scope;
      const requested = scope === workerScopes ? OFFERED_TYPES : [WORKER];
      const answer = await action("connection:connect", {
        organization: ORGANIZATION, reach: ["decomp"], blob: consent({ code: OTHER_CODE }), requested,
      });
      expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining("granted different permissions") });
    }
    expect(cloud.revoked).toEqual(Array(3).fill(OTHER_ACCESS_TOKEN));
    expect(await query("connection:status", { connection, organization: ORGANIZATION })).toEqual(before);
  });

  test("reports a failed revocation without saving the mismatched credential", async () => {
    const before = await query("connection:status", { connection, organization: ORGANIZATION });
    cloud.consentScopes = "";
    cloud.failing = "POST /oauth/revoke";
    const answer = await action("connection:connect", { organization: ORGANIZATION, reach: ["decomp"], blob: consent({ code: OTHER_CODE }), requested: [WORKER] });
    expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining("could not end the sign-in") });
    expect(await query("connection:status", { connection, organization: ORGANIZATION })).toEqual(before);
  });

  test("revokes the new token if team verification fails and preserves the saved connection", async () => {
    const before = await query("connection:status", { connection, organization: ORGANIZATION });
    cloud.failing = "GET /v2/account";
    const answer = await action("connection:connect", { organization: ORGANIZATION, reach: ["decomp"], blob: consent({ code: OTHER_CODE }), requested: OFFERED_TYPES });
    expect(answer.status).toBe("refused");
    expect(cloud.revoked).toEqual([OTHER_ACCESS_TOKEN]);
    expect(await query("connection:status", { connection, organization: ORGANIZATION })).toEqual(before);
  });

  test("the shared request names the volume being dropped, then the replacement stores only worker access", async () => {
    const requested = [WORKER];
    const replacing = { connection, organization: ORGANIZATION };
    await allow([RUN, MOUNT, ADMINISTER_VOLUMES]);
    const offers: ReadonlyArray<{ readonly resourceType: string; readonly label: string }> = await query("connection:offers", {});
    const volume = offers.find(({ resourceType }) => resourceType === VOLUME.resourceType);
    expect(volume?.label).toBeTruthy();
    const { request, warning } = credentialFor({ requested });
    expect(await query("connection:request", { requested, replacing })).toEqual({
      status: "ready", request: { scopes: request.scopes, parameters: {} },
      warning: `${warning} If you replace this sign-in, you’ll lose access to ${volume?.label}.`,
    });
    expect(await query("connection:request", { requested: [], replacing })).toMatchObject({ status: "refused" });
    cloud.consentScopes = request.scopes.join(" ");
    expect(await action("connection:connect", { organization: ORGANIZATION, reach: ["decomp"], blob: consent({}), requested }))
      .toMatchObject({ status: "connected", connection });
    expect(await query("connection:forOrganization", { organization: ORGANIZATION })).toMatchObject([{ connection, resources: requested }]);
    cloud.failing = "GET /v2/nfs";
    expect(await create({ volumes: [{ volume: MOUNT.instance, path: "/cache" }] })).toMatchObject({
      status: "refused", reason: expect.stringContaining("isn't enabled on this connection"),
    });
    expect(cloud.droplets).toEqual([]);
  });

  test("a code DigitalOcean refuses connects nothing, and its words don't come back", async () => {
    const blob = consent({ code: "stolen" });
    const answer = await action("connection:connect", { organization: "org-other", reach: ["x"], blob, requested: OFFERED_TYPES });
    expect(answer).toMatchObject({ status: "refused" });
    expect(JSON.stringify(answer)).not.toContain(LEAK);
  });

  test.each([
    { name: "a verifier other than the one the sign-in started with", changes: { verifier: "guessed-verifier" } },
    { name: "a redirect other than the server's callback", changes: { redirectUri: "https://attacker.example/callback" } },
    { name: "a region outside the declared choices", changes: { inputs: { region: "sfo2" } } },
    { name: "no inputs", changes: { inputs: undefined } },
  ] satisfies ReadonlyArray<{ name: string; changes: Parameters<typeof consent>[0] }>)("$name connects nothing", async ({ changes }) => {
    const answer = await action("connection:connect", { organization: "org-other", reach: ["x"], blob: consent(changes), requested: OFFERED_TYPES });
    expect(answer).toMatchObject({ status: "refused" });
  });

  test("disconnecting revokes the access token at DigitalOcean", async () => {
    expect(await action("connection:disconnect", { connection, organization: ORGANIZATION })).toMatchObject({ status: "disconnected" });
    expect(cloud.revoked).toEqual([ACCESS_TOKEN]);
  });

  test("makes no credential for a job", async () => {
    await allow([RUN]);
    const job = { repository: { id: "r1", owner: "acme", name: "site" }, environment: null, step: "deploy", idToken: null };
    const answer = await action("connection:issue", { connection, caller: WORKFLOW, grant: { ...RUN, instance: "decomp/run-1" }, job });
    expect(answer.status === "unavailable" || answer.status === "refused").toBe(true);
    expect(JSON.stringify(answer)).not.toContain(ACCESS_TOKEN);
  });
});

describe("a connection 0.2.0 sealed, whose credential has no team id", () => {
  const LEGACY_ORGANIZATION = "org-legacy";
  const binding = JSON.stringify([LEGACY_ORGANIZATION, "digitalocean"]);
  /** Stores the credential exactly as 0.2.0 sealed it: no `account`. */
  const storeLegacy = async (expiresAt: number): Promise<string> => {
    const blob = JSON.stringify({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN, expiresAt, clientId: digitalOceanOAuth.clientId, region: "atl1" });
    const sealed = await seal(process.env["CONNECTION_KEY"], blob, binding);
    if (typeof sealed === "string") throw new Error(sealed);
    const stored = await t.run((ctx) => ctx.db.insert("connections", {
      organization: LEGACY_ORGANIZATION, system: "digitalocean", account: { id: "team-uuid", name: "DigitalOcean team Acme" }, reach: ["decomp"],
      sealed: sealed.sealed, keyVersion: sealed.keyVersion, expiresAt, refreshable: true, connectedAt: Date.now(), refreshLockedUntil: 0,
    }));
    await t.mutation(makeFunctionReference<"mutation">("connection:allow"), { connection: stored, organization: LEGACY_ORGANIZATION, holder: WORKFLOW.holder, grants: [RUN] });
    return stored;
  };
  const legacyCaller = { holder: WORKFLOW.holder, organization: LEGACY_ORGANIZATION };
  const sealedBlob = async (id: string) => {
    const [row] = await t.run((ctx) => ctx.db.query("connections").filter((q) => q.eq(q.field("_id"), id)).collect());
    const opened = await open(process.env["CONNECTION_KEY"], row as any, binding);
    if (typeof opened === "string") throw new Error(opened);
    return { row, credential: JSON.parse(opened.plaintext) };
  };

  test("still starts, reads and removes workers, keeping them to the team DigitalOcean names for its token", async () => {
    const legacy = await storeLegacy(Date.now() + 3_600_000);
    expect(await action("workers:create", { connection: legacy, caller: legacyCaller, spec: SPEC })).toMatchObject({ status: "ready" });
    expect((await workerRecords())[0]).toMatchObject({ organization: LEGACY_ORGANIZATION, account: "team-uuid" });
    expect(await action("workers:get", { connection: legacy, caller: legacyCaller, id: "decomp/run-1" })).toMatchObject({ status: "found" });
    expect(await action("workers:remove", { connection: legacy, caller: legacyCaller, id: "decomp/run-1" })).toMatchObject({ status: "removed" });
    expect(cloud.droplets).toEqual([]);
  });

  test("keeps the rotated refresh token sealed when the team lookup after the refresh fails, and learns the team later", async () => {
    const legacy = await storeLegacy(Date.now() - 1);
    cloud.failing = "GET /v2/account";
    expect(await action("workers:create", { connection: legacy, caller: legacyCaller, spec: SPEC })).toMatchObject({ status: "refused" });
    const { credential: afterFailure } = await sealedBlob(legacy);
    expect(afterFailure.refreshToken).toBe(cloud.refreshToken);
    expect(afterFailure.refreshToken).not.toBe(REFRESH_TOKEN);
    expect(afterFailure.account).toBeUndefined();
    cloud.failing = undefined;
    expect(await action("workers:create", { connection: legacy, caller: legacyCaller, spec: SPEC })).toMatchObject({ status: "ready" });
    expect((await workerRecords()).find(({ organization }) => organization === LEGACY_ORGANIZATION)).toMatchObject({ account: "team-uuid" });
  });

  test("seals the team id in on its next refresh, and its tokens stay sealed", async () => {
    const legacy = await storeLegacy(Date.now() - 1);
    expect(await action("workers:create", { connection: legacy, caller: legacyCaller, spec: SPEC })).toMatchObject({ status: "ready" });
    const { row, credential } = await sealedBlob(legacy);
    expect(credential).toMatchObject({ account: "team-uuid", accessToken: ACCESS_TOKEN });
    expect(JSON.stringify(row)).not.toContain(ACCESS_TOKEN);
    expect(JSON.stringify(row)).not.toContain(REFRESH_TOKEN);
  });
});

describe("several DigitalOcean teams in one organization", () => {
  /** Connects the organization's second team, and lets the workflow run workers through it too. */
  const connectOtherTeam = async (): Promise<string> => {
    const answer = await action("connection:connect", { organization: ORGANIZATION, reach: ["decomp"], blob: consent({ code: OTHER_CODE }), requested: OFFERED_TYPES });
    if (answer.status !== "connected") throw new Error(JSON.stringify(answer));
    await t.mutation(makeFunctionReference<"mutation">("connection:allow"), { connection: answer.connection, organization: ORGANIZATION, holder: WORKFLOW.holder, grants: [RUN, { resourceType: "worker", instance: "*", permission: "administer" }] });
    return answer.connection;
  };

  test("forOrganization lists every connected team", async () => {
    const other = await connectOtherTeam();
    const listed = await query("connection:forOrganization", { organization: ORGANIZATION });
    expect(listed.map(({ connection: id, account }: { connection: string; account: { id: string } }) => ({ id, account: account.id })).sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)))
      .toEqual([{ id: connection, account: "team-uuid" }, { id: other, account: "team-other-uuid" }].sort((a, b) => a.id.localeCompare(b.id)));
  });

  test("another team's connection neither sees, lists nor removes a worker, and calls DigitalOcean for none of it", async () => {
    await allow([RUN]);
    expect(await create()).toMatchObject({ status: "ready" });
    const other = await connectOtherTeam();
    cloud.writes = [];
    expect(await action("workers:get", { connection: other, caller: WORKFLOW, id: "decomp/run-1" })).toMatchObject({ status: "missing" });
    expect(await action("workers:list", { connection: other, caller: WORKFLOW, parent: { pool: "decomp" } })).toMatchObject({ status: "listed", resources: [] });
    expect(await action("workers:remove", { connection: other, caller: WORKFLOW, id: "decomp/run-1" })).toMatchObject({ status: "missing" });
    expect(cloud.writes).toEqual([]);
    expect((await workerRecords())[0]).toMatchObject({ account: "team-uuid", machineRemovedAt: null });
    expect(await action("workers:create", { connection: other, caller: WORKFLOW, spec: SPEC })).toMatchObject({ status: "refused" });
  });

  test("another team's sweep leaves a worker past its deadline to its own team, which removes it", async () => {
    await allow([RUN]);
    expect(await create()).toMatchObject({ status: "ready" });
    const [record] = await workerRecords();
    await t.run((ctx) => ctx.db.patch(record!._id, { deadline: Date.now() - 120_000 }));
    const other = await connectOtherTeam();
    expect(await action("workers:list", { connection: other, caller: WORKFLOW, parent: { pool: "decomp" } })).toMatchObject({ status: "listed" });
    expect((await workerRecords())[0]).toMatchObject({ machineRemovedAt: null });
    expect(cloud.droplets).toHaveLength(1);
    await get();
    expect((await workerRecords())[0]!.machineRemovedAt).not.toBeNull();
    expect(cloud.droplets).toEqual([]);
  });

  test("the scheduled removal goes through the worker's own team's connection when the organization has two", async () => {
    await allow([RUN]);
    expect(await create()).toMatchObject({ status: "ready" });
    await connectOtherTeam();
    const [record] = await workerRecords();
    await t.run((ctx) => ctx.db.patch(record!._id, { deadline: Date.now() - 1 }));
    await action("records:removeMachine", { tag: record!.tag });
    expect((await workerRecords())[0]).toMatchObject({ state: "timedOut" });
    expect((await workerRecords())[0]!.machineRemovedAt).not.toBeNull();
    expect(cloud.droplets).toEqual([]);
  });
});

describe("starting a worker", () => {
  test("makes its record, then a firewall bound to its own tag, then its droplet, in the cheapest size that fits", async () => {
    await allow([RUN]);
    const answer = await create();
    expect(answer).toMatchObject({ status: "ready", resource: { id: "decomp/run-1", state: "starting", exitCode: null, output: null, machines: 1 } });
    const [droplet] = cloud.droplets;
    const [firewall] = cloud.firewalls;
    const [record] = await workerRecords();
    expect(droplet).toMatchObject({ name: "jive-decomp-run-1", region: "atl1", size: "s-4vcpu-8gb", image: "docker-20-04" });
    expect(droplet!.tags).toContain("jive-worker");
    expect(droplet!.tags).toContain(record!.tag);
    expect(firewall).toMatchObject({ name: record!.tag, tags: [record!.tag], inbound: [] });
    expect(cloud.writes.indexOf("POST /v2/firewalls")).toBeLessThan(cloud.writes.indexOf("POST /v2/droplets"));
    expect(record).toMatchObject({ dropletId: droplet!.id, firewallId: firewall!.id, state: "starting" });
  });

  test("keeps only the report secret's hash; the secret is in the droplet's user data alone", async () => {
    await allow([RUN]);
    await create();
    const { secret } = reportOf(cloud.droplets[0]!);
    const records = JSON.stringify(await workerRecords());
    expect(records).not.toContain(secret);
    expect(records).toContain(new Bun.CryptoHasher("sha256").update(secret).digest("hex"));
  });

  test("runs a kind of none with no network for the container, and a firewall that lets the host only pull and report", async () => {
    await allow([RUN]);
    await create();
    expect(cloud.droplets[0]!.userData).toContain("'--network' 'none'");
    expect(cloud.firewalls[0]!.outbound.map((rule: any) => `${rule.protocol}:${rule.ports}`)).toEqual(["tcp:443", "udp:53", "tcp:53"]);
  });

  test("is refused without a grant, and DigitalOcean is asked to make nothing", async () => {
    expect(await create()).toMatchObject({ status: "refused" });
    await allow([{ ...RUN, instance: "other" }]);
    expect(await create()).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
  });

  test("is refused outside the connection's reach", async () => {
    await allow([RUN]);
    expect(await create({ pool: "billing" })).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
  });

  test.each([
    { name: "an image that is a flag", spec: { image: "--privileged" } },
    { name: "an image with a second word", spec: { image: "alpine --privileged" } },
    { name: "an environment name a shell would read", spec: { environment: { "A;rm": "x" } } },
    { name: "a value with a line break", spec: { environment: { A: "x\nB=y" } } },
    { name: "a timeout of nothing", spec: { timeoutSeconds: 0 } },
    { name: "a network address that is a word", spec: { network: { kind: "addresses" as const, addresses: ["example.com"] } } as any },
  ])("refuses $name before anything is made", async ({ spec }) => {
    await allow([RUN]);
    expect(await create(spec)).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    expect(await workerRecords()).toEqual([]);
  });

  test("of a name already used answers that worker, and starts no second machine", async () => {
    await allow([RUN]);
    await create();
    expect(await create()).toMatchObject({ status: "ready", resource: { id: "decomp/run-1" } });
    expect(cloud.droplets).toHaveLength(1);
  });

  test("repeats DigitalOcean's words without any long hex run in them", async () => {
    await allow([RUN]);
    cloud.failing = "POST /v2/droplets";
    cloud.failingSecret = " " + "ab".repeat(32);
    const answer = await create();
    expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining(LEAK) });
    expect(JSON.stringify(answer)).not.toContain("ab".repeat(32));
  });

  test("that fails at DigitalOcean removes its firewall, ends failed, and says why in DigitalOcean's words", async () => {
    await allow([RUN]);
    cloud.failing = "POST /v2/droplets";
    const answer = await create();
    expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining(`HTTP 500: ${LEAK}`) });
    expect((await workerRecords())[0]!.failure).toContain(`HTTP 500: ${LEAK}`);
    expect(cloud.tags).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(cloud.droplets).toEqual([]);
    const [record] = await workerRecords();
    expect(record).toMatchObject({ state: "failed" });
    expect(record!.machineRemovedAt).not.toBeNull();
  });
});

describe("a worker's report", () => {
  test("is taken once: the result is kept, the droplet and firewall are removed at once, and get still answers it", async () => {
    await allow([RUN]);
    await create();
    const body = reportOf(cloud.droplets[0]!);
    expect(await report(body, { exitCode: 0, timedOut: false, output: "20 built, 0 refused\n" })).toEqual({ status: "accepted" });
    // The removal the report scheduled to run at once; the one scheduled at the deadline is still to come and is skipped.
    await t.finishAllScheduledFunctions(() => {});
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(await get()).toMatchObject({ status: "found", resource: { state: "succeeded", exitCode: 0, output: "20 built, 0 refused\n", machines: 0 } });
    expect(await report(body)).toEqual({ status: "refused" });
  });

  test("of a failing task ends it failed with its exit code", async () => {
    await allow([RUN]);
    await create();
    await report(reportOf(cloud.droplets[0]!), { exitCode: 2, timedOut: false });
    expect(await get()).toMatchObject({ resource: { state: "failed", exitCode: 2 } });
  });

  test("with another secret, or for another worker, is refused and changes nothing", async () => {
    await allow([RUN]);
    await create();
    await create({ name: "run-2" });
    const first = reportOf(cloud.droplets[0]!);
    const second = reportOf(cloud.droplets[1]!);
    expect(await report({ worker: first.worker, secret: "0".repeat(64) })).toEqual({ status: "refused" });
    expect(await report({ worker: first.worker, secret: second.secret })).toEqual({ status: "refused" });
    expect(await report({ worker: "jive-worker-unknown", secret: first.secret })).toEqual({ status: "refused" });
    expect(cloud.droplets).toHaveLength(2);
    expect(await get()).toMatchObject({ resource: { state: "starting" } });
  });

  test("after the deadline is refused", async () => {
    await allow([RUN]);
    await create();
    const body = reportOf(cloud.droplets[0]!);
    await t.run(async (ctx) => {
      for (const record of await ctx.db.query("workers").collect()) await ctx.db.patch(record._id, { deadline: Date.now() - 120_000 });
    });
    expect(await report(body)).toEqual({ status: "refused" });
  });
});

describe("a worker past its deadline", () => {
  test("has its removal scheduled when it starts, for just after its deadline", async () => {
    await allow([RUN]);
    await create({ timeoutSeconds: 600 });
    const [record] = await workerRecords();
    const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled.map(({ name, args, scheduledTime }) => ({ name, args, scheduledTime }))).toContainEqual({
      name: "records:removeMachine", args: [{ tag: record!.tag }], scheduledTime: record!.deadline + 60_000,
    });
  });

  test("that was removed can't report afterwards", async () => {
    await allow([RUN]);
    await create();
    const body = reportOf(cloud.droplets[0]!);
    await action("workers:remove", { connection, caller: WORKFLOW, id: "decomp/run-1" });
    expect(await report(body)).toEqual({ status: "refused" });
  });

  test("is ended timedOut and its machine removed by the removal scheduled when it started", async () => {
    await allow([RUN]);
    await create();
    expect(cloud.tags).toHaveLength(1);
    const [record] = await workerRecords();
    await t.run((ctx) => ctx.db.patch(record!._id, { deadline: Date.now() - 1 }));
    await action("records:removeMachine", { tag: record!.tag });
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(cloud.tags).toEqual([]);
    expect(await get()).toMatchObject({ resource: { state: "timedOut", exitCode: null } });
  });

  test("is removed by the next call's sweep when its scheduled removal never ran", async () => {
    await allow([RUN]);
    await create();
    await create({ name: "run-2" });
    const [first] = await workerRecords();
    await t.run((ctx) => ctx.db.patch(first!._id, { deadline: Date.now() - 120_000 }));
    await get("decomp/run-2");
    expect(cloud.droplets.map(({ name }) => name)).toEqual(["jive-decomp-run-2"]);
    expect(await get()).toMatchObject({ resource: { state: "timedOut" } });
  });
});

describe("the sweep", () => {
  test("removes a droplet of the organization's that no live worker owns, and no one else's", async () => {
    await allow([RUN]);
    await create();
    const organizationTag = cloud.droplets[0]!.tags.find((tag) => tag.startsWith("jive-org-"))!;
    cloud.droplets.push({ id: 1, name: "orphan", region: "atl1", size: "s-4vcpu-8gb", image: "x", tags: ["jive-worker", organizationTag, "jive-worker-gone"], userData: "", vpcId: null, status: "active" });
    cloud.droplets.push({ id: 2, name: "agentic-workspace", region: "sfo2", size: "s-4vcpu-8gb", image: "x", tags: [], userData: "", vpcId: null, status: "active" });
    cloud.droplets.push({ id: 3, name: "another-orgs", region: "atl1", size: "s-4vcpu-8gb", image: "x", tags: ["jive-worker", "jive-org-0000000000000000"], userData: "", vpcId: null, status: "active" });
    await get();
    expect(cloud.droplets.map(({ name }) => name).sort()).toEqual(["agentic-workspace", "another-orgs", "jive-decomp-run-1"]);
  });
});

describe("removing a worker", () => {
  test("removes its machine at once and keeps its record, ended failed", async () => {
    await allow([RUN]);
    await create();
    expect(await action("workers:remove", { connection, caller: WORKFLOW, id: "decomp/run-1" })).toEqual({ status: "removed" });
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(await get()).toMatchObject({ resource: { state: "failed" } });
  });

  test("a droplet created just before its id was recorded is found by its tag and removed", async () => {
    await allow([RUN]);
    await create();
    const [record] = await workerRecords();
    await t.run((ctx) => ctx.db.patch(record!._id, { dropletId: null, firewallId: null }));
    await action("workers:remove", { connection, caller: WORKFLOW, id: "decomp/run-1" });
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
  });
});

describe("volumes", () => {
  test("a worker mounts a share it may mount, in the share's region and VPC, with NFS to its host and nothing else", async () => {
    await allow([RUN, MOUNT]);
    await allow([ADMINISTER_VOLUMES], "organization:acme");
    const admin = { holder: "organization:acme", organization: ORGANIZATION };
    expect(await action("volumes:create", { connection, caller: admin, spec: { pool: "decomp", name: "compiler-cache", sizeGib: 50, region: "nyc2" } }))
      .toMatchObject({ status: "ready", resource: { id: "decomp/compiler-cache", state: "creating" } });
    expect(await create({ volumes: [{ volume: "decomp/compiler-cache", path: "/cache" }] })).toMatchObject({ status: "refused" });
    cloud.shares[0]!.status = "ACTIVE";
    expect(await create({ volumes: [{ volume: "decomp/compiler-cache", path: "/cache" }] })).toMatchObject({ status: "ready" });
    const droplet = cloud.droplets[0]!;
    expect(droplet).toMatchObject({ region: "nyc2", vpcId: "vpc-nyc2" });
    expect(droplet.userData).toContain("o=addr=10.10.0.5,nfsvers=4.1,rw");
    expect(droplet.userData).toContain("type=volume,source=jive-volume-0,target=/cache");
    expect(cloud.firewalls[0]!.outbound).toContainEqual({ protocol: "tcp", ports: "2049", destinations: { addresses: ["10.10.0.5/32"] } });
  });

  test("a worker may not mount a share it has no grant on", async () => {
    await allow([RUN]);
    cloud.shares.push({ id: "nfs-1", name: "jive-decomp-compiler-cache", region: "atl1", sizeGib: 50, status: "ACTIVE", host: "10.10.0.5", mountPath: "/t/s", vpcIds: ["vpc-atl1"] });
    expect(await create({ volumes: [{ volume: "decomp/compiler-cache", path: "/cache" }] })).toMatchObject({ status: "refused" });
    expect(cloud.droplets).toEqual([]);
  });

  test("grows and is never shrunk, and is removed", async () => {
    await allow([ADMINISTER_VOLUMES], "organization:acme");
    const admin = { connection, caller: { holder: "organization:acme", organization: ORGANIZATION } };
    await action("volumes:create", { ...admin, spec: { pool: "decomp", name: "compiler-cache", sizeGib: 50, region: "atl1" } });
    expect(await action("volumes:update", { ...admin, id: "decomp/compiler-cache", changes: { sizeGib: 40 } })).toMatchObject({ status: "refused" });
    expect(await action("volumes:update", { ...admin, id: "decomp/compiler-cache", changes: { sizeGib: 100 } })).toMatchObject({ status: "inProgress" });
    expect(cloud.shares[0]!.sizeGib).toBe(100);
    expect(await action("volumes:list", { ...admin, parent: { pool: "decomp" } })).toMatchObject({ status: "listed", resources: [{ id: "decomp/compiler-cache", sizeGib: 100 }] });
    expect(await action("volumes:remove", { ...admin, id: "decomp/compiler-cache" })).toEqual({ status: "removed" });
    expect(cloud.shares).toEqual([]);
  });

  test("a share under DigitalOcean's smallest isn't made", async () => {
    await allow([ADMINISTER_VOLUMES], "organization:acme");
    const answer = await action("volumes:create", { connection, caller: { holder: "organization:acme", organization: ORGANIZATION }, spec: { pool: "decomp", name: "small", sizeGib: 10, region: "atl1" } });
    expect(answer).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
  });
});
