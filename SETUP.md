# Setup

Humans: your agent can do this from AGENTS.md. Manual path:

1. Mac + Xcode + Node 20+. `npm install`
2. Copy `local.config.example.json` to `local.config.json`, set your
   bundle ID, apply it in app.json.
3. Simulator demo: `EXPO_PUBLIC_MOCK_TRAINER=1 npx expo run:ios`
4. Your phone: `npx expo run:ios --device`
5. Quit other trainer apps before pairing (one controller at a time).
   Verified Ride V2 firmware 1.3.0 buttons kept working many days
   after last using Zwift, with no daily unlock. If buttons stop
   (reported elsewhere on 1.3+), pair once in Zwift, quit Zwift
   everywhere, then reconnect here.
