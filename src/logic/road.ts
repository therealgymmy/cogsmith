/**
 * Road mode physics (the rider, 2026-12-20): realistic simulation taking
 * road gradient AND gearing into account, the way Zwift virtual
 * shifting works — the trainer gets an FTMS simulation grade, scaled
 * so the pedals feel like the virtual gear on the virtual road.
 *
 * Derivation: physical drivetrain on the trainer is fixed (Zwift Ride
 * 42T chainring x 14T Cog, ratio 3.0), so flywheel speed is set by
 * cadence alone. In virtual gear ratio r, the same cadence outdoors
 * means road speed v_virt = k * v_fly with k = r / 3.0. Road force at
 * v_virt (gravity + rolling + aero) times v_virt is the power; the
 * trainer must absorb that power at flywheel speed v_fly, so its brake
 * force must be k * F_road(v_virt). We send that force as an
 * equivalent grade with the FTMS rolling/wind coefficients zeroed
 * (see ftms.ts), so the trainer's grade term is the only resistance
 * and difficulty scaling is actually felt. Trainer difficulty
 * scales the road gradient only (Zwift semantics), not rolling/aero.
 * Result clamped to a conservative generic grade range
 * (-10%..+16%; FTMS reports no simulation range, trainers clamp
 * internally beyond their own limits); low gears on flat/descents fall below the trainer
 * resistance floor (~50W), which is physical, same as Zwift.
 */
import { gearRatio, type GearState, type GearingPreset } from '../zwift';

/** Zwift Ride physical chainring/cog on the trainer: 42x14. */
export const REAL_GEAR_RATIO = 42 / 14;
/** Rider + bike mass assumption for the physics model, kg. */
export const RIDER_BIKE_MASS_KG = 84;
export const CRR = 0.004;
export const CDA = 0.32;
const AIR_DENSITY = 1.225;
const G = 9.81;
/** Conservative generic simulated grade clamp. */
export const GRADE_MIN = -10;
export const GRADE_MAX = 16;
/** 700c wheel circumference, m — cadence to flywheel-equivalent speed. */
const WHEEL_CIRC_M = 2.105;

export interface RoadContext {
  gradientPercent: number;
  difficultyPercent: number;
  /** Flywheel-equivalent speed from the trainer, km/h (optional). */
  speedKmh?: number | null;
  /** Used to derive flywheel speed when speedKmh is absent. */
  cadenceRpm?: number | null;
}

function flywheelSpeedMps(ctx: RoadContext): number {
  // Cadence wins: the physical gear is fixed, so cadence determines
  // flywheel speed exactly. speedKmh is ambiguous — the route tick
  // passes VIRTUAL road speed (slow on a climb), the picker passes
  // trainer-reported flywheel speed — so it is only a fallback.
  if (ctx.cadenceRpm != null && ctx.cadenceRpm > 0) {
    return (ctx.cadenceRpm / 60) * REAL_GEAR_RATIO * WHEEL_CIRC_M;
  }
  if (ctx.speedKmh != null && ctx.speedKmh > 0) return ctx.speedKmh / 3.6;
  return (85 / 60) * REAL_GEAR_RATIO * WHEEL_CIRC_M;
}

/** Road force (N) at road speed v on the effective (difficulty-scaled) grade. */
function roadForceN(ctx: RoadContext, vMps: number): number {
  const difficulty = Math.min(150, Math.max(0, ctx.difficultyPercent)) / 100;
  const gradeFrac = (ctx.gradientPercent * difficulty) / 100;
  const theta = Math.atan(gradeFrac);
  const mg = RIDER_BIKE_MASS_KG * G;
  return (
    mg * Math.sin(theta) +
    CRR * mg * Math.cos(theta) +
    0.5 * AIR_DENSITY * CDA * vMps * vMps
  );
}

/**
 * FTMS simulation grade (%) to send the trainer for this gear on this
 * road: the equivalent grade whose mg*sin(theta) equals the required
 * brake force, with FTMS rolling/wind coefficients sent as 0 so
 * nothing is double-counted at flywheel speed. Easier gears flatten
 * climbs, harder gears steepen them; at high cadence in a hard gear
 * the folded-in aero term pushes the equivalent grade above the road
 * gradient, which is the real power that gear/cadence costs outdoors.
 */
export function roadTrainerGrade(ctx: RoadContext, gear: GearState, preset?: GearingPreset): number {
  const k = gearRatio(gear, preset) / REAL_GEAR_RATIO;
  const vFly = flywheelSpeedMps(ctx);
  const vVirt = k * vFly;
  const requiredForce = k * roadForceN(ctx, vVirt);
  const mg = RIDER_BIKE_MASS_KG * G;
  const sinTheta = Math.min(1, Math.max(-1, requiredForce / mg));
  const gradePercent = 100 * Math.tan(Math.asin(sinTheta));
  return Math.round(Math.min(GRADE_MAX, Math.max(GRADE_MIN, gradePercent)) * 10) / 10;
}

/**
 * Estimated road watts at a cadence for this gear/gradient — physics
 * model estimate (mass/CdA/Crr assumptions above), floored at the
 * trainer resistance floor the rider cannot pedal below.
 */
export function estimatedRoadWatts(
  ctx: RoadContext,
  gear: GearState,
  cadenceRpm: number,
  preset?: GearingPreset,
): number {
  const k = gearRatio(gear, preset) / REAL_GEAR_RATIO;
  const vFly = (Math.max(0, cadenceRpm) / 60) * REAL_GEAR_RATIO * WHEEL_CIRC_M;
  const vVirt = k * vFly;
  const watts = roadForceN(ctx, vVirt) * vVirt;
  const floor = 0.55 * Math.max(0, cadenceRpm);
  return Math.round(Math.max(floor, watts));
}
