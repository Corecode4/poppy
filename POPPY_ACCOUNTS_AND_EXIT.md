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

The public site and APK downloads are on Vercel project `poppy-property-ops`, team `poppy-4606`, owned by `abhishekarora.germany@gmail.com`. The existing Poppy Netlify API handles live worker calls and follow-ups. A Vercel queue runs in rehearsal mode. Keep the existing backend online until the replacement verifies both responsibilities against the Poppy Turso database.

Poppy Guest uses package `app.poppy.guest`. Poppy Worker retains package `app.poppy.ops` and its dedicated Android signing identity. Keep the signing keystore and Windows-protected password in the owner's local PoppyPrivate directory. The Worker app receives Firebase Cloud Messaging alerts through the `poppy-android-verification` Firebase Spark project on the same Poppy Google account. Its dedicated notification service account is `poppy-fcm-delivery`. The private credential lives in the production server settings and Windows-protected Poppy storage. Android builds use the client Firebase configuration from the Firebase console, which has separate access from the server credential.

Use `scripts/android-release.ps1 -Audience worker` or `-Audience guest` with a higher version and the production origin. Each app checks its own update feed and Android asks the user to approve installation. Staging a new app download and publishing an update feed entry are separate release steps.

When retiring this pilot, remove the named Vercel project and revoke its isolated desktop login in addition to the resources below. Retain the signing identity if users will receive future updates.

## Before sharing with a team

1. Verify `Corecode4/poppy` is private and that `Corecode4` is an account dedicated to Poppy. If it is shared with another project, create a new Poppy-only GitHub account and transfer **this repository only** after confirming the target account and permissions. The current repository has not been transferred.
2. Invite named collaborators to this repository and to the Poppy service accounts only as needed. Keep separate worker Poppy usernames for task routing; never use a shared worker login.
3. Review Git history and the clean deployment bundle for secrets before every release. `scripts/deploy-clean.ps1` stages tracked source only and stops if private files enter either function archive. Ignored local data can still be swept into a direct Netlify build from the work folder.
4. Treat guest messages, images, call transcripts, property codes, and worker schedules as private operational data. The Poppy database and old hosting deployments may retain copies even after source deletion.

## After the hackathon

1. Export only the Poppy records that the owner wants to keep, then remove worker access and stop the Netlify scheduled function by unpublishing or deleting the Poppy site.
2. Revoke the Poppy Gradium key, Turso database token, Netlify CLI access, setup code, and worker push keys. Revoke the Poppy Firebase messaging credential and delete the Poppy Firebase project if it is no longer needed. Remove Poppy worker subscriptions and invitations.
3. Delete the Poppy Netlify site and its old deployments, the Poppy Turso database and organization, and the `Corecode4/poppy` repository. Delete a dedicated Poppy GitHub account only after confirming it has no other repositories.
4. Remove local `C:\Users\ifsab\Desktop\poppy`, its ignored `.env` and `data/`, and any `PoppyDeploy-*` staging folders. Check provider retention policies and backups separately; deleting a repository does not delete hosted databases or deployment archives.

Do not delete an entire shared service account to remove Poppy. Delete the named Poppy resources and revoke their Poppy-specific credentials.
