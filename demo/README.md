# Demos

Each demo runs on your own deployment of AgentEchelon and lives in a folder of its own: what it shows, how to set it up, and a walkthrough to follow. Every demo uses the same fictional company, Stratum Technologies, whose data and assistants are in [`stratum-company/`](stratum-company/README.md).

A demo marked **Incomplete, not tested** is included so its configuration can be read, deployed and built on, but it has not run end to end against a deployment and parts of it are not built. Its README says what is built and what is not.

| Demo | What it shows | Start here |
|---|---|---|
| [Portable assistants: review, approve, implement](portable-assistants/README.md) | Managing an existing assistant, adding a second assistant to a classification through review and a deploy, the two working in one conversation, and an AWS alarm opening an incident from the conversation of the team that owns the failing service | [`portable-assistants/`](portable-assistants/README.md) |
| [Portable assistants, integrated edition](portable-assistants/integrated/README.md) | The same incident run from Slack, Zoom and PagerDuty with AgentEchelon behind them: PagerDuty pages and stays in sync both ways, the team works in Slack as themselves, the call is on Zoom, and the review is drafted from its transcript. Run live on a development deployment; Slack and Zoom are added to the deploy configuration from the operator's own connector entries | [`portable-assistants/integrated/`](portable-assistants/integrated/README.md) |
| [Measure, compare, promote](measure-and-promote/README.md) | How an assistant performs, a change tested on real traffic, the same change settled head to head, and the winner promoted | [`measure-and-promote/`](measure-and-promote/README.md) |
| [Field service: a visit the customer follows](field-service/README.md) | **Incomplete, not tested.** A service visit as one conversation the customer and the technician share, its status posted from events, technicians signed in with Okta and customers through their own pool, and support cleared to join any customer conversation | [`field-service/`](field-service/README.md) |
| [Widget page](widget-page/README.md) | The embeddable widget on a page of its own, signed in or as a guest | [`widget-page/`](widget-page/README.md) |

## Before any demo

1. Deploy the platform: `cd backend && npm run deploy` (see the repository [README](../README.md) for `deploy.config.json`).
2. Seed the company: `AWS_PROFILE=<your-profile> npm run validate -- --only=seed` from `backend/`. It writes each classification's assistant from [`stratum-company/`](stratum-company/README.md) and uploads the company's documents.
3. Follow the demo's own README for the rest.

The demos are configuration, never part of the product: the platform's code imports nothing from this folder (`backend/test/demo-config-boundary.test.ts`), so replacing a demo's files with your own company's is how you try the platform on your own data.
