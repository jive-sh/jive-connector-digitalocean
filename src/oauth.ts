import { EVERY_RESOURCE_TYPE, credentialFor } from "./component/credential";

/**
 * What the Jive server needs to send a person to DigitalOcean's consent page. The server adds the state, its own
 * callback as the redirect, and the S256 challenge of a verifier it keeps; the component exchanges the code.
 *
 * The client is public: DigitalOcean registered it by dynamic client registration with no secret
 * (`token_endpoint_auth_method: none`), and its one redirect is the server's `/connectors/oauth/callback`, so the id is
 * no credential.
 */
export const digitalOceanOAuth = {
  authorizationEndpoint: "https://cloud.digitalocean.com/v1/oauth/authorize",
  clientId: "9da6ec3dc9385ba5c6491f27048576d4bc1af3a774e4248dc5da809e038f5542",
  /** The union for an app requesting both types. Other selections use the scopes from `connection:request`. */
  scopes: credentialFor({ requested: EVERY_RESOURCE_TYPE }).request.scopes,
} as const satisfies { readonly authorizationEndpoint: string; readonly clientId: string; readonly scopes: ReadonlyArray<string> };
