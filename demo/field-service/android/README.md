# Field Technician (Android)

A small native Android app for the field-service demo. A technician signs in, agrees to location sharing once, and turns tracking on and off. While tracking is on, the phone's GPS position goes to the deployment's Amazon Location Service tracker, where the demo's position mapping (`positionStep`, `../visit-location.ts`) reads it as the visit's travel, ETA, arrival and departure.

## What it does

- **Sign-in:** authorization code with PKCE in a Custom Tab, against any OIDC issuer. The app reads `authorization_endpoint` and `token_endpoint` from the issuer's discovery document. The redirect URI is `dev.agentechelon.fieldtech://oauth2/callback`. The ID token is refreshed with the refresh token when it nears expiry.
- **Credentials:** the app posts the ID token to `<personApiUrl>/exchange-credentials` (`Authorization: Bearer <id token>`, body `{"capabilities":["position"]}`), the same request the chat app makes. The answer's `userArn` names the person; the segment after `/user/` is the tracker's device id. The app exchanges again two minutes before the credentials expire.
- **Publishing:** fixes come from the framework `LocationManager` GPS provider (every 3 s or 15 m, no Play Services) in a foreground service. They wait in memory and go out as Amazon Location `BatchUpdateDevicePosition` calls of at most 10 updates, every 10 s or as soon as 10 are queued, signed with SigV4 (`SigV4Signer`, no AWS SDK). After a failed publish, fixes older than 5 minutes are dropped.
- **Refusal:** a 403 from the tracker (other than expired credentials) or a 4xx other than 401 from the exchange means the deployment does not accept positions from this person. Tracking stops and the screen says so. A 401, or an ID token that can no longer be refreshed, signs the app out.
- **Consent:** the first time after sign-in, the app asks for location sharing consent. Declining leaves tracking off. Location permission is requested at Start; without fine location there is no tracking.

## What stays on the phone

- No position is written to disk. Queued fixes live in memory until they are published, dropped, or tracking stops.
- The ID and refresh tokens, the in-flight PKCE verifier and the consent answer are kept in app-private `SharedPreferences` (`MODE_PRIVATE`), not `EncryptedSharedPreferences`. App backup is off, so they are never copied off the phone. Sign-out clears all of them.

## Configure

Copy `local.properties.example` to `local.properties` (gitignored) and fill in:

| Key | Value |
| --- | --- |
| `sdk.dir` | The Android SDK path on this machine |
| `fieldtech.discoveryUrl` | The issuer's `/.well-known/openid-configuration` URL |
| `fieldtech.clientId` | The issuer's public app client (no secret) with `dev.agentechelon.fieldtech://oauth2/callback` as a callback URL |
| `fieldtech.scopes` | Optional, default `openid email profile` |
| `fieldtech.personApiUrl` | The deployment's person API base URL |
| `fieldtech.region` | The tracker's AWS region |
| `fieldtech.trackerName` | The Amazon Location tracker's name |

The build reads these into `BuildConfig`. A build without them runs and shows "not configured".

## Build and test

Requires JDK 17 (Android Studio's bundled JBR works) and the Android SDK with platform 35.

```
./gradlew assembleDebug testDebugUnitTest
```

On Windows, set `JAVA_HOME` to the JBR first, for example `C:\Program Files\Android\Android Studio\jbr`.

The unit tests run on the JVM:

- `SigV4SignerTest`: AWS's published `get-vanilla` vector, the documented signing-key derivation, and this app's tracker request with a session token checked against the AWS SDK for JavaScript's signer.
- `CredentialExchangeTest`: the exchange answer, the person id from `userArn`, and re-exchange timing.
- `PositionBatchTest`: the request body, batching, the 5-minute drop and the memory bound.
- `OidcDiscoveryTest`: discovery parsing, PKCE (RFC 7636 appendix B) and the ID token's `exp`.

There is no signing configuration; release signing is left to whoever distributes the app.

## Layout

| Path | Contents |
| --- | --- |
| `auth/` | PKCE, discovery, the token store and the OIDC flow |
| `aws/` | The SigV4 signer and the credential exchange |
| `location/` | The batch body, the in-memory queue and the tracker publisher |
| `tracking/` | The foreground service and the state the screen reads |
| `ui/` | The one Compose screen |
