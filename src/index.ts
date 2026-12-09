import { createApp } from "./app.ts";
import type { Env } from "./env.ts";
import { githubJwks } from "./session/oidc.ts";
import { runStorageMaintenance } from "./storage/maintenance.ts";

const app = createApp({ jwks: githubJwks });

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return app.fetch(request, env, ctx);
  },
  scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runStorageMaintenance(env));
  },
};
