# Open items

What is known and not yet done: an engineering limit the code has today, or a behavior a test proves that a deployment has not yet confirmed. Each row names where it lives, so it can be checked against the code. A row is removed in the change that closes it, and that change says how it was closed.

**Status:** **OPEN** is a known limit with no fix yet. **VERIFY** is built and covered by tests, and owed a check on a deployment.

## Surfaces

| ID | Item | Where | Status |
|---|---|---|---|
| S-1 | Slack message metadata is how a member's copy records which part spans which words (`SurfacePartLayout`): written on `chat.postMessage` and `chat.update`, read back with `include_all_metadata`. Both are covered by the sender's tests against Slack's documented shapes, and neither is yet confirmed against Slack itself. | `backend/lambda/src/lib/client-surface/slack.ts` (`messageForm`, `read`) | **VERIFY** |
| S-2 | A part that arrives after a member's copy is continued, and comes before the copy's last part, is said in the continuation, so it reads after the copy's later parts. It takes a part out of order and a copy over 39,000 characters at once. | `backend/lambda/src/surface-sender.ts` (`partInOwn`) | **OPEN** |
| S-3 | Once a copy's continuation is full, a later part ends it with an ellipsis and the continuation holds no more, so the rest of the response stands only in the chat app. It takes about 78,000 characters in one targeted response. | `backend/lambda/src/surface-sender.ts` (`partInOwn`) | **OPEN** |
| S-4 | The notices the join path sends (a joiner removed, an account not linked) name no app, so on a connector with several apps they come from the platform's app rather than the app the person joined through. | `backend/lambda/src/lib/connectors/person-vend.ts` (`decideJoin`) | **OPEN** |
| S-5 | A card press is counted once per delivery against the person's limit, so a press Slack delivers again counts twice. Messages, edits and deletes are counted once. | `backend/lambda/src/lib/connectors/person-vend.ts`, `backend/lambda/src/lib/guest-abuse.ts` | **OPEN** |
| S-6 | A change that adds an op the surface mirror sends deploys `Connectors` before `Notifications` (STACKS, "A surface sender's op lands before its caller's"): no stack dependency orders the two. | `docs/overview/STACKS.md` | **OPEN** |

## Event triggers and experiments

| ID | Item | Where | Status |
|---|---|---|---|
| E-1 | An experiment pin that names no version is read as the assistant's `:active` version. Only experiment rows written before pins carried a version have one. | `backend/lambda/src/event-triggers-api.ts` (`attachableWorkflowsOf`) | **OPEN** |
| E-2 | Suspected, not reproduced: a promotion's trigger sweep may read the experiments before the promoted experiment is recorded as completed, and then keeps the old control's rules until the next activation. Rules are kept, never lost. | `backend/lambda/src/manage-profiles.ts`, `backend/lambda/src/admin-experiments.ts` | **OPEN** |

## Context feeds

| ID | Item | Where | Status |
|---|---|---|---|
| C-1 | A feed's sync lists the company bucket only under its own prefixes and each digest part's own key, so a digest part that does not exist reads as absent. Confirmed by synthesis, and owed a check that a deployment answers 404 for it rather than 403. | `backend/lib/stacks/context-feeds-stack.ts` | **VERIFY** |

## Conversations

| ID | Item | Where | Status |
|---|---|---|---|
| V-1 | A conversation is created untagged and tagged in a second call, so no creator holds a tag grant on the service admin. For up to about four minutes after creation, Amazon Chime SDK sometimes evaluates a call on it against no tags, and every classification-conditioned grant refuses it: the router's member read, an assistant's send, edit, history read and rename. Seen on typed conversations, which a workflow acts on within seconds (33 refusals on dev, 2026-12-08 to 12-10, each 1 to 245 seconds after creation); a refused send is not posted. Closing it changes the creator: tagging in the create call needs a tag grant on the bearer, which on the shared service admin lets a creator relabel it, and on a classification's bot makes the bot a member from creation, before the welcome. The recommended fix is a creator user per classification, an app instance admin tagged with its own classification, which avoids both and leaves as the service admin does ([ADR-072](../design/decisions/072-a-conversation-is-created-already-tagged-by-its-classifications-own-creator.md)); deferred 2026-12-10. | `backend/lambda/src/lib/channel-creation.ts` (`createConversationCore`), `backend/lib/stacks/agent-classification-common.ts` (`driftChannelCreateStatements`, `tagOnCreateStatements`) | **OPEN** |
