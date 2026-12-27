# Route baking (Cogsmith Road Mode)

`bake.mjs` precomputes the curated climbs shipped in `src/routes/` so the
app needs no runtime routing/elevation calls.

```sh
node tools/bake-routes/bake.mjs              # bake all routes
node tools/bake-routes/bake.mjs --only alpe-dhuez,haleakala
```

No dependencies (Node >= 18). A full bake takes ~2.5 minutes, mostly
OpenTopoData's 1 req/s limit (Haleakalā alone is 58 requests).

## Pipeline

1. **Geometry** — OSRM bike profile on the demo server
   (`router.project-osrm.org/route/v1/bike/...`, GeoJSON, full overview).
   The demo server only hosts the car profile, so "bike" routes like a
   car. Every route is therefore validated: at least 90% of step distance
   must be on the expected named road(s)/ref. If not, the route is
   retried on the FOSSGIS OSRM bike instance
   (`routing.openstreetmap.de/routed-bike`, true bike profile) with and
   without via points, and the geometry that follows the named road best
   wins. Only Old La Honda needed the fallback (demo: 87.1% named with a
   via point, plain detour via La Honda Rd/Skyline; FOSSGIS bike: 100%).
2. **Resample** — polyline resampled to uniform 10 m spacing (haversine,
   linear interpolation; final point is the exact route end).
3. **Elevation** — OpenTopoData, 100 points/request, >= 1.1 s between
   requests: `ned10m` for US routes (including Haleakalā — NED covers
   Hawaii), `srtm30m` for Alpe d'Huez. If a dataset returns > 5% null
   elevations the route is refetched from `srtm30m`; remaining nulls are
   linearly interpolated (none occurred in the 2026-12-21 bake).
4. **Smoothing** — median despike + moving average, windows scaled by DEM
   resolution (NED: ~90 m + ~210 m; SRTM: ~210 m + ~510 m). A plain
   ~100 m average left grade spikes up to 39.7% on Alpe d'Huez and 17.3%
   on Old La Honda before clamping, because DEMs sample the hillside
   rather than the road cut on tight switchbacks. The wider windows keep
   km-average grades intact and bring max grades in line with the real
   roads. SRTM alternatives (EU-DEM 25 m, ASTER 30 m, Mapzen) were tested
   for Alpe d'Huez and were no better.
5. **Grade** — elevation difference over an ~80 m baseline, then
   median + moving-average filtered over ~110 m, clamped to +/-20%.
6. **Output** — `src/routes/{id}.json`:
   `{id, name, region, distanceM, gainM, avgGradePercent,
   maxGradePercent, points: [[lon, lat, eleM, gradePercent], ...]}`
   (lon/lat 6 dp, ele 1 dp, grade 2 dp; `avgGradePercent` is avg
   climbing grade, `gainM` / distance — changed from net grade
   Dec 23 2026 because net reads ~0% on rolling routes; `gainM` is
   total ascent of the smoothed profile). List order in
   `index.ts` is avg grade ascending (gentle rollers first). `src/routes/index.ts` exports `ROUTES: BakedRoute[]`
   (`resolveJsonModule` is on via `expo/tsconfig.base`).

## Endpoint / waypoint corrections (verified against OSM, 2026-12-21)

The initially guessed coordinates were approximate; several landed on the
wrong road. Baked endpoints are the actual junctions of the named climbs:

- **Old La Honda Rd** — guessed endpoints sat on Skyline Blvd. Actual:
  Portola Rd junction (37.39565, -122.24769) → Skyline Blvd junction
  (37.37188, -122.25255), 5.23 km / 388 m. (The road is ~3.2 mi, not
  3.4 km.)
- **Page Mill Rd** — start corrected to the Foothill Expy area on Page
  Mill itself (37.3915, -122.1629); end is the Skyline Blvd / Alpine Rd
  junction (37.31498, -122.18727), where Page Mill Rd ends. The guessed
  end was ~3 km down Alpine Rd west of Skyline. 14.76 km / 668 m.
- **Kings Mountain Rd** — guessed start was ~4.5 km north of Woodside.
  Actual: Woodside Rd junction (37.42606, -122.26615) → Skyline Blvd
  (37.42495, -122.31390), 8.14 km / 511 m.
- **Mt. Tam Panoramic Hwy** — guessed start was inland of Stinson Beach
  and the end mid-Ridgecrest. Actual: Panoramic Hwy at CA-1 in Stinson
  Beach (37.89626, -122.63671) → East Peak parking (37.92735,
  -122.58084) via Pantoll Rd + East Ridgecrest Blvd, 12.82 km / 761 m.
- **Alpe d'Huez** — via points pin the route to the D211 switchbacks
  through La Garde and Huez village and the classic Route d'Huez upper
  section; unpinned, the router takes the D211F bypass (and from Bourg
  centre, a longer approach). Start is the D211 turnoff at the east edge
  of Bourg d'Oisans, end Route du Signal in the resort: 14.02 km /
  ~1110 m net.
- **Haleakalā** — guessed start was near Kahului, not Paia. Actual Paia
  start (20.90926, -156.37013) → summit (20.71007, -156.25296), with via
  points on Makawao Ave and HI-377 Haleakala Hwy; unpinned, the router
  detours via Kula Hwy + Pulehuiki Rd. 57.64 km / ~3050 m.

- **Gentle rolling routes (Dec 23 2026)** — the rider asked for rolling
  terrain that still climbs. Added Lucas Valley Rd (16.5 km / 199 m /
  1.2% avg / 9.5% max), Pinehurst Rd (7.7 / 155 / 2.0 / 6.7),
  Redwood Rd Castro Valley -> Pinehurst junction (14.6 / 296 / 2.0 /
  9.2; full road to Skyline is 21.4 km), Grizzly Peak Blvd
  Wildcat Canyon -> Skyline (12.8 / 334 / 2.6 / 7.3). Waypoints from
  OSM way geometry (Overpass chains); all 100% named-road share.
  Descending share 27-33% of profile vs 0-11% for the steep climbs.
  Candidates dropped: Calaveras Rd (26.3 km Milpitas->Sunol, too
  long), Paradise Dr (nets ~0), Cañada Rd (baked then dropped:
  9.8 km but only 72 m gain, net downhill — too flat).
