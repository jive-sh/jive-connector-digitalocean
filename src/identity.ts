import type { ConnectorIdentity } from "jive-abstract-connector";
import { NFS_REGIONS } from "./regions";

/**
 * What the Jive server shows for this connector and how a person connects it: one input, the region workers with no
 * filesystem run in, then DigitalOcean's consent page (`oauth-pkce`). The server takes the category from the provider the
 * component implements (compute), so it isn't declared here.
 */
export const digitalOceanIdentity = {
  system: "digitalocean",
  name: "DigitalOcean",
  signIn: {
    _tag: "Offered",
    canonicalType: "account",
    label: "DigitalOcean account (OAuth)",
    description: "Sign in with your DigitalOcean team via OAuth.",
    declaration: {
      signInHost: "cloud.digitalocean.com",
      inputs: [{ name: "region", input: { _tag: "Choice", options: NFS_REGIONS } }],
      steps: [{ kind: "oauth-pkce" }, { kind: "done" }],
    },
  },
  reach: "account",
  passkeySites: [],
} as const satisfies ConnectorIdentity;
