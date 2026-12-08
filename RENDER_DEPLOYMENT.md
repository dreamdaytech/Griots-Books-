# Render deployment — production build

The Render service uses Node 24 and deploys main automatically.

## Working service settings

- Build command: `npm install --legacy-peer-deps && npm run build`
- Start command: `npm start`
- NODE_ENV: `production`
- The server listens on the PORT supplied by Render.

## Missing esbuild executable

The failed deployment of b1be3d5 on 8 December 2026 completed Vite's frontend build but returned status 127 because esbuild was unavailable during the server bundling step. Commit 5bc6f3e moved esbuild and tsx into production dependencies. Render subsequently built server.js, started it via Node, and marked that deployment live.

The Bun lockfile workspace dependency categories must match package.json. The Render production CI job uses the same npm installation and build commands as the service and tests that the generated Node server responds to HTTP, without contacting production Firebase or modifying production records.

If another deployment fails, inspect the latest commit and its logs rather than redeploying an older failing commit. Use Render's clear-build-cache option only when cached installation artifacts are suspected. Do not use npm audit fix --force as a deployment workaround.

Dependency advisories and persistent storage for manuscripts require separate review. An HTTP startup smoke test is not a full publishing or Firebase security test.
