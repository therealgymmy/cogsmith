/**
 * Road Mode chase-cam follow state (the rider, Dec 22, 2026):
 * dragging the map pauses camera follow; the reset/recenter
 * button resumes it. Pure logic so it is regression-tested.
 */
export type CameraFollowState = 'following' | 'free';

export type CameraFollowEvent =
  | { type: 'user-gesture' }
  | { type: 'programmatic-move' }
  | { type: 'recenter' };

export function nextCameraFollow(
  state: CameraFollowState,
  event: CameraFollowEvent,
): CameraFollowState {
  switch (event.type) {
    case 'user-gesture':
      return 'free';
    case 'recenter':
      return 'following';
    case 'programmatic-move':
      return state;
  }
}

/** MapLibre region-change events carry userInteraction=true only for gestures. */
export function followEventForRegionChange(userInteraction: boolean): CameraFollowEvent {
  return userInteraction ? { type: 'user-gesture' } : { type: 'programmatic-move' };
}

export function zoomForSpeed(speedKmh: number): number {
  // Slow climb = close in; fast descent = pulled back.
  if (speedKmh <= 12) return 15.6;
  if (speedKmh >= 55) return 14.2;
  return 15.6 - ((speedKmh - 12) / 43) * 1.4;
}

export function pitchForGrade(gradePercent: number): number {
  if (gradePercent <= -3) return 38; // descent: see further down the valley
  if (gradePercent >= 4) return 54; // climb: hill rises in front
  return 50;
}
