/**
 * Road Mode A4 (the rider, Dec 21, 2026): tilted 3D-terrain chase cam.
 * MapLibre + OpenFreeMap dark vector tiles (no key) + AWS Terrarium
 * DEM terrain (exaggeration 1.5) + hillshade, baked into roadStyle.json.
 * Camera pitch ~50°, heading-up, zoom scales with virtual speed,
 * pitch eases on descents. Route line colored by grade; rider is a
 * heading arrow (the rider, Dec 23, 2026) rotating smoothly along route.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, View, type NativeSyntheticEvent } from 'react-native';
import {
  Camera,
  GeoJSONSource,
  Images,
  Layer,
  Map as MapLibreMap,
  type CameraRef,
  type ViewStateChangeEvent,
} from '@maplibre/maplibre-react-native';
import { gradeColor, routeSegmentsGeoJSON, type BakedRoute } from './logic/routePhysics';
import {
  followEventForRegionChange,
  nextCameraFollow,
  pitchForGrade,
  zoomForSpeed,
  type CameraFollowState,
} from './logic/roadCamera';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const roadStyle = require('./roadStyle.json') as object;
// Coral-pink navigation arrow, tip = direction of travel.
const riderArrow = require('../assets/rider-arrow.png') as number;

/** Shortest-arc bearing smoothing so the arrow sweeps through
 *  curves instead of jumping on each 1s ride tick. */
function useSmoothedBearing(targetDeg: number): number {
  const [bearing, setBearing] = useState(targetDeg);
  const currentRef = useRef(targetDeg);
  const targetRef = useRef(targetDeg);
  targetRef.current = targetDeg;
  useEffect(() => {
    const t = setInterval(() => {
      const cur = currentRef.current;
      let delta = ((targetRef.current - cur + 540) % 360) - 180;
      if (Math.abs(delta) < 0.05) return;
      delta *= 0.18; // ~0.9s ease at 50ms steps, matching camera ease
      currentRef.current = (cur + delta + 360) % 360;
      setBearing(currentRef.current);
    }, 50);
    return () => clearInterval(t);
  }, []);
  return bearing;
}

export interface RideViewState {
  lon: number;
  lat: number;
  bearingDeg: number;
  speedKmh: number;
  gradePercent: number;
}

export function RoadMapView({
  route,
  view,
  follow,
  onFollowChange,
  recenterNonce,
}: {
  route: BakedRoute;
  view: RideViewState;
  // Follow state lives in App (Dec 23 2026): the Recenter pill
  // renders in the ride chrome above the gear card. It used to
  // render here at bottom:156, where the chrome (gear card +
  // difficulty row, painted after the map) overlapped and ghosted
  // it — a field screenshot.
  follow: CameraFollowState;
  onFollowChange: (next: CameraFollowState) => void;
  recenterNonce: number;
}) {
  const cameraRef = useRef<CameraRef | null>(null);
  const [mapLoaded, setMapLoaded] = useState(false);
  const followRef = useRef(follow);
  followRef.current = follow;
  const viewRef = useRef(view);
  viewRef.current = view;

  const chaseCam = useCallback((v: RideViewState, duration: number) => {
    cameraRef.current?.easeTo({
      center: [v.lon, v.lat],
      bearing: v.bearingDeg,
      pitch: pitchForGrade(v.gradePercent),
      zoom: zoomForSpeed(v.speedKmh),
      duration,
      easing: 'linear',
    });
  }, []);

  const onRegionChange = useCallback(
    (event: NativeSyntheticEvent<ViewStateChangeEvent>) => {
      const next = nextCameraFollow(
        followRef.current,
        followEventForRegionChange(event.nativeEvent.userInteraction),
      );
      if (next !== followRef.current) onFollowChange(next);
    },
    [onFollowChange],
  );

  // Recenter pill (in App chrome) bumps the nonce: ease back to the
  // rider over 600ms. Follow state flips to 'following' in App.
  const recenterNonceRef = useRef(recenterNonce);
  useEffect(() => {
    if (recenterNonce === recenterNonceRef.current) return;
    recenterNonceRef.current = recenterNonce;
    chaseCam(viewRef.current, 600);
  }, [recenterNonce, chaseCam]);
  const arrowBearing = useSmoothedBearing(view.bearingDeg);
  const segments = useMemo(() => routeSegmentsGeoJSON(route), [route]);
  const first = route.points[0]!;
  const last = route.points[route.points.length - 1]!;

  const avatar = useMemo(
    () => ({
      type: 'FeatureCollection' as const,
      features: [
        {
          type: 'Feature' as const,
          properties: { color: gradeColor(view.gradePercent), bearing: arrowBearing },
          geometry: { type: 'Point' as const, coordinates: [view.lon, view.lat] },
        },
      ],
    }),
    [view.lon, view.lat, view.gradePercent, arrowBearing],
  );

  const endpoints = useMemo(
    () => ({
      type: 'FeatureCollection' as const,
      features: [
        {
          type: 'Feature' as const,
          properties: { kind: 'start' },
          geometry: { type: 'Point' as const, coordinates: [first[0], first[1]] },
        },
        {
          type: 'Feature' as const,
          properties: { kind: 'summit' },
          geometry: { type: 'Point' as const, coordinates: [last[0], last[1]] },
        },
      ],
    }),
    [first, last],
  );

  useEffect(() => {
    if (follow !== 'following') return;
    chaseCam(viewRef.current, 950);
  }, [follow, view.lon, view.lat, view.bearingDeg, view.gradePercent, view.speedKmh, chaseCam]);

  return (
    <View style={styles.fill}>
      <MapLibreMap
        style={styles.fill}
        mapStyle={roadStyle as never}
        attribution={false}
        logo={false}
        compass={false}
        scaleBar={false}
        onDidFinishLoadingMap={() => setMapLoaded(true)}
        onRegionWillChange={onRegionChange}
        onRegionIsChanging={onRegionChange}
      >
        <Camera
          ref={cameraRef}
          initialViewState={{
            center: [view.lon, view.lat],
            bearing: view.bearingDeg,
            pitch: 50,
            zoom: 15.4,
            padding: { top: 300, bottom: 170, left: 0, right: 0 },
          }}
        />
        <GeoJSONSource id="route-segments" data={segments as never}>
          <Layer
            id="route-casing"
            type="line"
            paint={{ 'line-color': '#0a0f16', 'line-width': 9, 'line-opacity': 0.85 }}
            layout={{ 'line-cap': 'round', 'line-join': 'round' }}
          />
          <Layer
            id="route-line"
            type="line"
            paint={{
              'line-color': ['get', 'color'],
              'line-width': 5,
            }}
            layout={{ 'line-cap': 'round', 'line-join': 'round' }}
          />
        </GeoJSONSource>
        <GeoJSONSource id="route-endpoints" data={endpoints as never}>
          <Layer
            id="endpoint-dots"
            type="circle"
            paint={{
              'circle-radius': 6,
              'circle-color': ['match', ['get', 'kind'], 'summit', '#f5c542', '#ffffff'],
              'circle-stroke-color': '#0a0f16',
              'circle-stroke-width': 2,
            }}
          />
        </GeoJSONSource>
        <Images images={{ 'rider-arrow': riderArrow }} />
        <GeoJSONSource id="avatar" data={avatar as never}>
          <Layer
            id="avatar-halo"
            type="circle"
            paint={{ 'circle-radius': 17, 'circle-color': 'rgba(255,90,122,0.20)' }}
          />
          <Layer
            id="avatar-arrow"
            type="symbol"
            layout={{
              'icon-image': 'rider-arrow',
              'icon-size': 0.3,
              'icon-rotate': ['get', 'bearing'],
              'icon-rotation-alignment': 'map',
              'icon-allow-overlap': true,
              'icon-ignore-placement': true,
            }}
          />
        </GeoJSONSource>
      </MapLibreMap>
      {!mapLoaded ? (
        <View style={styles.loadingPill}>
          <Text style={styles.loadingText}>Loading map…</Text>
        </View>
      ) : null}
      <Text style={styles.attribution}>© OpenStreetMap contributors · OpenFreeMap</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  attribution: {
    position: 'absolute',
    left: 10,
    bottom: 4,
    fontSize: 9,
    color: 'rgba(219,231,245,0.75)',
    backgroundColor: 'rgba(10,12,20,0.35)',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    overflow: 'hidden',
  },
  loadingPill: {
    position: 'absolute', alignSelf: 'center', top: '52%',
    paddingHorizontal: 16, paddingVertical: 9, borderRadius: 999,
    backgroundColor: 'rgba(10,12,20,0.55)', borderColor: 'rgba(255,255,255,0.14)', borderWidth: 1,
  },
  loadingText: { color: '#C7CDD9', fontSize: 14, fontWeight: '600' },

});
