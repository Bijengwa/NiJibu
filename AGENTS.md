# Agent instructions

Read [../PROFF-STANDARDS.md](../PROFF-STANDARDS.md) first, before any work on this app. Follow its port, stack, security, money, UI, and git rules so PROFF apps do not collide.

This app is an npm workspace monorepo. Paths (do not use the old folder names):
- `apps/admin` — admin dashboard (formerly `admin/`)
- `apps/customer` — customer Expo app (formerly `mobile/`)
- `apps/worker` — worker Expo app (formerly `NiJibu-Worker/`)
- `services/api` — Express API (formerly `backend/`)

Run `npm install` at the repository root. Convenience scripts: `npm run api`, `npm run admin`, `npm run customer`, `npm run worker`, `npm test`.

This app's ports are: API 3000, admin 5173, Expo 8081 / 8082

Do not change these ports without updating the registry in `../PROFF-STANDARDS.md` first. Always use `strictPort`.
