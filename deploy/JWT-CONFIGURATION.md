# JWT configuration and rotation

The API requires JWT_SECRET in development, testing and production.
Keep keys private to backend processes. Never include them in browser builds,
source control, tickets or logs. Use a different secret for each environment.

## First setup

Generate 32 random bytes using a cryptographically secure generator and store
the result as 64 hexadecimal characters. For local development, the following
command creates a new .env.local in the backend directory. It refuses to
overwrite an existing file. Use this only for a fresh installation with no
configured secret because .env.local overrides .env.

    node -e "require('node:fs').writeFileSync('.env.local', 'JWT_SECRET='+require('node:crypto').randomBytes(32).toString('hex')+'\n', {flag:'wx',mode:0o600})"

For production, use your deployment secret manager to generate and inject a
single stable value across all API replicas. Keep it out of command lines.
Start the API from the backend directory. The first defined value wins in
this order: process environment, .env.local, .env, ../.env.local, ../.env.
An explicitly empty value blocks startup. Check parent files when troubleshooting.

The validator requires at least 32 UTF-8 bytes and rejects surrounding
whitespace, retired defaults and known placeholders. Length checks cannot
establish randomness. Never use a human-chosen phrase.

## Deployment and rotation

1. Before rollout, confirm every backend process can access the intended key.
   Preserve the exact existing value to keep valid sessions working.
2. For intentional rotation, prepare a fresh secret version in the secret manager.
   Notify users that all tenant and administrator sessions will require login.
3. Drain requests and coordinate the switch across all API instances.
   Mixed key versions cause inconsistent authentication. This application
   accepts one signing key at a time.
4. Restart the API, verify readiness and sign in with designated test accounts.
   Confirm a previously issued test session is rejected after rotation.
5. Disable the retired secret. Never restore a suspected compromised key.

The API reads configuration at startup. An invalid key stops startup before
the server accepts traffic. Correct the configured secret and restart.
