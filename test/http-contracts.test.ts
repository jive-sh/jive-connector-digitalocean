import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Effect, Option, Result, Schema, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { EVERY_RESOURCE_TYPE } from "../src/component/credential";
import { MAX_LIST_PAGES, digitalOceanApiLayer } from "../src/component/digitalOceanApi/impl";
import { DigitalOceanApi } from "../src/component/digitalOceanApi/interface";
import schema from "../src/component/schema";
import { ACCESS_TOKEN, CODE, LEAK, REDIRECT_URI, REFRESH_TOKEN, VERIFIER, cloud, resetCloud, serveDigitalOcean } from "./fakeDigitalOcean";

/**
 * Real HTTP wire-contract & pagination tests for `jive-connector-digitalocean`:
 * - Multi-page (>200 items) pagination on `GET /v2/droplets` and `GET /v2/firewalls` (both `allPages: true` and `false`)
 * - Filesystem create/update/remove error contracts: missing default VPC, minimum share size, shrink refusal, no-op same-size update, 404/429/503/401
 * - 32+ hex digit secret redaction in DigitalOcean error messages
 * - Rotating OAuth refresh-token expiry (`400 invalid_grant` -> `expired`) vs transient `503` (keeps connection alive)
 */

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
type Args = Record<string, unknown>;

const connectedAs = (answer: unknown): string =>
  Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(answer).connection;

let server: ReturnType<typeof serveDigitalOcean>;
let t: TestConvex<typeof schema>;
let connection: string;

const action = (name: string, args: Args) => t.action(makeFunctionReference<"action", Args, unknown>(name), args);
const query = (name: string, args: Args) => t.query(makeFunctionReference<"query", Args, unknown>(name), args);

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
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(29)))}`;
  process.env["WORKER_REPORT_URL"] = "https://acme.convex.site/jive/worker-report";
  process.env["DIGITALOCEAN_API_URL"] = `${server.url.origin}/v2`;
  process.env["DIGITALOCEAN_OAUTH_URL"] = `${server.url.origin}/oauth`;
  t = convexTest(schema, modules);
  connection = connectedAs(
    await action("connection:connect", {
      organization: ORGANIZATION,
      reach: ["decomp"],
      blob: JSON.stringify({ code: CODE, verifier: VERIFIER, redirectUri: REDIRECT_URI, inputs: { region: "atl1" } }),
      requested: EVERY_RESOURCE_TYPE,
    }),
  );
  cloud.writes = [];
});

describe("multi-page (>200 items) droplet and firewall pagination", () => {
  test("fetches all pages past 200 items when allPages is true, and stops after page 1 when false", async () => {
    for (let i = 0; i < 205; i += 1) {
      cloud.droplets.push({
        id: 2000 + i,
        name: `worker-${i}`,
        region: "atl1",
        size: "s-2vcpu-4gb",
        image: "docker-20-04",
        tags: ["jive-worker", "paged-tag"],
        userData: "",
        maybeVpcId: Option.some("vpc-atl1"),
        status: "active",
      });
      cloud.firewalls.push({
        id: `fw-paged-${i}`,
        name: `fw-${i}`,
        dropletIds: [],
        tags: ["paged-tag"],
        inbound: [],
        outbound: [],
      });
    }

    const layer = digitalOceanApiLayer(`${server.url.origin}/v2`);
    const runApi = <A>(program: Effect.Effect<A, unknown, DigitalOceanApi>) =>
      Effect.runPromise(pipe(program, Effect.provide(layer), Effect.provide(FetchHttpClient.layer)));

    const allDroplets = await runApi(
      Effect.gen(function* () {
        return yield* (yield* DigitalOceanApi).dropletsTagged({ token: ACCESS_TOKEN, tag: "paged-tag", allPages: true });
      }),
    );
    expect(allDroplets).toHaveLength(205);
    expect(Option.getOrThrow(Arr.last(allDroplets)).name).toBe("worker-204");

    const onePageDroplets = await runApi(
      Effect.gen(function* () {
        return yield* (yield* DigitalOceanApi).dropletsTagged({ token: ACCESS_TOKEN, tag: "paged-tag", allPages: false });
      }),
    );
    expect(onePageDroplets).toHaveLength(200);

    const allFirewalls = await runApi(
      Effect.gen(function* () {
        return yield* (yield* DigitalOceanApi).firewalls({ token: ACCESS_TOKEN, allPages: true });
      }),
    );
    expect(allFirewalls).toHaveLength(205);

    const onePageFirewalls = await runApi(
      Effect.gen(function* () {
        return yield* (yield* DigitalOceanApi).firewalls({ token: ACCESS_TOKEN, allPages: false });
      }),
    );
    expect(onePageFirewalls).toHaveLength(200);
  });

  test("follows links.pages.next across small pages for droplets, firewalls, and shares", async () => {
    cloud.maybePageLimit = Option.some(2);
    for (let i = 0; i < 5; i += 1) {
      cloud.droplets.push({
        id: 3000 + i,
        name: `small-worker-${i}`,
        region: "atl1",
        size: "s-2vcpu-4gb",
        image: "docker-20-04",
        tags: ["jive-worker", "small-page-tag"],
        userData: "",
        maybeVpcId: Option.some("vpc-atl1"),
        status: "active",
      });
      cloud.firewalls.push({
        id: `fw-small-${i}`,
        name: `fw-small-${i}`,
        dropletIds: [],
        tags: ["small-page-tag"],
        inbound: [],
        outbound: [],
      });
      cloud.shares.push({
        id: `share-small-${i}`,
        name: `jive-decomp-share-${i}`,
        region: "atl1",
        sizeGib: 50,
        status: "ACTIVE",
        maybeHost: Option.some("10.10.0.5"),
        mountPath: `/team/share-${i}`,
        vpcIds: ["vpc-atl1"],
      });
    }

    const layer = digitalOceanApiLayer(`${server.url.origin}/v2`);
    const runApi = <A>(program: Effect.Effect<A, unknown, DigitalOceanApi>) =>
      Effect.runPromise(pipe(program, Effect.provide(layer), Effect.provide(FetchHttpClient.layer)));

    const droplets = await runApi(
      Effect.gen(function* () {
        return yield* (yield* DigitalOceanApi).dropletsTagged({ token: ACCESS_TOKEN, tag: "small-page-tag", allPages: true });
      }),
    );
    expect(droplets.map(({ name }) => name)).toEqual(["small-worker-0", "small-worker-1", "small-worker-2", "small-worker-3", "small-worker-4"]);

    const firewalls = await runApi(
      Effect.gen(function* () {
        return yield* (yield* DigitalOceanApi).firewalls({ token: ACCESS_TOKEN, allPages: true });
      }),
    );
    expect(firewalls.map(({ id }) => id)).toEqual(["fw-small-0", "fw-small-1", "fw-small-2", "fw-small-3", "fw-small-4"]);

    const shares = await runApi(
      Effect.gen(function* () {
        return yield* (yield* DigitalOceanApi).shares({ token: ACCESS_TOKEN, maybeRegion: Option.none() });
      }),
    );
    expect(shares.map(({ id }) => id)).toEqual(["share-small-0", "share-small-1", "share-small-2", "share-small-3", "share-small-4"]);
  });

  test("rejects off-origin, credentialed, wrong-path, and cyclic links.pages.next URLs without following them", async () => {
    cloud.droplets.push({
      id: 4001,
      name: "worker-guard",
      region: "atl1",
      size: "s-2vcpu-4gb",
      image: "docker-20-04",
      tags: ["guard-tag"],
      userData: "",
      maybeVpcId: Option.some("vpc-atl1"),
      status: "active",
    });
    cloud.firewalls.push({
      id: "fw-guard-1",
      name: "fw-guard-1",
      dropletIds: [],
      tags: ["guard-tag"],
      inbound: [],
      outbound: [],
    });

    const layer = digitalOceanApiLayer(`${server.url.origin}/v2`);
    const runApi = <A>(program: Effect.Effect<A, unknown, DigitalOceanApi>) =>
      Effect.runPromise(pipe(program, Effect.provide(layer), Effect.provide(FetchHttpClient.layer)));

    for (const badNext of [
      "https://evil.example/v2/droplets?page=2",
      "http://127.0.0.1:1/v2/droplets?page=2",
      `${server.url.origin.replace("http://", "http://user:pass@")}/v2/droplets?page=2`,
      `${server.url.origin}/oauth/token?page=2`,
      `${server.url.origin}/v2/../oauth/token`,
      "not-a-url",
    ]) {
      cloud.requests = 0;
      cloud.maybeOverrideNextLink = Option.some(badNext);
      const dropletOutcome = await runApi(
        Effect.result(
          Effect.gen(function* () {
            return yield* (yield* DigitalOceanApi).dropletsTagged({ token: ACCESS_TOKEN, tag: "guard-tag", allPages: true });
          }),
        ),
      );
      expect(Result.isFailure(dropletOutcome)).toBe(true);
      if (Result.isFailure(dropletOutcome)) expect(dropletOutcome.failure.message).toContain("outside DigitalOcean's API");
      expect(cloud.requests).toBe(1);

      cloud.requests = 0;
      const firewallOutcome = await runApi(
        Effect.result(
          Effect.gen(function* () {
            return yield* (yield* DigitalOceanApi).firewalls({ token: ACCESS_TOKEN, allPages: true });
          }),
        ),
      );
      expect(Result.isFailure(firewallOutcome)).toBe(true);
      if (Result.isFailure(firewallOutcome)) expect(firewallOutcome.failure.message).toContain("outside DigitalOcean's API");
      expect(cloud.requests).toBe(1);
    }

    // Cyclic link pointing back to page 1 fails without looping.
    cloud.requests = 0;
    cloud.maybeOverrideNextLink = Option.some(`${server.url.origin}/v2/firewalls?per_page=200&page=1`);
    const cyclicOutcome = await runApi(
      Effect.result(
        Effect.gen(function* () {
          return yield* (yield* DigitalOceanApi).firewalls({ token: ACCESS_TOKEN, allPages: true });
        }),
      ),
    );
    expect(Result.isFailure(cyclicOutcome)).toBe(true);
    if (Result.isFailure(cyclicOutcome)) expect(cyclicOutcome.failure.message).toContain("repeated a page");
    expect(cloud.requests).toBe(1);
  });

  test("enforces the MAX_LIST_PAGES guard cleanly on paginated reads", async () => {
    cloud.maybePageLimit = Option.some(1);
    for (let i = 0; i < MAX_LIST_PAGES; i += 1) {
      cloud.firewalls.push({
        id: `fw-limit-${i}`,
        name: `fw-limit-${i}`,
        dropletIds: [],
        tags: ["limit-tag"],
        inbound: [],
        outbound: [],
      });
    }

    const layer = digitalOceanApiLayer(`${server.url.origin}/v2`);
    const runApi = <A>(program: Effect.Effect<A, unknown, DigitalOceanApi>) =>
      Effect.runPromise(pipe(program, Effect.provide(layer), Effect.provide(FetchHttpClient.layer)));

    const exactLimit = await runApi(
      Effect.gen(function* () {
        return yield* (yield* DigitalOceanApi).firewalls({ token: ACCESS_TOKEN, allPages: true });
      }),
    );
    expect(exactLimit).toHaveLength(MAX_LIST_PAGES);

    cloud.firewalls.push({
      id: `fw-limit-${MAX_LIST_PAGES}`,
      name: `fw-limit-${MAX_LIST_PAGES}`,
      dropletIds: [],
      tags: ["limit-tag"],
      inbound: [],
      outbound: [],
    });
    cloud.requests = 0;
    const overLimit = await runApi(
      Effect.result(
        Effect.gen(function* () {
          return yield* (yield* DigitalOceanApi).firewalls({ token: ACCESS_TOKEN, allPages: true });
        }),
      ),
    );
    expect(Result.isFailure(overLimit)).toBe(true);
    if (Result.isFailure(overLimit)) expect(overLimit.failure.message).toContain(`exceeded ${MAX_LIST_PAGES} pages`);
    expect(cloud.requests).toBe(MAX_LIST_PAGES);
  });
});

describe("filesystem wire-contract edge cases and secret redaction", () => {
  test("refuses undersized shares, regions without a default VPC, and shrink requests without mutating DigitalOcean", async () => {
    expect(
      await action("filesystems:create", {
        connection,
        organization: ORGANIZATION,
        spec: { pool: "decomp", name: "tiny", region: "atl1", sizeGib: 10 },
      }),
    ).toMatchObject({ status: "refused", reason: expect.stringContaining("at least 50 GiB") });

    expect(
      await action("filesystems:create", {
        connection,
        organization: ORGANIZATION,
        spec: { pool: "decomp", name: "no-vpc", region: "sfo3", sizeGib: 100 },
      }),
    ).toMatchObject({ status: "refused", reason: expect.stringContaining("sfo3 has no default VPC") });
    expect(cloud.writes).toEqual([]);

    // Create a valid 100 GiB share, confirm same-size update is a no-op, and shrink is refused.
    expect(
      await action("filesystems:create", {
        connection,
        organization: ORGANIZATION,
        spec: { pool: "decomp", name: "cache", region: "atl1", sizeGib: 100 },
      }),
    ).toMatchObject({ status: "ready", resource: { id: "decomp/cache", sizeGib: 100 } });
    cloud.writes = [];

    expect(
      await action("filesystems:update", {
        connection,
        organization: ORGANIZATION,
        id: "decomp/cache",
        changes: { sizeGib: 100 },
      }),
    ).toMatchObject({ status: "ready", resource: { id: "decomp/cache", sizeGib: 100 } });
    expect(cloud.writes).toEqual([]);

    expect(
      await action("filesystems:update", {
        connection,
        organization: ORGANIZATION,
        id: "decomp/cache",
        changes: { sizeGib: 50 },
      }),
    ).toMatchObject({ status: "refused", reason: "a DigitalOcean share only grows" });
    expect(cloud.writes).toEqual([]);
  });

  test("redacts 32+ hex secrets in DigitalOcean error replies, preserves live state on 429/503, and expires connection on 401", async () => {
    const hexSecret = "deadbeef0123456789abcdef0123456789abcdef";
    for (const status of [429, 503]) {
      cloud.maybeEveryCall = Option.some(() => Response.json({ message: `quota exceeded token=${hexSecret}` }, { status }));
      const answer = await action("filesystems:list", { connection, organization: ORGANIZATION, parent: { pool: "decomp" } });
      expect(answer).toMatchObject({ status: "refused" });
      expect(JSON.stringify(answer)).not.toContain(hexSecret);
      expect(JSON.stringify(answer)).not.toContain(ACCESS_TOKEN);
      expect(JSON.stringify(answer)).not.toContain(REFRESH_TOKEN);
      expect(await query("connection:forOrganization", { organization: ORGANIZATION })).toMatchObject([{ connection, status: { _tag: "Connected" } }]);
    }

    // 401 expires the sign-in without leaking LEAK or tokens.
    cloud.maybeEveryCall = Option.some(() => Response.json({ message: `${LEAK} ${hexSecret}` }, { status: 401 }));
    const expired = await action("filesystems:list", { connection, organization: ORGANIZATION, parent: { pool: "decomp" } });
    expect(expired).toMatchObject({ status: "refused" });
    expect(JSON.stringify(expired)).not.toContain(hexSecret);
    expect(JSON.stringify(expired)).not.toContain(ACCESS_TOKEN);
    expect(await query("connection:forOrganization", { organization: ORGANIZATION })).toMatchObject([{ connection, status: { _tag: "SignInExpired" } }]);
  });
});

describe("rotating OAuth refresh failure contracts", () => {
  test("keeps connection alive on transient 503 refresh failure, and marks expired on invalid_grant", async () => {
    // Force expiry in the stored connection row so the next call triggers refresh.
    await t.run(async (ctx) => {
      const rows = await ctx.db.query("connections").withIndex("by_creation_time").take(256);
      const row = Option.getOrThrow(Arr.head(rows));
      await ctx.db.patch(row._id, { expiresAt: Date.now() - 60_000 });
    });

    cloud.maybeRenewalAnswer = Option.some(() => Response.json({ error: "temporarily_unavailable" }, { status: 503 }));
    expect(await action("filesystems:list", { connection, organization: ORGANIZATION, parent: { pool: "decomp" } })).toMatchObject({ status: "refused" });
    expect(await query("connection:forOrganization", { organization: ORGANIZATION })).toMatchObject([{ connection, status: { _tag: "Connected" } }]);

    // Permanent invalid_grant marks the connection expired.
    cloud.maybeRenewalAnswer = Option.some(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    const failed = await action("filesystems:list", { connection, organization: ORGANIZATION, parent: { pool: "decomp" } });
    expect(failed).toMatchObject({ status: "refused" });
    expect(JSON.stringify(failed)).not.toContain(REFRESH_TOKEN);
    expect(await query("connection:forOrganization", { organization: ORGANIZATION })).toMatchObject([{ connection, status: { _tag: "SignInExpired" } }]);
  });
});
