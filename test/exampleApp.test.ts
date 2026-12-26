import { beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { actionGeneric, defineSchema } from "convex/server";
import { Schema } from "effect";
import { reportArgs } from "../src/component/reports";

/** The example app's one route, in front of a component that takes a report only with the right secret. */

const taken: Array<unknown> = [];
const report = actionGeneric({
  args: reportArgs,
  handler: async (_ctx, args) => {
    taken.push(args);
    return { status: args.secret === "right" ? "accepted" : "refused" };
  },
});
const app = () => {
  const t = convexTest(defineSchema({}), { "/convex/_generated/api.js": async () => ({}), "/convex/http.ts": () => import("../example/convex/http") });
  t.registerComponent("computeDigitalocean", defineSchema({}), {
    "/convex/_generated/api.js": async () => ({}),
    "/convex/reports.ts": async () => ({ report }),
  });
  return t;
};
const post = async (body: string) => {
  const answer = await app().fetch("/jive/worker-report", { method: "POST", body });
  return { status: answer.status, body: await answer.text() };
};
const BODY = { worker: "jive-worker-abc", secret: "right", exitCode: 0, timedOut: false, outputBase64: "" };
/** An object with a null field, from its JSON. */
const wire = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));

beforeEach(() => {
  taken.length = 0;
});

describe("the route a worker's droplet posts its result to", () => {
  test.each([
    { name: "one the component takes", body: BODY, status: 204 },
    { name: "one with no exit code", body: { ...BODY, ...wire('{"exitCode":null}') }, status: 204 },
    { name: "one the component refuses", body: { ...BODY, secret: "wrong" }, status: 403 },
  ])("passes on $name, and answers only whether it was taken", async ({ body, status }) => {
    expect(await post(JSON.stringify(body))).toEqual({ status, body: "" });
    expect(taken).toEqual([body]);
  });

  test("passes on nothing but the fields the component takes", async () => {
    expect(await post(JSON.stringify({ ...BODY, more: "x" }))).toEqual({ status: 204, body: "" });
    expect(taken).toEqual([BODY]);
  });

  test.each([
    { name: "no JSON", body: "{" },
    { name: "JSON's null", body: "null" },
    { name: "a worker that is no text", body: JSON.stringify({ ...BODY, worker: 1 }) },
    { name: "a secret that is no text", body: JSON.stringify({ ...BODY, secret: ["right"] }) },
    { name: "an exit code that is a text", body: JSON.stringify({ ...BODY, exitCode: "0" }) },
    { name: "no word on the deadline", body: JSON.stringify({ worker: "w", secret: "right", exitCode: 0, outputBase64: "" }) },
    { name: "an output that is no text", body: JSON.stringify({ ...BODY, outputBase64: {} }) },
  ])("refuses $name before it reaches the component", async ({ body }) => {
    expect(await post(body)).toEqual({ status: 400, body: "" });
    expect(taken).toEqual([]);
  });
});
