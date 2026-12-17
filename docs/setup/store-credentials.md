# Store credentials: what the owner sets up for Apple and Google

For: the account owner (Apple Developer Account Holder / Admin, Google Play Console owner). These steps happen in Apple's and
Google's consoles and only the owner can do them. Nothing here is a backend command. The backend reads the results from
environment variables (plan `docs/plans/purchases.md`, waves P2 and P3).

App identifiers (from the Unity project, `ProjectSettings.asset`): iOS bundle id **`com.airplane.games`**, Android package name
**`com.airplane.games`**.

**Secrets never go into git, chat, tickets or email.** The Apple `.p8` key and the Google JSON key are files: keep them in a
folder outside every repo (for example `H:\secrets\airplane-games\`) and tell the backend only their **paths** and the non-secret
ids below. Both keys can be revoked and re-issued in the console if one ever leaks.

**Product ids are permanent in both stores.** Once saved, a product id cannot be renamed and cannot be reused even after the
product is deleted. The ids below are placeholders until the client supplies final ones (Unity Q4): **do not create the
products (Apple step 3, Google step 4) until the ids are final**, unless you decide these ids are final. Every other step is safe
now.

Sources (checked 2026-11-05): Apple help "Generate keys for In-App Purchases", "Create a Sandbox Apple Account", "Sign and update
agreements", "Enter server URLs for App Store Server Notifications"; Google "Getting started" (Android Publisher API), "Getting
ready" (Play Billing, RTDN), "Authenticate push subscriptions" (Pub/Sub). Console menus move; if a label differs, the step is
the same.

## Apple (App Store Connect)

1. **Agreements.** Business → Agreements: the Account Holder signs the **Paid Apps Agreement** with banking and tax details.
   Sandbox purchases and new In-App Purchases do not work until it is active.
2. **App record.** Apps → the app with bundle id `com.airplane.games` (create it if missing). App Information → note the
   numeric **Apple ID** (also in the App Store URL). Needed only for production verification.
3. **Products (only with final ids; see the warning above).** In the app: Monetization → In-App Purchases: create four **Consumable** products with the ids the backend catalog
   uses (today the placeholders `aa.hints.5`, `aa.hints.15`, `aa.miles.5000`, `aa.miles.25000`). Monetization → Subscriptions:
   create one **subscription group** (for example "First Class") with two auto-renewable subscriptions `aa.firstclass.monthly`
   (1 month) and `aa.firstclass.yearly` (1 year). Prices are yours to set; the backend holds none. If the final ids differ from
   the placeholders, send the list: staff add them to the catalog (they are data, not code).
4. **In-App Purchase key.** Users and Access → Integrations → In-App Purchase → Generate In-App Purchase Key (or +). Name it
   "airplane-games backend". Download the **`.p8` file (only possible once)** and save it in the secrets folder. Note the **Key
   ID** shown next to the key and the **Issuer ID** (shown at the top of the Keys page; if not on the In-App Purchase tab, look on
   the App Store Connect API tab; verify). Keep a second copy of the `.p8` in a password manager: it cannot be downloaded again (a
   lost key is not fatal: generate a new one and redeploy).
5. **Sandbox testers.** Users and Access → Sandbox → Test Accounts → +. Use an email that is not already an Apple Account (an
   alias works). On the test iPhone the sandbox account is under Settings → Developer → Sandbox Apple Account (or Settings → App Store on older
   iOS; verify); it appears after a development or TestFlight build first tries a purchase. Never sign in to iCloud with it. Sandbox purchases are free.
6. **Server notifications (later, P4).** App Information → App Store Server Notifications: Version 2, a Production URL and a
   Sandbox URL. For the dev sandbox test (possible since 2026-12-17): Version 2, **Sandbox URL** =
   `https://dev.api.playairplanegames.com/api/v1/store/notifications/apple`, Production URL left empty until production carries the keys.

**Send to the backend session:** Key ID, Issuer ID, the numeric Apple ID, and the path of the `.p8` file. Not the file itself.

## Google (Google Cloud + Play Console)

1. **Cloud project.** console.cloud.google.com: create a **separate project for Play** (for example
   `airplane-games-play`), recommended over the Firebase auth project `airplane-games-9fe1e` so a key-carrying service
   account never sits next to production auth. If you use the Firebase project anyway, give this account no IAM roles. Pub/Sub
   may need billing enabled. An organization policy (`iam.disableServiceAccountKeyCreation`, default on for organizations
   created since 2024) can block key download, and `iam.allowedPolicyMemberDomains` can block the Play grant in step 6; personal
   projects without an organization are not affected. APIs & Services → enable **Google Play Android Developer API**.
2. **Service account.** IAM & Admin → Service Accounts → Create (name "play-purchases"). No Cloud roles are needed for purchase
   checks. Keys → Add key → JSON: save the file in the secrets folder. Note the service account **email**.
3. **Play Console access.** Play Console → Users and permissions → Invite new user → the service account email → app permissions
   for this app: **View financial data, orders, and cancellation survey responses** and **Manage orders and subscriptions**.
   Allow up to a day for the invite to take effect (permission errors in the first hours are normal).
4. **Products (only with final ids; see the warning above).** Play Console → the app → Monetize with Play → Products: **In-app products** with the consumable ids above, and
   **Subscriptions** `aa.firstclass.monthly` and `aa.firstclass.yearly` (each with one base plan). Leave multi-quantity purchases off. The app must have been uploaded
   to a testing track at least once before products can be created.
5. **Testers.** Play Console → Settings → License testing: add the Google accounts of testers (their purchases are test
   purchases and are not charged). Testers install the app from the internal testing track.
6. **Real-time developer notifications (topic now, push later).** In the Cloud project: Pub/Sub → Topics → Create topic (for
   example `play-rtdn`). On the topic → Permissions → add principal `google-play-developer-notifications@system.gserviceaccount.com`
   with role **Pub/Sub Publisher**. Play Console → Monetize with Play → Monetization setup → Real-time developer notifications:
   enable, topic `projects/<project-id>/topics/play-rtdn`, choose **all notifications for subscriptions and one-time products**,
   then **Send test message**. The push subscription (possible since 2026-12-17, see "Hosted dev" below) delivers to the backend. A topic without a
   subscription discards its messages (the test message too): notifications before P4 are lost, and P4 recovers refunds through
   the Voided Purchases API. Optional: add a pull subscription now so P4 can read the last 7 days.

**Send to the backend session:** the project id, the service account email, the path of the JSON key file, and the topic name.

## Status (2026-12-17)

- **Google Play:** the user created `aa.firstclass.monthly` (USD 4.99/month, grace 7 days) and `aa.firstclass.yearly` (USD 49.99/year,
  grace 14 days) in Play Console on 12-17; the changes wait for review there. **Check for duplicates first:** the 11-06 status below
  already records both ids as ACTIVE subscriptions with one base plan each, and Play ids are permanent and unique per app. If Play
  accepted the same ids again, they are either the 11-06 subscriptions edited (fine) or in a different app or package (wrong: the
  backend and `stores:check` read `com.airplane.games` only). Confirm in Play Console → Monetize with Play → Subscriptions that the
  app `com.airplane.games` shows each id once.
- **App Store:** subscription group "First Class" (22552326) holds `aa.firstclass.monthly` and `aa.firstclass.yearly`, status
  Prepare for Submission (12-17).
- **Now possible (dev API is public):** Apple step 6 (server notifications, Sandbox URL only) and the Google Pub/Sub push
  subscription (Google step 6). Steps and the server settings: "Hosted dev: First Class Pass sandbox test" below.

## Status (2026-11-06)

- Product ids above declared **final** by the user (2026-11-06).
- Google: Cloud project `airplane-games-9fe1e` (separate from the Firebase auth project), service account
  `airplane-games-play-ac@airplane-games-9fe1e.iam.gserviceaccount.com`, JSON key kept locally at `Backend/secrets/play-service-account.json`
  (git- and docker-ignored; the backend refuses a key path inside the repo, so enabling `STORE_VERIFIER=stores` needs a path outside
  the repo or the inline form). Play Android Developer API enabled; Play Console invite sent 2026-11-06.
- Credential check (2026-11-06, read-only, a made-up purchase token): token exchange 200; Play API 401 `permissionDenied`
  while the Play invite propagates. Done when the check answers 404 for the made-up token. RTDN topic `projects/airplane-games-9fe1e/topics/Airplane-Games-IAP-Playstore` created 2026-11-06 (P4 subscribes to it; no push
  subscription yet). Products, testers: not yet.
- **Google Play complete (2026-11-06, `stores:check` passed):** `aa.hints.5`, `aa.hints.15`, `aa.miles.5000`, `aa.miles.25000` ACTIVE;
  subscriptions `aa.firstclass.monthly` (one base plan, P1M) and `aa.firstclass.yearly` (one base plan, P1Y) ACTIVE; `aa.firstclass`
  base plans INACTIVE (never sold). History:
- Play products (2026-11-06): the four one-time products exist (`aa.miles.5000` ACTIVE; `aa.hints.5`, `aa.hints.15`, `aa.miles.25000`
  still DRAFT). A single subscription `aa.firstclass` with two base plans was created first; Unity IAP 5.4.4 can only buy the first
  offer of a subscription, so it is deactivated and never sold. Needed instead: `aa.firstclass.monthly` and `aa.firstclass.yearly`,
  **one auto-renewing base plan each**.
- Apple (2026-11-06): In-App Purchase key `9XXJXK6ZC3`, Issuer ID and Apple ID `6822261921` set; sandbox accepts the key
  (4040010); production answers 401 until the app has a production release (the backend falls back to sandbox).

**Checking the keys (`stores:check`).** Read-only; prints statuses and reasons, never a key or token; run only with the owner's
sign-off. Locally (PowerShell, in `Backend/`, real Firebase project inline for this run only):
`$env:FIREBASE_PROJECT_ID="airplane-games-9fe1e"; $env:GOOGLE_PLAY_PACKAGE_NAME="com.airplane.games";
$env:GOOGLE_PLAY_SERVICE_ACCOUNT_FILE="H:/Work/TheAviationArcade/Backend/secrets/play-service-account.json"; npm run stores:check`
(then remove the three variables). On the dev server, as the app user, without a build and before editing the env file: see
`docs/plans/purchases.md` wave P-K, K4 step 2. Exit 0 = every configured store passed; a WARN names a missing or mistyped product.

## Hosted dev: First Class Pass sandbox test (2026-12-17, Checkpoint 3, MG-FCP-01)

Root brief `docs/briefs/iap-store-setup.md`. Everything here is the user's to run on the server, with their sign-off; the
Backend session runs nothing on hosted dev. Server layout (root `server/README.md`): the app runs from
`/var/www/dev.api.playairplanegames.com/html/` (its cwd and repo root), secrets sit beside it in `envVar/` (root:aviation 0750,
files 0640). This replaces the `/etc/aviation-arcade/secrets/` and `backend-dev.env` paths in `docs/plans/purchases.md` K4, written
before that layout. The backend refuses a key file inside `html/`, so `envVar/` is the right place.

**Webhooks (checked against the code):** routes are `POST /v1/store/notifications/apple` and `/google`; nginx serves the backend
under `/api/`, so the public URLs are `https://dev.api.playairplanegames.com/api/v1/store/notifications/apple` and
`.../api/v1/store/notifications/google`. Both are public (no Firebase login, no client-version header).
- Apple: App Store Server Notifications **Version 2**, the dev URL as the **Sandbox URL**. Authenticated by Apple's signature; the
  backend tries production then sandbox and records whichever verified. A "Request a Test Notification" is answered 200 and logged
  as `"type":"TEST" ... "outcome":"ignored_type"`.
- Google: Pub/Sub → topic `Airplane-Games-IAP-Playstore` → subscription, delivery **Push**, endpoint the dev Google URL,
  **Enable authentication** on, a service account of the user's choice, **audience** = the endpoint URL (the console's default
  when left blank). The backend accepts the push only if the token is RS256 from Google, its `aud` equals `GOOGLE_PUBSUB_AUDIENCE`
  exactly, and its `email` equals `GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT` exactly with `email_verified` true; otherwise 401 (no app
  log line). Until both settings are set, the route answers 503 and Pub/Sub keeps retrying. Play Console "Send test message"
  logs `google.rtdn type=test ... outcome=test` (only after the package check).

**1. Copy the keys (from the user's Windows machine; `<user>@<server>` is the ssh login).**
```
scp "<path to>\AuthKey_9XXJXK6ZC3.p8" <user>@<server>:/tmp/apple-iap.p8
scp "<path to>\play-service-account.json" <user>@<server>:/tmp/google-play.json
```
On the server:
```
D=/var/www/dev.api.playairplanegames.com/envVar
sudo install -o root -g aviation -m 0640 /tmp/apple-iap.p8 "$D/apple-iap.p8"
sudo install -o root -g aviation -m 0640 /tmp/google-play.json "$D/google-play.json"
shred -u /tmp/apple-iap.p8 /tmp/google-play.json
```
Delete any extra downloaded copies on the Windows machine afterwards (keep the one in the secrets folder and the password manager).

**2. Check before editing the env file** (read-only, as the app user, store settings inline; they win over `.env`):
```
cd /var/www/dev.api.playairplanegames.com/html
sudo runuser -u aviation -- env STORE_VERIFIER=stores STORE_ENABLED=apple,google \
  APPLE_BUNDLE_ID=com.airplane.games APPLE_IAP_KEY_ID=9XXJXK6ZC3 APPLE_IAP_ISSUER_ID=<issuer id> APPLE_APP_APPLE_ID=6822261921 \
  APPLE_IAP_KEY_FILE=/var/www/dev.api.playairplanegames.com/envVar/apple-iap.p8 \
  GOOGLE_PLAY_PACKAGE_NAME=com.airplane.games \
  GOOGLE_PLAY_SERVICE_ACCOUNT_FILE=/var/www/dev.api.playairplanegames.com/envVar/google-play.json \
  node --env-file=../envVar/.env scripts/stores-check.mjs
```
Exit 0 = both stores pass; a WARN names a missing or mistyped product id. It needs the deployed `dist/` (any deploy has it).

**3. The env lines** (`sudo nano /var/www/dev.api.playairplanegames.com/envVar/.env`; back the file up first with
`sudo install -o root -g aviation -m 0640 .env .env.bak`). Replace `STORE_VERIFIER=none` and uncomment:
```
STORE_VERIFIER=stores
STORE_ENABLED=apple,google
APPLE_BUNDLE_ID=com.airplane.games
APPLE_IAP_KEY_ID=9XXJXK6ZC3
APPLE_IAP_ISSUER_ID=<issuer id, a UUID>
APPLE_APP_APPLE_ID=6822261921
APPLE_IAP_KEY_FILE=/var/www/dev.api.playairplanegames.com/envVar/apple-iap.p8
GOOGLE_PLAY_PACKAGE_NAME=com.airplane.games
GOOGLE_PLAY_SERVICE_ACCOUNT_FILE=/var/www/dev.api.playairplanegames.com/envVar/google-play.json
GOOGLE_PUBSUB_AUDIENCE=https://dev.api.playairplanegames.com/api/v1/store/notifications/google
GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT=<the push subscription's service account email>
```
Rules the backend enforces at start (a mistake stops it booting, naming the setting only): dev runs `APP_ENV=production`, so
`STORE_ENABLED` must name exactly the configured stores (only Google ready: `STORE_ENABLED=google` and leave every `APPLE_*`
commented); the two `GOOGLE_PUBSUB_*` lines go together or not at all (without them the Google route answers 503);
`STORE_NOTIFICATIONS` stays unset (default `on`). Then `apm2 restart aviation-backend-dev --update-env`.

**4. After the restart:** `apm2 logs aviation-backend-dev` shows `store verifier: stores (apple: key 9XXJXK6ZC3, google: <service
account email>)`; `GET /api/health` 200; `GET /api/v1/store/products` (signed in) lists both Pass ids. If it does not, the live catalog rows are
missing (K3: staff create `aa.firstclass.monthly` P1M and `aa.firstclass.yearly` P1Y with `demo: false`): a purchase of a product
without a sellable row answers 200 `pending` with no store call and no log line. Then send the Apple test notification and Play's
test message (lines above). Delete `.env.bak` once healthy. Rollback: restore `.env.bak` (or set `STORE_VERIFIER=none` and comment
out every store line; stray store settings stop the boot), restart.

**5. What to watch during the test** (`apm2 logs aviation-backend-dev`; hashes are 12 hex chars, tokens never logged):

| Step | Log lines | Rows / reads |
|---|---|---|
| Purchase, Apple | `purchase.verify store=apple outcome=valid environment=sandbox reason=ok productId=aa.firstclass.monthly ...`; before a production release also WARN `... reason=production_refused_falling_back_to_sandbox` (expected) | `GET /v1/admin/store/purchases?store=apple` (a `store_transactions` row, environment sandbox, `grantedUntil`); `GET /v1/me/entitlements` answers `firstClassPass: true` with `firstClassUntil` and `productId`; `GET /v1/admin/store/players/:principal/entitlements` |
| Purchase, Google | `purchase.verify outcome=valid environment=sandbox productId=... token=...`, then `purchase.acknowledge outcome=ok ...` | same reads with `store=google`; the order shows acknowledged in Play Console |
| Renewal, Apple | JSON line `{"store":"apple","type":"DID_RENEW",...,"outcome":"applied"}` | `firstClassUntil` in `/v1/me/entitlements` moves forward |
| Renewal, Google | `google.rtdn type=subscription subtype=2 outcome=applied ...` (subtype 2 = renewed) | same |
| Cancel | Apple `DID_CHANGE_RENEWAL_STATUS` is logged `ignored_type` (no change); Google `subtype=3` keeps the Pass active until expiry. Expiry: Apple `"type":"EXPIRED"`, Google `subtype=13` → status `expired` | `firstClassPass` turns false after expiry |
| Refund, Apple | `{"type":"REFUND",...,"outcome":"applied"}` | subscription status `revoked`, `firstClassPass` false |
| Refund, Google | `google.rtdn type=voided subtype=2 outcome=applied` (or later `google.voided.sweep ... applied=1` on the hourly sweep) | same |
| Trouble | Google push 401 (wrong audience or service account): no app line, Pub/Sub shows delivery failures; `google.token.exchange failed ...`; `purchase.verify ... reason=apple_rejected_credentials`; `apple.notification decode failed reason=...`; `store.ack still unacknowledged ...` | `GET /v1/admin/audit` holds `store_refund` rows for consumables only |

No admin route lists `store_notifications` or the subscription table directly; the per-player entitlements view and the logs are
the evidence.

## What the backend does with them

| Value | Environment variable (planned) |
|---|---|
| iOS bundle id | `APPLE_BUNDLE_ID=com.airplane.games` |
| Key ID / Issuer ID | `APPLE_IAP_KEY_ID`, `APPLE_IAP_ISSUER_ID` |
| `.p8` path | `APPLE_IAP_KEY_FILE` |
| numeric Apple ID | `APPLE_APP_APPLE_ID` (required whenever Apple is set) |
| stores live in production | `STORE_ENABLED=apple,google` (production only) |
| Android package | `GOOGLE_PLAY_PACKAGE_NAME=com.airplane.games` |
| JSON key path | `GOOGLE_PLAY_SERVICE_ACCOUNT_FILE` |
| RTDN topic | recorded for P4; the backend does not read it |

Each key can also be given inline instead of as a file (`APPLE_IAP_KEY`, `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`) for a host that
only offers environment variables; set one form, not both. In `.env` use forward slashes in paths (`H:/secrets/...`). A mounted
key file must be readable by the container user `node` (mode 0400). Rotation: Apple: issue a new key, deploy it with its Key ID,
then revoke the old one; Google: add a second key, deploy, then delete the old one.

They go in the backend's local `.env` (never committed) or the host's secret store when the backend is hosted. With them set,
`STORE_VERIFIER=stores` turns the real checks on; until then purchases answer 503 `store_unavailable` and the app keeps them
pending, as today.
