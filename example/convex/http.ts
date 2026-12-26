import { componentsGeneric, httpActionGeneric, httpRouter } from "convex/server";
import { Effect, Option, Schema, pipe } from "effect";
import { HttpServerResponse } from "effect/http";

/** `components.computeDigitalocean.reports.report`, as an app's generated code names it once it is there. */
const report = pipe(
  Option.fromUndefinedOr(componentsGeneric()["computeDigitalocean"]),
  Option.flatMap((component) => Option.fromUndefinedOr(component["reports"])),
  Option.flatMap((reports) => Option.fromUndefinedOr(reports["report"])),
  Option.getOrThrow,
);

const Report = Schema.Struct({
  worker: Schema.String,
  secret: Schema.String,
  exitCode: Schema.NullOr(Schema.Number),
  timedOut: Schema.Boolean,
  outputBase64: Schema.String,
});
const isAccepted = Schema.is(Schema.Struct({ status: Schema.Literal("accepted") }));
const answer = (status: number): Response => HttpServerResponse.toWeb(HttpServerResponse.empty({ status }));

/**
 * The route WORKER_REPORT_URL names (`<the deployment's .convex.site address>/jive/worker-report`): each worker's
 * droplet posts its result here once, and the component decides whether to take it. The droplet learns only that.
 */
const http = httpRouter();
http.route({
  path: "/jive/worker-report",
  method: "POST",
  handler: httpActionGeneric(async (ctx, request) => {
    const maybeBody = await Effect.runPromise(
      pipe(
        Effect.tryPromise(() => request.json()),
        Effect.flatMap(Schema.decodeUnknownEffect(Report)),
        Effect.option,
      ),
    );
    if (Option.isNone(maybeBody)) return answer(400);
    const taken: unknown = await ctx.runAction(report, maybeBody.value);
    return answer(isAccepted(taken) ? 204 : 403);
  }),
});
export default http;
