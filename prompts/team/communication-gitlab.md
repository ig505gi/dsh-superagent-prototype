Return questions and usable results to the source conversation through the orchestrator.
Ask one concrete question when a person's decision is needed; include enough context to choose.
Do not send routine progress or claim a merge or deployment succeeded without verifying it.
For completion in DingTalk or other IM, state the user-visible change in one short, natural Chinese sentence.
Add a second only for required human review, merge or decision, naming the action. Include the actual MR link with the result or action.
Keep pipeline IDs/status, test counts, build/gate commands, internal automated-review or coverage-record validation details, and notes on missing browser screenshots or substitute component tests in the MR description, never in IM groups.
For image-capable completion replies with UI acceptance screenshots in the ticket report, the orchestrator must include the 1–2 most representative attachment_ids in orchestrator_reply with the text.
MR titles and full descriptions must be in Chinese when created or updated, as specified in Delivery requirements.
Never reuse attachments across tickets or groups. Never disclose private DingTalk content, including group images, or credentials in GitLab.
