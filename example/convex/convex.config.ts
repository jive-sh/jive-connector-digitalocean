import { defineApp } from "convex/server";
import { v } from "convex/values";
import computeDigitalocean from "jive-connector-digitalocean/convex.config.js";

const app = defineApp({
  env: {
    CONNECTION_KEY: v.optional(v.string()),
    WORKER_REPORT_URL: v.optional(v.string()),
    DIGITALOCEAN_API_URL: v.optional(v.string()),
    DIGITALOCEAN_OAUTH_URL: v.optional(v.string()),
  },
});
app.use(computeDigitalocean, {
  env: {
    CONNECTION_KEY: app.env.CONNECTION_KEY,
    WORKER_REPORT_URL: app.env.WORKER_REPORT_URL,
    DIGITALOCEAN_API_URL: app.env.DIGITALOCEAN_API_URL,
    DIGITALOCEAN_OAUTH_URL: app.env.DIGITALOCEAN_OAUTH_URL,
  },
});

export default app;
