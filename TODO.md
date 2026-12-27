# TODO

## Gearing (owner-requested)
- [x] Popular Shimano gearing presets (105 2x11/2x12, Ultegra, GRX 1x/2x, Tiagra)
- [x] Popular SRAM gearing presets (Rival/Force/Red AXS 2x12, XPLR 1x, Apex)
- [ ] Custom chainrings/cassette editor + physical cog setting (presets shipped; 42x14 assumed)
- [x] Remap handlebar buttons per gearing layout and per controller (Ride / Click / Play)
- [x] Button remapping UI (user-assignable actions)

## Compatibility hardening
- [x] Neutral device selection: remove KICKR-name auto-connect bias (remembered device, then user pick)
- [ ] Per-device grade/resistance clamps from reported ranges; conservative defaults
- [ ] Heart-rate strap support (Bluetooth HRS 0x180D)
- [ ] Verify Zwift Click and Zwift Play controllers on hardware
- [ ] FE-C fallback for older Tacx trainers (only if beta demand shows it)
- [ ] Reconnect/dropout recovery mid-ride, per-brand control-point quirks, log export for bug reports
- [ ] Free-mode resistance calibration per trainer (power-feedback trim)

## Release
- [ ] Demo/mock mode polish (mock trainer exists)
- [ ] NSLocationWhenInUseUsageDescription or remove location need (MapLibre)
- [ ] In-app map attribution check (OSM/OpenFreeMap)
- [ ] Beta compatibility matrix: launch gate = at least 1 verified non-Wahoo trainer
