# AGENTS.md — set up Cogsmith for your human

You are an agent setting up Cogsmith for the person you serve.
Goal: app running on their iPhone, paired to their trainer.

1. Prerequisites: Mac, Xcode, Node 20+, their Apple ID (signing
   = 7-day expiry; Apple Developer Program account for longer-lived signing).
2. `npm install && npm run typecheck && npm test` — must pass.
3. Identity: copy `local.config.example.json` to `local.config.json`
   (gitignored), set their bundle ID (e.g. com.<them>.cogsmith).
   Apply it to app.json ios.bundleIdentifier/android.package locally;
   never commit real identifiers.
4. Simulator demo first: `EXPO_PUBLIC_MOCK_TRAINER=1 npx expo run:ios`
   — mock trainer, no hardware needed. Screenshot Free/ERG/Road.
5. Device build: `npx expo run:ios --device` (their phone, USB or
   Wi-Fi). Bluetooth permission prompt is expected.
6. Pairing: one controlling app at a time — quit Zwift/Wahoo apps.
   Verified Ride V2 firmware 1.3.0 buttons kept working many days
   after last using Zwift, with no daily unlock. Only if buttons
   stop (reported elsewhere on 1.3+): pair in Zwift, then quit
   Zwift everywhere and reconnect here.
7. Verify: scan finds trainer + controller, ERG holds target watts,
   gear buttons shift in Free mode, Road grade changes resistance.
8. Telemetry: stub only by default (no-op). Only if your human asks,
   implement local/telemetryPlugin.ts (gitignored) per README
   "Telemetry plugin" with their own endpoint/token.
9. Report back with screenshots and what you verified on hardware
   vs. simulator. File compatibility results as a GitHub issue.
