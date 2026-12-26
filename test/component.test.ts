import { Option } from "effect";
import { $ } from "bun";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { openCredential, sealCredential } from "jive-abstract-connector";
import { digitalOceanOAuth } from "../src/oauth";
import { credentialFor, OFFERED_TYPES } from "../src/component/credential";
import schema from "../src/component/schema";
import { ACCESS_TOKEN, CODE, LEAK, OTHER_ACCESS_TOKEN, OTHER_CODE, REDIRECT_URI, REFRESH_TOKEN, SHARED_CODE, VERIFIER, cloud, resetCloud, serveDigitalOcean } from "./fakeDigitalOcean";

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
const before = new Map(ENVIRONMENT.map((name) => [name, process.env[name]]));

const ORGANIZATION = "org-acme";
const WORKER = { provider: "compute", resourceType: "worker" };
const FILESYSTEM = { provider: "compute", resourceType: "filesystem" };
const WORKFLOW = { holder: "workflow:decomp-compile", organization: ORGANIZATION };
const RUN = { resourceType: "worker", instance: "*", permission: "run" };
const MOUNT = { resourceType: "filesystem", instance: "decomp/compiler-cache", permission: "mount" };
const ADMINISTER_FILESYSTEMS = { resourceType: "filesystem", instance: "*", permission: "administer" };
const SPEC = {
  pool: "decomp", name: "run-1", image: "ghcr.io/open-empires/gate-compile:1.0.0", command: ["compile", "--batch", "20"],
  environment: { JIVE_STEP: "compile" }, cpus: 4, memoryGib: 8, filesystems: [] as Array<{ filesystem: string; path: string; readOnly?: boolean }>,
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
  delete process.env["WORKER_SCOPED_POOL"];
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

  test("the shared request names the filesystem being dropped, then the replacement stores only worker access", async () => {
    const requested = [WORKER];
    const replacing = { connection, organization: ORGANIZATION };
    await allow([RUN, MOUNT, ADMINISTER_FILESYSTEMS]);
    const offers: ReadonlyArray<{ readonly resourceType: string; readonly label: string }> = await query("connection:offers", {});
    const filesystem = offers.find(({ resourceType }) => resourceType === FILESYSTEM.resourceType);
    expect(filesystem?.label).toBeTruthy();
    const { request, warning } = credentialFor({ requested });
    expect(await query("connection:request", { requested, replacing })).toEqual({
      status: "ready", request: { scopes: request.scopes, parameters: {} },
      warning: `${warning} If you replace this sign-in, you’ll lose access to ${filesystem?.label}.`,
    });
    expect(await query("connection:request", { requested: [], replacing })).toMatchObject({ status: "refused" });
    cloud.consentScopes = request.scopes.join(" ");
    expect(await action("connection:connect", { organization: ORGANIZATION, reach: ["decomp"], blob: consent({}), requested }))
      .toMatchObject({ status: "connected", connection });
    expect(await query("connection:forOrganization", { organization: ORGANIZATION })).toMatchObject([{ connection, resources: requested }]);
    cloud.failing = "GET /v2/nfs";
    expect(await create({ filesystems: [{ filesystem: MOUNT.instance, path: "/cache" }] })).toMatchObject({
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
    const sealed = await sealCredential(Option.fromUndefinedOr(process.env["CONNECTION_KEY"]), blob, binding);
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
    const opened = await openCredential(Option.fromUndefinedOr(process.env["CONNECTION_KEY"]), row as any, binding);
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

test("unscoped removal deletes the droplet even when it cannot list firewalls", async () => {
  await allow([RUN]);
  await create();
  const [record] = await workerRecords();
  cloud.writes = [];
  cloud.failing = "GET /v2/firewalls";
  const remove = () => action("workers:remove", { connection, caller: WORKFLOW, id: "decomp/run-1" });
  expect(await remove()).toMatchObject({ status: "refused", reason: expect.stringContaining("list firewalls") });
  expect(cloud.writes).toEqual([`DELETE /v2/droplets/${record!.dropletId}`]);
  expect(cloud.droplets).toEqual([]);
  expect((await workerRecords())[0]!.machineRemovedAt).toBeNull();

  cloud.failing = undefined;
  expect(await remove()).toEqual({ status: "removed" });
  expect(cloud.firewalls).toEqual([]);
  expect(cloud.tags).toEqual([]);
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

const share = {
  id: "nfs-1", name: "jive-decomp-compiler-cache", region: "atl1", sizeGib: 50, status: "ACTIVE",
  host: "10.10.0.5", mountPath: "/123456/old-share-uuid", vpcIds: ["vpc-atl1"],
};

describe("workers bound to a named pool", () => {
  const poolGrant = { ...RUN, instance: SPEC.pool };
  const worker = "decomp/run-1";
  const binding = () => ({ connection, caller: WORKFLOW, id: SPEC.pool });
  const pauseRequest = () => {
    let arrive!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => { arrive = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    return { arrived, release, pause: () => { arrive(); return released; } };
  };
  // Convex pins each mutation's clock to at least the last commit. A runAfter(0) handoff
  // can therefore be due several ticks beyond the test clock, even after its parent finished.
  const finishNextJob = async (name: "records:stopProvisioning" | "records:removeMachine") => {
    const jobs = () => t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const [next] = (await jobs()).filter((job) => job.name === name && job.state.kind === "pending")
      .sort((a, b) => a.scheduledTime - b.scheduledTime);
    if (!next) throw new Error(`No pending ${name}`);
    vi.advanceTimersByTime(Math.max(0, Math.ceil(next.scheduledTime - Date.now())) + 1);
    await t.finishInProgressScheduledFunctions();
    expect((await jobs()).find((job) => job._id === next._id)?.state.kind).toBe("success");
  };
  const sharedConnection = async () => {
    const selected = await action("connection:connectShared", {
      owner: "sam", uses: [{ organization: ORGANIZATION, reach: [SPEC.pool, "inputs"] }],
      blob: consent({ code: SHARED_CODE }), requested: OFFERED_TYPES,
    });
    expect(selected.status).toBe("connected");
    expect(selected.connection).not.toBe(connection);
    return selected.connection as string;
  };
  const grantShared = (input: { connection: string; grants: Array<typeof RUN> }) =>
    t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
      ...input, organization: ORGANIZATION, holder: WORKFLOW.holder,
    });

  test("one pool grant covers creation, retry, lookup and removal without sweeping an expired sibling", async () => {
    await allow([poolGrant]);
    expect(await create({ name: "sibling" })).toMatchObject({ status: "ready" });
    const [sibling] = await workerRecords();
    await t.run((ctx) => ctx.db.patch(sibling!._id, { deadline: Date.now() - 120_000 }));
    const original = structuredClone(cloud.droplets[0]);
    cloud.dropletQueries = [];
    cloud.writes = [];
    const start = { ...binding(), spec: SPEC };
    const target = { ...binding(), worker };
    const created = await action("workers:createBound", start);
    expect(created).toMatchObject({ status: "ready", resource: { id: worker, machines: 1 } });
    const [, record] = await workerRecords();
    expect(record).toMatchObject({ caller: WORKFLOW, organization: ORGANIZATION, connection, worker });
    expect(await action("workers:createBound", start)).toEqual(created);
    expect(await action("workers:getBound", target)).toEqual({ status: "found", resource: created.resource });
    expect(await action("workers:get", { connection, caller: WORKFLOW, id: worker })).toMatchObject({ status: "refused" });
    expect(await action("workers:remove", { connection, caller: WORKFLOW, id: worker })).toMatchObject({ status: "refused" });
    expect(await action("workers:removeBound", target)).toEqual({ status: "removed" });
    expect(await action("workers:removeBound", target)).toEqual({ status: "removed" });
    expect(await action("workers:getBound", target)).toMatchObject({ resource: { machines: 0, state: "failed" } });
    expect(cloud.dropletQueries).toEqual(Array(5).fill(record!.tag));
    expect(cloud.writes).toEqual([
      "POST /v2/tags", "POST /v2/firewalls", "POST /v2/droplets",
      `DELETE /v2/droplets/${record!.dropletId}`, `DELETE /v2/firewalls/${record!.firewallId}`, `DELETE /v2/tags/${record!.tag}`,
    ]);
    expect(cloud.droplets).toEqual([original]);
    expect(cloud.tags).toEqual([sibling!.tag]);
    expect(cloud.firewalls.map(({ id }) => id)).toEqual([sibling!.firewallId!]);
    const grants = await t.run((ctx) => ctx.db.query("grants").collect());
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ ...poolGrant, names: "createdIn", holder: WORKFLOW.holder });
  });

  test("a wildcard or worker grant cannot replace the named pool grant", async () => {
    await allow([RUN, { ...RUN, instance: worker }]);
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "refused" });
    expect(await action("workers:getBound", { ...binding(), worker })).toMatchObject({ status: "refused" });
    expect(await action("workers:removeBound", { ...binding(), worker })).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
  });

  test("an authorized sibling holder, pool or same-team connection cannot read, retry or stop the original", async () => {
    const other = { ...WORKFLOW, holder: "workflow:other" };
    const shared = await sharedConnection();
    await grantShared({ connection: shared, grants: [poolGrant] });
    await t.run((ctx) => ctx.db.patch(ctx.db.normalizeId("connections", connection)!, { reach: [SPEC.pool, "other"] }));
    await allow([poolGrant, { ...RUN, instance: "other" }]);
    await allow([poolGrant], other.holder);
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "ready" });
    cloud.apiCredentials.clear();
    cloud.writes = [];
    for (const access of [{ ...binding(), caller: other }, { ...binding(), connection: shared }, { ...binding(), id: "other" }]) {
      expect(await action("workers:createBound", { ...access, spec: SPEC })).toMatchObject({ status: "refused" });
      expect(await action("workers:getBound", { ...access, worker })).toEqual({ status: "missing" });
      expect(await action("workers:removeBound", { ...access, worker })).toEqual({ status: "missing" });
    }
    expect(await action("workers:createBound", { ...binding(), spec: { ...SPEC, name: "bad/name" } })).toMatchObject({ status: "refused" });
    expect(await action("workers:getBound", { ...binding(), worker: "decomp/run-1/more" })).toEqual({ status: "missing" });
    expect([...cloud.apiCredentials]).toEqual([]);
    expect(await create({}, other)).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    expect(cloud.droplets).toHaveLength(1);
  });

  test("direct APIs still accept exact worker grants and a bound caller cannot adopt a legacy worker", async () => {
    await allow([poolGrant, { ...RUN, instance: worker }]);
    expect(await create()).toMatchObject({ status: "ready" });
    const operator = { ...WORKFLOW, holder: "organization:acme" };
    await allow([poolGrant], operator.holder);
    expect(await create({}, operator)).toMatchObject({ status: "ready", resource: { id: worker } });
    expect(cloud.droplets).toHaveLength(1);
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "refused" });
    expect(await action("workers:getBound", { ...binding(), worker })).toEqual({ status: "missing" });
    expect(await action("workers:removeBound", { ...binding(), worker })).toEqual({ status: "missing" });
    expect(await get()).toMatchObject({ status: "found", resource: { machines: 1 } });
    expect(await action("workers:remove", { connection, caller: WORKFLOW, id: worker })).toEqual({ status: "removed" });
    const [legacy] = await workerRecords();
    expect(legacy!.connection).toBeUndefined();
    expect(legacy!.caller).toEqual(WORKFLOW);
  });

  test.each([
    { name: "accepted report", report: true, state: "succeeded" },
    { name: "deadline", report: false, state: "timedOut" },
  ])("$name cleans only the original worker after the grant moves to another same-team connection", async (example) => {
    const original = await sharedConnection();
    const access = { ...binding(), connection: original };
    await grantShared({ connection: original, grants: [poolGrant] });
    expect(await action("workers:createBound", { ...access, spec: SPEC })).toMatchObject({ status: "ready" });
    const [record] = await workerRecords();
    expect(record!.connection).toBe(original);
    const body = reportOf(cloud.droplets[0]!);
    await grantShared({ connection: original, grants: [] });
    await allow([poolGrant]);
    for (const operation of ["workers:getBound", "workers:removeBound"]) {
      expect(await action(operation, { ...access, worker })).toMatchObject({ status: "refused" });
      expect(await action(operation, { ...binding(), worker })).toEqual({ status: "missing" });
    }
    expect(await action("workers:createBound", { ...binding(), spec: { ...SPEC, name: "sibling" } })).toMatchObject({ status: "ready" });
    const [, sibling] = await workerRecords();
    await t.run((ctx) => ctx.db.patch(sibling!._id, { deadline: Date.now() - 120_000 }));
    const grants = await t.run((ctx) => ctx.db.query("grants").collect());
    cloud.writes = [];
    cloud.dropletQueries = [];
    cloud.apiCredentials.clear();
    if (example.report) {
      expect(await report({ ...body, secret: "wrong" })).toEqual({ status: "refused" });
      expect(await report(body)).toEqual({ status: "accepted" });
      await t.finishAllScheduledFunctions(() => {});
      expect(await report(body)).toEqual({ status: "refused" });
    } else {
      const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
      expect(scheduled.map(({ name, args, scheduledTime }) => ({ name, args, scheduledTime }))).toContainEqual({
        name: "records:removeMachine", args: [{ tag: record!.tag, connection: original }], scheduledTime: record!.deadline + 60_000,
      });
      await t.run((ctx) => ctx.db.patch(record!._id, { deadline: Date.now() - 120_000 }));
      await action("records:removeMachine", { tag: record!.tag });
    }
    await action("records:removeMachine", { tag: record!.tag });
    expect([...cloud.apiCredentials]).toEqual(["shared"]);
    expect(cloud.dropletQueries).toEqual([record!.tag]);
    expect(cloud.writes).toEqual([
      `DELETE /v2/droplets/${record!.dropletId}`, `DELETE /v2/firewalls/${record!.firewallId}`, `DELETE /v2/tags/${record!.tag}`,
    ]);
    expect(cloud.droplets.map(({ id }) => id)).toEqual([sibling!.dropletId!]);
    expect(cloud.firewalls.map(({ id }) => id)).toEqual([sibling!.firewallId!]);
    expect(cloud.tags).toEqual([sibling!.tag]);
    const [ended, untouched] = await workerRecords();
    expect(ended!.state).toBe(example.state);
    expect(ended!.machineRemovedAt).not.toBeNull();
    expect(untouched!.machineRemovedAt).toBeNull();
    expect(await t.run((ctx) => ctx.db.query("grants").collect())).toEqual(grants);
  });

  test.each(["recovered", "disconnected", "lost consent", "changed identity", "replaced attachment", "still failing"])(
    "the scheduled retry after a failed deadline delete respects the original attachment and retry limit (%s)",
    async (outcome) => {
      const original = await sharedConnection();
      await grantShared({ connection: original, grants: [poolGrant] });
      vi.useFakeTimers({ now: Date.now() });
      try {
        expect(await action("workers:createBound", { ...binding(), connection: original, spec: SPEC })).toMatchObject({ status: "ready" });
        const [record] = await workerRecords();
        await grantShared({ connection: original, grants: [] });
        const deletion = `DELETE /v2/droplets/${record!.dropletId}`;
        cloud.failing = deletion;
        cloud.writes = [];
        cloud.apiCredentials.clear();
        cloud.dropletQueries = [];
        vi.advanceTimersByTime(record!.deadline + 60_000 - Date.now());
        await t.finishInProgressScheduledFunctions();
        expect(cloud.writes).toEqual([deletion]);
        expect((await workerRecords())[0]!.machineRemovedAt).toBeNull();
        const pending = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
          .filter(({ state }) => state.kind === "pending"));
        expect(await pending()).toMatchObject([{
          name: "records:removeMachine", args: [{ tag: record!.tag, connection: original, retry: 1 }], scheduledTime: Date.now() + 60_000,
        }]);

        if (outcome !== "still failing") cloud.failing = undefined;
        if (outcome === "disconnected") {
          await t.run((ctx) => ctx.db.delete(ctx.db.normalizeId("connections", original)!));
        }
        if (outcome === "lost consent") {
          await t.run((ctx) => ctx.db.patch(ctx.db.normalizeId("connections", original)!, { resources: [FILESYSTEM], expiresAt: Date.now() - 1 }));
        }
        if (outcome === "changed identity") cloud.droplets[0]!.region = "nyc2";
        if (outcome === "replaced attachment") await t.run((ctx) => ctx.db.patch(record!._id, { connection }));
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
          expect(cloud.writes).toEqual([deletion, deletion, `DELETE /v2/firewalls/${record!.firewallId}`, `DELETE /v2/tags/${record!.tag}`]);
          expect(cloud.dropletQueries).toEqual([record!.tag, record!.tag]);
          expect((await workerRecords())[0]).toMatchObject({ state: "timedOut", machineRemovedAt: expect.any(Number) });
          expect(cloud.droplets).toEqual([]);
          expect(cloud.firewalls).toEqual([]);
          expect(cloud.tags).toEqual([]);
        } else {
          if (outcome === "disconnected" || outcome === "lost consent" || outcome === "replaced attachment") expect(cloud.requests).toBe(requests);
          if (outcome === "changed identity") expect(cloud.dropletQueries).toEqual([record!.tag, record!.tag]);
          expect(cloud.writes).toEqual(Array(outcome === "still failing" ? 4 : 1).fill(deletion));
          expect((await workerRecords())[0]!.machineRemovedAt).toBeNull();
        }
        expect(await pending()).toEqual([]);
        expect([...cloud.apiCredentials]).toEqual(["shared"]);
        expect(await t.run((ctx) => ctx.db.query("grants").collect())).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test("a deadline refreshes an expired original credential after all workflow grants are revoked", async () => {
    await allow([poolGrant]);
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "ready" });
    const [record] = await workerRecords();
    await allow([]);
    await t.run(async (ctx) => {
      await ctx.db.patch(record!._id, { deadline: Date.now() - 120_000 });
      await ctx.db.patch(ctx.db.normalizeId("connections", connection)!, { expiresAt: Date.now() - 1 });
    });
    expect(await action("workers:getBound", { ...binding(), worker })).toMatchObject({ status: "refused" });
    expect(cloud.refreshToken).toBe(REFRESH_TOKEN);
    await action("records:removeMachine", { tag: record!.tag });
    expect(cloud.refreshToken).not.toBe(REFRESH_TOKEN);
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(cloud.tags).toEqual([]);
    expect(await t.run((ctx) => ctx.db.query("grants").collect())).toEqual([]);
    expect((await workerRecords())[0]!.state).toBe("timedOut");
  });

  test.each([
    { name: "drops worker access", requested: [FILESYSTEM], reach: [SPEC.pool] },
    { name: "drops the original pool", requested: [WORKER], reach: ["other"] },
  ])("a replacement sign-in that $name blocks report and deadline cleanup before refresh", async ({ requested, reach }) => {
    await allow([poolGrant]);
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "ready" });
    expect(await action("workers:createBound", { ...binding(), spec: { ...SPEC, name: "no-report" } })).toMatchObject({ status: "ready" });
    const records = await workerRecords();
    const deadline = records.find(({ worker }) => worker === "decomp/no-report")!;
    const body = reportOf(cloud.droplets[0]!);
    await allow([]);
    cloud.consentScopes = credentialFor({ requested }).request.scopes.join(" ");
    expect(await action("connection:connect", { organization: ORGANIZATION, reach, blob: consent({}), requested }))
      .toMatchObject({ status: "connected", connection });
    const stored = await t.run((ctx) => ctx.db.get(ctx.db.normalizeId("connections", connection)!));
    expect(stored).toMatchObject({ reach, resources: requested });
    await t.run((ctx) => ctx.db.patch(stored!._id, { expiresAt: Date.now() - 1 }));
    const beforeCleanup = cloud.requests;
    expect(await report(body)).toEqual({ status: "accepted" });
    await t.finishAllScheduledFunctions(() => {});
    await t.run((ctx) => ctx.db.patch(deadline._id, { deadline: Date.now() - 120_000 }));
    await action("records:removeMachine", { tag: deadline.tag });
    expect(cloud.requests).toBe(beforeCleanup);
    const [reported, pending] = await workerRecords();
    expect(reported).toMatchObject({ state: "succeeded", machineRemovedAt: null, connection });
    expect(pending).toMatchObject({ _id: deadline._id, machineRemovedAt: null, connection });
    expect(cloud.droplets.map(({ id }) => id)).toEqual(records.map(({ dropletId }) => dropletId!));
    expect(cloud.firewalls.map(({ id }) => id)).toEqual(records.map(({ firewallId }) => firewallId!));
    expect(cloud.tags).toEqual(records.map(({ tag }) => tag));
  });

  test("a disconnected creator stays pending even when the same team has another connection and a direct sweep runs", async () => {
    const shared = await sharedConnection();
    await grantShared({ connection: shared, grants: [poolGrant] });
    await allow([poolGrant]);
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "ready" });
    const [record] = await workerRecords();
    await t.run((ctx) => ctx.db.patch(record!._id, { deadline: Date.now() - 120_000 }));
    expect(await action("connection:disconnect", { connection, organization: ORGANIZATION })).toMatchObject({ status: "disconnected" });
    cloud.writes = [];
    cloud.apiCredentials.clear();
    await action("records:removeMachine", { tag: record!.tag });
    expect([...cloud.apiCredentials]).toEqual([]);
    expect(await action("workers:create", { connection: shared, caller: WORKFLOW, spec: SPEC })).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    expect((await workerRecords())[0]!.machineRemovedAt).toBeNull();
  });

  test("without a configured test pool, deletion still requires the original team, pool tag, droplet and firewall", async () => {
    await allow([poolGrant]);
    expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "ready" });
    const [record] = await workerRecords();
    const droplet = cloud.droplets[0]!;
    const firewall = cloud.firewalls[0]!;
    const tags = droplet.tags;
    expect(tags.some((tag) => tag.startsWith("jive-pool-"))).toBe(true);
    cloud.writes = [];
    droplet.tags = tags.filter((tag) => !tag.startsWith("jive-pool-"));
    expect(await action("workers:removeBound", { ...binding(), worker })).toMatchObject({ status: "refused" });
    await allow([]);
    await t.run((ctx) => ctx.db.patch(record!._id, { deadline: Date.now() - 120_000 }));
    const cleanup = () => action("records:removeMachine", { tag: record!.tag });
    await cleanup();
    droplet.tags = tags.filter((tag) => tag !== record!.tag);
    await cleanup();
    droplet.tags = tags;
    firewall.dropletIds = [droplet.id, droplet.id + 1];
    await cleanup();
    firewall.dropletIds = [];
    cloud.reportedTeamId = "team-other-uuid";
    await cleanup();
    cloud.reportedTeamId = "team-uuid";
    cloud.failing = "GET /v2/account";
    await cleanup();
    expect(cloud.writes).toEqual([]);
    expect((await workerRecords())[0]!.machineRemovedAt).toBeNull();
    cloud.failing = undefined;
    await cleanup();
    expect(cloud.droplets).toEqual([]);
    expect(cloud.firewalls).toEqual([]);
    expect(cloud.tags).toEqual([]);
  });

  test.each(["beforeTagCreate", "beforeDropletCreate"])(
    "a stop during %s waits for the last attachment and cleans up after the grant moves",
    async (stage) => {
      const original = await sharedConnection();
      const access = { ...binding(), connection: original };
      await grantShared({ connection: original, grants: [poolGrant] });
      const gate = pauseRequest();
      cloud[stage] = gate.pause;
      const start = action("workers:createBound", { ...access, spec: SPEC });
      try {
        await gate.arrived;
        expect(await action("workers:removeBound", { ...access, worker })).toMatchObject({
          status: "refused", reason: expect.stringContaining("removal is queued"),
        });
        const [pending] = await workerRecords();
        expect(pending).toMatchObject({ state: "failed", provisioning: true, machineRemovedAt: null, dropletId: null });
        await grantShared({ connection: original, grants: [] });
        await allow([poolGrant]);
        await action("records:removeMachine", { tag: pending!.tag, connection: original });
        expect(cloud.writes.some((call) => call.startsWith("DELETE"))).toBe(false);
        cloud.apiCredentials.clear();
      } finally {
        gate.release();
      }
      expect(await start).toMatchObject({ status: "refused" });
      await t.finishAllScheduledFunctions(() => {});
      const [ended] = await workerRecords();
      expect(ended).toMatchObject({ connection: original, state: "failed", machineRemovedAt: expect.any(Number) });
      expect(ended!.firewallId).not.toBeNull();
      if (stage === "beforeDropletCreate") expect(ended!.dropletId).not.toBeNull();
      else expect(cloud.writes).not.toContain("POST /v2/droplets");
      expect([...cloud.apiCredentials]).toEqual(["shared"]);
      expect(cloud.droplets).toEqual([]);
      expect(cloud.firewalls).toEqual([]);
      expect(cloud.tags).toEqual([]);
    },
  );

  test("an accepted report before attachment keeps its result and schedules removal on attachment", async () => {
    await allow([poolGrant]);
    const gate = pauseRequest();
    cloud.afterDropletCreate = gate.pause;
    const start = action("workers:createBound", { ...binding(), spec: SPEC });
    try {
      await gate.arrived;
      expect(await report(reportOf(cloud.droplets[0]!))).toEqual({ status: "accepted" });
      expect((await workerRecords())[0]).toMatchObject({ state: "succeeded", provisioning: true, machineRemovedAt: null });
    } finally {
      gate.release();
    }
    expect(await start).toMatchObject({ status: "ready", resource: { state: "succeeded", exitCode: 0 } });
    await t.finishAllScheduledFunctions(() => {});
    expect((await workerRecords())[0]).toMatchObject({ state: "succeeded", machineRemovedAt: expect.any(Number) });
    expect(cloud.droplets).toEqual([]);
  });

  test.each([
    { stage: "afterDropletCreate", recovery: "first lookup" },
    { stage: "beforeDropletCreate", recovery: "scheduled retry" },
    { stage: "beforeDropletCreate", recovery: "authorized stop" },
    { stage: "beforeDropletCreate", recovery: "retry after a failed delete" },
  ])("an interrupted create keeps the firewall until the droplet is removed by $recovery", async ({ stage, recovery }) => {
    await allow([poolGrant]);
    const gate = pauseRequest();
    cloud[stage] = gate.pause;
    vi.useFakeTimers({ now: Date.now() });
    try {
      const start = action("workers:createBound", { ...binding(), spec: SPEC });
      await gate.arrived;
      vi.advanceTimersByTime(45_000);
      expect(await start).toMatchObject({ status: "refused" });
      expect(cloud.droplets).toHaveLength(stage === "beforeDropletCreate" ? 0 : 1);
      const [starting] = await workerRecords();
      expect(starting).toMatchObject({ provisioning: true, dropletId: null, machineRemovedAt: null });
      if (recovery !== "authorized stop") await allow([]);
      await finishNextJob("records:stopProvisioning");
      await finishNextJob("records:removeMachine");
      expect(Date.now()).toBeLessThan(starting!.deadline);
      expect(cloud.dropletQueries).toEqual([starting!.tag]);
      if (stage === "beforeDropletCreate") {
        const [pending] = await workerRecords();
        expect(pending).toMatchObject({ state: "failed", dropletPending: true, machineRemovedAt: null });
        expect(cloud.firewalls).toMatchObject([{ id: pending!.firewallId, tags: [pending!.tag] }]);
        expect(cloud.tags).toEqual([pending!.tag]);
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
        const droplet = cloud.droplets[0]!;
        expect(droplet.tags).toContain(pending!.tag);
        expect(cloud.firewalls[0]!.tags).toEqual([pending!.tag]);
        cloud.writes = [];
        cloud.dropletQueries = [];
        if (recovery === "authorized stop") {
          droplet.region = "nyc2";
          expect(await stop()).toMatchObject({ status: "refused" });
          expect(cloud.writes).toEqual([]);
          expect((await workerRecords())[0]!.machineRemovedAt).toBeNull();
          droplet.region = pending!.region;
          expect(await stop()).toEqual({ status: "removed" });
          expect(cloud.dropletQueries).toEqual([pending!.tag, pending!.tag]);
        } else if (recovery === "retry after a failed delete") {
          const originalId = droplet.id;
          cloud.failing = `DELETE /v2/droplets/${originalId}`;
          await finishNextJob("records:removeMachine");
          expect((await workerRecords())[0]).toMatchObject({ dropletId: originalId, machineRemovedAt: null });
          expect(cloud.writes).toEqual([cloud.failing]);
          cloud.failing = undefined;
          cloud.writes = [];
          droplet.id = originalId + 1;
          await finishNextJob("records:removeMachine");
          expect(cloud.writes).toEqual([]);
          expect(cloud.tags).toEqual([pending!.tag]);
          expect(cloud.firewalls[0]!.id).toBe(pending!.firewallId!);
          expect((await workerRecords())[0]!.machineRemovedAt).toBeNull();
          droplet.id = originalId;
          await action("records:removeMachine", { tag: pending!.tag, connection });
        } else {
          await finishNextJob("records:removeMachine");
          expect(cloud.dropletQueries).toEqual([pending!.tag]);
        }
        expect(Date.now()).toBeLessThan(pending!.deadline);
        expect(cloud.writes).toEqual([
          `DELETE /v2/droplets/${droplet.id}`, `DELETE /v2/firewalls/${pending!.firewallId}`, `DELETE /v2/tags/${pending!.tag}`,
        ]);
      }
      expect((await workerRecords())[0]).toMatchObject({ state: "failed", dropletId: expect.any(Number), machineRemovedAt: expect.any(Number) });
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
    await grantShared({ connection: original, grants: [poolGrant] });
    await allow([poolGrant]);
    const gate = pauseRequest();
    vi.useFakeTimers({ now: Date.now() });
    try {
      expect(await action("workers:createBound", { ...binding(), connection: original, spec: SPEC })).toMatchObject({ status: "ready" });
      expect(await action("workers:createBound", { ...binding(), spec: { ...SPEC, name: "sibling" } })).toMatchObject({ status: "ready" });
      const [record, sibling] = await workerRecords();
      await t.run((ctx) => ctx.db.patch(sibling!._id, { deadline: Date.now() - 120_000 }));
      await grantShared({ connection: original, grants: [] });
      cloud.beforeDropletList = gate.pause;
      cloud.writes = [];
      cloud.dropletQueries = [];
      cloud.apiCredentials.clear();
      expect(await report(reportOf(cloud.droplets[0]!))).toEqual({ status: "accepted" });
      vi.advanceTimersByTime(1);
      await gate.arrived;
      vi.advanceTimersByTime(15_000);
      await t.finishInProgressScheduledFunctions();
      expect(cloud.writes).toEqual([]);
      expect((await workerRecords())[0]!.machineRemovedAt).toBeNull();
      const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
      expect(scheduled.filter(({ state }) => state.kind === "pending").map(({ args, scheduledTime }) => ({ args, scheduledTime })))
        .toContainEqual({ args: [{ tag: record!.tag, connection: original, retry: 1 }], scheduledTime: Date.now() + 60_000 });
      cloud.beforeDropletList = undefined;
      gate.release();
      vi.advanceTimersByTime(60_000);
      await t.finishInProgressScheduledFunctions();
      expect([...cloud.apiCredentials]).toEqual(["shared"]);
      expect(cloud.dropletQueries).toEqual([record!.tag, record!.tag]);
      expect(cloud.writes).toEqual([
        `DELETE /v2/droplets/${record!.dropletId}`, `DELETE /v2/firewalls/${record!.firewallId}`, `DELETE /v2/tags/${record!.tag}`,
      ]);
      expect(cloud.droplets.map(({ id }) => id)).toEqual([sibling!.dropletId!]);
      expect((await workerRecords())[0]).toMatchObject({ state: "succeeded", machineRemovedAt: expect.any(Number) });
    } finally {
      gate.release();
      vi.useRealTimers();
    }
  });

  test("an unresolved droplet POST keeps protection through empty retries until the deadline check", async () => {
    await allow([poolGrant]);
    cloud.failing = "POST /v2/droplets";
    vi.useFakeTimers({ now: Date.now() });
    try {
      expect(await action("workers:createBound", { ...binding(), spec: SPEC })).toMatchObject({ status: "refused" });
      const [record] = await workerRecords();
      await allow([]);
      cloud.writes = [];
      for (let attempt = 0; attempt < 4; attempt++) {
        await finishNextJob("records:removeMachine");
        expect(Date.now()).toBeLessThan(record!.deadline);
        expect(cloud.writes).toEqual([]);
        expect(cloud.firewalls[0]!.id).toBe(record!.firewallId!);
        expect(cloud.tags).toEqual([record!.tag]);
        expect((await workerRecords())[0]).toMatchObject({ connection, state: "failed", machineRemovedAt: null });
      }
      expect(cloud.dropletQueries).toEqual(Array(4).fill(record!.tag));
      await finishNextJob("records:removeMachine");
      expect(Date.now()).toBeGreaterThanOrEqual(record!.deadline + 60_000);
      expect(cloud.dropletQueries).toEqual(Array(5).fill(record!.tag));
      expect(cloud.firewalls).toEqual([]);
      expect(cloud.tags).toEqual([]);
      expect((await workerRecords())[0]!.machineRemovedAt).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test("direct creation under a pool grant also checks a named share pin", async () => {
    await allow([poolGrant, { ...MOUNT, immutableId: share.id }]);
    const spec = { filesystems: [{ filesystem: MOUNT.instance, path: "/cache" }] };
    cloud.shares.push({ ...share, id: "replacement" });
    expect(await create(spec)).toMatchObject({ status: "refused", reason: expect.stringContaining("mount grant") });
    expect(await workerRecords()).toEqual([]);
    expect(cloud.writes).toEqual([]);
    cloud.shares[0]!.id = share.id;
    expect(await create(spec)).toMatchObject({ status: "ready" });
  });

  test("a named mount pinned to a share refuses a replacement with the same name before provisioning", async () => {
    await allow([poolGrant, { ...MOUNT, immutableId: share.id }, { ...MOUNT, instance: "*" }]);
    const start = { ...binding(), spec: { ...SPEC, filesystems: [{ filesystem: MOUNT.instance, path: "/cache" }] } };
    cloud.shares.push({ ...share, id: "replacement" });
    expect(await action("workers:createBound", start)).toMatchObject({ status: "refused" });
    expect(await workerRecords()).toEqual([]);
    expect(cloud.writes).toEqual([]);
    cloud.shares[0]!.id = share.id;
    expect(await action("workers:createBound", start)).toMatchObject({ status: "ready" });
  });

  test("mounts require the exact selected connection and honor read-only and default modes across pools", async () => {
    const shared = await sharedConnection();
    const mount = { ...MOUNT, instance: "inputs/source" };
    const filesystems = [{ filesystem: mount.instance, path: "/source", readOnly: true }, { filesystem: MOUNT.instance, path: "/cache" }];
    const start = { ...binding(), connection: shared, spec: { ...SPEC, filesystems } };
    cloud.shares.push({ ...share }, { ...share, id: "nfs-2", name: "jive-inputs-source" });
    await allow([poolGrant, MOUNT]);
    await grantShared({ connection: shared, grants: [poolGrant, mount] });
    expect(await action("workers:createBound", start)).toMatchObject({ status: "refused" });
    await grantShared({ connection: shared, grants: [poolGrant, mount, { ...MOUNT, instance: "*" }] });
    expect(await action("workers:createBound", start)).toMatchObject({ status: "refused" });
    await grantShared({ connection: shared, grants: [poolGrant, mount, MOUNT] });
    process.env["WORKER_SCOPED_POOL"] = SPEC.pool;
    expect(await action("workers:createBound", start)).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    process.env["WORKER_SCOPED_POOL"] = "jive-compute-test";
    expect(await action("workers:createBound", start)).toMatchObject({ status: "ready" });
    const script = cloud.droplets[0]!.userData;
    expect(script).toContain("nfsvers=4.1,ro");
    expect(script).toContain("target=/source,readonly,volume-nocopy");
    expect(script).toContain("nfsvers=4.1,rw");
    expect(script).toContain("target=/cache'");
  });
});

describe("WORKER_SCOPED_POOL", () => {
  const pool = "jive-compute-test";
  const id = `${pool}/run-1`;
  const list = () => action("workers:list", { connection, caller: WORKFLOW, parent: { pool } });
  const remove = () => action("workers:remove", { connection, caller: WORKFLOW, id });
  const startWrites = ["POST /v2/tags", "POST /v2/firewalls", "POST /v2/droplets"];
  const removeWrites = (record: Awaited<ReturnType<typeof workerRecords>>[number]) => [
    `DELETE /v2/droplets/${record.dropletId}`, `DELETE /v2/firewalls/${record.firewallId}`, `DELETE /v2/tags/${record.tag}`,
  ];

  beforeEach(async () => {
    process.env["WORKER_SCOPED_POOL"] = pool;
    await t.run((ctx) => ctx.db.patch(ctx.db.normalizeId("connections", connection)!, { reach: ["decomp", pool, `${pool}-other`] }));
    await allow([RUN, { ...RUN, permission: "administer" }, MOUNT]);
  });

  test("create, retry, get, list and remove leave an expired sibling pool and its firewall and tag intact", async () => {
    expect(await create({ pool: `${pool}-other` })).toMatchObject({ status: "ready" });
    const [outside] = await workerRecords();
    await t.run((ctx) => ctx.db.patch(outside!._id, { deadline: Date.now() - 120_000 }));
    const before = structuredClone({ droplets: cloud.droplets, firewalls: cloud.firewalls, tags: cloud.tags });
    cloud.writes = [];
    cloud.dropletQueries = [];
    expect(await create({ pool })).toMatchObject({ status: "ready" });
    const active = (await workerRecords()).find((record) => record.worker === id)!;
    const poolTag = cloud.droplets[1]!.tags.find((tag) => tag.startsWith("jive-pool-"))!;
    expect(poolTag).toMatch(/^jive-pool-[a-f0-9]{64}$/);
    expect(cloud.droplets[0]!.tags).not.toContain(poolTag);
    expect(await create({ pool })).toMatchObject({ status: "ready", resource: { id, machines: 1 } });
    expect(await get(id)).toMatchObject({ status: "found", resource: { id, machines: 1 } });
    expect(await list()).toMatchObject({ status: "listed", resources: [{ id, machines: 1 }] });
    expect(cloud.dropletQueries).toEqual(Array(4).fill([poolTag, active.tag]).flat());
    expect(cloud.writes).toEqual(startWrites);
    expect(await remove()).toEqual({ status: "removed" });
    expect(await remove()).toEqual({ status: "removed" });
    expect(cloud.writes).toEqual([...startWrites, ...removeWrites(active)]);
    expect({ droplets: cloud.droplets, firewalls: cloud.firewalls, tags: cloud.tags }).toEqual(before);
    expect((await workerRecords()).find((record) => record._id === outside!._id)?.machineRemovedAt).toBeNull();
    // The same configured mount still serves unscoped production calls.
    await get();
    expect(cloud.writes).toEqual([...startWrites, ...removeWrites(active), ...removeWrites(outside!)]);
  });

  test("cleans an ended machine and a proven orphan, leaving active, wrong-organization and legacy droplets alone", async () => {
    await create({ pool });
    await create({ pool, name: "ended" });
    const [active, ended] = await workerRecords();
    const source = cloud.droplets[0]!;
    const org = source.tags.find((tag) => tag.startsWith("jive-org-"))!;
    const scoped = source.tags.find((tag) => tag.startsWith("jive-pool-"))!;
    expect(cloud.droplets[1]!.tags).toContain(scoped);
    await t.run((ctx) => ctx.db.patch(ended!._id, { state: "succeeded", endedAt: Date.now() }));
    const orphan = "jive-worker-aaaaaaaaaaaaaaaaaaaaaaaa";
    cloud.droplets.push(
      { ...source, id: 1, name: "unrelated-name", tags: ["jive-worker", org, scoped, orphan] },
      { ...source, id: 2, tags: ["jive-worker", "jive-org-other", scoped, orphan] },
      { ...source, id: 3, tags: ["jive-worker", org, orphan] },
      { ...source, id: 4, tags: ["jive-worker", org, scoped, "jive-pool-other", orphan] },
    );
    cloud.writes = [];
    expect(await get(id)).toMatchObject({ resource: { machines: 1 } });
    expect(cloud.writes).toEqual([...removeWrites(ended!), "DELETE /v2/droplets/1"]);
    expect(cloud.droplets.map(({ id }) => id)).toEqual([active!.dropletId!, 2, 3, 4]);
  });

  test("rechecks the unique tag for a worker inserted after the sweep read its records", async () => {
    await create({ pool });
    const [active] = await workerRecords();
    const source = cloud.droplets[0]!;
    const tag = "jive-worker-bbbbbbbbbbbbbbbbbbbbbbbb";
    cloud.beforeDropletList = async () => {
      cloud.beforeDropletList = undefined;
      const { _id, _creationTime, ...fields } = active!;
      await t.run((ctx) => ctx.db.insert("workers", { ...fields, worker: `${pool}/concurrent`, tag, dropletId: null, firewallId: null }));
      cloud.droplets.push({ ...source, id: 7, name: "concurrent", tags: source.tags.map((one) => one === active!.tag ? tag : one) });
    };
    cloud.writes = [];
    expect(await get(id)).toMatchObject({ status: "found" });
    expect(cloud.droplets).toHaveLength(2);
    expect(cloud.writes).toEqual([]);
  });

  test("refuses even a granted outside share and still requires an explicit grant inside the pool", async () => {
    cloud.shares.push(share, { ...share, id: "nfs-2", name: `jive-${pool}-cache` });
    const mount = { filesystem: `${pool}/cache`, path: "/cache", readOnly: true };
    expect(await create({ pool, filesystems: [{ ...mount, filesystem: MOUNT.instance }] })).toMatchObject({ status: "refused" });
    expect(await create({ pool, filesystems: [mount] })).toMatchObject({ status: "refused" });
    expect(await workerRecords()).toEqual([]);
    expect(cloud.writes).toEqual([]);
    await allow([RUN, { ...MOUNT, instance: mount.filesystem }]);
    expect(await create({ pool, filesystems: [mount] })).toMatchObject({ status: "ready" });
    expect(cloud.writes).toEqual(startWrites);
    expect(cloud.droplets[0]!.userData).toContain("nfsvers=4.1,ro");
  });

  test("uses the same guard for scheduled removal, explicit removal and sweep when ownership changes", async () => {
    await create({ pool });
    const [record] = await workerRecords();
    await t.run((ctx) => ctx.db.patch(record!._id, { deadline: Date.now() - 120_000 }));
    cloud.writes = [];
    const droplet = cloud.droplets[0]!;
    const original = droplet.tags;
    droplet.tags = original.map((tag) => tag === record!.tag ? "jive-worker-cccccccccccccccccccccccc" : tag);
    await action("records:removeMachine", { tag: record!.tag });
    expect(await remove()).toMatchObject({ status: "refused" });
    await get(id);
    droplet.tags = original;
    const firewall = cloud.firewalls[0]!;
    firewall.tags = ["production"];
    expect(await remove()).toMatchObject({ status: "refused" });
    firewall.tags = [record!.tag];
    firewall.name = "production";
    await list();
    expect(cloud.writes).toEqual([]);
    expect((await workerRecords())[0]!.machineRemovedAt).toBeNull();
    firewall.name = record!.tag;
    await action("records:removeMachine", { tag: record!.tag });
    expect(cloud.writes).toEqual(removeWrites(record!));
  });

  test("a firewall may include the verified droplet ID but never an additional sibling", async () => {
    await create({ pool });
    await create({ pool: "decomp" });
    const [scoped, sibling] = await workerRecords();
    const firewall = cloud.firewalls[0]!;
    // Put the target on the second page. Missing the page would bypass the attachment check.
    cloud.firewalls.unshift(...Array.from({ length: 200 }, (_, index) => ({
      ...firewall, id: `other-${index}`, name: `other-${index}`, tags: ["other"],
    })));
    firewall.dropletIds = [scoped!.dropletId!, sibling!.dropletId!];
    cloud.writes = [];
    expect(await remove()).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    expect((await workerRecords())[0]!.machineRemovedAt).toBeNull();
    firewall.dropletIds = [scoped!.dropletId!];
    expect(await remove()).toEqual({ status: "removed" });
    expect(cloud.writes).toEqual(removeWrites(scoped!));
    expect(cloud.droplets.map(({ id }) => id)).toEqual([sibling!.dropletId!]);
  });

  test("a legacy worker survives retry and its accepted report removes only its verified machine", async () => {
    delete process.env["WORKER_SCOPED_POOL"];
    await create({ pool });
    const [legacy] = await workerRecords();
    const droplet = cloud.droplets[0]!;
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
    expect(cloud.writes).toEqual(removeWrites(legacy!));
  });

  test("failed creation cleans up only the worker's verified firewall and tag", async () => {
    cloud.failing = "POST /v2/droplets";
    expect(await create({ pool })).toMatchObject({ status: "refused" });
    const [record] = await workerRecords();
    expect(cloud.writes).toEqual([...startWrites, `DELETE /v2/firewalls/${record!.firewallId}`, `DELETE /v2/tags/${record!.tag}`]);
    expect(record!.machineRemovedAt).not.toBeNull();
  });
});

describe("scoped filesystem proof", () => {
  const pool = "jive-compute-test";
  const id = `${pool}/filesystem-proof`;
  const admin = { holder: "organization:acme", organization: ORGANIZATION };
  const grant = { ...ADMINISTER_FILESYSTEMS, instance: id };
  const createFresh = () => action("filesystems:createFresh", { connection, caller: admin, id, region: "nyc2", sizeGib: 50 });
  const foreignShare = {
    id: "50000000-0000-4000-8000-000000000001", name: "jive-jive-compute-test-filesystem-proof",
    region: "nyc2", sizeGib: 50, status: "ACTIVE", host: "10.10.0.6", mountPath: "/foreign", vpcIds: ["vpc-nyc2"],
  };
  const target = (shareId: string) => ({ connection, caller: admin, id, shareId });
  const receipts = () => t.run((ctx) => ctx.db.query("freshShares").collect());

  beforeEach(async () => {
    process.env["WORKER_SCOPED_POOL"] = pool;
    await t.run((ctx) => ctx.db.patch(ctx.db.normalizeId("connections", connection)!, { reach: [pool] }));
    await allow([grant], admin.holder);
  });

  test.each([
    { timing: "already exists", duringCreate: false, status: 409 },
    { timing: "appears during the POST", duringCreate: true, status: 409 },
    { timing: "is returned with HTTP 200", duringCreate: true, status: 200 },
  ])("refuses ownership when a share $timing", async ({ duringCreate, status }) => {
    cloud.existingShareReplyStatus = status;
    if (duringCreate) cloud.beforeShareCreate = () => { cloud.shares.push({ ...foreignShare }); };
    else cloud.shares.push({ ...foreignShare });
    expect(await createFresh()).toMatchObject({ status: "refused" });
    expect(await receipts()).toEqual([]);
    expect(await action("filesystems:removeExact", target(foreignShare.id))).toMatchObject({ status: "refused" });
    expect(cloud.shares).toEqual([foreignShare]);
    expect(cloud.writes).toEqual(["POST /v2/nfs"]);
  });

  test("uses the recorded identity for readback and never removes a same-name replacement", async () => {
    const created = await createFresh();
    expect(created).toMatchObject({ status: "created", region: "nyc2" });
    const [original] = cloud.shares;
    expect(created.shareId).toBe(original!.id);
    expect(await receipts()).toMatchObject([{ connection, organization: ORGANIZATION, holder: admin.holder, filesystem: id, shareId: created.shareId }]);
    expect(await action("filesystems:getExact", target(created.shareId))).toMatchObject({ status: "found", ready: false, vpcIds: ["vpc-nyc2"] });
    await allow([grant], WORKFLOW.holder);
    cloud.apiCredentials.clear();
    expect(await action("filesystems:removeExact", { ...target(created.shareId), caller: WORKFLOW })).toMatchObject({ status: "refused" });
    expect(cloud.apiCredentials.size).toBe(0);
    await allow([{ ...grant, immutableId: foreignShare.id }], admin.holder);
    expect(await action("filesystems:removeExact", target(created.shareId))).toMatchObject({ status: "refused" });
    expect(cloud.apiCredentials.size).toBe(0);
    await allow([grant], admin.holder);
    cloud.shareReadback = { ...foreignShare, status: "DELETED" };
    expect(await action("filesystems:getExact", target(created.shareId))).toMatchObject({ status: "refused" });
    expect(await action("filesystems:removeExact", target(created.shareId))).toMatchObject({ status: "refused" });
    expect(cloud.shares).toEqual([original!]);
    cloud.shareReadback = undefined;
    cloud.shares = [{ ...foreignShare }];
    expect(await action("filesystems:getExact", target(created.shareId))).toEqual({ status: "missing" });
    expect(await action("filesystems:removeExact", target(created.shareId))).toEqual({ status: "missing" });
    expect(cloud.shares).toEqual([foreignShare]);
    expect(cloud.writes).toEqual(["POST /v2/nfs"]);
  });

  test("refuses the receipt on a second connection to the same team even with an exact grant", async () => {
    const { shareId } = await createFresh();
    const shared = await action("connection:connectShared", {
      owner: "sam", uses: [{ organization: ORGANIZATION, reach: [pool] }],
      blob: consent({ code: SHARED_CODE }), requested: OFFERED_TYPES,
    });
    expect(shared.status).toBe("connected");
    await t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
      connection: shared.connection, organization: ORGANIZATION, holder: admin.holder, grants: [{ ...grant, immutableId: shareId }],
    });
    cloud.apiCredentials.clear();
    const targetOnShared = { ...target(shareId), connection: shared.connection };
    expect(await action("filesystems:getExact", targetOnShared)).toMatchObject({ status: "refused" });
    expect(await action("filesystems:removeExact", targetOnShared)).toMatchObject({ status: "refused" });
    expect(cloud.apiCredentials.size).toBe(0);
    expect(cloud.shares).toHaveLength(1);
  });

  test("reads the bound worker's exact region and VPC and only deletes the recorded share", async () => {
    const { shareId } = await createFresh();
    cloud.shares[0]!.status = "ACTIVE";
    await allow([{ ...RUN, instance: pool }, { ...MOUNT, instance: id, immutableId: shareId }]);
    const worker = `${pool}/${SPEC.name}`;
    const call = { connection, caller: WORKFLOW, id: pool };
    const spec = { ...SPEC, pool, filesystems: [{ filesystem: id, path: "/proof", readOnly: true }] };
    expect(await action("workers:createBound", { ...call, spec })).toMatchObject({ status: "ready" });
    const placement = await action("workers:getPlacement", { ...call, worker });
    const filesystem = await action("filesystems:getExact", target(shareId));
    expect(filesystem).toMatchObject({ status: "found", shareId, region: "nyc2", vpcIds: ["vpc-nyc2"], ready: true });
    const [droplet] = cloud.droplets;
    expect(placement).toEqual({ status: "found", dropletId: droplet!.id, region: filesystem.region, vpcId: filesystem.vpcIds[0] });
    droplet!.region = "atl1";
    expect(await action("workers:getPlacement", { ...call, worker })).toMatchObject({ status: "refused" });
    droplet!.region = "nyc2";
    const vpc = droplet!.vpcId;
    droplet!.vpcId = null;
    expect(await action("workers:getPlacement", { ...call, worker })).toMatchObject({ status: "refused" });
    droplet!.vpcId = vpc;
    expect(await action("workers:removeBound", { ...call, worker })).toEqual({ status: "removed" });
    cloud.shares.push({ ...foreignShare, name: "keep-this-share" });
    expect(await action("filesystems:removeExact", target(shareId))).toEqual({ status: "removed" });
    expect(await action("filesystems:getExact", target(shareId))).toEqual({ status: "missing" });
    expect(cloud.shares).toEqual([{ ...foreignShare, name: "keep-this-share" }]);
    expect(cloud.writes.filter((call) => call.startsWith("DELETE /v2/nfs/"))).toEqual([`DELETE /v2/nfs/${shareId}`]);
  });

  test("refuses without reaching DigitalOcean when the mount is configured for another pool", async () => {
    process.env["WORKER_SCOPED_POOL"] = "another-pool";
    cloud.apiCredentials.clear();
    expect(await createFresh()).toMatchObject({ status: "refused" });
    expect(cloud.apiCredentials.size).toBe(0);
    expect(cloud.writes).toEqual([]);
  });
});

describe("filesystems", () => {
  test.each([
    { name: "refuses a mount granted only on the direct connection", worker: "direct-mount", direct: [RUN, MOUNT], shared: [RUN], missing: MOUNT },
    { name: "starts with a mount granted only on the shared connection", worker: "shared-mount", direct: [RUN], shared: [RUN, MOUNT] },
    { name: "refuses to run with a worker grant only on the direct connection", worker: "direct-run", direct: [RUN, MOUNT], shared: [MOUNT], missing: RUN },
  ])("a shared connection to the same team $name", async ({ worker, direct, shared, missing }) => {
    process.env["WORKER_SCOPED_POOL"] = SPEC.pool;
    cloud.shares.push({ ...share });
    const selected = await action("connection:connectShared", {
      owner: "sam", uses: [{ organization: ORGANIZATION, reach: [SPEC.pool] }],
      blob: consent({ code: SHARED_CODE }), requested: OFFERED_TYPES,
    });
    expect(selected.status).toBe("connected");
    expect(selected.connection).not.toBe(connection);
    expect(await query("connection:forOrganization", { organization: ORGANIZATION })).toMatchObject([
      { connection, account: { id: "team-uuid" } },
      { connection: selected.connection, account: { id: "team-uuid" } },
    ]);
    await allow(direct);
    await t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
      connection: selected.connection, organization: ORGANIZATION, holder: WORKFLOW.holder, grants: shared,
    });

    cloud.apiCredentials.clear();
    const spec = { ...SPEC, name: worker, filesystems: [{ filesystem: MOUNT.instance, path: "/cache" }] };
    const answer = await action("workers:create", { connection: selected.connection, caller: WORKFLOW, spec });
    if (missing !== undefined) {
      expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining(`has no grant of "${missing.permission}"`) });
      expect(await workerRecords()).toEqual([]);
      expect(cloud.writes).toEqual([]);
      expect(cloud.droplets).toHaveLength(0);
      return;
    }
    expect(answer).toMatchObject({ status: "ready", resource: { id: `${SPEC.pool}/${worker}`, state: "starting", machines: 1 } });
    expect([...cloud.apiCredentials]).toEqual(["shared"]);
    expect(cloud.droplets).toHaveLength(1);
    expect(cloud.droplets[0]!.userData.includes("type=volume,source=jive-volume-0,target=/cache")).toBe(true);
  });

  test("a worker mounts a share it may mount, in the share's region and VPC, with NFS to its host and nothing else", async () => {
    await allow([RUN, MOUNT]);
    await allow([ADMINISTER_FILESYSTEMS], "organization:acme");
    const admin = { holder: "organization:acme", organization: ORGANIZATION };
    expect(await action("filesystems:create", { connection, caller: admin, spec: { pool: "decomp", name: "compiler-cache", sizeGib: 50, region: "nyc2" } }))
      .toMatchObject({ status: "ready", resource: { id: "decomp/compiler-cache", state: "creating" } });
    expect(await create({ filesystems: [{ filesystem: "decomp/compiler-cache", path: "/cache" }] })).toMatchObject({ status: "refused" });
    cloud.shares[0]!.status = "ACTIVE";
    expect(await create({ filesystems: [{ filesystem: "decomp/compiler-cache", path: "/cache" }] })).toMatchObject({ status: "ready" });
    const droplet = cloud.droplets[0]!;
    expect(droplet).toMatchObject({ region: "nyc2", vpcId: "vpc-nyc2" });
    expect(droplet.userData).toContain("o=addr=10.10.0.5,nfsvers=4.1,rw");
    expect(droplet.userData).toContain("type=volume,source=jive-volume-0,target=/cache");
    expect(cloud.firewalls[0]!.outbound).toContainEqual({ protocol: "tcp", ports: "2049", destinations: { addresses: ["10.10.0.5/32"] } });
  });

  test("a worker may not mount a share it has no grant on", async () => {
    await allow([RUN]);
    cloud.shares.push({ ...share });
    expect(await create({ filesystems: [{ filesystem: "decomp/compiler-cache", path: "/cache" }] })).toMatchObject({ status: "refused" });
    expect(await create({ filesystems: [{ filesystem: MOUNT.instance, path: "/cache", readOnly: true }] })).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
    expect(cloud.droplets).toEqual([]);
  });

  test("grows and is never shrunk, and is removed", async () => {
    await allow([ADMINISTER_FILESYSTEMS], "organization:acme");
    const admin = { connection, caller: { holder: "organization:acme", organization: ORGANIZATION } };
    await action("filesystems:create", { ...admin, spec: { pool: "decomp", name: "compiler-cache", sizeGib: 50, region: "atl1" } });
    expect(await action("filesystems:update", { ...admin, id: "decomp/compiler-cache", changes: { sizeGib: 40 } })).toMatchObject({ status: "refused" });
    expect(await action("filesystems:update", { ...admin, id: "decomp/compiler-cache", changes: { sizeGib: 100 } })).toMatchObject({ status: "inProgress" });
    expect(cloud.shares[0]!.sizeGib).toBe(100);
    expect(await action("filesystems:list", { ...admin, parent: { pool: "decomp" } })).toMatchObject({ status: "listed", resources: [{ id: "decomp/compiler-cache", sizeGib: 100 }] });
    expect(await action("filesystems:remove", { ...admin, id: "decomp/compiler-cache" })).toEqual({ status: "removed" });
    expect(cloud.shares).toEqual([]);
  });

  test("a share under DigitalOcean's smallest isn't made", async () => {
    await allow([ADMINISTER_FILESYSTEMS], "organization:acme");
    const answer = await action("filesystems:create", { connection, caller: { holder: "organization:acme", organization: ORGANIZATION }, spec: { pool: "decomp", name: "small", sizeGib: 10, region: "atl1" } });
    expect(answer).toMatchObject({ status: "refused" });
    expect(cloud.writes).toEqual([]);
  });
});

// Register the actual NFS options without attaching the fake endpoint. Run the generated worker commands
// on one local Docker volume so the second worker can read the first worker's output.
test.if(process.env.GITHUB_ACTIONS === "true")("Docker accepts the NFS arguments and enforces worker writes by mount mode", async () => {
  await allow([RUN, MOUNT]);
  cloud.shares.push({ ...share });
  const volume = "jive-ci-" + crypto.randomUUID();
  const driver = volume + "-nfs";
  try {
    for (const mode of [
      { name: "writer", mount: {}, access: "rw", command: "echo original > /cache/input && cat /cache/input" },
      { name: "reader", mount: { readOnly: true }, access: "ro",
        command: "cat /cache/input; if touch /cache/forbidden; then exit 1; fi; test ! -e /cache/forbidden; cat /cache/input" },
    ]) {
      expect(await create({
        name: mode.name, image: "busybox:1.37.0", command: ["sh", "-ec", mode.command],
        filesystems: [{ filesystem: MOUNT.instance, path: "/cache", ...mode.mount }],
      })).toMatchObject({ status: "ready" });
      const lines = cloud.droplets.at(-1)!.userData.split("\n");
      const register = lines.find((line) => line.startsWith("docker volume create "))!;
      const run = lines.find((line) => line.includes(" docker run "))!;
      expect(register).toContain(" jive-volume-0 ");
      expect(run).toContain("source=jive-volume-0,target=/cache");
      await $`bash -eu -c ${register.replace("jive-volume-0", driver)}`;
      const options = await $`docker volume inspect -f '{{.Options.type}} {{.Options.o}} {{.Options.device}}' ${driver}`.text();
      expect(options.trim()).toBe(`nfs4 addr=${share.host},nfsvers=4.1,${mode.access} :${share.mountPath}`);
      await $`docker volume rm ${driver}`.quiet();
      const invocation = run.replace("jive-volume-0", volume).replace("/run/jive/task.env", "/dev/null").replace(' >> "$LOG"', "");
      const output = await $`bash -eu -c ${"remaining=90; " + invocation}`.text();
      expect(output).toContain("original");
      if (mode.access === "ro") expect(output).toContain("Read-only file system");
    }
  } finally {
    await $`docker volume rm ${driver} ${volume}`.quiet().nothrow();
  }
}, 180_000);

describe("upgrading a mounted connector in place", () => {
  const migrate = (args: { connection: string; organization: string }) =>
    t.mutation(makeFunctionReference<"mutation">("connection:migrateFilesystems"), args);
  const snapshot = () => t.run(async (ctx) => ({
    connections: await ctx.db.query("connections").collect(),
    grants: await ctx.db.query("grants").collect(),
    uses: await ctx.db.query("connectionUses").collect(),
    workers: await ctx.db.query("workers").collect(),
    scheduled: await ctx.db.system.query("_scheduled_functions").collect(),
  }));

  // Reconstruct the old stored spelling without using the new API to authorize a legacy type.
  const storeOldNames = (connection: string) => t.run(async (ctx) => {
    const id = ctx.db.normalizeId("connections", connection)!;
    const row = (await ctx.db.get(id))!;
    if (row.resources) await ctx.db.patch(id, {
      resources: row.resources.map((ref) => ref.resourceType === "filesystem" ? { ...ref, resourceType: "volume" } : ref),
    });
    for (const grant of await ctx.db.query("grants").withIndex("by_connection_and_holder", (q) => q.eq("connection", id)).collect()) {
      if (grant.resourceType === "filesystem") await ctx.db.patch(grant._id, { resourceType: "volume" });
    }
  });

  test("preserves credentials, pins, IDs, active workers and retries without creating another share", async () => {
    cloud.shares.push({ ...share });
    await allow([RUN, { ...MOUNT, immutableId: share.id }]);
    await allow([ADMINISTER_FILESYSTEMS], "organization:acme");
    const filesystems = [{ filesystem: MOUNT.instance, path: "/cache" }];
    expect(await create({ filesystems })).toMatchObject({ status: "ready" });
    const body = reportOf(cloud.droplets[0]!);
    const expected = await snapshot();
    await storeOldNames(connection);
    cloud.writes = [];
    const owner = { connection, organization: ORGANIZATION };
    expect(await migrate(owner)).toEqual({ grants: 2, resources: 1 });
    expect(await migrate(owner)).toEqual({ grants: 0, resources: 0 });
    expect(await snapshot()).toEqual(expected);
    expect(await query("connection:forOrganization", { organization: ORGANIZATION })).toMatchObject([{ connection, resources: [WORKER, FILESYSTEM] }]);
    expect(await action("filesystems:get", { connection, caller: WORKFLOW, id: MOUNT.instance }))
      .toMatchObject({ status: "found", resource: { id: MOUNT.instance } });
    expect(await action("filesystems:remove", { connection, caller: WORKFLOW, id: MOUNT.instance })).toMatchObject({ status: "refused" });
    expect(await create({ filesystems })).toMatchObject({ status: "ready", resource: { id: "decomp/run-1" } });
    expect(cloud.droplets).toHaveLength(1);
    expect(cloud.writes).toEqual([]);
    expect(await create({ name: "reader", filesystems: [{ ...filesystems[0]!, readOnly: true }] })).toMatchObject({ status: "ready" });
    const script = cloud.droplets.at(-1)!.userData;
    expect(script).toContain("--opt 'o=addr=10.10.0.5,nfsvers=4.1,ro' --opt 'device=:/123456/old-share-uuid'");
    expect(script).toContain("'--mount' 'type=volume,source=jive-volume-0,target=/cache,readonly,volume-nocopy'");
    expect(cloud.shares).toEqual([share]);
    expect(cloud.writes.filter((call) => call.includes("/nfs"))).toEqual([]);
    expect(await report(body)).toEqual({ status: "accepted" });
  });

  test.each([
    { name: "implicit legacy selection", implicit: true, status: "found" },
    { name: "worker-only selection with a dormant grant", implicit: false, status: "refused" },
  ])("retains the $name", async ({ implicit, status }) => {
    await allow([RUN, MOUNT]);
    cloud.shares.push({ ...share });
    await t.run((ctx) => ctx.db.patch(ctx.db.normalizeId("connections", connection)!, { resources: implicit ? undefined : [WORKER] }));
    const expected = await snapshot();
    await storeOldNames(connection);
    expect(await migrate({ connection, organization: ORGANIZATION })).toEqual({ resources: 0, grants: 1 });
    expect(await snapshot()).toEqual(expected);
    expect(await action("filesystems:get", { connection, caller: WORKFLOW, id: MOUNT.instance })).toMatchObject({ status });
  });

  test("only the shared owner can migrate all uses, preserving separate reach and grants on the same holder", async () => {
    const uses = [{ organization: "org-a", reach: ["decomp"] }, { organization: "org-b", reach: ["other"] }];
    const shared = await action("connection:connectShared", { owner: "sam", uses, blob: consent({}), requested: OFFERED_TYPES });
    expect(shared.status).toBe("connected");
    for (const { organization } of uses) {
      await t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
        connection: shared.connection, organization, holder: WORKFLOW.holder,
        grants: [organization === "org-a" ? MOUNT : ADMINISTER_FILESYSTEMS],
      });
    }
    await allow([MOUNT]);
    await storeOldNames(connection);
    const expected = await snapshot();
    await storeOldNames(shared.connection);
    const before = await snapshot();
    await expect(migrate({ connection: shared.connection, organization: "org-a" })).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    expect(await migrate({ connection: shared.connection, organization: "account:sam" })).toEqual({ resources: 1, grants: 2 });
    expect(await snapshot()).toEqual(expected);
    cloud.shares.push({ ...share });
    for (const { organization } of uses) {
      expect(await action("filesystems:get", { connection: shared.connection, caller: { ...WORKFLOW, organization }, id: MOUNT.instance }))
        .toMatchObject({ status: organization === "org-a" ? "found" : "refused" });
    }
  });

  test("refuses to merge mixed grants and never exposes the old type", async () => {
    await allow([MOUNT]);
    await storeOldNames(connection);
    await allow([ADMINISTER_FILESYSTEMS], "another-holder");
    const before = await snapshot();
    await expect(migrate({ connection, organization: ORGANIZATION })).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    const legacy = { provider: "compute", resourceType: "volume" };
    expect(await query("connection:request", { requested: [legacy] })).toMatchObject({ status: "refused" });
    await expect(allow([{ ...MOUNT, resourceType: "volume" }])).rejects.toThrow();
    expect(await query("connection:offers", {})).toEqual([expect.objectContaining(WORKER), expect.objectContaining(FILESYSTEM)]);
  });

  test("connection.schema describes the compute provider and its worker and filesystem resource types", async () => {
    expect(await query("connection:schema", {})).toEqual([
      expect.objectContaining({
        provider: "compute",
        resourceTypes: [
          expect.objectContaining({ name: "worker", module: "workers" }),
          expect.objectContaining({ name: "filesystem", module: "filesystems" }),
        ],
      }),
    ]);
  });
});

describe("the account's status", () => {
  const status = async () => (await query("connection:forOrganization", { organization: ORGANIZATION }))[0].status;
  const endsSoon = () => t.run(async (ctx) => {
    for (const one of await ctx.db.query("connections").collect()) await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 });
  });
  const signInAgain = () => action("connection:connect", { organization: ORGANIZATION, reach: ["decomp"], blob: consent({}), requested: OFFERED_TYPES });
  beforeEach(() => allow([RUN]));

  test("is expired once DigitalOcean refuses the token, until the person signs in again", async () => {
    expect(await status()).toEqual({ _tag: "Connected" });
    cloud.everyCall = () => Response.json({ id: "Unauthorized", message: "Unable to authenticate you" }, { status: 401 });
    expect(await create()).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await status()).toEqual({ _tag: "SignInExpired" });
    cloud.everyCall = undefined;
    expect(await signInAgain()).toMatchObject({ status: "connected", connection });
    expect(await status()).toEqual({ _tag: "Connected" });
  });

  test.each([
    { name: "HTTP 400 invalid_grant", renewalAnswer: () => Response.json({ error: "invalid_grant" }, { status: 400 }) },
    { name: "HTTP 401 invalid_request, seen for a used refresh token", renewalAnswer: () => Response.json({ error: "invalid_request" }, { status: 401 }) },
  ])("is expired once a renewal gets $name", async ({ renewalAnswer }) => {
    await endsSoon();
    cloud.renewalAnswer = renewalAnswer;
    expect(await create()).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await status()).toEqual({ _tag: "SignInExpired" });
  });

  test.each([
    { name: "HTTP 400 invalid_request, a malformed request", renewalAnswer: () => Response.json({ error: "invalid_request" }, { status: 400 }) },
    { name: "an outage", renewalAnswer: () => new Response("unavailable", { status: 503 }) },
  ])("stays connected when a renewal gets $name", async ({ renewalAnswer }) => {
    await endsSoon();
    cloud.renewalAnswer = renewalAnswer;
    expect(await create()).toMatchObject({ status: "refused" });
    expect(await status()).toEqual({ _tag: "Connected" });
  });

  test.each([
    { name: "a missing permission", answer: () => Response.json({ id: "Forbidden", message: "You are not authorized to perform this operation" }, { status: 403 }) },
    { name: "a rate limit", answer: () => Response.json({ id: "too_many_requests" }, { status: 429 }) },
    { name: "an outage", answer: () => new Response(null, { status: 503 }) },
  ])("stays connected after $name", async ({ answer }) => {
    cloud.everyCall = answer;
    expect(await create()).toMatchObject({ status: "refused" });
    expect(await status()).toEqual({ _tag: "Connected" });
  });
});
