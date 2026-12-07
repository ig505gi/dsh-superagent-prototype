import type { PluginServerContext } from "@getpaseo/plugin/server";
import deployment from "./server/deployment.json" with { type: "json" };
import { registerFrontdesk } from "./server/frontdesk.ts";

export default function contribute(server: PluginServerContext) {
  return registerFrontdesk(server, deployment);
}
