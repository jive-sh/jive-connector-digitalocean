import { Context, Data, type Effect } from "effect";

/**
 * Signing in failed. `code` is one of the connector's `refusals`; the words never hold a token or DigitalOcean's reply.
 * `signInExpired`: whether DigitalOcean said it no longer takes the refresh token.
 */
export class SignInFailed extends Data.TaggedError("SignInFailed")<{
  readonly code: "refused" | "unreachable" | "malformed" | "scopeMismatch" | "scopeMismatchNotRevoked" | "teamLookupNotRevoked";
  readonly signInExpired: boolean;
}> {}

/** A failure that says nothing of a refresh token. */
export const signInFailed = (code: SignInFailed["code"]): SignInFailed => new SignInFailed({ code, signInExpired: false });

/** What DigitalOcean issues: an access token for an hour (a public client's) and a refresh token it takes once. */
export interface DigitalOceanTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  /** Milliseconds since the epoch. */
  readonly expiresAt: number;
  readonly scopes: ReadonlyArray<string>;
}

/**
 * The one place this connector talks to DigitalOcean's OAuth: the code exchange, the refresh and the revoke, all inside
 * the component, so a token first exists there. The Jive server sends the person to DigitalOcean's consent page itself,
 * from `digitalOceanOAuth` (src/oauth.ts), and keeps the state and the PKCE verifier until the code comes back to its
 * callback. The client is public, so nothing here needs a client secret.
 */
export interface IDigitalOceanSignIn {
  /** Trades the code DigitalOcean sent to the redirect for tokens, proving the sign-in started here with the verifier. */
  exchangeCode(input: {
    readonly clientId: string;
    readonly redirectUri: string;
    readonly code: string;
    readonly codeVerifier: string;
  }): Effect.Effect<DigitalOceanTokens, SignInFailed>;
  /** Renews the tokens. DigitalOcean takes a refresh token once and ends the access token it came with. */
  refresh(input: { readonly clientId: string; readonly refreshToken: string }): Effect.Effect<DigitalOceanTokens, SignInFailed>;
  /** Ends the access token at DigitalOcean, so a disconnected sign-in is useless. */
  revoke(input: { readonly accessToken: string }): Effect.Effect<void, SignInFailed>;
}
export class DigitalOceanSignIn extends Context.Service<DigitalOceanSignIn, IDigitalOceanSignIn>()("DigitalOceanSignIn") {}
