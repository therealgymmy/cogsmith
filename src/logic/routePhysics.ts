/**
 * Route physics engine for Road Mode (A4): pure TypeScript, no imports,
 * no I/O. A baked route is a polyline resampled at uniform
 * {@link POINT_SPACING_M} spacing; virtual speed comes from rider power
 * via the standard cycling model (gravity + rolling + aero), the same
 * model Zwift/Rouvy use. Trainer resistance is fed separately through
 * {@link trainerGradeForRoute} (difficulty-scaled grade for FTMS
 * simulation mode); virtual speed always uses the true route grade.
 *
 * Design: road-mode/exploration.md ("Physics model", "Route file
 * format"). Speed is modeled, not measured — trainer-reported speed is
 * meaningless in simulation mode.
 */

/** Uniform spacing between baked route points, metres. */
export const POINT_SPACING_M = 10;
/** Downhill speed cap, km/h. */
export const MAX_SPEED_KMH = 70;
/** Downhill speed cap, m/s (70 km/h ≈ 19.44 m/s). */
export const MAX_SPEED_MPS = MAX_SPEED_KMH / 3.6;
/** Default trainer difficulty (the rider, Dec 23, 2026: back to 50%). */
export const DEFAULT_DIFFICULTY_PERCENT = 50;
/**
 * Trainer grade floor, percent. The KICKR cannot motor-drive, so
 * descents steeper than this feel no slacker; flooring keeps the
 * commanded grade in the range the trainer can actually render.
 */
export const TRAINER_GRADE_FLOOR_PERCENT = -5;
/** KICKR CORE 2 simulated grade range, percent. */
export const TRAINER_GRADE_MIN_PERCENT = -10;
export const TRAINER_GRADE_MAX_PERCENT = 16;

const G = 9.81;
/** Longest single integration sub-step, seconds. */
const MAX_SUBSTEP_SEC = 0.5;
/** Longest single integration sub-step, metres (half the point spacing). */
const MAX_SUBSTEP_M = POINT_SPACING_M / 2;

/**
 * One baked route point: [lon, lat, eleM, gradePercent]. Points are
 * resampled at uniform {@link POINT_SPACING_M} spacing, so point `i`
 * sits at distance `i * POINT_SPACING_M` along the route; elevation is
 * smoothed and grade is the smoothed local gradient in percent.
 */
export type RoutePoint = readonly [
  lon: number,
  lat: number,
  eleM: number,
  gradePercent: number,
];

/** A curated route baked into the app / OTA JSON at build time. */
export interface BakedRoute {
  id: string;
  name: string;
  region: string;
  distanceM: number;
  gainM: number;
  avgGradePercent: number;
  maxGradePercent: number;
  points: readonly RoutePoint[];
}

/** Rider + bike parameters for the virtual-speed model. */
export interface RiderParams {
  /** Rider + bike mass, kg. */
  massKg: number;
  /** Drag area CdA, m². */
  cda: number;
  /** Rolling-resistance coefficient Crr. */
  crr: number;
  /** Drivetrain efficiency, 0..1. */
  eta: number;
  /** Air density, kg/m³. */
  airDensity: number;
}

export const DEFAULT_RIDER: Readonly<RiderParams> = {
  massKg: 80,
  cda: 0.32,
  crr: 0.004,
  eta: 0.97,
  airDensity: 1.225,
};

function finiteOr(value: number | undefined, fallback: number): number {
  return value != null && Number.isFinite(value) ? value : fallback;
}

/** Merge a partial rider over the defaults, dropping nonsense values. */
function resolveRider(rider?: Partial<RiderParams>): RiderParams {
  const massKg = finiteOr(rider?.massKg, DEFAULT_RIDER.massKg);
  const eta = finiteOr(rider?.eta, DEFAULT_RIDER.eta);
  return {
    massKg: massKg > 0 ? massKg : DEFAULT_RIDER.massKg,
    cda: Math.max(0, finiteOr(rider?.cda, DEFAULT_RIDER.cda)),
    crr: Math.max(0, finiteOr(rider?.crr, DEFAULT_RIDER.crr)),
    eta: Math.min(1, Math.max(0, eta)),
    airDensity: Math.max(
      0,
      finiteOr(rider?.airDensity, DEFAULT_RIDER.airDensity),
    ),
  };
}

/**
 * Virtual speed (m/s) for a rider power on a gradient, solving
 *   P·eta = (m·g·(gradeFrac + crr) + ½·rho·cda·v²) · v
 * for v ≥ 0. Solved by bisection: the required-power curve dips below
 * zero on descents (gravity drives the bike at 0 W) but crosses any
 * P ≥ 0 exactly once, so bisection on [0, cap] is robust everywhere —
 * flat 0 W returns 0, steep descents return the 70 km/h cap.
 */
export function speedForPower(
  powerW: number,
  gradePercent: number,
  rider: Partial<RiderParams> = DEFAULT_RIDER,
): number {
  const r = resolveRider(rider);
  const power = Math.max(0, finiteOr(powerW, 0)) * r.eta;
  const gradeFrac = finiteOr(gradePercent, 0) / 100;
  // Required power at speed v: a·v³ + b·v.
  const a = 0.5 * r.airDensity * r.cda;
  const b = r.massKg * G * (gradeFrac + r.crr);

  // No power and gravity can't overcome rolling resistance: stopped.
  if (power <= 0 && b >= 0) return 0;
  const required = (v: number) => a * v * v * v + b * v;
  // Even the cap needs less power than supplied (or gravity alone
  // exceeds it): the root is past the cap.
  if (required(MAX_SPEED_MPS) <= power) return MAX_SPEED_MPS;

  let lo = 0;
  let hi = MAX_SPEED_MPS;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (required(mid) < power) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Grade (%) to command on the trainer for a route grade at a trainer
 * difficulty (0..100, default {@link DEFAULT_DIFFICULTY_PERCENT}):
 * scaled by difficulty, floored at {@link TRAINER_GRADE_FLOOR_PERCENT}
 * (descents can't be motor-driven), clamped to the KICKR range.
 * Virtual speed is unaffected — it always uses the true grade.
 */
export function trainerGradeForRoute(
  gradePercent: number,
  difficultyPercent: number = DEFAULT_DIFFICULTY_PERCENT,
): number {
  const difficulty =
    Math.min(
      100,
      Math.max(0, finiteOr(difficultyPercent, DEFAULT_DIFFICULTY_PERCENT)),
    ) / 100;
  const scaled = finiteOr(gradePercent, 0) * difficulty;
  // The -5 floor sits above the KICKR's -10 minimum, so it is the
  // binding lower bound.
  return Math.min(
    TRAINER_GRADE_MAX_PERCENT,
    Math.max(TRAINER_GRADE_FLOOR_PERCENT, scaled),
  );
}

/**
 * Grade color language shared by the route line, profile ribbon, and
 * HUD grade chip: blue descent, green flat/rolling, yellow climb,
 * orange steep, red wall. Upper bounds are inclusive (3% is green,
 * 9% is orange, only >9% is red).
 */
export function gradeColor(gradePercent: number): string {
  const grade = finiteOr(gradePercent, 0);
  if (grade < -1) return '#3e9be9';
  if (grade <= 3) return '#7bc47f';
  if (grade <= 6) return '#f5c542';
  if (grade <= 9) return '#ff8a5c';
  return '#e5484d';
}

/** Snapshot of a {@link RouteRide}'s state. */
export interface RouteRideState {
  distanceM: number;
  speedMps: number;
  gradePercent: number;
  eleM: number;
  lon: number;
  lat: number;
  /** Heading of travel, degrees clockwise from north, 0..360. */
  bearingDeg: number;
  finished: boolean;
  /** Travel direction along route: 1 outbound, -1 return. */
  direction: 1 | -1;
  /** Leg number: 1 outbound, 2 return, 3 outbound again, ... */
  leg: number;
  /** Cumulative metres ridden across all legs. */
  traveledM: number;
  elapsedSec: number;
  /** Positive elevation gained so far, metres. */
  gainM: number;
}

/** What is left of the route from the rider's current position. */
export interface RemainingRoute {
  /** Distance to the route end, metres. */
  distanceM: number;
  /** Elevation still to climb to the summit (highest point ahead), metres. */
  gainM: number;
  /** Distance to that summit point, metres (0 once past it). */
  distanceToSummitM: number;
  /** Same as `gainM`, named explicitly. */
  gainToSummitM: number;
  /** Total positive gain remaining to the route end, metres. */
  remainingGainM: number;
}

/** Initial bearing from one lon/lat to another, degrees 0..360. */
function bearingBetween(
  lon1: number,
  lat1: number,
  lon2: number,
  lat2: number,
): number {
  const toRad = Math.PI / 180;
  const dLon = (lon2 - lon1) * toRad;
  const lat1Rad = lat1 * toRad;
  const lat2Rad = lat2 * toRad;
  const y = Math.sin(dLon) * Math.cos(lat2Rad);
  const x =
    Math.cos(lat1Rad) * Math.sin(lat2Rad) -
    Math.sin(lat1Rad) * Math.cos(lat2Rad) * Math.cos(dLon);
  return ((Math.atan2(y, x) / toRad) % 360 + 360) % 360;
}

/**
 * A ride in progress along a baked route. Feed it power samples with
 * {@link RouteRide.tick}; read position/grade/speed off the state
 * fields (or the {@link RouteRide.state} snapshot). Position, grade,
 * and elevation are linearly interpolated between the 10 m points;
 * bearing comes from the current segment. There is no inertia model —
 * speed responds to power/grade instantly, as in Zwift.
 */
export class RouteRide {
  readonly route: BakedRoute;
  readonly rider: RiderParams;
  /** Route length used for finish/remaining (route.distanceM). */
  readonly totalDistanceM: number;

  distanceM = 0;
  speedMps = 0;
  gradePercent = 0;
  eleM = 0;
  lon = 0;
  lat = 0;
  bearingDeg = 0;
  finished = false;
  direction: 1 | -1 = 1;
  leg = 1;
  traveledM = 0;
  elapsedSec = 0;
  gainM = 0;

  /** suffixGainM[i] = positive gain from point i to the route end. */
  private readonly suffixGainM: number[];
  /** suffixSummitIndex[i] = index of the highest point at or after i. */
  private readonly suffixSummitIndex: number[];
  /** prefixReturnGainM[i] = gain riding backward from point i to start. */
  private readonly prefixReturnGainM: number[];
  private readonly prefixSummitIndex: number[];

  constructor(route: BakedRoute, rider?: Partial<RiderParams>) {
    this.route = route;
    this.rider = resolveRider(rider);
    const points = route.points;
    const geometricM = Math.max(0, points.length - 1) * POINT_SPACING_M;
    this.totalDistanceM =
      Number.isFinite(route.distanceM) && route.distanceM > 0
        ? route.distanceM
        : geometricM;

    this.suffixGainM = new Array<number>(points.length).fill(0);
    this.suffixSummitIndex = new Array<number>(points.length).fill(0);
    for (let i = points.length - 2; i >= 0; i--) {
      const rise = points[i + 1]![2] - points[i]![2];
      this.suffixGainM[i] = this.suffixGainM[i + 1]! + Math.max(0, rise);
    }
    for (let i = points.length - 1; i >= 0; i--) {
      if (i === points.length - 1) {
        this.suffixSummitIndex[i] = i;
      } else {
        const next = this.suffixSummitIndex[i + 1]!;
        this.suffixSummitIndex[i] =
          points[i]![2] >= points[next]![2] ? i : next;
      }
    }

    this.prefixReturnGainM = new Array<number>(points.length).fill(0);
    this.prefixSummitIndex = new Array<number>(points.length).fill(0);
    for (let i = 1; i < points.length; i++) {
      // Riding backward across segment i-1->i climbs when it drops forward.
      const drop = points[i - 1]![2] - points[i]![2];
      this.prefixReturnGainM[i] = this.prefixReturnGainM[i - 1]! + Math.max(0, drop);
      this.prefixSummitIndex[i] =
        points[i]![2] >= points[this.prefixSummitIndex[i - 1]!]![2]
          ? i : this.prefixSummitIndex[i - 1]!;
    }

    this.updatePosition();
    if (points.length < 2 || this.totalDistanceM <= 0) {
      this.finished = true;
    }
  }

  /** Current state as a plain snapshot object. */
  get state(): RouteRideState {
    return {
      distanceM: this.distanceM,
      speedMps: this.speedMps,
      gradePercent: this.gradePercent,
      eleM: this.eleM,
      lon: this.lon,
      lat: this.lat,
      bearingDeg: this.bearingDeg,
      finished: this.finished,
      direction: this.direction,
      leg: this.leg,
      traveledM: this.traveledM,
      elapsedSec: this.elapsedSec,
      gainM: this.gainM,
    };
  }

  /**
   * Advance the ride by `dtSec` at `powerW`. Sub-steps so no step
   * covers more than half a point spacing or half a second — grade
   * changes along the route are picked up as the rider crosses them,
   * even for a large dt. At either route end the rider turns around
   * (U-turn) and rides back: direction flips, heading reverses,
   * grade sign reverses, leg increments, clock/gain keep counting.
   * Loops forever until the rider exits. Returns the state snapshot.
   */
  tick(dtSec: number, powerW: number): RouteRideState {
    if (this.finished) {
      this.speedMps = 0;
      return this.state;
    }
    let remaining = finiteOr(dtSec, 0);
    if (remaining <= 0) return this.state;

    while (remaining > 0) {
      const speed = speedForPower(powerW, this.gradePercent, this.rider);
      this.speedMps = speed;
      if (speed <= 0) {
        // Stopped (e.g. 0 W on the flat): the clock still runs.
        this.elapsedSec += remaining;
        remaining = 0;
        break;
      }
      const stepSec = Math.min(
        remaining,
        MAX_SUBSTEP_SEC,
        MAX_SUBSTEP_M / speed,
      );
      const stepM = speed * stepSec;
      const roomM = this.direction === 1
        ? this.totalDistanceM - this.distanceM
        : this.distanceM;
      if (stepM >= roomM) {
        // Reach the end inside this sub-step: ride to the line, turn
        // around, and spend the leftover time on the next leg.
        const usedSec = roomM / speed;
        this.elapsedSec += usedSec;
        this.traveledM += roomM;
        this.advanceTo(this.direction === 1 ? this.totalDistanceM : 0);
        this.direction = this.direction === 1 ? -1 : 1;
        this.leg += 1;
        this.updatePosition();
        remaining -= usedSec;
        if (roomM <= 0 && usedSec <= 0) {
          // Degenerate zero-length guard: never spin forever.
          this.elapsedSec += remaining;
          remaining = 0;
        }
      } else {
        this.elapsedSec += stepSec;
        this.traveledM += stepM;
        this.advanceTo(this.distanceM + this.direction * stepM);
        remaining -= stepSec;
      }
    }
    return this.state;
  }

  /** Distance to the route end and climbing left to the summit. */
  remaining(): RemainingRoute {
    const points = this.route.points;
    const distanceM = this.direction === 1
      ? Math.max(0, this.totalDistanceM - this.distanceM)
      : Math.max(0, this.distanceM);
    if (points.length === 0) {
      return {
        distanceM,
        gainM: 0,
        distanceToSummitM: 0,
        gainToSummitM: 0,
        remainingGainM: 0,
      };
    }

    const indexFloat = Math.min(
      this.distanceM / POINT_SPACING_M,
      points.length - 1,
    );
    const index = Math.floor(indexFloat);
    const frac = indexFloat - index;

    let remainingGainM = 0;
    let summitIndex = index;
    if (this.direction === 1) {
      if (index < points.length - 1) {
        const rise = points[index + 1]![2] - points[index]![2];
        remainingGainM =
          Math.max(0, rise) * (1 - frac) + this.suffixGainM[index + 1]!;
      }
      const aheadIndex = Math.min(index + 1, points.length - 1);
      summitIndex = this.suffixSummitIndex[aheadIndex]!;
    } else {
      // Riding back: climbing where the route drops forward.
      if (index < points.length - 1) {
        const drop = points[index]![2] - points[index + 1]![2];
        remainingGainM =
          Math.max(0, drop) * frac + this.prefixReturnGainM[index]!;
      } else {
        remainingGainM = this.prefixReturnGainM[index]!;
      }
      summitIndex = this.prefixSummitIndex[index]!;
    }
    const summitEleM = points[summitIndex]![2];
    const gainToSummitM = Math.max(0, summitEleM - this.eleM);
    const distanceToSummitM =
      gainToSummitM > 0
        ? Math.abs(summitIndex * POINT_SPACING_M - this.distanceM)
        : 0;

    return {
      distanceM,
      gainM: gainToSummitM,
      distanceToSummitM,
      gainToSummitM,
      remainingGainM,
    };
  }

  /** Jump to an absolute distance (autodemo / resume); gain not credited. */
  seek(distanceM: number): RouteRideState {
    this.distanceM = Math.min(Math.max(0, finiteOr(distanceM, 0)), this.totalDistanceM);
    this.finished = this.totalDistanceM <= 0;
    this.speedMps = 0;
    this.updatePosition();
    return this.state;
  }

  /** Move to an absolute distance, accumulating positive gain. */
  private advanceTo(distanceM: number): void {
    const previousEleM = this.eleM;
    this.distanceM = Math.min(
      Math.max(0, distanceM),
      this.totalDistanceM,
    );
    this.updatePosition();
    this.gainM += Math.max(0, this.eleM - previousEleM);
  }

  /** Interpolate lon/lat/ele/grade/bearing at the current distance. */
  private updatePosition(): void {
    const points = this.route.points;
    if (points.length === 0) return;
    const indexFloat = Math.min(
      Math.max(0, this.distanceM / POINT_SPACING_M),
      points.length - 1,
    );
    const index = Math.min(Math.floor(indexFloat), points.length - 2);
    if (index < 0) {
      const only = points[0]!;
      this.lon = only[0];
      this.lat = only[1];
      this.eleM = only[2];
      this.gradePercent = this.direction * only[3];
      return;
    }
    const frac = Math.min(1, Math.max(0, indexFloat - index));
    const from = points[index]!;
    const to = points[index + 1]!;
    this.lon = from[0] + (to[0] - from[0]) * frac;
    this.lat = from[1] + (to[1] - from[1]) * frac;
    this.eleM = from[2] + (to[2] - from[2]) * frac;
    const forwardGrade = from[3] + (to[3] - from[3]) * frac;
    this.gradePercent = this.direction * forwardGrade;
    if (from[0] !== to[0] || from[1] !== to[1]) {
      const forwardBearing = bearingBetween(from[0], from[1], to[0], to[1]);
      this.bearingDeg = this.direction === 1
        ? forwardBearing
        : (forwardBearing + 180) % 360;
    }
  }
}

/** One grade-colored run of route segments, as a GeoJSON feature. */
export interface RouteSegmentFeature {
  type: 'Feature';
  properties: { color: string };
  geometry: {
    type: 'LineString';
    coordinates: [number, number][];
  };
}

export interface RouteSegmentsGeoJSON {
  type: 'FeatureCollection';
  features: RouteSegmentFeature[];
}

/**
 * Route line split into grade-colored runs for a MapLibre line layer
 * (`'line-color': ['get', 'color']`). Each segment takes the color of
 * its starting point's grade; consecutive same-color segments merge
 * into one LineString, and neighbouring runs share their boundary
 * point so the line has no gaps. Coordinates are [lon, lat].
 */
export function routeSegmentsGeoJSON(
  route: BakedRoute,
): RouteSegmentsGeoJSON {
  const features: RouteSegmentFeature[] = [];
  const points = route.points;
  for (let i = 0; i < points.length - 1; i++) {
    const color = gradeColor(points[i]![3]);
    const start: [number, number] = [points[i]![0], points[i]![1]];
    const end: [number, number] = [points[i + 1]![0], points[i + 1]![1]];
    const last = features[features.length - 1];
    if (last && last.properties.color === color) {
      last.geometry.coordinates.push(end);
    } else {
      features.push({
        type: 'Feature',
        properties: { color },
        geometry: { type: 'LineString', coordinates: [start, end] },
      });
    }
  }
  return { type: 'FeatureCollection', features };
}
