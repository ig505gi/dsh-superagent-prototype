import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateDeployment } from "./frontdesk.ts";

export function prepareDeployment(pluginDirectory: string, configPath: string, destination: string) {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    throw new Error("frontdesk: cannot read valid JSON deployment configuration");
  }

  // This is the sole authored prompt asset. The config cannot supply a prompt or a prompt path.
  let prompt: string;
  try {
    prompt = readFileSync(resolve(pluginDirectory, "../../prompts/frontdesk.md"), "utf8");
  } catch {
    throw new Error("frontdesk: cannot read the fixed prompts/frontdesk.md asset");
  }
  const deployment = validateDeployment({ config, prompt });

  const files = ["paseo-plugin.json", "index.server.ts", "server/frontdesk.ts"].map((file) => ({
    file,
    bytes: readFileSync(join(pluginDirectory, file)),
  }));
  const output = resolve(destination);
  mkdirSync(output);
  mkdirSync(join(output, "server"));
  for (const { file, bytes } of files) {
    writeFileSync(join(output, file), bytes, { flag: "wx" });
  }
  writeFileSync(join(output, "server/deployment.json"), JSON.stringify(deployment, null, 2) + "\n", { flag: "wx" });
  return deployment.config;
}

if (import.meta.main) {
  const [configPath, destination, ...extra] = process.argv.slice(2);
  if (!configPath || !destination || extra.length > 0) {
    throw new Error("Usage: npm run prepare:deployment -- <reviewed-config.json> <new-deployment-directory>");
  }
  const config = prepareDeployment(fileURLToPath(new URL("..", import.meta.url)), configPath, destination);
  console.log(`Prepared ${config.targets.length} exact targets with prompt SHA-256 ${config.promptSha256} in ${resolve(destination)}`);
}
