import { defineConfig } from 'vitest/config'
import { loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { execSync } from 'child_process'
import { resolve } from 'path'
import { withAttachmentImageOrigins } from './src/security/imageOrigins.ts'
import { withSignInOrigins } from './src/security/signInOrigins.ts'

/**
 * The commit this bundle was built from, stamped into the bundle itself.
 *
 * The e2e suite runs against the DEPLOYED app, and nothing could tell whether that app matched the
 * source the tests were written against. On 2026-08-07 it did not: the deployed chat bundle predated
 * a commit that had renamed a header control, so a spec updated to match source failed against a UI
 * eight commits behind - and the failure looked like a product bug for as long as it took to diff the
 * bundle by hand. `e2e/deployed-build.spec.ts` now reads this and says so up front.
 *
 * Falls back to 'unknown' outside a git checkout (a published tarball, a CI image without .git), so a
 * missing stamp degrades to "cannot check" rather than failing the build.
 */
function builtFromCommit(): string {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

// @ae/chat — the chat SPA. Separate build/deploy target from @ae/admin
// (packages/admin), but both run against the SAME Chime app instance +
// Cognito user pool via @ae/shared (see packages/shared). Two entries:
//   - index.html -> src/main.tsx: the app;
//   - invite.html -> src/invite/main.tsx: the invitation landing page every invitation's link opens
//     (`invitationLandingFor`), the page @ae/widget also serves, mounted on its own.
// The chat bundle never pulls in admin code; see scripts/assert-no-admin-in-chat.mjs at the workspace root.
/**
 * THE CONTENT-SECURITY-POLICY'S IMAGE HOSTS, FROM THE DEPLOYMENT: `index.html` carries a placeholder in `img-src` that the
 * build and the dev server replace with the attachments bucket's own origin (`src/security/imageOrigins.ts`), never a
 * wildcard host.
 */
function attachmentImageOriginsPlugin(mode: string): Plugin {
  const env = loadEnv(mode, __dirname, 'VITE_')
  return {
    name: 'ae-attachment-image-origins',
    // AND ITS SIGN-IN HOSTS: `connect-src` names each declared redirect issuer's origin (`src/security/signInOrigins.ts`).
    transformIndexHtml: (html) => withSignInOrigins(withAttachmentImageOrigins(html, env.VITE_ATTACHMENT_IMAGE_ORIGINS), env.VITE_ISSUERS),
  }
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), attachmentImageOriginsPlugin(mode)],
  define: {
    global: 'globalThis',
    __BUILT_FROM_COMMIT__: JSON.stringify(builtFromCommit()),
  },
  resolve: {
    dedupe: ['react', 'react-dom'],
  },
  build: {
    outDir: 'dist',
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'index.html'),
        invite: resolve(__dirname, 'invite.html'),
      },
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: './src/test/setup.ts',
    root: '.',
  },
}))
