import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { PluginHookContext, PluginHookPayload, PluginHookResult, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { z } from "zod";
import contribute from "../index.server.ts";
import { registerFrontdesk, validateDeployment } from "./frontdesk.ts";
import { prepareDeployment } from "./prepare.ts";

const pluginDirectory = fileURLToPath(new URL("..", import.meta.url));
const configPath = join(pluginDirectory, "config.example.json");
const example = validateDeployment({
  config: JSON.parse(readFileSync(configPath, "utf8")),
  prompt: readFileSync(new URL("../../../prompts/frontdesk.md", import.meta.url), "utf8"),
});
const { config, prompt } = example;
const [first, second] = config.targets;
assert.ok(first && second);
assert.equal(config.targets.length, 2);

type OpenHook = (payload: PluginHookPayload<"agent.open.before">, context: PluginHookContext) => Promise<PluginHookResult<"agent.open.before">>;

function captureHook() {
  let callback: OpenHook | undefined;
  let registrations = 0;
  const context: PluginHookContext = {
    get paseo(): never { throw new Error("unexpected Paseo SDK access"); },
    signal: new AbortController().signal,
  };
  const server = {
    addHook(name: string, handler: OpenHook) {
      assert.equal(name, "agent.open.before");
      assert.equal(callback, undefined);
      callback = handler;
      registrations += 1;
      return () => { callback = undefined; };
    },
  } as Pick<PluginServerContext, "addHook">;
  return {
    server,
    get registrations() { return registrations; },
    get registered() { return callback !== undefined; },
    async invoke(request: PluginSessionOpenRequest) {
      assert.ok(callback);
      return callback({ request }, context);
    },
  };
}

function requestFor(target: (typeof config.targets)[number], overrides: Partial<PluginSessionOpenRequest> = {}): PluginSessionOpenRequest {
  return {
    ...target,
    provider: "codex",
    reason: "resume",
    purpose: "interactive",
    title: "Frontdesk fixture",
    background: false,
    labels: { example: "label" },
    metadata: { example: { enabled: true } },
    appendSystemPrompt: ["Existing instruction A", "Existing instruction B"],
    env: { EXAMPLE: "keep" },
    mcpServers: { existing: { type: "stdio", command: "fixture-only", args: ["--unused"] } },
    tools: [{
      name: "existing_tool",
      description: "Unused test fixture",
      input: z.object({}),
      execute() { assert.fail("the hook must never execute a tool"); },
    }],
    ...overrides,
  };
}

test("registers one hook, matches both exact targets and preserves all request fields", async () => {
  const harness = captureHook();
  const cleanup = registerFrontdesk(harness.server, example);
  assert.equal(harness.registrations, 1);
  for (const target of config.targets) {
    const request = requestFor(target);
    const previous = request.appendSystemPrompt!;
    Object.freeze(previous);
    Object.freeze(request);
    const result = await harness.invoke(request);
    assert.ok(result);
    assert.deepEqual(result, { ...request, appendSystemPrompt: [...previous, prompt] });
    assert.strictEqual(result.env, request.env);
    assert.strictEqual(result.mcpServers, request.mcpServers);
    assert.strictEqual(result.tools, request.tools);
    assert.deepEqual(previous, ["Existing instruction A", "Existing instruction B"]);
  }
  cleanup();
  assert.equal(harness.registered, false);
});

test("ignores other identities, paths, workspaces, providers, history and background opens", async () => {
  const harness = captureHook();
  registerFrontdesk(harness.server, example);
  const cases: [string, Partial<PluginSessionOpenRequest>][] = [
    ["other agent with the same title and cwd", { agentId: "unlisted-agent" }],
    ["other listed agent with mismatched cwd and workspace", { agentId: second.agentId }],
    ["different cwd", { cwd: `${first.cwd}/other` }],
    ["different literal cwd", { cwd: `${first.cwd}/.` }],
    ["different workspace", { workspaceId: second.workspaceId }],
    ["no workspace", { workspaceId: null }],
    ["different provider", { provider: "claude" }],
    ["history open", { purpose: "history" }],
    ["background agent", { background: true }],
  ];
  for (const [name, overrides] of cases) {
    assert.equal(await harness.invoke(requestFor(first, overrides)), undefined, name);
  }
});

test("repeated opens and refreshes do not accumulate prompt copies", async () => {
  const harness = captureHook();
  registerFrontdesk(harness.server, example);
  const request = requestFor(first, { appendSystemPrompt: undefined });
  const result = await harness.invoke(request);
  assert.ok(result);
  assert.deepEqual(result.appendSystemPrompt, [prompt]);
  assert.deepEqual(await harness.invoke(request), result);
  assert.equal(await harness.invoke({ ...request, ...result, reason: "refresh" }), undefined);
});

test("deduplicates complete role parts using Paseo's outer whitespace trimming", async () => {
  const harness = captureHook();
  registerFrontdesk(harness.server, example);
  const trimmed = prompt.trim();
  assert.notEqual(prompt, trimmed);
  const variants = [prompt, trimmed, ` \t${trimmed}\r\n`, `\u00a0${trimmed}\ufeff`];
  for (const existing of variants) {
    const previous = [" Existing instruction A\n", existing, "\tExisting instruction B "];
    const request = requestFor(first, { appendSystemPrompt: previous });
    Object.freeze(previous);
    Object.freeze(request);
    assert.equal(await harness.invoke(request), undefined);
    assert.strictEqual(request.appendSystemPrompt, previous);
    assert.deepEqual(previous, [" Existing instruction A\n", existing, "\tExisting instruction B "]);
    assert.equal(previous.filter((part) => part.trim() === trimmed).length, 1);
  }
});

test("appends the raw role when existing parts have different content", async () => {
  const harness = captureHook();
  registerFrontdesk(harness.server, example);
  const trimmed = prompt.trim();
  const changedInterior = trimmed.replace("\n", "\n ");
  assert.notEqual(changedInterior, trimmed);
  const previous = [" Existing instruction A\n", `${trimmed}\nOther instruction`, changedInterior, " \t\n"];
  const request = requestFor(first, { appendSystemPrompt: previous });
  Object.freeze(previous);
  Object.freeze(request);
  const result = await harness.invoke(request);
  assert.ok(result);
  assert.deepEqual(result, { ...request, appendSystemPrompt: [...previous, prompt] });
  assert.strictEqual(request.appendSystemPrompt, previous);
  assert.equal(result.appendSystemPrompt!.filter((part) => part.trim() === trimmed).length, 1);
});

test("refuses unprepared, malformed, empty, duplicate and tampered deployment data before registration", () => {
  const cases: [unknown, RegExp][] = [
    [null, /invalid or unprepared/],
    [{ config: { ...config, version: 2 }, prompt }, /invalid or unprepared/],
    [{ config: { ...config, targets: [] }, prompt }, /invalid or unprepared/],
    [{ config: { ...config, targets: [first, { ...first, cwd: second.cwd }] }, prompt }, /invalid or unprepared/],
    [{ config: { ...config, targets: [{ agentId: first.agentId, cwd: first.cwd }] }, prompt }, /invalid or unprepared/],
    [{ config: { ...config, targets: [{ ...first, agentId: "*" }] }, prompt }, /invalid or unprepared/],
    [{ config: { ...config, targets: [{ ...first, cwd: "relative/path" }] }, prompt }, /invalid or unprepared/],
    [{ config: { ...config, prompt: "unexpected extra field" }, prompt }, /invalid or unprepared/],
    [{ config, prompt: " \n" }, /asset is empty/],
    [{ config, prompt: `${prompt}unreviewed` }, /SHA-256 mismatch/],
  ];
  for (const [value, error] of cases) {
    const harness = captureHook();
    assert.throws(() => registerFrontdesk(harness.server, value), error);
    assert.equal(harness.registrations, 0);
  }

  const harness = captureHook();
  assert.throws(() => contribute(harness.server as PluginServerContext), /invalid or unprepared/);
  assert.equal(harness.registrations, 0);
});

test("prepares a new standalone deployment from the pinned canonical asset", () => {
  const temp = mkdtempSync(join(tmpdir(), "frontdesk-stage-test-"));
  const destination = join(temp, "approved");
  assert.deepEqual(prepareDeployment(pluginDirectory, configPath, destination), config);
  const prepared = readFileSync(join(destination, "server/deployment.json"), "utf8");
  assert.deepEqual(validateDeployment(JSON.parse(prepared)), example);
  for (const file of ["paseo-plugin.json", "index.server.ts", "server/frontdesk.ts"]) {
    assert.deepEqual(readFileSync(join(destination, file)), readFileSync(join(pluginDirectory, file)));
  }
  assert.equal(existsSync(join(destination, "index.client.tsx")), false);
  assert.throws(() => prepareDeployment(pluginDirectory, configPath, destination), /EEXIST/);
  assert.equal(readFileSync(join(destination, "server/deployment.json"), "utf8"), prepared);
});

test("preparation refuses missing configuration or missing, blank and mismatched fixed assets", () => {
  const temp = mkdtempSync(join(tmpdir(), "frontdesk-invalid-stage-test-"));
  const destination = join(temp, "output");
  assert.throws(() => prepareDeployment(pluginDirectory, join(temp, "missing.json"), destination), /cannot read valid JSON/);
  const invalidJson = join(temp, "invalid.json");
  writeFileSync(invalidJson, "{");
  assert.throws(() => prepareDeployment(pluginDirectory, invalidJson, destination), /cannot read valid JSON/);

  const missingPlugin = join(temp, "examples/paseo-frontdesk");
  mkdirSync(missingPlugin, { recursive: true });
  assert.throws(() => prepareDeployment(missingPlugin, configPath, destination), /cannot read the fixed prompts\/frontdesk.md/);
  mkdirSync(join(temp, "prompts"));
  const asset = join(temp, "prompts/frontdesk.md");
  writeFileSync(asset, " \n");
  assert.throws(() => prepareDeployment(missingPlugin, configPath, destination), /asset is empty/);
  writeFileSync(asset, "different asset\n");
  assert.throws(() => prepareDeployment(missingPlugin, configPath, destination), /SHA-256 mismatch/);
  assert.equal(existsSync(destination), false);
});
