# Superagent frontdesk plugin

This server-only example targets Paseo 0.17.4. It contributes one `agent.open.before` hook for the existing frontdesk conversations. The deployment configuration supplies exact agent ID, workspace ID and cwd tuples. The hook also requires an interactive, foreground Codex open. It appends the fixed role unless an existing append part matches its text after trimming outer whitespace, preserving the original append contents and all other request fields. The repository example is deliberately unprepared and fails to load until a reviewed deployment has been generated.

The two rows in `config.example.json` describe the metric-service and vion-platform frontdesks recorded on December 2, 2026. Reconfirm all three identity fields on the intended daemon before deployment. The source configuration includes no fallback target, and additional or changed tuples require review. The canonical `../../prompts/frontdesk.md` is the only authored role. Each approved configuration pins its raw UTF-8 SHA-256 and configuration format version.

The current role receives human messages and displays dispatcher notices. Its instructions prohibit frontdesk tool use and independent substantive answers while preserving the existing agent and its permissions. Deploy the matching Superagent orchestrator prompt and reply changes together with the new role. The December 2 acceptance records below describe the earlier role that answered questions itself; a new role requires a new reviewed manifest and acceptance run.

## Local preparation

Use Node.js 22.19+ or 24+. The example's pinned development dependencies are independent of the application's 0.15.0 SDK. From this directory:

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

Review `config.example.json` against the current identity mapping and save the approved configuration as a separate JSON file. Confirm the prompt digest against `shasum -a 256 ../../prompts/frontdesk.md` (or `sha256sum` on Linux). When the role changes, review the text and update the approved digest explicitly. Choose a new, nonexistent output directory and prepare it with:

```sh
npm run prepare:deployment -- /absolute/path/to/reviewed-config.json /absolute/path/to/new-deployment-directory
```

Preparation reads the canonical Markdown from the repository and validates the version, complete allowlist and nonempty prompt against the approved digest before writing. It copies only the following runtime files into the new directory:

```text
paseo-plugin.json
index.server.ts
server/frontdesk.ts
server/deployment.json
```

The generated `server/deployment.json` contains the reviewed configuration and exact role text. Paseo's normal server bundle loads this fixed file; initialization validates it again before registering the hook. This avoids a dependency on the repository layout or the daemon's working directory at runtime. Missing, incomplete, empty or mismatched input fails preparation, compilation or initialization. The approved directory needs no runtime package installation (Paseo provides Zod). Compare SHA-256 hashes of the four generated files and keep the approved configuration and original prompt digest with the deployment record. Preparation creates files locally without contacting a daemon.

## Later deployment, after explicit approval

1. Confirm the intended host's Paseo version matches the manifest and its Codex app server is at least 0.121.0. Record the two agents' current native thread IDs, provider/model/mode including Plan mode, source/admission bindings, instruction receipts and existing Paseo-supplied instruction parts. Check an unrelated agent in the same project as a control. Account for active turns and work in progress before choosing a deployment window.
2. Review the candidate and record the daemon's current plugin catalog, including bundled plugins, using `paseo --host "$target" plugin ls` and the host's Plugins settings. Record the presence and value of the root `pluginsEnabled` field in the daemon's `config.json`; a missing field means `false`. The December 2 production reconnaissance recorded an absent root field and no user-installed plugins. Reconfirm both before requesting approval. The isolated 0.17.4 validation loaded multiple plugins shipped with Paseo even with no user-installed entries. Enabling the global switch can start these bundled plugins as well as other configured, enabled plugins. Plugins are trusted, unsandboxed code with the daemon user's access. The user's approval must explicitly cover the global switch and its effects on other plugins and open agents.
3. Plan a new-directory deployment using the first 12 characters of the new four-file manifest's SHA-256. Record the existing `superagent-frontdesk` entry and preserve its directory for rollback if this is an update. Before transferring the new files, check that the reviewed destination path is vacant on the daemon host:

   ```sh
   approved_dir=/absolute/path/to/new-reviewed-deployment
   test ! -e "$approved_dir" && test ! -L "$approved_dir"
   ```

   After approval, create the new directory and its `server/` subdirectory on that host. Transfer only the four reviewed runtime files listed above, preserving their relative paths. The remote CLI reads the directory on the daemon host and never uploads the local candidate. Keep the approved `review-candidate.sha256` manifest outside the plugin directory. After transfer, run the following on the daemon host with `approved_manifest` and `approved_manifest_digest` set to the reviewed manifest's path and SHA-256:

   ```sh
   approved_manifest=/absolute/path/to/review-candidate.sha256
   printf '%s  %s\n' "$approved_manifest_digest" "$approved_manifest" | sha256sum --strict --check -
   (cd "$approved_dir" && sha256sum --strict --check "$approved_manifest")
   (cd "$approved_dir" && find . -mindepth 1 -print | LC_ALL=C sort)
   (cd "$approved_dir" && find . -type l -print)
   ```

   Require the approved manifest and all four individual files to report `OK`, with exactly the four listed files and the `server/` directory, and no symlinks. Install only this verified standalone directory. The repository source directory contains the deliberately unprepared `server/deployment.json` value `null` and must never be installed directly.
4. If the global switch is disabled, obtain specific authorization to enable it. After approval, enable it in the intended host's settings, or change only that root field on the daemon host and use `paseo --host "$target" reload --json`. Check `appliedPaths` for `pluginsEnabled`, or reread the field and confirm the effective plugin catalog if it was already applied. Compare the catalog before and immediately after enabling, including the bundled plugin IDs and their status. Resolve any unexpected activation or failure before proceeding. With the target daemon and runtime ID explicitly selected, use the installed version's supported plugin update or install procedure from the verified absolute daemon-host path. The following commands illustrate a fresh installation with a vacant plugin ID.

   ```sh
   approved_dir=/absolute/path/to/new-reviewed-deployment
   paseo --host "$target" plugin ls
   paseo --host "$target" plugin install "$approved_dir" --id superagent-frontdesk
   paseo --host "$target" plugin ls superagent-frontdesk
   paseo --host "$target" plugin logs superagent-frontdesk
   paseo --host "$target" plugin ls
   ```

   Compare the post-install catalog with the baseline and the approved switch-only catalog. These commands are for the later approved operation. On 0.17.4, starting, stopping or reloading a plugin with `agent.open.before` marks open sessions throughout the daemon stale, including agents outside the two frontdesks. They reopen before their next idle prompt; running turns continue. Avoid a forced individual-session reload during a running turn because it may interrupt that turn.

5. After confirming plugin status `running` with no load error, exercise authorized ordinary idle frontdesk conversations during the later rollout. Verify the same agent, workspace and native thread IDs and unchanged provider, model, Plan mode, permissions and Source/admission configuration. Inspect the latest native developer-role `paseo_instruction_snapshot` after the pre-change rollout position and its persisted `paseoInstructionReceipt`. Confirm the approved role text is in the composed instructions exactly once. Verify the unrelated control agent and history opens have no frontdesk role added. Confirm the developer item itself produced no new user Trigger, ticket or notification loop; also check the actual conversation and ordinary numbered-answer notification behavior separately.

   In 0.17.4 Paseo trims nonempty instruction parts and joins them with `\n\n` in the order saved agent prompt, daemon append, and plugin appends. For receipt verification, independently compute SHA-256 of `JSON.stringify({version: 1, instructions: composedText})` using the complete expected composition. Compare that digest and the native thread ID with `paseoInstructionReceipt`. This digest covers the complete snapshot, while `promptSha256` covers only the canonical Markdown. Check the actual developer item as well as the receipt and avoid printing unrelated instruction text or business history.

## Rollback

Use the selected daemon and runtime ID to disable only this plugin after approval:

```sh
paseo --host "$target" plugin disable superagent-frontdesk
paseo --host "$target" plugin ls superagent-frontdesk
```

At the next approved idle reopen, verify the two original identities and histories, the latest developer snapshot containing the expected pre-plugin instruction composition, and its recalculated receipt. Older snapshots remain in native conversation history; Paseo's latest snapshot supersedes the prior Paseo-supplied instructions. Verify other settings and intake bindings again. Preserve original files, earlier approved directories, the new candidate and the original host settings for recovery. Disabling this plugin leaves the global switch and other plugins in their current state. If the rollout enabled the global switch, a separately approved full rollback must restore the recorded root field's original presence and value, preserve all other host settings, reload and compare the resulting catalog with the baseline. Any restoration of a previous plugin revision requires the intact approved files and a separate deployment approval.

The version-specific [Paseo hooks contract](https://github.com/getpaseo/paseo/blob/v0.17.4/public-docs/plugins/hooks.md#agentopenbefore) and [plugin reference](https://github.com/getpaseo/paseo/blob/v0.17.4/public-docs/plugins/reference.md) describe the public API and lifecycle. The example requires no changes to the Superagent runtime or source policy.


## December 2, 2026 production recovery

The two existing dispatchers on ians-agent-server retained their native sessions with stored provider `openai`. On Paseo 0.17.4, resuming those sessions could override the private launcher's default Magpie provider. Each instance's private `managed-orchestration/codex-magpie-bin/codex` launcher now also passes `-c 'openai_base_url="http://127.0.0.1:3425/backend-api/codex"'` in its app-server branch. Two official reload and requeue rounds produced fresh ignore decisions in both dispatchers, and the global Codex configuration digest remained unchanged.

The reviewed plugin was temporarily enabled, and both original frontdesks received a new developer snapshot with the role exactly once. Their ordinary questions both received natural answers. The vion-platform dispatcher's first intake turn returned two application-tool cancellation errors, then the runtime's automatic retry produced an ignore decision. The strict error-free deployment gate failed. The plugin is disabled, the previous global plugin switch state and base instruction receipts are restored, and the verified private launcher repairs are retained. All four original agent and native identities and rollout prefixes were verified after rollback.

Before another approved rollout, account for the dispatchers' idle session refresh after the hook registration changes. Check actual application-tool exit results as well as the eventual intake decision. Recovery evidence and launcher backups are in `/home/ians-agent/.local/share/superagent/frontdesk-prompt-plugin/10c534b62d90-recovery.R1vF2gqh` on the target host.

## December 2, 2026 ordered activation acceptance

**Production state at the December 2 acceptance: enabled.** On ians-agent-server (Paseo 0.17.4), the approved `superagent-frontdesk` plugin was running and the root `pluginsEnabled` switch was true. The reviewed four-file candidate, four original agent/native identities, both private launcher repairs, existing records, and source/policy/settings configuration were preserved. Both services were healthy at acceptance.

The successful deployment sequence was global switch reload and plugin enable, then one official idle `agent reload` for each original dispatcher. Wait for the official reload acknowledgement, a new app-server PID with both private routing arguments, and a fresh idle event reflected in the application's runtime binding. The installed 0.17.4 success path awaits closing/draining and persisting the old session before registering the new one; its public update stream does not broadcast the intermediate closed snapshot. The vion reload additionally recorded the old process exit and persisted closed-to-idle transitions.

Only after both dispatchers had reopened, requeue each approved existing harmless chat Trigger once and check the first new evaluation's actual route/decide result. Then send one ordinary concept question to each frontdesk. Both natural intakes ended in their first new ignore decisions (metric `fd478c3bd4345e57c6e9a795e4db4c4f`, vion `79cdd7448c3c873285df0695698afb85`) with actual tool exit 0, no cancellation or model routing error, no new tickets, and no additional dispatcher close. Both frontdesks answered naturally without tools, each with one role occurrence and the independently verified receipt `fe76ad48a991487cd404099c3b0ffd360922508fdf21081cf70d248520ba11a2`; neither developer snapshot became a human Trigger.

A pre-chat vion read-only CLI attempt failed locally on malformed JSON and was corrected within the same evaluation. The actual decide succeeded, with no repeated requeue. The initial verifier's wait for a public closed event was corrected without replaying either reload. This run verifies the ordered deployment, while the exact causal event for the earlier cancellations remains unproven. The frozen evidence is in `/home/ians-agent/.local/share/superagent/frontdesk-prompt-plugin/10c534b62d90-ordered.ABD9V4/ACCEPTANCE.md` and the adjacent JSON records.
