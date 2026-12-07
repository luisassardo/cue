# Signing and notarizing the macOS app

Release builds (`.github/workflows/release.yml`) sign `CUE.app` with your
Developer ID and have Apple notarize the `.dmg` when six repository secrets
exist. Without them the app is ad-hoc signed and every Mac user has to allow
it once under System Settings ▸ Privacy & Security ▸ Open Anyway.

## One-time setup

1. **Certificate.** In Xcode ▸ Settings ▸ Accounts ▸ Manage Certificates (or
   developer.apple.com ▸ Certificates), create a **Developer ID Application**
   certificate. In Keychain Access, right-click it ▸ Export… as a `.p12` and
   choose a password.
2. **App-specific password.** At account.apple.com ▸ Sign-In and Security ▸
   App-Specific Passwords, create one named "CUE notarization".
3. **Secrets.** On GitHub: repository ▸ Settings ▸ Secrets and variables ▸
   Actions ▸ New repository secret. Add:

| Secret | Value |
| --- | --- |
| `MACOS_CERTIFICATE` | output of `base64 -i DeveloperID.p12 \| pbcopy` |
| `MACOS_CERTIFICATE_PASSWORD` | the `.p12` password |
| `MACOS_SIGN_IDENTITY` | `Developer ID Application: Your Name (TEAMID)` — see `security find-identity -v -p codesigning` |
| `APPLE_ID` | your Apple Developer account email |
| `APPLE_TEAM_ID` | the 10-character Team ID (developer.apple.com ▸ Membership) |
| `APPLE_APP_PASSWORD` | the app-specific password from step 2 |

## Releasing

```
git tag v3.4.1 && git push origin v3.4.1
```

The macOS job imports the certificate into a temporary keychain, signs the
bundled Node runtime (with `native/node.entitlements`, which V8 needs under
the hardened runtime) and the app, then signs, notarizes and staples the
`.dmg`. Notarization usually takes a few minutes.

To sign a local build instead, set `SIGN_IDENTITY` in `native/cue.conf` and
run `native/build.sh` (see the notarization notes at the end of that script).
