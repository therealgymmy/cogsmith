# Cogsmith

An iOS app that controls a Bluetooth smart trainer and gives you real
gears on it — virtual shifting, ERG workouts, and road climbs with
grade simulation. Handlebar controllers (Zwift Ride frame buttons)
shift gears, change difficulty, and drive the workout without touching
the phone.

Open source under Apache-2.0. Clone the repo and build it with your own Apple account.

## What it does

- **Free mode** — virtual gears mapped to trainer resistance.
  Presets: Shimano Claris/Tiagra/105/Ultegra/GRX and SRAM
  AXS/XPLR/Apex (2x and 1x). Top paddle = easier on both sides.
- **ERG / Builder mode** — target watts held by the trainer; gear
  buttons step the target.
- **Road mode** — baked real-world climbs (Alpe d'Huez, Haleakala,
  Bay Area hills) with grade simulation at adjustable difficulty
  (default 50%), tilted 3D-terrain chase view.
- **Controllers** — Zwift Ride frame handlebar buttons over Bluetooth,
  including the small levers. Buttons are remappable in Settings
  (per gearing: on 1x, left buttons shift the rear). Click/Play use
  the same protocol, not yet verified on hardware.
- **Controller firmware note** — Verified on Zwift Ride V2 firmware
  1.3.0: buttons kept working in Cogsmith many days after last using
  Zwift — unlocked once, working ever since, no daily unlock needed.
  Some riders elsewhere report buttons stopping on firmware 1.3+;
  that is not verified here. Cogsmith reads the controller firmware
  over Bluetooth when exposed and warns in-app only if buttons stop.
  The trainer itself is not locked. Cogsmith does not bypass any lock.
- **Trainers** — any FTMS (Bluetooth Fitness Machine Service) trainer.
  Feature and range negotiation is built in; see COMPATIBILITY.md for
  what is verified vs. expected to work.

## Setup

You need a Mac with Xcode, Node, and an Apple developer account (7-day signing for your own phone). Your agent can do
most of this: point it at AGENTS.md. Humans: see SETUP.md.

## Privacy

No accounts, no tracking. Telemetry is off by default and ships with
no endpoint; it only activates if a builder configures their own.

## License

Apache-2.0 (see LICENSE). The Cogsmith name and icon are trademarks
of the project owner and are not licensed with the code (TRADEMARK.md).
Route data is derived from OpenStreetMap (ODbL) — see
NOTICE.md.

Not affiliated with Zwift, Wahoo, Shimano, or SRAM. Those names are
used only to say what hardware Cogsmith works with.

## Telemetry plugin

This repo ships a telemetry **stub**, not an implementation: app code
calls `track(event, props)` (typed `TelemetryEventInput`, see
`src/telemetry.ts`), and by default it is a no-op — no endpoint, no
network code, no credentials in the tree.

To add your own telemetry, create `local/telemetryPlugin.ts`
(gitignored) exporting `telemetry` (a `TelemetryPlugin`), `track`, and
`initTelemetry`. `metro.config.js` resolves the app's plugin import to
your file when present, else to the stub. Your endpoint, token,
batching, and event format are yours; events are flat scalar props
(session/app/screen/ble/gear/ftms/workout/error/perf types), never
heart rate, location, or text.
