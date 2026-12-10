# Widget demo page

A static page that embeds the assistant widget on an origin of its own. Sign in with an account on this deployment's pool to use the widget as yourself, or open `?as=guest` to use it as a visitor. An administrator sees the admin tab.

The page holds its tokens in memory and posts the ID token into the widget's frame, so a reload signs out.

Everything specific to this demo is in this folder. The platform names no signed-in host for it: `publish.mjs` builds the widget with this page's origin as its signed-in host.

## Setup

In `backend/deploy.config.json`:

1. Add `"widget"` to `capabilities` and `"guest"` to `profiles`.
2. Add a guest issuer to `issuers`: `{ "id": "guest", "kind": "guest", "clearance": { "fixed": ["guest"], "classifications": ["guest"] }, "allowedOrigins": ["widget-host"] }`. This creates the `<prefix>WidgetHost` stack and lets its origin frame the widget. See [`GUEST-ISSUER.md`](../../docs/guides/admin/GUEST-ISSUER.md).

Then deploy, and publish the page last:

```bash
cd backend && npm run deploy
cd .. && AWS_PROFILE=<your-profile> node demo/widget-page/publish.mjs
```

It prints the page's address. `npm run deploy` rebuilds the widget and removes this page, so run `publish.mjs` again after any full deploy.

`"widget-host"` is refused in production, so this page cannot reach a production deployment. Outside production a guest uses the captcha vendor's test keys, so anyone with the address can start a visit.
