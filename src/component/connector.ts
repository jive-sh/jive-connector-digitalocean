import { Option } from "effect";
import { connectionOptionsOf, defineConnector } from "jive-abstract-connector";
import { digitalOceanIdentity } from "../identity";
import { scopedCompute } from "./scopedCompute";
import type { SealedCredential } from "./credential";
import { DIGITALOCEAN_API_URL } from "./digitalOceanApi/impl";
import { DIGITALOCEAN_OAUTH_URL } from "./signIn/impl";
import { digitalOceanSystem } from "./system";

/** DigitalOcean's address, or a test's on this machine: the token is sent nowhere else in the clear. */
function checkedUrl(name: string, fallback: string): string {
  const url = Option.getOrElse(Option.fromUndefinedOr(process.env[name]), () => fallback);
  if (!/^https:\/\//.test(url) && !/^http:\/\/127\.0\.0\.1:\d+(\/|$)/.test(url)) throw new Error(`${name} is neither HTTPS nor on this machine`);
  return url;
}

/** The system's code is in system.ts; the functions are in connection.ts and one file per resource type. */
export const system: ReturnType<typeof digitalOceanSystem> = digitalOceanSystem({
  apiUrl: () => checkedUrl("DIGITALOCEAN_API_URL", DIGITALOCEAN_API_URL),
  oauthUrl: () => checkedUrl("DIGITALOCEAN_OAUTH_URL", DIGITALOCEAN_OAUTH_URL),
  reportUrl: () => Option.fromUndefinedOr(process.env["WORKER_REPORT_URL"]),
  scopedPool: () => Option.fromUndefinedOr(process.env["WORKER_SCOPED_POOL"]),
  connectionKey: () => Option.fromUndefinedOr(process.env["CONNECTION_KEY"]),
});

export const connector: ReturnType<typeof defineConnector<readonly [typeof scopedCompute], SealedCredential>> = defineConnector({
  providers: [scopedCompute],
  connectionOptions: connectionOptionsOf(digitalOceanIdentity.signIn),
  system,
  requireAccountActivation: () => false,
});
