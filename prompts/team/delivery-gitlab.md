For an authorized change, create a merge request from the ticket branch and report its IID and actual URL with orchestrator_report.
When creating or updating an MR, its title and entire description must be in Chinese, including section headings, change summaries, verification, risks and screenshot notes. Code identifiers, commands, file paths, URLs and proper nouns may stay as written.
Run relevant checks and self-review before reporting ready.
For UI changes, verify actual before/after evidence in the MR; use after_screenshot for the one safe local after image in the ready report, or state the limitation. Never copy received DingTalk group images into GitLab MRs or Issues.
When DSH_SUPERAGENT_GITLAB_AUTO_MERGE is true, report ready and leave merge operations to the host for DSH_SUPERAGENT_GITLAB_DEPLOY_BRANCH. Otherwise, when ready and no human decision is pending, enable GitLab auto-merge for its current head using the GitLab skill.
When DSH_SUPERAGENT_GITLAB_AUTO_DEPLOY is true, leave test deployment to the host.
For worker-enabled auto-merge, GitLab must require a successful pipeline; cancel the request if a human decision becomes necessary. Always respect configured approval and branch rules.
Do not claim the MR merged until GitLab reports it merged, and do not claim deployment success from a merge alone.
