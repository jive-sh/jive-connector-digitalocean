import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Option, Schema } from "effect";
import { defineConnectorConformanceTests, guardLoopbackOnlyFetch, type ConnectorConformanceSpec } from "jive-abstract-connector";
import { EVERY_RESOURCE_TYPE } from "../src/component/credential";
import schema from "../src/component/schema";
import { ACCESS_TOKEN, CODE, REDIRECT_URI, REFRESH_TOKEN, SHARED_CODE, VERIFIER, cloud, resetCloud, serveDigitalOcean } from "./fakeDigitalOcean";

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/filesystems.ts": () => import("../src/component/filesystems"),
};
const environment = ["CONNECTION_KEY", "WORKER_SCOPED_POOL", "DIGITALOCEAN_API_URL", "DIGITALOCEAN_OAUTH_URL"] as const;
const previous = environment.map((name) => ({ name, value: Option.fromUndefinedOr(process.env[name]) }));
let server: ReturnType<typeof serveDigitalOcean>;
let restoreFetch: () => void;

beforeAll(() => {
  server = serveDigitalOcean();
  restoreFetch = guardLoopbackOnlyFetch();
  delete process.env["WORKER_SCOPED_POOL"];
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(29)))}`;
  process.env["DIGITALOCEAN_API_URL"] = `${server.url.origin}/v2`;
  process.env["DIGITALOCEAN_OAUTH_URL"] = `${server.url.origin}/oauth`;
});

afterAll(async () => {
  restoreFetch();
  for (const { name, value } of previous) {
    if (Option.isNone(value)) delete process.env[name];
    else process.env[name] = value.value;
  }
  resetCloud();
  await server.stop(true);
});

const organization = "org-acme";
const pool = "decomp";
// The loopback server accepts a second consent code for the same team.
const replacementAccess = "do-access-token-shared";
const replacementRefresh = "do-refresh-token-shared";
const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.NonEmptyString }));
type Call = { readonly connection: string; readonly organization: string };

function setup(): ConnectorConformanceSpec {
  resetCloud();
  const t = convexTest(schema, modules);
  const action = (name: string, args: Record<string, unknown>) => t.action(makeFunctionReference<"action", Record<string, unknown>, unknown>(name), args);
  const stored = () => t.run((ctx) => ctx.db.query("connections").withIndex("by_creation_time").take(2));
  const signIn = async (code: string) => {
    const blob = JSON.stringify({ code, verifier: VERIFIER, redirectUri: REDIRECT_URI, inputs: { region: "atl1" } });
    const answer = await action("connection:connect", { organization, reach: [pool], blob, requested: EVERY_RESOURCE_TYPE });
    return connected(answer).connection;
  };
  const expireSoon = () =>
    t.run(async (ctx) => {
      const rows = await ctx.db.query("connections").withIndex("by_creation_time").take(2);
      expect(rows).toHaveLength(1);
      await ctx.db.patch(Option.getOrThrow(Arr.head(rows))._id, { expiresAt: Date.now() - 1000 });
    });
  const list = (call: Call, parent = pool) => action("filesystems:list", { ...call, parent: { pool: parent } });
  const share = {
    id: "nfs-cache",
    name: "jive-decomp-cache",
    region: "atl1",
    sizeGib: 50,
    status: "ACTIVE",
    maybeHost: Option.some("10.10.0.5"),
    mountPath: "/team/cache",
    vpcIds: ["vpc-atl1"],
  };
  cloud.shares.push(share);

  const readCache = async (call: Call) => {
    const before = cloud.requests;
    const result = await list(call);
    expect(result).toMatchObject({ status: "listed", resources: [{ id: "decomp/cache", region: "atl1", sizeGib: 50 }] });
    expect(cloud.requests).toBeGreaterThan(before);
    return result;
  };

  return {
    backend: {
      query: (reference, args) => t.query(reference, args),
      mutation: (reference, args) => t.mutation(reference, args),
      action: (reference, args) => t.action(reference, args),
      maybeStoredRows: Option.some(stored),
    },
    secrets: () => [ACCESS_TOKEN, REFRESH_TOKEN, cloud.refreshToken, CODE, SHARED_CODE, VERIFIER, replacementAccess, replacementRefresh],
    httpCallCount: () => cloud.requests,
    accountKinds: [
      {
        kind: "team",
        organization,
        otherOrganization: "org-other",
        requested: EVERY_RESOURCE_TYPE,
        maybeSetupStep: Option.none(),
        connect: async () => {
          const id = await signIn(CODE);
          // Both rejected calls must stop before even refreshing the expired credential.
          await expireSoon();
          return id;
        },
        callProtectedResource: async (call) => {
          const before = cloud.requests;
          const answer = await list(call);
          expect(answer).toMatchObject({ status: "refused" });
          if (call.organization === organization) expect(cloud.requests).toBe(before + 1);
          if (share.region === cloud.refreshToken) expect(answer).toMatchObject({ reason: expect.stringContaining("can't be returned") });
          return answer;
        },
        maybeOutOfReachCall: Option.some((call: Call) => list(call, "another")),
        verifyAuthorizedCall: async (call) => {
          expect(cloud.refreshToken).toBe(REFRESH_TOKEN);
          const first = await readCache(call);
          const rotated = cloud.refreshToken;
          expect(rotated).not.toBe(REFRESH_TOKEN);
          // The fake accepts each refresh token once. A second renewal requires the new sealed credential.
          await expireSoon();
          const second = await readCache(call);
          expect(cloud.refreshToken).not.toBe(rotated);
          return { first, second, rows: await stored() };
        },
        maybeSecretLeakCheck: Option.some({
          triggerLeak: async () => {
            share.region = cloud.refreshToken;
          },
          restore: async () => {
            share.region = "atl1";
          },
        }),
        maybeExpiryFlow: Option.some({
          nonExpiryErrors: [403, 429, 503].map((status) => ({
            name: `HTTP ${status}`,
            trigger: async () => {
              cloud.maybeEveryCall = Option.some(() => Response.json({ message: "DigitalOcean unavailable" }, { status }));
            },
            restore: async () => {
              cloud.maybeEveryCall = Option.none();
            },
          })),
          triggerExpiry: async () => {
            cloud.maybeEveryCall = Option.some(() => Response.json({ message: "Unauthorized" }, { status: 401 }));
          },
          restoreAfterExpiry: async () => {
            cloud.maybeEveryCall = Option.none();
          },
          reconnect: async () => {
            // A new grant to the same team must replace the old token and serve subsequent reads.
            const connection = await signIn(SHARED_CODE);
            expect(cloud.revoked).toEqual([ACCESS_TOKEN]);
            cloud.apiCredentials.clear();
            await readCache({ connection, organization });
            expect([...cloud.apiCredentials]).toEqual(["shared"]);
            return connection;
          },
        }),
        maybeVerifyDisconnected: Option.some(async () => {
          expect(cloud.revoked).toEqual([ACCESS_TOKEN, replacementAccess]);
          expect(await stored()).toEqual([]);
          expect(cloud.writes).toEqual([]);
        }),
      },
    ],
  };
}

defineConnectorConformanceTests({
  name: "DigitalOcean team sign-in against the loopback API",
  runner: { describe, test },
  setup,
  maybeTeardown: Option.none(),
});
