import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const identifier = z.string().regex(/^[A-Za-z0-9_-]+$/);
const targetSchema = z.strictObject({
  agentId: identifier,
  cwd: z.string().refine((value) =>
    isAbsolute(value) && value === value.trim() && !/[\0*?]/.test(value),
  ),
  workspaceId: identifier,
});

const configSchema = z.strictObject({
  version: z.literal(1),
  promptSha256: z.string().regex(/^[a-f0-9]{64}$/),
  targets: z.array(targetSchema).min(1).refine((targets) =>
    new Set(targets.map((target) => target.agentId)).size === targets.length,
  ),
});

const deploymentSchema = z.strictObject({
  config: configSchema,
  prompt: z.string(),
});

export function validateDeployment(value: unknown) {
  const result = deploymentSchema.safeParse(value);
  if (!result.success) {
    const field = result.error.issues[0]?.path.join(".") || "deployment";
    throw new Error(`frontdesk: invalid or unprepared configuration (${field})`);
  }
  const { config, prompt } = result.data;
  if (!prompt.trim()) {
    throw new Error("frontdesk: fixed prompt asset is empty");
  }
  if (createHash("sha256").update(prompt, "utf8").digest("hex") !== config.promptSha256) {
    throw new Error("frontdesk: fixed prompt asset SHA-256 mismatch");
  }
  return result.data;
}

export function registerFrontdesk(server: Pick<PluginServerContext, "addHook">, value: unknown) {
  const { config, prompt } = validateDeployment(value);
  const trimmedPrompt = prompt.trim();
  return server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose !== "interactive" || request.provider !== "codex" || request.background !== false) return;
    if (!config.targets.some((target) =>
      target.agentId === request.agentId &&
      target.cwd === request.cwd &&
      target.workspaceId === request.workspaceId,
    )) return;

    const previous = request.appendSystemPrompt ?? [];
    if (previous.some((part) => part?.trim() === trimmedPrompt)) return;
    return { ...request, appendSystemPrompt: [...previous, prompt] };
  });
}
