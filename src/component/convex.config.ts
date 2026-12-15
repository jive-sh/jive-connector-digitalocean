import { defineComponent } from "convex/server";
import { v } from "convex/values";

// Existing installations without an explicit mount name store their tables under this name.
export default defineComponent("computeDigitalocean", {
  env: {
    // Seals each connection's credential. Unset, nothing connects and nothing is opened.
    CONNECTION_KEY: v.optional(v.string()),
    // The HTTPS address of the installing app's route to reports:report, which every worker's droplet posts its result
    // to. Unset, no worker is started.
    WORKER_REPORT_URL: v.optional(v.string()),
    // Only calls for this exact pool restrict their cleanup and filesystem mounts.
    WORKER_SCOPED_POOL: v.optional(v.string()),
    // Unset, DigitalOcean itself. Tests name fakes on this machine; any other address must be HTTPS.
    DIGITALOCEAN_API_URL: v.optional(v.string()),
    DIGITALOCEAN_OAUTH_URL: v.optional(v.string()),
  },
});
