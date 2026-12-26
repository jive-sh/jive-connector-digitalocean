import { Clock, Effect, Layer, Option, Schema, pipe } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { DigitalOceanSignIn, SignInFailed, signInFailed, type IDigitalOceanSignIn } from "./interface";

export const DIGITALOCEAN_OAUTH_URL = "https://cloud.digitalocean.com/v1/oauth";

const TokenReply = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  expires_in: Schema.Number,
  scope: Schema.OptionFromOptionalKey(Schema.String),
});

const Refusal = Schema.Struct({ error: Schema.String });

/**
 * Whether the token endpoint said the grant is no longer valid. DigitalOcean's own docs don't say how it refuses a
 * renewal. The OAuth standard's answer is `invalid_grant` (https://www.rfc-editor.org/rfc/rfc6749#section-5.2). A used
 * refresh token has been seen to get HTTP 401 with `invalid_request` (https://github.com/OpenHands/OpenHands/pull/18706);
 * the standard gives a malformed request HTTP 400 with that word, so only 401 counts.
 */
const endsGrant = ({ status, error }: { readonly status: number; readonly error: string }): boolean =>
  error === "invalid_grant" || (status === 401 && error === "invalid_request");

/** DigitalOcean's OAuth endpoints at `url`: its own, or a test's fake. */
export const digitalOceanSignInLayer = (url: string) =>
  Layer.effect(
    DigitalOceanSignIn,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;

      const tokens = (form: Record<string, string>) =>
        Effect.gen(function* () {
          const request = pipe(HttpClientRequest.post(`${url}/token`), HttpClientRequest.bodyUrlParams(form));
          const response = yield* pipe(
            client.execute(request),
            Effect.mapError(() => signInFailed("unreachable")),
          );
          if (response.status < 200 || response.status >= 300) {
            const maybeRefusal = yield* pipe(response.json, Effect.flatMap(Schema.decodeUnknownEffect(Refusal)), Effect.option);
            const signInExpired = Option.exists(maybeRefusal, ({ error }) => endsGrant({ status: response.status, error }));
            return yield* Effect.fail(new SignInFailed({ code: "refused", signInExpired }));
          }
          const reply = yield* pipe(
            response.json,
            Effect.flatMap(Schema.decodeUnknownEffect(TokenReply)),
            Effect.mapError(() => signInFailed("malformed")),
          );
          const now = yield* Clock.currentTimeMillis;
          return {
            accessToken: reply.access_token,
            refreshToken: reply.refresh_token,
            expiresAt: now + reply.expires_in * 1000,
            scopes: Option.match(reply.scope, { onNone: () => [], onSome: (scope) => scope.split(/\s+/).filter((one) => one !== "") }),
          };
        });

      const signIn: IDigitalOceanSignIn = {
        exchangeCode: ({ clientId, redirectUri, code, codeVerifier }) =>
          tokens({ grant_type: "authorization_code", client_id: clientId, redirect_uri: redirectUri, code, code_verifier: codeVerifier }),
        refresh: ({ clientId, refreshToken }) => tokens({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken }),
        revoke: ({ accessToken }) =>
          Effect.gen(function* (): Effect.fn.Return<void, SignInFailed> {
            const request = pipe(
              HttpClientRequest.post(`${url}/revoke`),
              HttpClientRequest.bodyUrlParams({ token: accessToken }),
              HttpClientRequest.bearerToken(accessToken),
            );
            const response = yield* pipe(
              client.execute(request),
              Effect.mapError(() => signInFailed("unreachable")),
            );
            if (response.status < 200 || response.status >= 300) return yield* Effect.fail(signInFailed("refused"));
          }),
      };
      return signIn;
    }),
  );
