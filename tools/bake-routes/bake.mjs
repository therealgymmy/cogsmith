#!/usr/bin/env node
// Cogsmith Road Mode route-baking pipeline.
//
// For each curated climb: fetch road geometry from OSRM, resample the
// polyline to uniform 10 m spacing, sample elevation from OpenTopoData,
// smooth elevation (median despike + moving average, windows scaled by
// DEM resolution; see ELE_SMOOTHING),
// derive grade (~80 m baseline, median+average filtered over ~110 m,
// clamped to +/-20%), and write a baked JSON route file to
// src/routes/{id}.json plus src/routes/index.ts.
//
// Usage: node tools/bake-routes/bake.mjs [--only id,id,...]
// No dependencies; requires Node >= 18 (global fetch).
//
// Data sources (build-time only; the app itself makes no network calls):
//   - Geometry: OSRM demo server bike profile
//     https://router.project-osrm.org/route/v1/bike/...
//     NOTE: the demo server only hosts the car profile, so "bike" there
//     routes like a car. That is fine for most of these climbs (they are
//     paved through-roads), but it detours around Old La Honda Rd, which
//     the car graph heavily penalises. So every route is validated: the
//     share of step distance on the expected named road(s) must be >= 90%,
//     otherwise we retry against the FOSSGIS OSRM bike instance
//     (routing.openstreetmap.de/routed-bike) and keep whichever geometry
//     follows the named road better. The chosen source is logged.
//   - Elevation: OpenTopoData public API (100 pts/req, 1 req/s limit;
//     we wait >= 1.1 s between requests). ned10m for US routes,
//     srtm30m for Alpe d'Huez. If a dataset returns > 5% null elevations
//     we refetch the whole route from srtm30m.
//
// Waypoints below are [lat, lon] and were verified against OSM road
// geometry (2026-12-21): several initially-guessed endpoints landed on
// the wrong road entirely (e.g. Old La Honda's guessed endpoints sat on
// Skyline Blvd; Kings Mountain's start was ~4.5 km north of Woodside;
// the Mt. Tam start was inland of Stinson Beach; the Haleakala start was
// near Kahului, not Paia). Intermediate via points pin the route to the
// named road where the router would otherwise shortcut (Alpe d'Huez via
// the D211 switchbacks and classic Route d'Huez finish rather than the
// D211F bypass; Haleakala via HI-377 rather than the Kula Hwy /
// Pulehuiki Rd detour). See README.md in this directory for details.

import { mkdir, writeFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = join(APP_ROOT, 'src', 'routes');

const SPACING_M = 10; // uniform resample spacing
// Elevation smoothing windows (half-widths in 10 m points), scaled by
// DEM resolution. A plain ~100 m moving average is not enough: DEMs
// sample the hillside, not the road cut, on tight switchbacks, which
// produced grade spikes up to 39.7% on Alpe d'Huez (SRTM 30 m) and
// 17.3% on Old La Honda (NED 10 m) before clamping. These wider
// median-despike + moving-average windows keep km-average grades intact
// while bringing max grades in line with the real roads (Alpe ~13.6%,
// Old La Honda ~12%).
const ELE_SMOOTHING = {
  ned10m: { medianHalfWindow: 4, averageHalfWindow: 10 }, // ~90 m + ~210 m
  srtm30m: { medianHalfWindow: 10, averageHalfWindow: 25 }, // ~210 m + ~510 m
};
const GRADE_HALF_WINDOW = 4; // +/-4 pts = ~80 m grade baseline
const GRADE_FILTER_HALF_WINDOW = 5; // grade median+average over ~110 m so
// trainer resistance does not jerk on residual DEM noise
const GRADE_CLAMP_PERCENT = 20;
const MIN_NAMED_SHARE = 0.9; // validation threshold for named-road share
const ELE_BATCH = 100; // OpenTopoData max locations per request
const MIN_REQUEST_GAP_MS = 1100; // polite rate limit for both services

// List order = avg climbing grade ascending (gentle rollers first,
// the rider Dec 23 2026); selection persists by route id, not index.
const ROUTES = [
  {
    id: 'lucas-valley',
    name: 'Lucas Valley Rd',
    region: 'San Rafael, CA',
    dataset: 'ned10m',
    // US-101 San Rafael -> Nicasio Valley Rd junction, over the
    // Big Rock pass; long rolling valley road.
    waypoints: [
      [38.02104, -122.53875],
      [38.02554, -122.56411],
      [38.03953, -122.60418],
      [38.04368, -122.63991],
      [38.05047, -122.67323],
      [38.05472, -122.69337],
    ],
    expectedNames: ['Lucas Valley Road'],
    expectedRefs: [],
  },
  // Gentle rolling climbs (the rider, Dec 23 2026): undulating terrain
  // with flats/dips mixed in, net climbing, avg (gain/distance)
  // roughly 2-4.5%. Waypoints verified against OSM way geometry
  // (Overpass chain endpoints/samples, 2026-12-23). Calaveras Rd
  // (26.3 km Milpitas->Sunol) was too long and Paradise Dr nets ~0,
  // so Grizzly Peak + Lucas Valley came from the alternate pool.
  {
    id: 'pinehurst-road',
    name: 'Pinehurst Rd',
    region: 'Oakland Hills, CA',
    dataset: 'ned10m',
    // Redwood Rd junction -> Skyline Blvd via Canyon village:
    // redwood-canyon rollers, steadier climb near the top.
    // (Cañada Rd was baked first and dropped: 9.8 km but only
    // 72 m gain, net downhill — too flat to "indeed climb".)
    waypoints: [
      [37.79833, -122.14081],
      [37.79813, -122.13443],
      [37.81257, -122.14335],
      [37.82444, -122.15834],
      [37.83663, -122.17474],
    ],
    expectedNames: ['Pinehurst Road'],
    expectedRefs: [],
  },
  {
    id: 'redwood-road',
    name: 'Redwood Rd',
    region: 'Oakland Hills, CA',
    dataset: 'ned10m',
    // Castro Valley (south end of Redwood Rd) -> Pinehurst Rd
    // junction, rolling through Anthony Chabot / Redwood parks.
    // Full road to Skyline Blvd is 21.4 km; segment keeps it ~15 km.
    waypoints: [
      [37.70547, -122.07404],
      [37.71513, -122.07381],
      [37.73962, -122.08489],
      [37.7662, -122.10969],
      [37.78883, -122.13011],
      [37.79833, -122.14081],
    ],
    expectedNames: ['Redwood Road'],
    expectedRefs: [],
  },
  {
    id: 'grizzly-peak',
    name: 'Grizzly Peak Blvd',
    region: 'Berkeley Hills, CA',
    dataset: 'ned10m',
    // Wildcat Canyon Rd (Tilden) -> Skyline Blvd junction, Oakland:
    // ridge road, constant rollers with bay views.
    waypoints: [
      [37.90673, -122.2698],
      [37.89308, -122.25772],
      [37.883, -122.24583],
      [37.88146, -122.2323],
      [37.87228, -122.22018],
      [37.86351, -122.21946],
      [37.8476, -122.20064],
    ],
    expectedNames: ['Grizzly Peak Boulevard'],
    expectedRefs: [],
  },
  {
    id: 'page-mill',
    name: 'Page Mill Rd',
    region: 'Palo Alto, CA',
    dataset: 'ned10m',
    // Foothill Expy area -> Skyline Blvd / Alpine Rd junction (Page Mill
    // Rd ends at Skyline; Alpine Rd is the continuation west of it).
    waypoints: [
      [37.3915, -122.1629],
      [37.31498, -122.18727],
    ],
    expectedNames: ['Page Mill Road'],
    expectedRefs: [],
  },
  {
    id: 'haleakala',
    name: 'Haleakalā',
    region: 'Maui, HI',
    dataset: 'ned10m',
    // Paia -> Haleakala summit, via Baldwin Ave / Makawao Ave and
    // HI-377 Haleakala Hwy (via points stop the router detouring via
    // Kula Hwy + Pulehuiki Rd), then HI-378 Crater Rd to the summit.
    waypoints: [
      [20.90926, -156.37013],
      [20.84144, -156.32258],
      [20.81453, -156.30646],
      [20.78636, -156.30666],
      [20.71007, -156.25296],
    ],
    expectedNames: ['Baldwin Avenue', 'Makawao Avenue', 'Haleakala Highway', 'Crater Road'],
    expectedRefs: [],
  },
  {
    id: 'mt-tam-panoramic',
    name: 'Mt. Tam Panoramic Hwy',
    region: 'Marin County, CA',
    dataset: 'ned10m',
    // Panoramic Hwy at CA-1 in Stinson Beach -> East Peak parking area,
    // via Pantoll Rd and East Ridgecrest Blvd.
    waypoints: [
      [37.89626, -122.63671],
      [37.92735, -122.58084],
    ],
    expectedNames: ['Panoramic Highway', 'Pantoll Road', 'East Ridgecrest Boulevard'],
    expectedRefs: [],
  },
  {
    id: 'kings-mountain',
    name: 'Kings Mountain Rd',
    region: 'Woodside, CA',
    dataset: 'ned10m',
    // Woodside Rd junction in Woodside -> Skyline Blvd junction.
    waypoints: [
      [37.42606, -122.26615],
      [37.42495, -122.3139],
    ],
    expectedNames: ['Kings Mountain Road'],
    expectedRefs: [],
  },
  {
    id: 'old-la-honda',
    name: 'Old La Honda Rd',
    region: 'Portola Valley, CA',
    dataset: 'ned10m',
    // Portola Rd junction -> Skyline Blvd junction, via a mid-road point
    // (without it the car-profile demo server detours via La Honda Rd).
    waypoints: [
      [37.39565, -122.24769],
      [37.3838, -122.25015],
      [37.37188, -122.25255],
    ],
    expectedNames: ['Old La Honda Road'],
    expectedRefs: [],
  },
  {
    id: 'alpe-dhuez',
    name: "Alpe d'Huez",
    region: 'Isère, France',
    dataset: 'srtm30m',
    // D211 turnoff at the east edge of Bourg d'Oisans -> Route du Signal
    // in the resort, pinned to the D211 switchbacks (La Garde, Huez
    // village) and the classic Route d'Huez upper section instead of the
    // D211F bypass the router prefers.
    waypoints: [
      [45.0575, 6.0365],
      [45.06965, 6.04571],
      [45.0804, 6.05569],
      [45.08967, 6.05954],
      [45.09121, 6.0613],
      [45.09341, 6.06762],
    ],
    expectedNames: [],
    expectedRefs: ['D 211'],
  },

];

// ---------------------------------------------------------------- utils

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (value, dp) => {
  const factor = 10 ** dp;
  return Math.round(value * factor) / factor;
};

let lastRequestAt = 0;
async function politeFetch(url) {
  const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Cogsmith route bake (personal app, build-time)' },
      });
      if (res.status === 429 || res.status >= 500) {
        throw new Error(`HTTP ${res.status}`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.json();
    } catch (err) {
      lastError = err;
      if (attempt < 3) {
        await sleep(2000 * attempt);
        lastRequestAt = Date.now();
      }
    }
  }
  throw lastError;
}

function haversineM(a, b) {
  // a, b: [lon, lat]
  const R = 6371000;
  const dLat = ((b[1] - a[1]) * Math.PI) / 180;
  const dLon = ((b[0] - a[0]) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a[1] * Math.PI) / 180) * Math.cos((b[1] * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// ------------------------------------------------------------- geometry

async function fetchOsrmRoute(baseUrl, waypoints) {
  const coords = waypoints.map(([lat, lon]) => `${lon},${lat}`).join(';');
  const url = `${baseUrl}/${coords}?overview=full&geometries=geojson&steps=true`;
  const json = await politeFetch(url);
  if (json.code !== 'Ok' || !json.routes?.length) {
    throw new Error(`OSRM ${baseUrl} returned ${json.code ?? 'no routes'}`);
  }
  return json.routes[0];
}

function namedRoadShare(route, config) {
  let named = 0;
  let total = 0;
  const breakdown = new Map();
  for (const leg of route.legs ?? []) {
    for (const step of leg.steps ?? []) {
      total += step.distance;
      const label = `${step.ref ? `${step.ref} ` : ''}${step.name || '(unnamed)'}`;
      breakdown.set(label, (breakdown.get(label) ?? 0) + step.distance);
      if (
        config.expectedNames.includes(step.name) ||
        (step.ref && config.expectedRefs.includes(step.ref))
      ) {
        named += step.distance;
      }
    }
  }
  return { share: total > 0 ? named / total : 0, breakdown };
}

async function fetchGeometry(config) {
  const primary = await fetchOsrmRoute(
    'https://router.project-osrm.org/route/v1/bike',
    config.waypoints,
  );
  const primaryCheck = namedRoadShare(primary, config);
  if (primaryCheck.share >= MIN_NAMED_SHARE) {
    return { route: primary, source: 'osrm-demo-bike', ...primaryCheck };
  }
  // Demo server "bike" is really the car profile; retry on a true bike
  // profile and keep whichever follows the named road better. Try the
  // bike profile both with the via points and with plain endpoints: via
  // points that pin the car profile to a road can force small detours on
  // the bike profile, which needs no pinning (Old La Honda).
  const candidates = [{ route: primary, source: 'osrm-demo-bike', ...primaryCheck }];
  const waypointSets = [
    config.waypoints,
    [config.waypoints[0], config.waypoints[config.waypoints.length - 1]],
  ];
  for (const waypoints of waypointSets) {
    const route = await fetchOsrmRoute(
      'https://routing.openstreetmap.de/routed-bike/route/v1/driving',
      waypoints,
    );
    candidates.push({ route, source: 'fossgis-bike', ...namedRoadShare(route, config) });
  }
  console.log(
    '  named-road share: ' +
      candidates.map((c) => `${c.source} ${(c.share * 100).toFixed(1)}%`).join(' vs '),
  );
  candidates.sort((a, b) => b.share - a.share || a.route.distance - b.route.distance);
  return candidates[0];
}

function resamplePolyline(coordinates, spacingM) {
  // coordinates: [[lon, lat], ...] -> { points: [[lon, lat], ...], distancesM }
  const cumulative = [0];
  for (let i = 1; i < coordinates.length; i++) {
    cumulative.push(cumulative[i - 1] + haversineM(coordinates[i - 1], coordinates[i]));
  }
  const totalM = cumulative[cumulative.length - 1];
  const points = [];
  const distancesM = [];
  let segment = 1;
  for (let d = 0; d <= totalM; d += spacingM) {
    while (segment < cumulative.length - 1 && cumulative[segment] < d) segment++;
    const segStart = cumulative[segment - 1];
    const segLength = cumulative[segment] - segStart;
    const t = segLength > 0 ? (d - segStart) / segLength : 0;
    const [lon1, lat1] = coordinates[segment - 1];
    const [lon2, lat2] = coordinates[segment];
    points.push([lon1 + (lon2 - lon1) * t, lat1 + (lat2 - lat1) * t]);
    distancesM.push(d);
  }
  // Always end exactly at the route's final coordinate.
  const lastPoint = coordinates[coordinates.length - 1];
  if (totalM - distancesM[distancesM.length - 1] > 1) {
    points.push(lastPoint);
    distancesM.push(totalM);
  } else {
    points[points.length - 1] = lastPoint;
    distancesM[distancesM.length - 1] = totalM;
  }
  return { points, distancesM, totalM };
}

// ------------------------------------------------------------ elevation

async function fetchElevations(dataset, points) {
  const elevations = new Array(points.length).fill(null);
  for (let start = 0; start < points.length; start += ELE_BATCH) {
    const batch = points.slice(start, start + ELE_BATCH);
    const locations = batch
      .map(([lon, lat]) => `${lat.toFixed(6)},${lon.toFixed(6)}`)
      .join('|');
    const json = await politeFetch(
      `https://api.opentopodata.org/v1/${dataset}?locations=${locations}`,
    );
    if (json.status !== 'OK' || !Array.isArray(json.results)) {
      throw new Error(`OpenTopoData ${dataset} returned ${json.status ?? 'no results'}`);
    }
    json.results.forEach((result, i) => {
      elevations[start + i] =
        typeof result.elevation === 'number' && Number.isFinite(result.elevation)
          ? result.elevation
          : null;
    });
    process.stdout.write(
      `\r  elevation ${dataset}: ${Math.min(start + ELE_BATCH, points.length)}/${points.length} pts`,
    );
  }
  process.stdout.write('\n');
  return elevations;
}

function fillNullElevations(elevations) {
  // Linear interpolation between nearest known neighbours; ends take the
  // nearest known value. Returns the number of nulls filled.
  const known = elevations
    .map((ele, i) => (ele === null ? null : i))
    .filter((i) => i !== null);
  if (known.length === 0) throw new Error('all elevations are null');
  let filled = 0;
  for (let i = 0; i < elevations.length; i++) {
    if (elevations[i] !== null) continue;
    filled++;
    const prev = [...known].reverse().find((k) => k < i);
    const next = known.find((k) => k > i);
    if (prev === undefined) elevations[i] = elevations[next];
    else if (next === undefined) elevations[i] = elevations[prev];
    else {
      const t = (i - prev) / (next - prev);
      elevations[i] = elevations[prev] + (elevations[next] - elevations[prev]) * t;
    }
  }
  return filled;
}

function medianFilter(values, halfWindow) {
  return values.map((_, i) => {
    const window = values
      .slice(Math.max(0, i - halfWindow), Math.min(values.length, i + halfWindow + 1))
      .sort((a, b) => a - b);
    return window[Math.floor(window.length / 2)];
  });
}

function movingAverage(values, halfWindow) {
  return values.map((_, i) => {
    const from = Math.max(0, i - halfWindow);
    const to = Math.min(values.length - 1, i + halfWindow);
    let sum = 0;
    for (let j = from; j <= to; j++) sum += values[j];
    return sum / (to - from + 1);
  });
}

// ----------------------------------------------------------------- bake

async function bakeRoute(config) {
  console.log(`\n${config.id} (${config.name})`);
  const { route, source, share, breakdown } = await fetchGeometry(config);
  const topRoads = [...breakdown.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, d]) => `${name} ${(d / 1000).toFixed(2)}km`)
    .join(' | ');
  console.log(
    `  geometry: ${source}, OSRM distance ${(route.distance / 1000).toFixed(2)}km, ` +
      `named-road share ${(share * 100).toFixed(1)}%`,
  );
  console.log(`  roads: ${topRoads}`);
  if (share < MIN_NAMED_SHARE) {
    console.warn(`  WARNING: named-road share below ${(MIN_NAMED_SHARE * 100).toFixed(0)}%`);
  }

  const { points, distancesM, totalM } = resamplePolyline(
    route.geometry.coordinates,
    SPACING_M,
  );

  let dataset = config.dataset;
  let elevations = await fetchElevations(dataset, points);
  let nullCount = elevations.filter((ele) => ele === null).length;
  if (nullCount / points.length > 0.05 && dataset !== 'srtm30m') {
    console.log(
      `  ${nullCount}/${points.length} null elevations from ${dataset}; refetching srtm30m`,
    );
    dataset = 'srtm30m';
    elevations = await fetchElevations(dataset, points);
    nullCount = elevations.filter((ele) => ele === null).length;
  }
  const filled = fillNullElevations(elevations);
  if (filled > 0) console.log(`  filled ${filled} null elevations by interpolation`);

  const smoothing = ELE_SMOOTHING[dataset] ?? ELE_SMOOTHING.srtm30m;
  const smoothed = movingAverage(
    medianFilter(elevations, smoothing.medianHalfWindow),
    smoothing.averageHalfWindow,
  );

  let gainM = 0;
  for (let i = 1; i < smoothed.length; i++) {
    gainM += Math.max(0, smoothed[i] - smoothed[i - 1]);
  }

  const rawGrades = smoothed.map((_, i) => {
    const from = Math.max(0, i - GRADE_HALF_WINDOW);
    const to = Math.min(smoothed.length - 1, i + GRADE_HALF_WINDOW);
    const runM = distancesM[to] - distancesM[from];
    return runM > 0 ? ((smoothed[to] - smoothed[from]) / runM) * 100 : 0;
  });
  const grades = movingAverage(
    medianFilter(rawGrades, GRADE_FILTER_HALF_WINDOW),
    GRADE_FILTER_HALF_WINDOW,
  ).map((grade) =>
    Math.max(-GRADE_CLAMP_PERCENT, Math.min(GRADE_CLAMP_PERCENT, grade)),
  );

  const baked = {
    id: config.id,
    name: config.name,
    region: config.region,
    distanceM: Math.round(totalM),
    gainM: Math.round(gainM),
    // Avg climbing grade: total gain / distance. (Was net grade
    // until Dec 23 2026; net reads ~0% on rolling routes like
    // Cañada Rd despite real climbing, which broke list compare.)
    avgGradePercent: round((gainM / totalM) * 100, 2),
    maxGradePercent: round(Math.max(...grades), 2),
    // [lon, lat, eleM, gradePercent] at uniform 10 m spacing
    // (final point is the exact route end).
    points: points.map(([lon, lat], i) => [
      round(lon, 6),
      round(lat, 6),
      round(smoothed[i], 1),
      round(grades[i], 2),
    ]),
  };

  const header = { ...baked, points: undefined };
  const json =
    `${JSON.stringify(header, null, 2).slice(0, -2)},\n  "points": [\n` +
    baked.points.map((p) => `    [${p.join(', ')}]`).join(',\n') +
    '\n  ]\n}\n';
  const outPath = join(OUT_DIR, `${config.id}.json`);
  await writeFile(outPath, json);
  const { size } = await stat(outPath);

  console.log(
    `  baked: ${(baked.distanceM / 1000).toFixed(2)}km, gain ${baked.gainM}m, ` +
      `avg ${baked.avgGradePercent}%, max grade ${baked.maxGradePercent}%, ` +
      `${baked.points.length} pts, ele ${baked.points[0][2]}m -> ` +
      `${baked.points[baked.points.length - 1][2]}m, dataset ${dataset}, ` +
      `${(size / 1024).toFixed(0)}KB -> src/routes/${config.id}.json`,
  );
  return baked;
}

function indexTsSource() {
  const imports = ROUTES.map(
    (r) => `import ${camel(r.id)} from './${r.id}.json';`,
  ).join('\n');
  const entries = ROUTES.map((r) => `  ${camel(r.id)} as unknown as BakedRoute,`).join('\n');
  return `// Baked Road Mode routes, generated by tools/bake-routes/bake.mjs.
// Do not edit by hand; re-run the bake script instead.
// Points are [lon, lat, eleM, gradePercent] at uniform 10 m spacing
// (final point is the exact route end). avgGradePercent is avg
// climbing grade: total gain / distance (net grade reads ~0% on
// rolling routes). List order is avg grade ascending (gentle first).

${imports}

export interface BakedRoute {
  id: string;
  name: string;
  region: string;
  distanceM: number;
  gainM: number;
  avgGradePercent: number;
  maxGradePercent: number;
  points: [number, number, number, number][];
}

export const ROUTES: BakedRoute[] = [
${entries}
];
`;
}

function camel(id) {
  return id.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
}

async function main() {
  const onlyArg = process.argv.find((arg) => arg.startsWith('--only'));
  const only = onlyArg
    ? new Set(
        (onlyArg.includes('=') ? onlyArg.split('=')[1] : process.argv[process.argv.indexOf(onlyArg) + 1])
          .split(',')
          .map((s) => s.trim()),
      )
    : null;
  const selected = ROUTES.filter((r) => !only || only.has(r.id));
  if (selected.length === 0) {
    console.error(`No routes matched --only. Known ids: ${ROUTES.map((r) => r.id).join(', ')}`);
    process.exit(1);
  }
  await mkdir(OUT_DIR, { recursive: true });
  for (const config of selected) {
    await bakeRoute(config);
  }
  await writeFile(join(OUT_DIR, 'index.ts'), indexTsSource());
  console.log('\nwrote src/routes/index.ts');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
