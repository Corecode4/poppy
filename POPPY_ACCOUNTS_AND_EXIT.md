# Poppy account and removal record

This file lists account identifiers and ownership boundaries only. Never add passwords, API keys, database tokens, setup codes, invitation codes, push private keys, case access codes, or customer records to Git.

| Service | Poppy resource | Account / owner | Access and separation |
| --- | --- | --- | --- |
| GitHub | `Corecode4/poppy`, branch `poppy` | `Corecode4`; requested Poppy email `abhishekarora9872@gmail.com` is the local Git author email, but the GitHub account email and exclusivity still need owner verification | Private repository required while calling logic is confidential. Check repository visibility and collaborator list before sharing. |
| Netlify | `poppy-arbio-ops`, site ID `ab590b8c-119e-4c36-b8fe-dbed37cbbb6d` | `abhishekarora.germany@gmail.com` | Poppy site, functions, deployment settings, and private environment variables. Guest site is public; management routes require Poppy sign-in. No GitHub connection. |
| Turso | `poppy` organization, `poppy-live` database, Frankfurt | `abhishekarora.germany@gmail.com` | Poppy case and call data. The database token belongs only in Netlify secret settings and ignored local configuration. |
| Gradium | Poppy voice API key | Confirmed by owner as Poppy-only; account login is not recorded here | Key belongs only in Netlify secret settings and ignored local configuration. Confirm the Gradium account has no other projects before granting team access. |
| Worker push | Poppy VAPID key pair | Poppy local configuration and Netlify secret settings | Worker device subscriptions live in the Poppy database. The public VAPID key may appear in app responses; the private key must not enter Git. |
| Office | Poppy management account | `abhishekarora.germany@gmail.com` | One-time setup code creates the office account. Invite workers individually; do not share the office login. |

## Android and Vercel pilot

The public site is https://poppy-property-ops.vercel.app. The Poppy Vercel team is poppy-4606, owned by abhishekarora.germany@gmail.com. The Android guest and worker web apps can be added to the home screen from the guest and worker pages. The old Android APK and its feed were withdrawn following a reported harmful-app warning for 1.0.4. Starting with 1.0.6, a new feed and versioned download paths support signed releases. Its API requests currently go to the Poppy Netlify service, which also runs the live one-minute scheduler. A Vercel queue runs every minute in rehearsal mode. Retiring that service before moving both responsibilities will stop worker calls and follow-ups.

Android package app.poppy.ops uses its own signing identity. Preserve the private release keystore and Windows-protected password in the owner's local PoppyPrivate directory. The Android client shares its trusted browser's Poppy login and push subscription. On the Vercel origin workers must sign in and enable notifications again. The Android launcher opens the current web app. Starting with 1.0.6, the launcher checks automatically for native updates and offers the download. Android verifies the signing identity and asks for installation approval. For a private build, run scripts/android-release.ps1 with a higher version and the production origin. Set UpdateDirectory to the staged site's public/android directory to prepare its versioned APK and update metadata.

When retiring this pilot, remove the named Vercel project and revoke its isolated desktop login in addition to the resources below. Retain the signing identity if users will receive future updates.

## Before sharing with a team

1. Verify `Corecode4/poppy` is private and that `Corecode4` is an account dedicated to Poppy. If it is shared with another project, create a new Poppy-only GitHub account and transfer **this repository only** after confirming the target account and permissions. The current repository has not been transferred.
2. Invite named collaborators to this repository and to the Poppy service accounts only as needed. Keep separate worker Poppy usernames for task routing; never use a shared worker login.
3. Review Git history and the clean deployment bundle for secrets before every release. `scripts/deploy-clean.ps1` stages tracked source only and stops if private files enter either function archive. Ignored local data can still be swept into a direct Netlify build from the work folder.
4. Treat guest messages, images, call transcripts, property codes, and worker schedules as private operational data. The Poppy database and old hosting deployments may retain copies even after source deletion.

## After the hackathon

1. Export only the Poppy records that the owner wants to keep, then remove worker access and stop the Netlify scheduled function by unpublishing or deleting the Poppy site.
2. Revoke the Poppy Gradium key, Turso database token, Netlify CLI access, setup code, and worker push keys. Remove Poppy worker subscriptions and invitations.
3. Delete the Poppy Netlify site and its old deployments, the Poppy Turso database and organization, and the `Corecode4/poppy` repository. Delete a dedicated Poppy GitHub account only after confirming it has no other repositories.
4. Remove local `C:\Users\ifsab\Desktop\poppy`, its ignored `.env` and `data/`, and any `PoppyDeploy-*` staging folders. Check provider retention policies and backups separately; deleting a repository does not delete hosted databases or deployment archives.

Do not delete an entire shared service account to remove Poppy. Delete the named Poppy resources and revoke their Poppy-specific credentials.
