import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  AppState,
  Keyboard,
  KeyboardAvoidingView,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useKeepAwake } from 'expo-keep-awake';
import { BleTrainerTransport } from './src/trainer';
import { BleControllerTransport } from './src/controller';
import { ControllerCore, MockControllerTransport, type ControllerSnapshot } from './src/controllerCore';
import {
  estimatedFreeWatts,
  gearLabel,
  gearResistance,
} from './src/zwift';
import {
  GEARING_PRESETS, gearingPreset, presetSummary,
} from './src/logic/gearing';
import {
  BUTTON_ACTIONS, CONTROLLER_KINDS, REMAPPABLE_BUTTONS,
  cycleButtonAction, resolveButtonAction,
  type ButtonOverrides, type ControllerKind,
} from './src/logic/buttonMapping';
import { estimatedRoadWatts, roadTrainerGrade } from './src/logic/road';
import {
  UNLOCK_STEPS, lockStatus, lockWarningBody, lockWarningTitle,
} from './src/logic/firmwareLock';
import { resolveModeAction, type UiMode } from './src/logic/modeActions';
import {
  clampDifficulty,
  clampFtp,
  clampIntensity,
  DEFAULT_ROUTE,
  formatClock,
  parseWorkoutText,
  roadGradientAt,
  roadSegmentAt,
  segmentSkipElapsed,
  serializeWorkout,
  targetWattsForStep,
  TEMPLATES,
  upcomingGradient,
  workoutAt,
  workoutDurationSec,
  type WorkoutProgram,
} from './src/logic/training';
import { loadSettings, saveSettings, type Settings } from './src/settings';
import {
  AUTO_CONNECT_MAX_ATTEMPTS,
  AUTO_CONNECT_RETRY_DELAY_MS,
  clearAutoConnectSuppression,
  connectionGuidance,
  connectionPhaseLabel,
  deviceKindLabel,
  NO_SUPPRESSION,
  pickAutoConnectDevice,
  sanitizeRememberedDevice,
  SCAN_FOUND_GRACE_MS,
  SCAN_KINDS,
  SCAN_TIMEOUT_MS,
  shouldAutoConnect,
  suppressAutoConnect,
  visibleScanningKind,
  type ConnectionKind,
  type ConnectionPhase,
  type ManualDisconnectSuppression,
  type RememberedDevice,
} from './src/logic/connection';
import {
  INITIAL_TIMER,
  pauseTimer,
  reconcileTimer,
  resetTimer,
  roadStartButtonLabel,
  seekTimer,
  startTimer,
  tickTimer,
  timerButtonLabel,
  timerForNewMode,
  toggleTimer,
  type RideTimer,
} from './src/logic/timer';
import {
  MockTrainerTransport,
  TrainerCore,
  type FoundDevice,
  type TrainerSnapshot,
} from './src/trainerCore';
import { versionLine } from './src/version';
import { RoadMapView } from './src/RoadMapView';
import type { CameraFollowState } from './src/logic/roadCamera';
import { ROUTES } from './src/routes';
import {
  gradeColor,
  RouteRide,
  type BakedRoute,
  type RouteRideState,
} from './src/logic/routePhysics';
import { bucket, classifyError } from './src/telemetry';
import { initTelemetry, telemetry, track } from './src/telemetryRuntime';

/**
 * Cogsmith — Glass Cockpit (Design A, the rider Dec 20, 2026).
 * Dark liquid-glass, coral->violet, floating glass dock, huge power +
 * gear pill, profile strip, one layout across Free / ERG / Road /
 * Builder. Shimano Claris 2x8 shifting mirrors a 2020 road bike.
 * Disconnected: full UI stays up with status pills + a connection card
 * (per-device phase, guidance, one always-enabled Scan button that
 * scans for trainer + controller and auto-connects both — the rider,
 * Dec 21, 2026) — never a blocking wall, never a restart to rescan.
 * One coordinator owns the shared BleManager: sequential
 * trainer->controller setup, 12s scan timeout each, remembered
 * auto-connect on launch/foreground unless manually disconnected.
 */

const SLOW_PRESS_MS = 100;
function measurePress(label: string, run: () => void): void {
  const started = Date.now();
  run();
  const elapsed = Date.now() - started;
  if (elapsed > SLOW_PRESS_MS) {
    console.warn(`[slow-press] ${label} took ${elapsed}ms`);
    track({
      type: 'perf.slow_press', severity: 'warn', action: label,
      durationMs: elapsed, props: { label },
    });
  }
}

const BUNDLE_START_MS = Date.now();
const MOCK_MODE = process.env.EXPO_PUBLIC_MOCK_TRAINER === '1';
const AUTODEMO = MOCK_MODE && process.env.EXPO_PUBLIC_MOCK_AUTODEMO === '1';
// Simulator screenshot hooks (mock only): open Settings scrolled to a
// section, and/or preselect a gearing preset. Never set in release builds.
const MOCK_SETTINGS_SECTION = MOCK_MODE ? (process.env.EXPO_PUBLIC_MOCK_SETTINGS ?? '') : '';
const MOCK_GEARING = MOCK_MODE ? (process.env.EXPO_PUBLIC_MOCK_GEARING ?? '') : '';

// Design A (the rider picked "Build A only", Dec 23, 2026): Free/ERG/Road
// are resistance sources picked by a segmented selector; Builder is
// authoring and lives in the "+ Plan" sheet, not a ride mode.
const SOURCES: Array<{ key: UiMode; label: string }> = [
  { key: 'free', label: 'Free' },
  { key: 'erg', label: 'ERG' },
  { key: 'road', label: 'Road' },
];

const SHIFT_CHECKLIST = [
  { button: 'SHIFT_UP_L', label: 'L big lever' },
  { button: 'Z', label: 'L small lever' },
  { button: 'SHIFT_UP_R', label: 'R big lever' },
  { button: 'ONOFF_L', label: 'R small lever' },
] as const;

const CORAL = '#FF7A59';
const PINK = '#FF5A7A';
const VIOLET = '#8B5CF6';
// Floating widget boxes (the rider Dec 24, 2026): more translucent
// liquid glass — fills roughly halved, borders kept for edge
// definition, text/numbers unchanged. On-map boxes use
// glassOnMap below so terrain shows through while riding.
const GLASS = 'rgba(255,255,255,0.045)';
const GLASS_BORDER = 'rgba(255,255,255,0.16)';
const INK = '#F5F7FA';
const MUTED = '#A7B3C4';
// Fixed-size controls (the rider, Dec 23, 2026): gear/state text must
// never resize its box — fixed width/height + tabular numbers +
// single-line scaling inside the box.
const TABULAR = ['tabular-nums'] as const;
// Road climb picker (the rider, Dec 23 2026): actual list + elevation
// preview below. List region is fixed-height and scrolls internally
// so more climbs can be added without a redesign; preview/top bar/
// selector/difficulty/Start stay pinned. Peek geometry (the rider's
// screenshot, Dec 23 2026): 26pt of the next row shows — top padding
// (6) + full title line (19) + 1pt gap — so the container's rounded
// border cuts in the gap below the title glyphs, never through them.
// (Half-row peek cut through the title and read as border-over-text.)
const CLIMB_ROW_H = 46;
const CLIMB_PEEK_H = 26;
const CLIMB_LIST_H = CLIMB_ROW_H * 5 + CLIMB_PEEK_H + 2; // +2 = border

interface ConnectionUi {
  phase: ConnectionPhase;
  message: string | null;
}

type SetupSource = 'launch' | 'foreground' | 'manual' | 'pill' | 'settings' | 'reconnect';
type SetupOutcome =
  | 'connected'
  | 'notfound'
  | 'found'
  | 'error'
  | 'connect_error'
  | 'cancelled'
  | 'skipped_connected'
  | 'skipped_suppressed';

interface SetupToken {
  id: number;
  kinds: ConnectionKind[];
  cancelled: boolean;
  cancelReason: 'superseded' | 'stopped' | 'disconnect' | null;
}

function phaseDot(phase: ConnectionPhase): string {
  if (phase === 'connected') return '#8fd18b';
  if (phase === 'searching' || phase === 'connecting' || phase === 'found') return '#f0b24a';
  return '#e06c5a';
}

export default function App() {
  useKeepAwake();
  const core = useMemo(
    () =>
      new TrainerCore(
        MOCK_MODE ? new MockTrainerTransport() : new BleTrainerTransport(),
        { onEvent: track },
      ),
    [],
  );
  const [snap, setSnap] = useState<TrainerSnapshot>(core.getSnapshot());
  const controllerTransport = useMemo(
    () => (MOCK_MODE ? new MockControllerTransport() : new BleControllerTransport()),
    [],
  );
  const controller = useMemo(
    () => new ControllerCore(controllerTransport, track),
    [controllerTransport],
  );
  const [csnap, setCsnap] = useState<ControllerSnapshot>(controller.getSnapshot());
  const [lockCardDismissed, setLockCardDismissed] = useState(false);
  const [devices, setDevices] = useState<FoundDevice[]>([]);
  const [cdevices, setCdevices] = useState<FoundDevice[]>([]);
  const devicesRef = useRef<FoundDevice[]>([]);
  devicesRef.current = devices;
  const cdevicesRef = useRef<FoundDevice[]>([]);
  cdevicesRef.current = cdevices;
  const [rememberedTrainer, setRememberedTrainer] = useState<RememberedDevice | null>(null);
  const [rememberedController, setRememberedController] = useState<RememberedDevice | null>(null);
  const [trainerConn, setTrainerConn] = useState<ConnectionUi>({ phase: 'notfound', message: null });
  const [controllerConn, setControllerConn] = useState<ConnectionUi>({ phase: 'notfound', message: null });
  const [scanningKind, setScanningKind] = useState<ConnectionKind | null>(null);
  const scanningKindRef = useRef<ConnectionKind | null>(null);
  const csnapRef = useRef(csnap);
  csnapRef.current = csnap;
  const suppressionRef = useRef<ManualDisconnectSuppression>({ ...NO_SUPPRESSION });
  const settingsLoadedRef = useRef(false);
  const launchAutoStartedRef = useRef(false);
  const coordinatorChainRef = useRef<Promise<void>>(Promise.resolve());
  const activeTokenRef = useRef<SetupToken | null>(null);
  const queuedTokensRef = useRef<Set<SetupToken>>(new Set());
  const scanCancelRef = useRef<(() => void) | null>(null);
  const setupSeqRef = useRef(0);

  const [uiMode, setUiMode] = useState<UiMode>('free');
  const [timer, setTimer] = useState<RideTimer>(INITIAL_TIMER);
  const running = timer.running;
  const elapsed = timer.elapsedSec;
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [ftp, setFtp] = useState(200);
  const [programs, setPrograms] = useState<WorkoutProgram[]>([]);
  // Authoritative persisted settings; every save goes through
  // persistSettings so remembered devices survive FTP/program saves.
  const settingsRef = useRef<Settings>({
    ftp: 200,
    difficulty: 50,
    programs: [],
    rememberedTrainer: null,
    rememberedController: null,
    gearingId: 'claris-2x8',
    controllerKind: 'ride',
    buttonOverrides: {},
  });
  const [gearingId, setGearingId] = useState(MOCK_GEARING || 'claris-2x8');
  const [controllerKind, setControllerKind] = useState<ControllerKind>('ride');
  const [buttonOverrides, setButtonOverrides] = useState<ButtonOverrides>({});
  const gearing = gearingPreset(gearingId);
  const [programName, setProgramName] = useState(TEMPLATES[0]!.name);
  const [intensity, setIntensity] = useState(100);
  const [difficulty, setDifficulty] = useState(50); // trainer difficulty %; 50% default (the rider, Dec 23, 2026)
  const [builderName, setBuilderName] = useState('My Workout');
  const [builderText, setBuilderText] = useState(serializeWorkout(TEMPLATES[0]!.steps));
  const [sheetMounted, setSheetMounted] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);
  // Programs sheet (top-right widget): preset/custom list first,
  // custom builder behind "Build your own" (the rider, Dec 23 2026).
  const [planView, setPlanView] = useState<'list' | 'builder'>('list');
  // Device strip: expanded while disconnected (setup), collapses once
  // connected; tap toggles (override until connection state flips).
  const [stripOverride, setStripOverride] = useState<boolean | null>(null);
  const [selectedClimbId, setSelectedClimbId] = useState(ROUTES[0]!.id);
  const climbListRef = useRef<ScrollViewInstance | null>(null);
  // Edge fades only where content is actually cut off: top fade
  // hidden at scroll-top (it banded over the first row's title in
  // the rider's Dec 23 screenshot), bottom fade hidden at scroll-end.
  const [climbFade, setClimbFade] = useState({ top: false, bottom: true });
  const climbFadeRef = useRef(climbFade);
  function onClimbScroll(e: NativeSyntheticEvent<NativeScrollEvent>): void {
    const { contentOffset, layoutMeasurement, contentSize } = e.nativeEvent;
    const maxY = contentSize.height - layoutMeasurement.height;
    const next = {
      top: contentOffset.y > 2,
      bottom: maxY > 2 && contentOffset.y < maxY - 2,
    };
    if (next.top !== climbFadeRef.current.top || next.bottom !== climbFadeRef.current.bottom) {
      climbFadeRef.current = next;
      setClimbFade(next);
    }
  }
  // Keep the selected climb visible in the scrollable list whenever
  // selection changes (tap on the peek row, autodemo, future
  // programmatic selection). Centres the row when possible.
  useEffect(() => {
    const idx = ROUTES.findIndex((r) => r.id === selectedClimbId);
    if (idx < 0) return;
    const y = Math.max(0, idx * CLIMB_ROW_H - (CLIMB_LIST_H - CLIMB_ROW_H) / 2);
    climbListRef.current?.scrollTo({ y, animated: true });
    climbListRef.current?.flashScrollIndicators();
  }, [selectedClimbId]);
  const [powerSamples, setPowerSamples] = useState<number[]>(() =>
    MOCK_MODE ? Array.from({ length: 120 }, (_, i) => Math.round(158 + Math.sin(i / 9) * 34 + Math.sin(i / 3.7) * 12)) : [],
  );
  const sheetAnim = useRef(new Animated.Value(0)).current;
  const settingsScrollRef = useRef<ScrollViewInstance | null>(null);
  const sheetOpenRef = useRef(false);
  const closeSettingsRef = useRef<() => void>(() => {});
  function openSettings() {
    track({ type: 'screen.view', screen: 'settings', action: 'open' });
    Keyboard.dismiss();
    sheetOpenRef.current = true;
    setSheetMounted(true);
    Animated.spring(sheetAnim, { toValue: 1, useNativeDriver: true, damping: 26, stiffness: 220, mass: 0.9 }).start();
  }
  function closeSettings() {
    track({ type: 'screen.view', screen: stateRef.current.uiMode, action: 'settings-close' });
    Keyboard.dismiss();
    sheetOpenRef.current = false;
    Animated.timing(sheetAnim, { toValue: 0, duration: 260, useNativeDriver: true })
      .start(({ finished }) => { if (finished && !sheetOpenRef.current) setSheetMounted(false); });
  }
  closeSettingsRef.current = closeSettings;
  const [pagerLocked, setPagerLocked] = useState(false);
  const sheetPan = useRef(PanResponder.create({
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => setPagerLocked(true),
    onMoveShouldSetPanResponder: (_e, g) => Math.abs(g.dy) > 6 && Math.abs(g.dy) > Math.abs(g.dx),
    onPanResponderMove: (_e, g) => {
      if (g.dy > 0) sheetAnim.setValue(Math.max(0, 1 - g.dy / 520));
    },
    onPanResponderRelease: (_e, g) => {
      setPagerLocked(false);
      if (g.dy > 110 || g.vy > 0.7) closeSettingsRef.current();
      else Animated.spring(sheetAnim, { toValue: 1, useNativeDriver: true, damping: 26, stiffness: 220 }).start();
    },
  })).current;
  const [notice, setNotice] = useState<string | null>(null);
  // Road Mode A4: selected baked route + live ride (null = picker).
  const [selectedRoute, setSelectedRoute] = useState<BakedRoute | null>(null);
  const rideRef = useRef<RouteRide | null>(null);
  const [rideState, setRideState] = useState<RouteRideState | null>(null);
  const [ridePower, setRidePower] = useState(0);
  // Chase-cam follow (drag map = free). State lives here so the
  // Recenter pill renders in the ride chrome above the gear card,
  // not inside the map where chrome painted over it (the rider's
  // Dec 23 2026 screenshot: pill ghosted behind gear widget).
  const [cameraFollow, setCameraFollow] = useState<CameraFollowState>('following');
  const [recenterNonce, setRecenterNonce] = useState(0);
  const selectedRouteRef = useRef<BakedRoute | null>(null);
  selectedRouteRef.current = selectedRoute;

  const stateRef = useRef({ uiMode, ftp, intensity, difficulty, programName, programs });
  stateRef.current = { uiMode, ftp, intensity, difficulty, programName, programs };
  const snapRef = useRef(snap);
  snapRef.current = snap;
  const timerRef = useRef(timer);
  timerRef.current = timer;

  const program: WorkoutProgram =
    programs.find((p) => p.name === programName) ??
    TEMPLATES.find((t) => t.name === programName) ??
    TEMPLATES[0]!;
  const ergPos = workoutAt(program.steps, elapsed);
  const ergTarget = ergPos.step ? targetWattsForStep(ergPos.step, ftp, intensity) : 0;
  const roadSeg = roadSegmentAt(DEFAULT_ROUTE, elapsed);
  const gradient = roadSeg.segment.gradientPercent;
  const upcoming = upcomingGradient(DEFAULT_ROUTE, elapsed);
  const roadCtx = {
    gradientPercent: gradient,
    difficultyPercent: difficulty,
    speedKmh: snap.data?.speedKmh ?? null,
    cadenceRpm: snap.data?.cadenceRpm ?? null,
  };
  const roadGrade = roadTrainerGrade(roadCtx, snap.gear, gearing);

  const trainerConnected = snap.state === 'controlling' || snap.state === 'connected';
  // RideOn handshake is proof of a live link even if a scan race
  // clobbered the state string (Dec 26, 2026: buttons worked while
  // Settings said "Not found"). Cleared on disconnect.
  const controllerConnected = csnap.state === 'connected' || csnap.handshakeOk;
  // A remote drop leaves the last coordinator phase stale; never show
  // "Connected" for a device that is not connected right now.
  const trainerPhase: ConnectionPhase = trainerConnected
    ? 'connected'
    : trainerConn.phase === 'connected'
      ? 'notfound'
      : trainerConn.phase;
  const controllerPhase: ConnectionPhase = controllerConnected
    ? 'connected'
    : controllerConn.phase === 'connected'
      ? 'notfound'
      : controllerConn.phase;

  // Simulated metrics when no trainer: UI demonstrable disconnected.
  const mockPower =
    uiMode === 'erg'
      ? ergTarget
      : uiMode === 'road'
        ? estimatedRoadWatts(roadCtx, snap.gear, 88, gearing)
        : estimatedFreeWatts(snap.gear, 88, gearing);
  const power = snap.data?.powerW != null ? Math.round(snap.data.powerW) : mockPower;
  const cadence = snap.data?.cadenceRpm != null ? Math.round(snap.data.cadenceRpm) : 88;
  const speed = snap.data?.speedKmh != null ? snap.data.speedKmh : 24.5;

  // Power history for the Free chart (last 10 min at 1 Hz while riding).
  const powerRef = useRef(power);
  powerRef.current = power;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => {
      setPowerSamples((prev) => [...prev.slice(-599), powerRef.current]);
    }, 250);
    return () => clearInterval(t);
  }, [running]);
  const avgPower = powerSamples.length
    ? Math.round(powerSamples.reduce((a, b) => a + b, 0) / powerSamples.length)
    : 0;
  const maxPower = powerSamples.length ? Math.max(...powerSamples) : 0;
  // Setup chrome collapses once both devices connect.
  const bothConnected = trainerConnected && controllerConnected;
  // Never claim a scan is running for a device that is already
  // connected (Dec 26, 2026 screenshot: "Scanning ride controller..."
  // banner over Connected/Firmware). scanningKind clears only when
  // the coordinator's scan wait settles; a connect by another path
  // can land first, so render from live connection state.
  const bannerScanningKind = visibleScanningKind(
    scanningKind, trainerConnected, controllerConnected,
  );
  useEffect(() => { setStripOverride(null); }, [bothConnected]);

  useEffect(() => core.subscribe(setSnap), [core]);
  useEffect(() => controller.subscribe(setCsnap), [controller]);

  // Trainer/controller state transitions + surfaced errors (classified,
  // never raw messages). Core emits the detailed BLE/FTMS events.
  const prevTrainerStateRef = useRef(snap.state);
  const prevTrainerErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevTrainerStateRef.current !== snap.state) {
      track({
        type: 'trainer.state', outcome: snap.state,
        props: {
          fromState: prevTrainerStateRef.current, toState: snap.state,
          mode: snap.mode, paused: snap.paused,
        },
      });
      prevTrainerStateRef.current = snap.state;
    }
    if (snap.lastError && snap.lastError !== prevTrainerErrorRef.current) {
      track({
        type: 'error.trainer', severity: 'error',
        props: { errorCode: classifyError(snap.lastError), state: snap.state, mode: snap.mode },
      });
    }
    prevTrainerErrorRef.current = snap.lastError;
  }, [snap.state, snap.lastError, snap.mode, snap.paused]);
  const prevControllerStateRef = useRef(csnap.state);
  const prevControllerErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevControllerStateRef.current !== csnap.state) {
      track({
        type: 'controller.state', outcome: csnap.state,
        props: {
          fromState: prevControllerStateRef.current, toState: csnap.state,
          handshakeOk: csnap.handshakeOk, eventCount: csnap.eventCount,
        },
      });
      prevControllerStateRef.current = csnap.state;
    }
    if (csnap.lastError && csnap.lastError !== prevControllerErrorRef.current) {
      track({
        type: 'error.controller', severity: 'error',
        props: { errorCode: classifyError(csnap.lastError), state: csnap.state },
      });
    }
    prevControllerErrorRef.current = csnap.lastError;
  }, [csnap.state, csnap.lastError, csnap.handshakeOk, csnap.eventCount]);

  // Coarse trainer sample every 10s while controlling: bucketed
  // power/cadence + control targets. No heart rate, ever.
  useEffect(() => {
    const t = setInterval(() => {
      const cur = snapRef.current;
      if (cur.state !== 'controlling' || !cur.data) return;
      track({
        type: 'trainer.sample', screen: stateRef.current.uiMode,
        props: {
          mode: cur.mode,
          paused: cur.paused,
          powerBucketW: cur.data.powerW != null ? bucket(cur.data.powerW, 25) : -1,
          cadenceBucketRpm: cur.data.cadenceRpm != null ? bucket(cur.data.cadenceRpm, 5) : -1,
          resistanceLevel: cur.data.resistanceLevel != null ? Math.round(cur.data.resistanceLevel) : -1,
          targetWatts: cur.targetWatts,
          targetResistance: cur.targetResistance,
          targetGrade: cur.targetGrade,
          frontIndex: cur.gear.frontIndex,
          rearIndex: cur.gear.rearIndex,
        },
      });
    }, 10000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    initTelemetry();
    track({
      type: 'perf.startup',
      durationMs: Date.now() - BUNDLE_START_MS,
      props: { mockMode: MOCK_MODE },
    });
    track({ type: 'screen.view', screen: 'free', action: 'initial' });
    console.log(`[startup-first-frame] ${Date.now() - BUNDLE_START_MS}ms`);
    void loadSettings().then((s) => {
      settingsRef.current = s;
      setFtp(s.ftp);
      setDifficulty(s.difficulty);
      setPrograms(s.programs);
      setRememberedTrainer(s.rememberedTrainer);
      setRememberedController(s.rememberedController);
      setGearingId(s.gearingId);
      setControllerKind(s.controllerKind);
      setButtonOverrides(s.buttonOverrides);
      void core.setGearing(s.gearingId).catch(() => {});
      controller.setButtonMapping(s.gearingId, s.buttonOverrides);
      if (MOCK_GEARING) {
        setGearingId(MOCK_GEARING);
        void core.setGearing(MOCK_GEARING).catch(() => {});
        controller.setButtonMapping(MOCK_GEARING, s.buttonOverrides);
      }
      if (MOCK_SETTINGS_SECTION) {
        openSettings();
        setTimeout(() => {
          const y = MOCK_SETTINGS_SECTION === 'remap' ? 1150
            : MOCK_SETTINGS_SECTION === 'lock' ? 9999
            : MOCK_SETTINGS_SECTION === 'devices' ? 0 : 620;
          settingsScrollRef.current?.scrollTo({ y, animated: false });
        }, 900);
      }
      settingsLoadedRef.current = true;
      // Auto-connect remembered/found devices on launch. AUTODEMO keeps
      // its staged disconnected tour; plain mock auto-connects mocks.
      if (!AUTODEMO && !launchAutoStartedRef.current) {
        launchAutoStartedRef.current = true;
        requestSetup(SCAN_KINDS, 'launch', true);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Foreground auto-connect: returning to the app retries disconnected
  // devices, unless the rider disconnected one manually this session.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') {
        // Reconcile ride clock from monotonic anchor after suspension;
        // lifecycle marker + flush keeps heartbeat from going stale.
        setTimer((t) => reconcileTimer(t, performance.now()));
        track({ type: 'app.foreground' });
        void telemetry.flush('foreground');
      }
      if (next !== 'active' || AUTODEMO || !settingsLoadedRef.current) return;
      const kinds = (['trainer', 'controller'] as ConnectionKind[]).filter((kind) =>
        shouldAutoConnect(kind, suppressionRef.current, isKindConnected(kind)),
      );
      if (kinds.length > 0) requestSetup(kinds, 'foreground', true);
    });
    return () => sub.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const timerWallRef = useRef<{ sinceMs: number; baseElapsed: number } | null>(null);
  const lastDriftEmitRef = useRef(0);
  useEffect(() => {
    if (running) {
      timerWallRef.current = { sinceMs: Date.now(), baseElapsed: elapsed };
    } else {
      timerWallRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => {
      setTimer((t) => tickTimer(t, performance.now()));
      // Drift: interval ticks vs wall clock (backgrounding, JS stalls).
      const wall = timerWallRef.current;
      if (wall) {
        const expected = wall.baseElapsed + (Date.now() - wall.sinceMs) / 1000;
        const drift = expected - (timerRef.current.elapsedSec + 1);
        if (Math.abs(drift) > 2 && Date.now() - lastDriftEmitRef.current > 30000) {
          lastDriftEmitRef.current = Date.now();
          track({
            type: 'workout.drift', severity: 'warn', screen: stateRef.current.uiMode,
            props: { driftSec: Math.round(drift), elapsedSec: timerRef.current.elapsedSec },
          });
        }
      }
    }, 250);
    return () => clearInterval(t);
  }, [running]);

  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', () => setKeyboardOpen(true));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardOpen(false));
    return () => { show.remove(); hide.remove(); };
  }, []);

  function toggleRunning() {
    Keyboard.dismiss();
    track({
      type: 'workout.timer', screen: uiMode,
      action: timer.running ? 'pause' : timer.elapsedSec > 0 ? 'resume' : 'start',
      props: { elapsedSec: timer.elapsedSec, mode: uiMode },
    });
    setTimer((t) => toggleTimer(t, performance.now()));
  }

  function skipSegment(direction: 1 | -1) {
    const target = segmentSkipElapsed(program.steps, timer.elapsedSec, direction);
    if (target === timer.elapsedSec) return;
    track({
      type: 'workout.skip', screen: 'erg',
      action: direction === 1 ? 'next' : 'prev',
      props: { fromSec: timer.elapsedSec, toSec: target, stepCount: program.steps.length },
    });
    setTimer((t) => seekTimer(t, target, performance.now()));
  }

  function resetClock() {
    Keyboard.dismiss();
    if (timer.running && timer.elapsedSec > 0) {
      Alert.alert('Reset clock?', 'Stop and return to 0:00?', [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Reset', style: 'destructive',
          onPress: () => {
            track({ type: 'workout.timer', screen: uiMode, action: 'reset', props: { elapsedSec: timer.elapsedSec, mode: uiMode } });
            setTimer(resetTimer());
          },
        },
      ]);
    } else {
      track({ type: 'workout.timer', screen: uiMode, action: 'reset', props: { elapsedSec: timer.elapsedSec, mode: uiMode } });
      setTimer(resetTimer());
    }
  }

  // Mode semantics (the rider, 2026-12-20; gear taps Dec 23 2026):
  // Free = Claris gears on the resistance span, Road = Claris gears
  // + gradient physics via FTMS simulation grade, ERG/Builder =
  // target watts. Gear widget is tappable in all three and the
  // selection is one shared state; in ERG it sends nothing.
  useEffect(() => {
    if (uiMode === 'erg' || uiMode === 'builder') {
      void core.setRoadContext(null).catch(() => {});
      void core.setMode('erg').catch(() => {});
    } else if (uiMode === 'road') {
      void core.setMode('grade').catch(() => {});
    } else {
      void core.setRoadContext(null).catch(() => {});
      void core.setMode('gears').catch(() => {});
    }
  }, [uiMode, core]);

  useEffect(() => {
    if (uiMode === 'erg' && ergTarget > 0) void core.setTargetWatts(ergTarget).catch(() => {});
  }, [uiMode, ergTarget, core]);

  // Road context: send on gradient/difficulty/gear change, refresh
  // speed every 10s (core dedupes unchanged grades).
  const roadRef = useRef({ gradient, difficulty, gear: snap.gear });
  roadRef.current = { gradient, difficulty, gear: snap.gear };
  useEffect(() => {
    if (uiMode !== 'road' || selectedRoute) return;
    const send = () => {
      const r = roadRef.current;
      void core.setRoadContext({
        gradientPercent: r.gradient,
        difficultyPercent: r.difficulty,
        speedKmh: snapRef.current.data?.speedKmh ?? null,
        cadenceRpm: snapRef.current.data?.cadenceRpm ?? null,
      }).catch(() => {});
    };
    send();
    const t = setInterval(send, 10000);
    return () => clearInterval(t);
  }, [uiMode, gradient, difficulty, snap.gear, core, selectedRoute]);

  function startRoute(route: BakedRoute, seekM = 0) {
    setCameraFollow('following');
    const ride = new RouteRide(route);
    if (seekM > 0) ride.seek(seekM);
    rideRef.current = ride;
    setSelectedRoute(route);
    setRideState(ride.state);
    setTimer(resetTimer());
    track({
      type: 'screen.view', screen: 'road-ride', action: 'route-start',
      props: { routeId: route.id, distanceKm: Math.round(route.distanceM / 100) / 10, gainM: Math.round(route.gainM) },
    });
  }
  function exitRoute() {
    setCameraFollow('following');
    rideRef.current = null;
    setSelectedRoute(null);
    setRideState(null);
    setTimer(resetTimer());
    void core.setRoadContext(null).catch(() => {});
  }

  // Route ride tick: physics from power, grade to trainer via road
  // context (gear-aware FTMS sim grade in core). Mock mode rides on
  // synthetic varying power so the simulator demo actually moves.
  useEffect(() => {
    if (uiMode !== 'road' || !selectedRoute || !running) return;
    // Advance physics by real elapsed time, not 1s per interval tick:
    // this interval is 250ms, so tick(1) ran the ride clock (and
    // distance) at 4x speed. Clamp dt so a background suspension
    // doesn't teleport the rider on return.
    let lastTickMs = performance.now();
    const t = setInterval(() => {
      const ride = rideRef.current;
      if (!ride) return;
      const nowMs = performance.now();
      const dtSec = Math.min(1, Math.max(0, (nowMs - lastTickMs) / 1000));
      lastTickMs = nowMs;
      const realPower = snapRef.current.data?.powerW;
      const powerW = MOCK_MODE
        ? Math.round(225 + Math.sin(Date.now() / 9000) * 55)
        : realPower != null ? realPower : 0;
      setRidePower(Math.round(powerW));
      const prevLeg = ride.leg;
      const st = ride.tick(dtSec, powerW);
      setRideState(st);
      if (st.leg !== prevLeg) {
        track({
          type: 'workout.turnaround', screen: 'road-ride',
          props: {
            routeId: selectedRoute.id, leg: st.leg,
            direction: st.direction, elapsedSec: Math.round(st.elapsedSec),
            traveledKm: Math.round(st.traveledM / 100) / 10,
          },
        });
      }
      void core.setRoadContext({
        gradientPercent: st.gradePercent,
        difficultyPercent: stateRef.current.difficulty,
        speedKmh: st.speedMps * 3.6,
        cadenceRpm: snapRef.current.data?.cadenceRpm ?? null,
      }).catch(() => {});
    }, 250);
    return () => clearInterval(t);
  }, [uiMode, selectedRoute, running, core]);

  useEffect(() => controller.onAction((action, button) => {
    const run = async () => {
      try {
        const effect = resolveModeAction(stateRef.current.uiMode, action);
        track({
          type: 'controller.action', screen: stateRef.current.uiMode,
          action: action.type,
          props: {
            mode: stateRef.current.uiMode,
            button,
            effectKind: effect.kind,
            inert: effect.kind === 'none',
          },
        });
        switch (effect.kind) {
          case 'pause-toggle':
            setTimer((t) => toggleTimer(t, performance.now()));
            if (snapRef.current.paused) await core.resume(); else await core.pause();
            break;
          case 'front-shift': await core.shiftFront(effect.to); break;
          case 'rear-shift': await core.shiftRear(effect.delta); break;
          case 'intensity-step': setIntensity((i) => clampIntensity(i + effect.percent)); break;
          case 'difficulty-step': setDifficulty((d) => clampDifficulty(d + effect.percent)); break;
          case 'none': break; // ERG/Builder gear buttons are inert by design
        }
      } catch { /* lastError surfaces */ }
    };
    void run();
  }), [controller, core]);

  useEffect(() => {
    if (!AUTODEMO) return;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const at = (ms: number, run: () => void) => timers.push(setTimeout(run, ms));
    // Screenshot tour (Design A): drives every flow — strip
    // collapse/expand, source switch, ERG start/trim/skip/pause,
    // climb select + difficulty + start/pause/resume/exit, gear tap,
    // Plan sheet, Settings, Scan connect, controller shifts.
    at(3000, () => setStripOverride(false));
    at(6000, () => setStripOverride(true));
    // ERG setup in the disconnected state — top bar + current-program
    // row visible, gear widget same size as Free-expanded above.
    at(9000, () => { setStripOverride(null); setUiMode('erg'); });
    at(12000, () => { setPlanView('list'); setPlanOpen(true); });
    at(16000, () => setPlanView('builder'));
    at(22000, () => {
      setPlanOpen(false);
      setProgramName('VO2 6×3'); setTimer(timerForNewMode());
    });
    at(25000, () => { setProgramName('Over-Unders 3×9'); setTimer(timerForNewMode()); });
    at(28000, () => {
      setProgramName('Sweet Spot 2×12'); setTimer(timerForNewMode());
      setStripOverride(false);
    });
    // Gear widget tappable in ERG (the rider, Dec 23 2026): select
    // 50×15 while in ERG setup — same setGear path as a disc tap.
    at(29500, () => { void core.setGear({ frontIndex: 1, rearIndex: 2 }).catch(() => {}); });
    at(31000, () => setTimer((prev) => startTimer(prev, performance.now())));
    at(34000, () => { setIntensity(110); skipSegment(1); });
    at(37000, () => setTimer((prev) => ({ ...prev, running: false })));
    // Climb picker: list is avg-grade ascending, gentle rollers
    // first (the rider, Dec 23 2026). Lucas Valley preview (undulating
    // profile), Grizzly Peak preview, then Alpe d'Huez — last row,
    // selection auto-scrolls the 10-row list to the bottom.
    at(40000, () => { setUiMode('road'); setSelectedClimbId('lucas-valley'); });
    at(43000, () => setSelectedClimbId('grizzly-peak'));
    at(46000, () => setSelectedClimbId('alpe-dhuez'));
    at(49000, () => { setSelectedClimbId('redwood-road'); setDifficulty(65); });
    at(52000, () => {
      // Rolling route ride, seeked into the 1.4 km descent
      // (grade ≈ −6%): HUD grade + FTMS sim grade go negative.
      const route = ROUTES.find((r) => r.id === 'redwood-road') ?? ROUTES[0]!;
      startRoute(route, 1200);
      setTimer((prev) => startTimer(prev, performance.now()));
    });
    // Gear tap over the Road map: shift to 34×28 mid-ride.
    at(55000, () => { void core.setGear({ frontIndex: 0, rearIndex: 6 }).catch(() => {}); });
    // Recenter pill states (the rider, Dec 23 2026): normal follow =
    // no pill; simulate map drag (follow free) = pill clear above
    // the gear card; recenter tap = pill gone, follow resumes.
    at(58000, () => setCameraFollow('free'));
    at(61500, () => {
      setCameraFollow('following');
      setRecenterNonce((n) => n + 1);
    });
    at(64000, () => setTimer((prev) => ({ ...prev, running: false })));
    at(66500, () => setTimer((prev) => startTimer(prev, performance.now())));
    at(69000, () => {
      // No setGear here: Free must show the Road-selected 34×28 —
      // one shared gear state across modes (screenshot proof).
      exitRoute(); setUiMode('free'); setStripOverride(false);
    });
    at(72000, () => openSettings());
    at(75000, () => { closeSettings(); requestSetup(SCAN_KINDS, 'manual', false); });
    at(87000, () => { if (controllerTransport instanceof MockControllerTransport) controllerTransport.simulatePress('SHIFT_UP_L'); });
    at(90000, () => { if (controllerTransport instanceof MockControllerTransport) controllerTransport.simulatePress('SHIFT_UP_R'); });
    // Gear extremes on the flipped cassette: easiest 34×34 (tall cog
    // leftmost), then hardest 50×11 (short cog rightmost).
    at(93000, () => { void core.setGear({ frontIndex: 0, rearIndex: 7 }).catch(() => {}); });
    at(96000, () => { void core.setGear({ frontIndex: 1, rearIndex: 0 }).catch(() => {}); });
    return () => timers.forEach(clearTimeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [core]);

  // ---- Connection coordinator -------------------------------------
  // One scan at a time on the shared BleManager, sequential
  // trainer->controller, 12s timeout per scan, remembered-first
  // auto-connect. The single Scan button always works: it cancels the
  // scan/setup and queues a fresh one — no app restart, ever.
  function persistSettings(patch: Partial<Settings>): void {
    settingsRef.current = { ...settingsRef.current, ...patch };
    saveSettings(settingsRef.current);
  }

  function isKindConnected(kind: ConnectionKind): boolean {
    return kind === 'trainer'
      ? snapRef.current.state === 'controlling' || snapRef.current.state === 'connected'
      : csnapRef.current.state === 'connected' || csnapRef.current.handshakeOk;
  }

  function rememberedFor(kind: ConnectionKind): RememberedDevice | null {
    return kind === 'trainer'
      ? settingsRef.current.rememberedTrainer
      : settingsRef.current.rememberedController;
  }

  function setConn(kind: ConnectionKind, phase: ConnectionPhase, message: string | null = null): void {
    if (kind === 'trainer') setTrainerConn({ phase, message });
    else setControllerConn({ phase, message });
  }

  function updateScanningKind(kind: ConnectionKind | null): void {
    scanningKindRef.current = kind;
    setScanningKind(kind);
  }

  function devicesFor(kind: ConnectionKind): FoundDevice[] {
    return kind === 'trainer' ? devicesRef.current : cdevicesRef.current;
  }

  function rememberDevice(kind: ConnectionKind, device: FoundDevice): void {
    const remembered = sanitizeRememberedDevice(
      device,
      kind === 'trainer' ? 'Remembered trainer' : 'Remembered controller',
    );
    if (!remembered) return;
    if (kind === 'trainer') {
      setRememberedTrainer(remembered);
      persistSettings({ rememberedTrainer: remembered });
    } else {
      setRememberedController(remembered);
      persistSettings({ rememberedController: remembered });
    }
    // No id/name in telemetry, ever — only that a device was remembered.
    track({
      type: 'settings.change', screen: stateRef.current.uiMode,
      action: kind === 'trainer' ? 'remembered_trainer' : 'remembered_controller',
      props: { kind },
    });
  }

  function cancelSetupWork(reason: SetupToken['cancelReason']): void {
    const tokens = [
      ...(activeTokenRef.current ? [activeTokenRef.current] : []),
      ...queuedTokensRef.current,
    ];
    for (const token of tokens) {
      if (!token.cancelled) {
        token.cancelled = true;
        token.cancelReason = reason;
      }
    }
    scanCancelRef.current?.();
  }

  function markInterruptedScan(exceptKinds: ConnectionKind[]): void {
    const scanning = scanningKindRef.current;
    if (scanning && !exceptKinds.includes(scanning) && !isKindConnected(scanning)) {
      setConn(
        scanning,
        devicesFor(scanning).length > 0 ? 'found' : 'notfound',
        'Scan interrupted.',
      );
    }
  }

  function enqueueSetup(token: SetupToken, run: () => Promise<void>): void {
    queuedTokensRef.current = new Set([...queuedTokensRef.current, token]);
    coordinatorChainRef.current = coordinatorChainRef.current
      .catch(() => undefined)
      .then(async () => {
        queuedTokensRef.current.delete(token);
        if (token.cancelled) return;
        activeTokenRef.current = token;
        try {
          await run();
        } catch {
          // Outcomes are handled per-device; never break the chain.
        } finally {
          if (activeTokenRef.current === token) activeTokenRef.current = null;
        }
      });
  }

  function requestSetup(
    kinds: ConnectionKind[],
    source: SetupSource,
    auto: boolean,
    strictRemembered = false,
  ): void {
    const action = kinds.length > 1 ? 'both' : (kinds[0] ?? 'both');
    if (auto && (activeTokenRef.current || queuedTokensRef.current.size > 0)) {
      track({
        type: 'ble.auto_connect', action, screen: stateRef.current.uiMode,
        outcome: 'skipped_busy', props: { source },
      });
      return;
    }
    if (!auto) {
      const disconnectedKinds = kinds.filter((kind) => !isKindConnected(kind));
      if (disconnectedKinds.length === 0) {
        for (const kind of kinds) setConn(kind, 'connected');
        track({
          type: 'ble.rescan', action, screen: stateRef.current.uiMode,
          outcome: 'skipped_connected', props: { source },
        });
        return;
      }
      kinds = disconnectedKinds;
      // Manual Scan clears manual-disconnect suppression and
      // restarts even while a scan is already running.
      for (const kind of kinds) {
        suppressionRef.current = clearAutoConnectSuppression(suppressionRef.current, kind);
      }
      markInterruptedScan(kinds);
      cancelSetupWork('superseded');
    }
    track({
      type: auto ? 'ble.auto_connect' : 'ble.rescan',
      action, screen: stateRef.current.uiMode, outcome: 'requested',
      props: { source, strictRemembered },
    });
    const token: SetupToken = {
      id: ++setupSeqRef.current,
      kinds,
      cancelled: false,
      cancelReason: null,
    };
    enqueueSetup(token, async () => {
      await runSetup(token, kinds, source, auto, strictRemembered);
    });
  }

  async function runSetup(
    token: SetupToken,
    kinds: ConnectionKind[],
    source: SetupSource,
    auto: boolean,
    strictRemembered: boolean,
  ): Promise<void> {
    // Sequential: trainer first, then controller, one scan at a time.
    // A failure on one never blocks trying the other.
    for (const kind of kinds) {
      if (token.cancelled) return;
      const outcome = await setupKind(kind, token, source, auto, strictRemembered);
      track({
        type: auto ? 'ble.auto_connect' : 'ble.rescan',
        action: kind, screen: stateRef.current.uiMode, outcome,
        props: { source, foundCount: devicesFor(kind).length },
      });
    }
  }

  async function setupKind(
    kind: ConnectionKind,
    token: SetupToken,
    source: SetupSource,
    auto: boolean,
    strictRemembered: boolean,
  ): Promise<SetupOutcome> {
    if (isKindConnected(kind)) {
      setConn(kind, 'connected');
      return 'skipped_connected';
    }
    if (auto && !shouldAutoConnect(kind, suppressionRef.current, false)) {
      setConn(kind, 'notfound', 'Disconnected.');
      return 'skipped_suppressed';
    }
    const maxAttempts = auto ? AUTO_CONNECT_MAX_ATTEMPTS : 1;
    let outcome: SetupOutcome = 'error';
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      outcome = await scanAndConnect(kind, token, source, attempt, strictRemembered);
      if (outcome !== 'connect_error' || attempt >= maxAttempts || token.cancelled) break;
      // Auto-connect retry once after a connect failure.
      track({
        type: 'ble.auto_connect', action: kind, screen: stateRef.current.uiMode,
        outcome: 'retry', props: { source, attempt },
      });
      await new Promise((resolve) => setTimeout(resolve, AUTO_CONNECT_RETRY_DELAY_MS));
      if (token.cancelled) return 'cancelled';
    }
    return outcome;
  }

  async function connectDevice(
    kind: ConnectionKind,
    device: FoundDevice,
    source: SetupSource,
  ): Promise<boolean> {
    track({
      type: 'ble.connect_request', action: kind, screen: stateRef.current.uiMode,
      props: {
        source,
        rssiBucket: device.rssi != null ? bucket(device.rssi, 10) : 0,
        rememberedMatch: rememberedFor(kind)?.id === device.id,
      },
    });
    if (kind === 'trainer') await core.connect(device);
    else await controller.connect(device);
    rememberDevice(kind, device);
    if (suppressionRef.current[kind]) {
      // Manual disconnect landed while connecting: honour it.
      if (kind === 'trainer') await core.disconnect().catch(() => {});
      else await controller.disconnect().catch(() => {});
      setConn(kind, 'notfound', 'Disconnected.');
      return false;
    }
    setConn(kind, 'connected');
    return true;
  }

  async function scanAndConnect(
    kind: ConnectionKind,
    token: SetupToken,
    source: SetupSource,
    attempt: number,
    strictRemembered: boolean,
  ): Promise<SetupOutcome> {
    if (isKindConnected(kind)) {
      setConn(kind, 'connected');
      return 'skipped_connected';
    }
    const remembered = rememberedFor(kind);
    if (kind === 'trainer') setDevices([]);
    else setCdevices([]);
    setConn(kind, 'searching');
    updateScanningKind(kind);
    track({
      type: 'ble.scan_request', action: kind, screen: stateRef.current.uiMode,
      outcome: 'started',
      props: { source, attempt, remembered: !!remembered, strictRemembered },
    });

    const candidates: FoundDevice[] = [];
    let scanError: Error | null = null;
    let firstPickableAt: number | null = null;
    const deadline = Date.now() + SCAN_TIMEOUT_MS;
    type ScanResult =
      | { kind: 'pick'; device: FoundDevice }
      | { kind: 'found' }
      | { kind: 'notfound' }
      | { kind: 'error' }
      | { kind: 'cancelled' }
      | { kind: 'connected' };
    let settle: (result: ScanResult) => void = () => {};
    const waitPromise = new Promise<ScanResult>((resolve) => {
      settle = resolve;
    });
    let settled = false;
    const settleOnce = (result: ScanResult) => {
      if (settled) return;
      settled = true;
      settle(result);
    };
    const check = () => {
      if (settled) return;
      // Connected by another path while this scan waited: settle now
      // instead of holding the scanning banner until timeout.
      if (isKindConnected(kind)) {
        settleOnce({ kind: 'connected' });
        return;
      }
      if (token.cancelled) {
        settleOnce({ kind: 'cancelled' });
        return;
      }
      if (scanError) {
        settleOnce({ kind: 'error' });
        return;
      }
      const pick = pickAutoConnectDevice(kind, candidates, remembered, { strictRemembered });
      const now = Date.now();
      if (pick && remembered && pick.id === remembered.id) {
        settleOnce({ kind: 'pick', device: pick });
      } else if (pick) {
        if (firstPickableAt === null) firstPickableAt = now;
        if (now - firstPickableAt >= SCAN_FOUND_GRACE_MS || now >= deadline) {
          settleOnce({ kind: 'pick', device: pick });
        }
      } else if (now >= deadline) {
        settleOnce(candidates.length > 0 ? { kind: 'found' } : { kind: 'notfound' });
      }
    };
    const interval = setInterval(check, 100);
    const cancelScanWait = () => settleOnce({ kind: 'cancelled' });
    scanCancelRef.current = cancelScanWait;
    const onDevice = (device: FoundDevice) => {
      const existing = candidates.findIndex((d) => d.id === device.id);
      if (existing >= 0) candidates[existing] = device;
      else candidates.push(device);
      const sorted = [...candidates].sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
      if (kind === 'trainer') setDevices(sorted);
      else setCdevices(sorted);
      if (!token.cancelled) setConn(kind, 'found');
      check();
    };
    const onError = (error: Error) => {
      scanError = error;
      check();
    };
    try {
      if (kind === 'trainer') await core.startScan(onDevice, onError);
      else await controller.startScan(onDevice, onError);
    } catch (err) {
      scanError = err instanceof Error ? err : new Error(String(err));
      check();
    }
    check();
    const result = await waitPromise;
    clearInterval(interval);
    if (scanCancelRef.current === cancelScanWait) scanCancelRef.current = null;
    if (scanningKindRef.current === kind) updateScanningKind(null);
    // Stop this scan before connecting / scanning the other device:
    // trainer and controller share one BleManager.
    if (kind === 'trainer') core.stopScan();
    else controller.stopScan();

    if (result.kind === 'connected') {
      setConn(kind, 'connected');
      return 'skipped_connected';
    }
    if (token.cancelled || result.kind === 'cancelled') return 'cancelled';
    if (result.kind === 'error') {
      setConn(kind, 'error', scanError?.message ?? 'Scan failed.');
      return 'error';
    }
    if (result.kind === 'notfound') {
      setConn(
        kind,
        'notfound',
        strictRemembered && remembered
          ? connectionGuidance(kind, 'notfound')
          : null,
      );
      return 'notfound';
    }
    if (result.kind === 'found') {
      setConn(
        kind,
        'found',
        strictRemembered && remembered
          ? `Found ${candidates.length} — tap one below.`
          : null,
      );
      return 'found';
    }
    setConn(kind, 'connecting');
    try {
      const connected = await connectDevice(kind, result.device, source);
      return connected ? 'connected' : 'cancelled';
    } catch (err) {
      if (token.cancelled) return 'cancelled';
      setConn(kind, 'error', err instanceof Error ? err.message : String(err));
      return 'connect_error';
    }
  }

  function requestManualConnect(kind: ConnectionKind, device: FoundDevice): void {
    suppressionRef.current = clearAutoConnectSuppression(suppressionRef.current, kind);
    markInterruptedScan([kind]);
    cancelSetupWork('superseded');
    const token: SetupToken = {
      id: ++setupSeqRef.current,
      kinds: [kind],
      cancelled: false,
      cancelReason: null,
    };
    enqueueSetup(token, async () => {
      if (isKindConnected(kind)) {
        setConn(kind, 'connected');
        return;
      }
      setConn(kind, 'connecting');
      try {
        await connectDevice(kind, device, 'manual');
      } catch (err) {
        if (!token.cancelled) {
          setConn(kind, 'error', err instanceof Error ? err.message : String(err));
        }
      }
    });
  }

  function stopScan(): void {
    const scanning = scanningKindRef.current;
    cancelSetupWork('stopped');
    core.stopScan();
    controller.stopScan();
    updateScanningKind(null);
    track({
      type: 'ble.rescan', action: scanning ?? 'both',
      screen: stateRef.current.uiMode, outcome: 'stopped',
    });
    if (scanning && !isKindConnected(scanning)) {
      setConn(
        scanning,
        devicesFor(scanning).length > 0 ? 'found' : 'notfound',
        'Scan stopped.',
      );
    }
  }

  async function disconnectKind(kind: ConnectionKind): Promise<void> {
    suppressionRef.current = suppressAutoConnect(suppressionRef.current, kind);
    markInterruptedScan([kind]);
    cancelSetupWork('disconnect');
    track({
      type: 'ble.disconnect_request', action: kind, screen: stateRef.current.uiMode,
    });
    setConn(kind, 'notfound', 'Disconnected.');
    if (kind === 'trainer') {
      await core.disconnect().catch(() => {});
      setDevices([]);
    } else {
      await controller.disconnect().catch(() => {});
      setCdevices([]);
    }
    setConn(kind, 'notfound', 'Disconnected.');
  }

  const ftpTrackRef = useRef<{ start: number; timer: ReturnType<typeof setTimeout> | null }>({
    start: 0, timer: null,
  });
  function changeFtp(next: number) {
    const value = clampFtp(next);
    if (!ftpTrackRef.current.timer) ftpTrackRef.current.start = ftp;
    if (ftpTrackRef.current.timer) clearTimeout(ftpTrackRef.current.timer);
    ftpTrackRef.current.timer = setTimeout(() => {
      ftpTrackRef.current.timer = null;
      if (value !== ftpTrackRef.current.start) {
        track({
          type: 'settings.change', screen: 'settings', action: 'ftp',
          props: { setting: 'ftp', direction: value > ftpTrackRef.current.start ? 'up' : 'down' },
        });
      }
    }, 2000);
    setFtp(value);
    persistSettings({ ftp: value });
  }

  function changeGearing(id: string) {
    setGearingId(id);
    persistSettings({ gearingId: id });
    void core.setGearing(id).catch(() => {});
    controller.setButtonMapping(id, buttonOverrides);
    track({ type: 'settings.change', screen: 'settings', action: 'gearing', props: { gearingId: id } });
  }
  function changeControllerKind(kind: ControllerKind) {
    setControllerKind(kind);
    persistSettings({ controllerKind: kind });
    track({ type: 'settings.change', screen: 'settings', action: 'controller_kind', props: { controllerKind: kind } });
  }
  function cycleButton(button: (typeof REMAPPABLE_BUTTONS)[number]['button']) {
    const current = resolveButtonAction(button, gearing, buttonOverrides);
    const next = { ...buttonOverrides, [button]: cycleButtonAction(current) };
    setButtonOverrides(next);
    persistSettings({ buttonOverrides: next });
    controller.setButtonMapping(gearingId, next);
  }
  function resetButtons() {
    setButtonOverrides({});
    persistSettings({ buttonOverrides: {} });
    controller.setButtonMapping(gearingId, {});
  }

  function saveProgram() {
    Keyboard.dismiss();
    const steps = parseWorkoutText(builderText);
    if (steps.length === 0) { setNotice('No valid steps.'); return; }
    const name = builderName.trim() || 'My Workout';
    const next = [...programs.filter((p) => p.name !== name), { name, steps }];
    setPrograms(next);
    setProgramName(name);
    persistSettings({ programs: next });
    track({
      type: 'workout.program_saved', screen: 'builder',
      props: { stepCount: steps.length, durationSec: workoutDurationSec(steps) },
    });
    setNotice(`Saved ${name} · ${formatClock(workoutDurationSec(steps))}`);
  }

  function selectMode(mode: UiMode) {
    Keyboard.dismiss();
    if (mode !== uiMode) {
      track({
        type: 'screen.view', screen: mode, action: 'tab',
        props: { fromScreen: uiMode, toScreen: mode },
      });
    }
    setUiMode(mode);
    setTimer(timerForNewMode());
  }

  // Intensity/difficulty trims (steppers + controller arrows).
  const prevIntensityRef = useRef(intensity);
  useEffect(() => {
    if (prevIntensityRef.current !== intensity) {
      track({
        type: 'settings.change', screen: uiMode, action: 'intensity',
        props: { setting: 'intensity', value: intensity },
      });
      prevIntensityRef.current = intensity;
    }
  }, [intensity, uiMode]);
  const prevDifficultyRef = useRef(difficulty);
  useEffect(() => {
    if (prevDifficultyRef.current !== difficulty) {
      track({
        type: 'settings.change', screen: uiMode, action: 'difficulty',
        props: { setting: 'difficulty', value: difficulty },
      });
      persistSettings({ difficulty });
      prevDifficultyRef.current = difficulty;
    }
  }, [difficulty, uiMode]);

  // ERG program step transitions + completion.
  const prevErgStepRef = useRef<{ index: number; finished: boolean }>({ index: 0, finished: false });
  useEffect(() => {
    const prev = prevErgStepRef.current;
    if (uiMode === 'erg' && ergPos.index !== prev.index && !ergPos.finished) {
      track({
        type: 'workout.step', screen: 'erg',
        props: {
          stepIndex: ergPos.index, stepCount: program.steps.length,
          percentFtp: ergPos.step?.percentFtp ?? 0, targetWatts: ergTarget,
          elapsedSec: elapsed,
        },
      });
    }
    if (uiMode === 'erg' && ergPos.finished && !prev.finished && elapsed > 0) {
      track({
        type: 'workout.complete', screen: 'erg',
        props: { stepCount: program.steps.length, elapsedSec: elapsed },
      });
    }
    prevErgStepRef.current = { index: ergPos.index, finished: ergPos.finished };
  }, [uiMode, ergPos.index, ergPos.finished, ergPos.step, ergTarget, elapsed, program.steps.length]);

  const builderSteps = useMemo(() => parseWorkoutText(builderText), [builderText]);

  const guidanceForKind = (kind: ConnectionKind): string | null => {
    const phase = kind === 'trainer' ? trainerPhase : controllerPhase;
    const conn = kind === 'trainer' ? trainerConn : controllerConn;
    const foundCount = kind === 'trainer' ? devices.length : cdevices.length;
    if (phase === 'connected') return null;
    if (conn.phase === 'connected' && phase === 'notfound') {
      return `${deviceKindLabel(kind)} disconnected.`;
    }
    if (conn.message && phase !== 'error') return conn.message;
    return connectionGuidance(kind, phase, conn.message, foundCount);
  };
  const connectionRow = (kind: ConnectionKind) => {
    const phase = kind === 'trainer' ? trainerPhase : controllerPhase;
    const foundCount = kind === 'trainer' ? devices.length : cdevices.length;
    const name = kind === 'trainer'
      ? (trainerConnected ? (snap.deviceName ?? 'Trainer') : 'Trainer')
      : (controllerConnected ? (csnap.deviceName ?? 'Ride controller') : 'Ride controller');
    return (
      <View style={styles.connectionRow} key={kind}>
        <View style={[styles.dot, { backgroundColor: phaseDot(phase) }]} />
        <Text style={styles.connectionRowText} numberOfLines={1}>
          {name} — {connectionPhaseLabel(phase, foundCount)}
        </Text>
      </View>
    );
  };
  // THE single Scan button (the rider, Dec 21, 2026): one tap scans for
  // trainer + controller and auto-connects both as detected. Rendered
  // on the main connection card and at the top of Settings devices —
  // never per-device, never two on screen at once.
  const scanButton = (source: SetupSource) => (
    <View style={styles.connectionButtonRow}>
      <Pressable accessibilityLabel="Scan for trainer and controller"
        style={styles.connectionButton}
        onPress={() => measurePress('scan-both', () => requestSetup(SCAN_KINDS, source, false))}>
        {bannerScanningKind ? <ActivityIndicator color="#FFFFFF" /> : null}
        <Text style={styles.primaryText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
          {bannerScanningKind ? `Scanning ${deviceKindLabel(bannerScanningKind).toLowerCase()}…` : 'Scan'}
        </Text>
      </Pressable>
      {bannerScanningKind ? (
        <Pressable accessibilityLabel="Stop scan" style={styles.stopScanButton}
          onPress={() => measurePress('stop-scan', stopScan)}>
          <Text style={styles.glassButtonText}>Stop</Text>
        </Pressable>
      ) : null}
    </View>
  );
  const deviceSettingsSection = (kind: ConnectionKind) => {
    const phase = kind === 'trainer' ? trainerPhase : controllerPhase;
    const connected = kind === 'trainer' ? trainerConnected : controllerConnected;
    const remembered = kind === 'trainer' ? rememberedTrainer : rememberedController;
    const found = kind === 'trainer' ? devices : cdevices;
    const label = deviceKindLabel(kind);
    const guidance = guidanceForKind(kind);
    const lastError = kind === 'trainer' ? snap.lastError : csnap.lastError;
    return (
      <View style={styles.deviceSection} key={kind}>
        <Text style={styles.deviceName}>
          {label}
          {kind === 'trainer' && trainerConnected && snap.deviceName ? ` · ${snap.deviceName}` : ''}
          {kind === 'controller' && csnap.handshakeOk ? ' · RideOn ✓' : ''}
        </Text>
        <Text style={styles.hint}>
          {connectionPhaseLabel(phase, found.length)}
          {remembered && !connected ? ` · ${remembered.name}` : ''}
        </Text>
        {kind === 'controller' && connected ? (
          <Text style={styles.hint}>
            Firmware: {csnap.firmwareVersion ?? 'not exposed over Bluetooth'}
            {'\n'}Battery: {csnap.batteryLevel != null ? `${csnap.batteryLevel}%` : 'not exposed over Bluetooth'}
          </Text>
        ) : null}
        {guidance ? <Text style={styles.hint}>{guidance}</Text> : null}
        {connected ? (
          <View style={styles.connectionButtonRow}>
            <Pressable accessibilityLabel={`Disconnect ${label}`} style={styles.secondaryButton}
              onPress={() => measurePress(`disconnect-${kind}`, () => void disconnectKind(kind))}>
              <Text style={styles.glassButtonText}>Disconnect {label}</Text>
            </Pressable>
          </View>
        ) : null}
        {found.map((device) => (
          <Pressable accessibilityLabel={`Connect ${label}`} key={device.id} style={styles.deviceCard}
            onPress={() => measurePress(`connect-${kind}`, () => requestManualConnect(kind, device))}>
            <Text style={styles.deviceName}>
              {device.name}{remembered?.id === device.id ? ' ✓' : ''}
            </Text>
            {device.rssi != null ? <Text style={styles.hint}>{device.rssi} dBm</Text> : null}
          </Pressable>
        ))}
        {lastError && !connected && phase === 'error' ? (
          <Text style={styles.errorText}>{lastError}</Text>
        ) : null}
      </View>
    );
  };
  const fwLock = lockStatus(csnap.firmwareVersion);
  // Warn only if buttons actually stop. Verified Ride V2 firmware
  // 1.3.0 kept working many days with no daily unlock, so firmware
  // alone must not trigger a lock warning.
  const showLockCard = controllerConnected && !lockCardDismissed &&
    csnap.needsUnlockHint;
  const lockCard = (detailed: boolean) => (
    <View style={styles.lockCard}>
      <Text style={styles.lockTitle}>
        {lockWarningTitle(csnap.firmwareVersion)}
      </Text>
      <Text style={styles.lockBody}>{lockWarningBody(csnap.firmwareVersion)}</Text>
      {UNLOCK_STEPS.map((step, i) => (
        <Text key={step} style={styles.lockStep}>{i + 1}. {step}</Text>
      ))}
      <Text style={styles.lockBody}>
        Then reconnect here. No daily repeat is verified as needed.
        {detailed && csnap.firmwareVersion ? ` Controller firmware: ${csnap.firmwareVersion}.` : ''}
        {detailed && !csnap.firmwareVersion ? ' Controller firmware: not exposed over Bluetooth.' : ''}
      </Text>
      {!detailed ? (
        <Pressable accessibilityLabel="Dismiss firmware lock warning"
          style={styles.lockDismiss}
          onPress={() => setLockCardDismissed(true)}>
          <Text style={styles.lockDismissText}>Buttons working — dismiss</Text>
        </Pressable>
      ) : null}
    </View>
  );
  const anyDisconnected = !trainerConnected || !controllerConnected;
  const stripExpanded = stripOverride ?? anyDisconnected;
  const ergDelta = power - ergTarget;
  const heroValue =
    uiMode === 'erg' ? (ergDelta === 0 ? '0' : `${ergDelta > 0 ? '+' : '−'}${Math.abs(ergDelta)}`) : `${power}`;
  const heroUnit = uiMode === 'erg' ? `WATTS VS TARGET ${ergTarget}W` : 'WATTS';
  const heroSub =
    uiMode === 'erg'
      ? ergPos.finished
        ? 'DONE'
        : `${power}W now · interval ${Math.min(ergPos.index + 1, program.steps.length)}/${program.steps.length}`
      : powerSamples.length > 5
        ? `avg ${avgPower} · max ${maxPower}`
        : `RESISTANCE ${gearResistance(snap.gear, gearing).toFixed(1)}%`;
  const selectedClimb = ROUTES.find((r) => r.id === selectedClimbId) ?? ROUTES[0]!;
  const ridingChrome = timer.running && uiMode !== 'road';

  // ERG programs (the rider, Dec 23 2026: "I don't see different programs
  // I can pick" — the old chips only rendered when the device strip
  // was collapsed, so in the usual disconnected setup state they were
  // invisible, and slice(0,3) hid Over-Unders + custom programs).
  // Now the top-right "ERG Programs" widget (always visible, every
  // mode) opens a sheet listing all presets + saved programs + the
  // custom builder; the ERG page keeps a compact current-program row.
  // Switching is disabled while running (no stray-tap reset) and
  // asks first when paused mid-workout.
  const openPrograms = () => {
    track({ type: 'screen.view', screen: 'builder', action: 'programs-open' });
    setNotice(null); setPlanView('list'); setPlanOpen(true);
  };
  const selectProgram = (p: WorkoutProgram) => {
    if (timer.running) return;
    if (p.name === programName) { setPlanOpen(false); setUiMode('erg'); return; }
    const apply = () => {
      track({ type: 'workout.program_select', screen: 'erg', props: { stepCount: p.steps.length, durationSec: workoutDurationSec(p.steps) } });
      setProgramName(p.name);
      setTimer(timerForNewMode());
      setPlanOpen(false);
      setUiMode('erg');
    };
    if (elapsed > 0 && uiMode === 'erg') {
      Alert.alert('Switch program?', `End ${program.name} and load ${p.name} from the start?`, [
        { text: 'Keep riding', style: 'cancel' },
        { text: 'Switch', style: 'destructive', onPress: apply },
      ]);
    } else apply();
  };
  // Compact current-program row on the ERG page; tap opens the sheet.
  const programRow = () => (
    <Pressable accessibilityLabel="Change ERG program" style={styles.cardHeadRow}
      onPress={() => measurePress('programs-open', openPrograms)}>
      <Text style={styles.cardLabel}>PROGRAM</Text>
      <Text style={styles.programRowValue} numberOfLines={1}>
        {program.name} · {formatClock(workoutDurationSec(program.steps))}
        {timer.running ? ` · ${formatClock(elapsed)} in` : ' · Change ›'}
      </Text>
    </Pressable>
  );
  // Programs sheet list: every preset + saved custom, then builder.
  const programsList = (
    <View style={styles.programList}>
      {timer.running ? (
        <Text style={styles.hint}>Workout running — pause to switch programs.</Text>
      ) : null}
      {[...TEMPLATES, ...programs].map((p) => {
        const selected = programName === p.name;
        const isCustom = programs.some((c) => c.name === p.name);
        return (
          <Pressable key={p.name} accessibilityLabel={`Program ${p.name}`}
            accessibilityState={{ selected, disabled: timer.running }}
            disabled={timer.running}
            style={({ pressed }) => [styles.programListRow,
              selected && styles.programCardSelected,
              timer.running && !selected && styles.programCardDimmed,
              pressed && styles.cogPressed]}
            onPress={() => selectProgram(p)}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.programListName, selected && styles.programNameSelected]} numberOfLines={1}>
                {selected ? '✓ ' : ''}{p.name}{isCustom ? '  ·  custom' : ''}
              </Text>
              <Text style={styles.programSub} numberOfLines={1}>
                {p.steps.length} steps · {Math.round(workoutDurationSec(p.steps) / 60)} min · peak {Math.max(...p.steps.map((s) => s.percentFtp))}% FTP
              </Text>
            </View>
            <Text style={styles.programListChevron}>{selected ? '' : '›'}</Text>
          </Pressable>
        );
      })}
      <Pressable accessibilityLabel="Build custom program" style={styles.programBuildRow}
        onPress={() => measurePress('builder-open', () => setPlanView('builder'))}>
        <Text style={styles.programBuildText}>＋ Build custom program</Text>
        <Text style={styles.programSub}>Write your own intervals, save it here</Text>
      </Pressable>
    </View>
  );

  // Consolidated gearing (the rider, Dec 23 2026): chainrings + cassette as
  // one widget of vertical discs — every bar the same narrow width,
  // height proportional to tooth count on a single scale (50T tallest),
  // tap a disc to shift. Cassette runs tall→short (34→11) like the
  // drive-side view of a real bike: big cog inboard. Clear divider
  // between rings and cassette. No "34x21" headline, no buttons.
  // Clickable in ALL three screens (the rider, Dec 23 2026): one shared
  // gear state — pick a gear in ERG and Free/Road show it selected.
  // In ERG the selection is recorded but sends nothing to the
  // trainer (target watts still rule; see TrainerCore.setGear), and
  // the widget looks identical to Free — never dimmed/disabled.
  // Same widget floats over the Road map (onMap), taps land on the
  // discs above the map layer.
  const gearingCard = (onMap = false) => {
    // Free and ERG gear widgets are exactly the same size in every
    // state (the rider, Dec 23 2026: "use the size from free"). Road
    // keeps its compact floating-over-map variant.
    const maxH = onMap ? 62 : 82;
    const maxTeeth = Math.max(...gearing.chainrings, ...gearing.cassette);
    const barH = (teeth: number) => Math.max(13, Math.round((teeth / maxTeeth) * maxH));
    const disc = (
      teeth: number, selected: boolean,
      label: string, onPress: () => void,
    ) => (
      <Pressable key={label} accessibilityLabel={label}
        accessibilityState={{ selected }}
        hitSlop={{ top: 8, bottom: 4, left: 1, right: 1 }}
        style={({ pressed }) => [styles.discColumn, pressed && styles.cogPressed]}
        onPress={onPress}>
        <View style={[styles.discBarArea, { height: maxH }]}>
          <View style={[
            styles.discBar,
            { height: barH(teeth), borderRadius: Math.min(7, Math.round(barH(teeth) / 3)) },
            selected
              ? (anyDisconnected && !onMap ? styles.discSelectedTint : styles.discSelected)
              : styles.discIdle,
          ]} />
        </View>
        <Text style={[styles.discLabel, selected && styles.discLabelSelected]} numberOfLines={1}>
          {teeth}
        </Text>
      </Pressable>
    );
    return (
      <View style={[styles.gearingCard, onMap && styles.glassOnMap]}>
        <View style={styles.discRow}>
          {gearing.chainrings.map((teeth, ring) => disc(
            teeth, snap.gear.frontIndex === ring,
            `Chainring ${teeth}T`,
            () => measurePress('ring-tap', () => void core.shiftFront(ring as 0 | 1).catch(() => {})),
          ))}
          <View style={[styles.discDivider, { height: maxH }]} />
          {gearing.cassette.map((cog, i) => ({ cog, i })).reverse().map(({ cog, i }) => disc(
            cog, snap.gear.rearIndex === i,
            `Gear ${gearLabel({ frontIndex: snap.gear.frontIndex, rearIndex: i }, gearing)}`,
            () => measurePress('gear-tap', () =>
              void core.setGear({ frontIndex: snap.gear.frontIndex, rearIndex: i }).catch(() => {})),
          ))}
        </View>
      </View>
    );
  };

  // Watts-only box beside a 2×2 grid of stat boxes (the rider, Dec 23
  // 2026): the watts number stays the biggest thing on screen, nothing
  // else crammed into its box; cadence/grade/etc each get their own.
  const wattsHud = (
    watts: number,
    cells: Array<{ label: string; value: string; valueColor?: string }>,
    onMap = false, dimmed = false,
  ) => (
    <View style={[styles.hudRow, dimmed && styles.dimmed]}>
      <View style={[styles.wattsBox, onMap && styles.glassOnMap]}>
        <View style={styles.wattsValueWrap}>
          <Text style={styles.wattsValue} numberOfLines={1}
            adjustsFontSizeToFit minimumFontScale={0.55}>{watts}</Text>
        </View>
        <Text style={styles.heroUnit}>WATTS</Text>
      </View>
      <View style={styles.hudGrid}>
        <View style={styles.metricsRow}>
          <Metric label={cells[0]!.label} value={cells[0]!.value} valueColor={cells[0]!.valueColor} onMap={onMap} />
          <Metric label={cells[1]!.label} value={cells[1]!.value} valueColor={cells[1]!.valueColor} onMap={onMap} />
        </View>
        <View style={styles.metricsRow}>
          <Metric label={cells[2]!.label} value={cells[2]!.value} valueColor={cells[2]!.valueColor} onMap={onMap} />
          <Metric label={cells[3]!.label} value={cells[3]!.value} valueColor={cells[3]!.valueColor} onMap={onMap} />
        </View>
      </View>
    </View>
  );

  const stepperCard = (
    label: string, value: string,
    onMinus: () => void, onPlus: () => void, minusLabel: string, plusLabel: string,
    onMap = false, wide = false,
  ) => (
    <View style={[styles.stepperCard, wide && styles.stepperCardWide, onMap && styles.glassOnMap]}>
      <View style={styles.stepperText}>
        <Text style={styles.stepperLabel} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.72}>{label}</Text>
        <Text style={styles.stepperValue} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>{value}</Text>
      </View>
      <Pressable accessibilityLabel={minusLabel} style={styles.stepperButton}
        onPress={() => measurePress('step-down', onMinus)}>
        <Text style={styles.stepperButtonText}>−</Text>
      </Pressable>
      <Pressable accessibilityLabel={plusLabel} style={styles.stepperButton}
        onPress={() => measurePress('step-up', onPlus)}>
        <Text style={styles.stepperButtonText}>+</Text>
      </Pressable>
    </View>
  );

  // Elevation preview for the selected climb: grade-colored profile
  // bars (same gradeColor language as the Road route line), summit /
  // start elevation labels, distance axis, key stats. Updates
  // instantly on row tap; pinned below the scrollable list.
  const elevationPreview = (route: BakedRoute) => {
    const pts = route.points;
    const segs = 72;
    const eles = pts.map((p) => p[2]);
    const minEle = Math.min(...eles);
    const summitEle = Math.max(...eles);
    const span = Math.max(1, summitEle - minEle);
    const bars: { heightPct: number; color: string }[] = [];
    for (let i = 0; i < segs; i++) {
      const a = Math.floor((i / segs) * pts.length);
      const b = Math.max(a + 1, Math.floor(((i + 1) / segs) * pts.length));
      let eleSum = 0;
      let gradeSum = 0;
      for (let j = a; j < b && j < pts.length; j++) {
        eleSum += pts[j]![2];
        gradeSum += pts[j]![3];
      }
      const n = Math.max(1, Math.min(b, pts.length) - a);
      const ele = eleSum / n;
      bars.push({
        heightPct: 5 + ((ele - minEle) / span) * 95,
        color: gradeColor(gradeSum / n),
      });
    }
    const distKm = route.distanceM / 1000;
    const stat = (label: string, value: string, color?: string) => (
      <View style={styles.previewStat}>
        <Text style={[styles.previewStatValue, color ? { color } : null]} numberOfLines={1}>{value}</Text>
        <Text style={styles.previewStatLabel}>{label}</Text>
      </View>
    );
    return (
      <View style={styles.previewCard}>
        <View style={styles.cardHeadRow}>
          <Text style={styles.previewTitle} numberOfLines={1}>
            {route.name}
          </Text>
          <Text style={styles.previewRegion} numberOfLines={1}>{route.region}</Text>
        </View>
        <View style={styles.previewStatsRow}>
          {stat('DISTANCE', `${distKm.toFixed(1)} km`)}
          {stat('GAIN', `${Math.round(route.gainM)} m`)}
          {stat('AVG GRADE', `${route.avgGradePercent.toFixed(1)}%`, gradeColor(route.avgGradePercent))}
          {stat('MAX GRADE', `${route.maxGradePercent.toFixed(1)}%`, gradeColor(route.maxGradePercent))}
        </View>
        <View style={styles.previewEleRow}>
          <Text style={styles.previewAxisLabel}>start {Math.round(pts[0]![2])} m</Text>
          <Text style={styles.previewAxisLabel}>summit {Math.round(summitEle)} m</Text>
        </View>
        <View style={styles.previewChart}>
          {bars.map((bar, i) => (
            <View key={i} style={[styles.previewBar, {
              height: `${bar.heightPct}%`,
              backgroundColor: bar.color,
            }]} />
          ))}
        </View>
        <View style={styles.previewEleRow}>
          <Text style={styles.previewAxisLabel}>0</Text>
          <Text style={styles.previewAxisLabel}>{(distKm / 2).toFixed(1)} km</Text>
          <Text style={styles.previewAxisLabel}>{distKm.toFixed(1)} km</Text>
        </View>
      </View>
    );
  };

  const powerChart = () => {
    const bars = 44;
    const vals: number[] = [];
    for (let i = 0; i < bars; i++) {
      const idx = powerSamples.length
        ? Math.floor((i / bars) * powerSamples.length)
        : -1;
      vals.push(idx >= 0 ? powerSamples[Math.min(idx, powerSamples.length - 1)]! : 0);
    }
    const peak = Math.max(100, ...vals);
    return (
      <View style={styles.chartRow}>
        {vals.map((v, i) => (
          <View key={i} style={[styles.chartBar, { height: `${Math.max(4, (v / peak) * 100)}%` }]} />
        ))}
      </View>
    );
  };

  const builderContent = (
    <View style={styles.builderBody}>
      {!keyboardOpen ? (<>
      <View style={styles.chipRow}>
        {TEMPLATES.map((t) => (
          <Pressable key={t.name} accessibilityLabel="Template" style={styles.chip}
            onPress={() => {
              track({ type: 'workout.template_select', screen: 'builder', props: { stepCount: t.steps.length, durationSec: workoutDurationSec(t.steps) } });
              setBuilderName(t.name); setBuilderText(serializeWorkout(t.steps));
            }}>
            <Text style={styles.chipText} numberOfLines={1}>{t.name}</Text>
          </Pressable>
        ))}
      </View>
      <View style={styles.blocksRow}>
        {builderSteps.map((step, i) => (
          <View key={i} style={[styles.block, {
            flex: step.durationSec,
            height: 5 + step.percentFtp * 0.22,
            backgroundColor: VIOLET,
          }]} />
        ))}
      </View>
      <Text style={styles.hint} numberOfLines={1}>
        {builderSteps.length} steps · {formatClock(workoutDurationSec(builderSteps))} · FTP {ftp}W
      </Text>
      </>) : null}
      <TextInput accessibilityLabel="Workout name" style={styles.nameInput} returnKeyType="done"
        onSubmitEditing={() => Keyboard.dismiss()}
        value={builderName} onChangeText={setBuilderName} placeholder="Workout name" placeholderTextColor={MUTED} />
      <TextInput accessibilityLabel="Workout steps" style={styles.builderInput} multiline
        value={builderText} onChangeText={setBuilderText}
        placeholder={'- 5m 55%\n\n6x\n- 3m 105% 95rpm\n- 2m 55%'} placeholderTextColor={MUTED} />
      <Text style={styles.hint} numberOfLines={1}>- 3m 105% 95rpm · 6x = repeat</Text>
      {notice ? <Text style={styles.notice} numberOfLines={1}>{notice}</Text> : null}
      <Pressable accessibilityLabel="Save program" style={styles.primaryButton} onPress={saveProgram}>
        <Text style={styles.primaryText}>Save</Text>
      </Pressable>
      {programs.length ? (
        <View style={styles.chipRow}>
          {programs.slice(0, 4).map((p) => (
            <Pressable key={p.name} accessibilityLabel="Saved program"
              style={[styles.chip, styles.chipSmall, programName === p.name && styles.chipActive]}
              onPress={() => {
                track({ type: 'workout.program_select', screen: 'builder', props: { stepCount: p.steps.length, durationSec: workoutDurationSec(p.steps) } });
                setProgramName(p.name); setBuilderName(p.name); setBuilderText(serializeWorkout(p.steps));
              }}>
              <Text style={styles.chipText} numberOfLines={1}>{p.name}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );

  return (
    <View style={styles.container}>
      <StatusBar style="light" />
      <Animated.View style={[styles.home, {
        transform: [{ scale: sheetAnim.interpolate({ inputRange: [0, 1], outputRange: [1, 0.94] }) }],
        opacity: sheetAnim.interpolate({ inputRange: [0, 1], outputRange: [1, 0.55] }),
      }]}>
      <Pressable style={styles.page} onPress={() => Keyboard.dismiss()}>
        {/* Top bar (the rider, Dec 23 2026): title gone. Left widget =
            trainer + controller connection (tap: connect both /
            stop scan / settings when connected). Right widget =
            ERG Programs sheet. One compact 54pt row replaces the
            old title + device strip + scan panel (~92-184pt). */}
        <View style={styles.topBar}>
          <Pressable accessibilityLabel={bannerScanningKind ? 'Stop scan' : anyDisconnected ? 'Connect trainer and controller' : 'Devices and settings'}
            style={({ pressed }) => [styles.topWidget, styles.topWidgetLeft, pressed && styles.cogPressed]}
            onPress={() => measurePress('top-connect', () => {
              if (bannerScanningKind) stopScan();
              else if (anyDisconnected) requestSetup(SCAN_KINDS, 'manual', false);
              else openSettings();
            })}>
            <View style={styles.topWidgetHead}>
              <View style={[styles.dot, { backgroundColor: phaseDot(trainerPhase) }]} />
              <Text style={[styles.topDevice, trainerConnected && styles.topDeviceOn]} numberOfLines={1}>
                Trainer
              </Text>
              <View style={[styles.dot, { backgroundColor: phaseDot(controllerPhase) }]} />
              <Text style={[styles.topDevice, controllerConnected && styles.topDeviceOn]} numberOfLines={1}>
                Controller
              </Text>
              <View style={{ flex: 1 }} />
              <Pressable accessibilityLabel="Settings" hitSlop={{ top: 14, bottom: 14, left: 10, right: 10 }}
                onPress={() => measurePress('settings-open', openSettings)}>
                <Text style={styles.topGear}>⚙</Text>
              </Pressable>
            </View>
            <Text style={[styles.topWidgetSub, (bannerScanningKind || anyDisconnected) && styles.topWidgetAction]}
              numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.85}>
              {bannerScanningKind
                ? `Scanning ${bannerScanningKind} · tap to stop`
                : !anyDisconnected
                  ? `Connected · FTP ${ftp}W`
                  : trainerConnected || controllerConnected
                    ? `${trainerConnected ? 'Trainer' : 'Controller'} connected · Connect ›`
                    : 'Tap to connect both ›'}
            </Text>
          </Pressable>
          <Pressable accessibilityLabel="ERG Programs"
            style={({ pressed }) => [styles.topWidget, styles.topWidgetRight,
              timer.running && styles.topWidgetDimmed, pressed && styles.cogPressed]}
            onPress={() => measurePress('programs-open', openPrograms)}>
            <Text style={styles.topWidgetTitle} numberOfLines={1}
              adjustsFontSizeToFit minimumFontScale={0.85}>ERG Programs</Text>
            <Text style={styles.topWidgetSub} numberOfLines={1}
              adjustsFontSizeToFit minimumFontScale={0.8}>
              {timer.running ? `${program.name} · running` : `${program.name} ›`}
            </Text>
          </Pressable>
        </View>

        {!ridingChrome ? (
        <View style={styles.selector}>
          {SOURCES.map((source) => (
            <Pressable key={source.key} accessibilityLabel={`Mode ${source.label}`}
              accessibilityState={{ selected: uiMode === source.key }}
              style={[styles.selectorButton, uiMode === source.key && (anyDisconnected ? styles.selectorActiveTint : styles.selectorActive)]}
              onPress={() => measurePress('mode', () => selectMode(source.key))}>
              <Text style={[styles.selectorText, uiMode === source.key && (anyDisconnected ? styles.selectorTextTint : styles.selectorTextActive)]}
                numberOfLines={1}>{source.label}</Text>
            </Pressable>
          ))}
        </View>
        ) : null}

        {showLockCard ? lockCard(false) : null}

        {uiMode === 'road' ? (
          <>
            <View style={styles.cardHeadRow}>
              <Text style={styles.cardLabel}>CLIMBS</Text>
              <Text style={styles.gearEcho}>AVG GRADE</Text>
            </View>
            <View style={styles.climbListWrap}>
              <ScrollView ref={climbListRef} style={styles.climbListScroll}
                showsVerticalScrollIndicator={true} indicatorStyle="white"
                nestedScrollEnabled={true}
                onScroll={onClimbScroll} scrollEventThrottle={16}>
                {ROUTES.map((route, idx) => {
                  const selected = route.id === selectedClimbId;
                  return (
                    <Pressable key={route.id} accessibilityLabel={`Select ${route.name}`}
                      accessibilityState={{ selected }}
                      style={({ pressed }) => [styles.routeRow,
                        idx > 0 && styles.routeRowDivider,
                        selected && styles.routeRowSelected,
                        pressed && styles.cogPressed]}
                      onPress={() => measurePress('climb-select', () => setSelectedClimbId(route.id))}>
                      <View style={[styles.routeAccent, selected && styles.routeAccentOn]} />
                      <View style={{ flex: 1 }}>
                        <Text style={[styles.routeName, selected && styles.routeNameSelected]} numberOfLines={1}>
                          {route.name}
                        </Text>
                        <Text style={[styles.routeSub, selected && styles.routeSubSelected]} numberOfLines={1}>
                          {(route.distanceM / 1000).toFixed(1)} km · {Math.round(route.gainM)} m gain · max {route.maxGradePercent.toFixed(1)}%
                        </Text>
                      </View>
                      <Text style={[styles.routeGrade, {
                        color: gradeColor(route.avgGradePercent),
                        opacity: selected ? 1 : 0.65,
                      }]}>
                        {route.avgGradePercent.toFixed(1)}%
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
              {climbFade.top ? <ClimbListFade edge="top" /> : null}
              {climbFade.bottom ? <ClimbListFade edge="bottom" /> : null}
            </View>
            {elevationPreview(selectedClimb)}
            <View style={styles.bottomRow}>
              {stepperCard('DIFFICULTY', `${difficulty}%`,
                () => setDifficulty((d) => clampDifficulty(d - 5)),
                () => setDifficulty((d) => clampDifficulty(d + 5)),
                'Difficulty down', 'Difficulty up', false, true)}
              <Pressable accessibilityLabel={`Start ${selectedClimb.name}`}
                style={[styles.startPink, anyDisconnected && styles.startSecondary]}
                onPress={() => measurePress('route-start', () => startRoute(selectedClimb))}>
                <Text style={styles.primaryText} numberOfLines={1}>
                  {roadStartButtonLabel()}
                </Text>
              </Pressable>
            </View>
          </>
        ) : (
          <>
            {uiMode === 'erg' ? (<>
            <View style={[styles.heroShort, stripExpanded && !ridingChrome && styles.heroShortCompact,
              anyDisconnected && styles.dimmed]}>
              <View style={[styles.heroShortValueWrap, stripExpanded && !ridingChrome && styles.heroShortValueWrapCompact]}>
                <Text style={[styles.heroShortValue, stripExpanded && !ridingChrome && styles.heroShortValueCompact,
                  { color: Math.abs(ergDelta) <= 5 ? '#4ADE80' : ergDelta < 0 ? '#FBBF24' : '#FB923C' }]}
                  numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.55}>{heroValue}</Text>
              </View>
              <View style={styles.heroShortMeta}>
                <Text style={styles.heroUnit} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>{heroUnit}</Text>
                <Text style={styles.heroSub} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>{heroSub}</Text>
              </View>
            </View>

            <View style={[styles.metricsRow, anyDisconnected && styles.dimmed]}>
              <Metric label="Watts" value={`${power}`} compact={stripExpanded} />
              <Metric label="Cadence" value={`${cadence}`} compact={stripExpanded} />
              <Metric label="Left" value={ergPos.finished ? '0:00' : formatClock(ergPos.remainingSec)} compact={stripExpanded} />
            </View>
            </>) : wattsHud(power, [
              { label: 'Cadence', value: `${cadence}` },
              { label: 'km/h', value: speed.toFixed(1) },
              { label: 'Time', value: formatClock(elapsed) },
              { label: 'Avg', value: powerSamples.length > 5 ? `${avgPower}` : '—' },
            ], false, anyDisconnected)}

            {uiMode === 'free' ? (
              <View style={[styles.card, styles.contentCard, anyDisconnected && styles.dimmed]}>
                <View style={styles.cardHeadRow}>
                  <Text style={styles.cardLabel}>POWER · LAST 10 MIN</Text>
                  <Text style={styles.gearEcho}>{powerSamples.length > 5 ? `${avgPower}W avg` : '—'}</Text>
                </View>
                {powerChart()}
              </View>
            ) : (
              <View style={[styles.card, styles.contentCard]}>
                {programRow()}
                <View style={[styles.blocksRow, styles.ergBlocksRow]}>
                  {program.steps.map((step, i) => (
                    <View key={i} style={[styles.block, styles.ergBlock, {
                      // sqrt duration: short intervals stay wide enough
                      // to read; playhead below keeps true time scale.
                      flex: Math.sqrt(step.durationSec),
                      height: `${Math.min(100, 30 + step.percentFtp * 0.66)}%`,
                      backgroundColor: i < ergPos.index ? 'rgba(74,222,128,0.9)' : i === ergPos.index ? '#facc15' : 'rgba(96,165,250,0.5)',
                    }, i === ergPos.index && styles.ergBlockCurrent]} />
                  ))}
                </View>
                <View style={styles.playheadTrack}>
                  <View style={[styles.playheadFill, {
                    width: `${Math.min(100, (elapsed / Math.max(1, workoutDurationSec(program.steps))) * 100)}%`,
                  }]} />
                </View>
                <View style={styles.cardHeadRow}>
                  <Text style={styles.hint} numberOfLines={1}>
                    {ergPos.finished ? 'Done' : `Next ${ergPos.next ? `${targetWattsForStep(ergPos.next, ftp, intensity)}W · ${formatClock(ergPos.next.durationSec)}` : 'finish'}`}
                  </Text>
                  <Text style={styles.hint} numberOfLines={1}>
                    {ergPos.finished ? '' : `${formatClock(ergPos.remainingSec)} left`}
                  </Text>
                </View>
                <View style={styles.skipRow}>
                  <Pressable accessibilityLabel="Previous segment" disabled={elapsed === 0}
                    style={[styles.skipButton, elapsed === 0 && styles.skipDisabled]}
                    onPress={() => measurePress('skip-prev', () => skipSegment(-1))}>
                    <Text style={styles.skipText} numberOfLines={1}>‹ Prev</Text>
                  </Pressable>
                  <Pressable accessibilityLabel="Next segment" disabled={ergPos.finished}
                    style={[styles.skipButton, ergPos.finished && styles.skipDisabled]}
                    onPress={() => measurePress('skip-next', () => skipSegment(1))}>
                    <Text style={styles.skipText} numberOfLines={1}>Next ›</Text>
                  </Pressable>
                </View>
              </View>
            )}

            {/* ERG buttons (TRIM / reset / Start) sit ABOVE the gear
                widget so the gear widget pins to the bottom exactly
                like Free (the rider, Dec 23 2026). Reorder only — the
                flex chart card absorbs the same total height, so
                ERG and Free bottoms align and nothing cramps. */}
            {uiMode === 'free' ? null : (
              <View style={styles.bottomRow}>
                {stepperCard('TRIM', `${intensity}%`,
                  () => setIntensity((i) => clampIntensity(i - 5)),
                  () => setIntensity((i) => clampIntensity(i + 5)),
                  'Intensity down', 'Intensity up')}
                <Pressable accessibilityLabel="Reset clock" style={styles.resetButton} onPress={resetClock}>
                  <Text style={styles.resetText}>↺</Text>
                </Pressable>
                <Pressable accessibilityLabel="Start pause resume"
                  style={[styles.startPink, styles.startPinkNarrow, anyDisconnected && !timer.running && styles.startSecondary]}
                  onPress={toggleRunning}>
                  <Text style={styles.primaryText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
                    {timerButtonLabel(timer)}
                  </Text>
                </Pressable>
              </View>
            )}

            {gearingCard()}
          </>
        )}
      </Pressable>
      </Animated.View>

      {uiMode === 'road' && selectedRoute && rideState ? (
        <View style={styles.rideOverlay}>
          <RoadMapView
            route={selectedRoute}
            follow={cameraFollow}
            onFollowChange={setCameraFollow}
            recenterNonce={recenterNonce}
            view={{
              lon: rideState.lon,
              lat: rideState.lat,
              bearingDeg: rideState.bearingDeg,
              speedKmh: rideState.speedMps * 3.6,
              gradePercent: rideState.gradePercent,
            }}
          />
          <View style={styles.rideChrome}>
            <View style={[styles.rideBanner, styles.glassOnMap]}>
              <View style={{ flex: 1 }}>
                <Text style={styles.rideBannerTitle} numberOfLines={1}>
                  {selectedRoute.name}{rideState.leg > 1 ? ` · Leg ${rideState.leg} ${rideState.direction === -1 ? '↩ return' : '↪ out'}` : ''}
                </Text>
                <Text style={styles.rideBannerSub} numberOfLines={1}>
                  {`${((rideState.direction === 1
                      ? Math.max(0, selectedRoute.distanceM - rideState.distanceM)
                      : Math.max(0, rideState.distanceM)) / 1000).toFixed(1)} km to ${rideState.direction === 1 ? 'turnaround' : 'start'} · ${(rideState.traveledM / 1000).toFixed(1)} km ridden · ${Math.round(rideState.gainM)} m climbed`}
                </Text>
              </View>
              <Pressable accessibilityLabel="Exit route" style={styles.exitButton}
                onPress={() => measurePress('route-exit', () => {
                  if (rideState.elapsedSec > 10) {
                    Alert.alert('Exit ride?', 'End this climb?', [
                      { text: 'Keep riding', style: 'cancel' },
                      { text: 'Exit', style: 'destructive', onPress: exitRoute },
                    ]);
                  } else exitRoute();
                })}>
                <Text style={styles.exitText}>Exit</Text>
              </Pressable>
            </View>

            {wattsHud(running ? ridePower : power, [
              { label: 'Cadence', value: `${cadence}` },
              { label: 'Grade', value: `${rideState.gradePercent >= 0 ? '' : '−'}${Math.abs(rideState.gradePercent).toFixed(1)}%`,
                valueColor: gradeColor(rideState.gradePercent) },
              { label: 'km/h', value: (rideState.speedMps * 3.6).toFixed(1) },
              { label: 'Time', value: formatClock(Math.round(rideState.elapsedSec)) },
            ], true)}

            <View style={{ flex: 1 }} />
            {cameraFollow === 'free' ? (
              // Only while follow is paused (map dragged). Own row
              // in the chrome flow, right-aligned with a clear gap
              // above the gear card — never overlapped by it.
              <View style={styles.recenterRow}>
                <Pressable
                  accessibilityLabel="Recenter camera on rider"
                  accessibilityRole="button"
                  style={({ pressed }) => [styles.recenterButton, pressed && styles.recenterPressed]}
                  onPress={() => {
                    setCameraFollow('following');
                    setRecenterNonce((n) => n + 1);
                  }}
                >
                  <Text style={styles.recenterGlyph}>⌖</Text>
                  <Text style={styles.recenterText}>Recenter</Text>
                </Pressable>
              </View>
            ) : null}
            {gearingCard(true)}
            <View style={styles.bottomRow}>
              {stepperCard('DIFFICULTY', `${difficulty}%`,
                () => setDifficulty((d) => clampDifficulty(d - 5)),
                () => setDifficulty((d) => clampDifficulty(d + 5)),
                'Difficulty down', 'Difficulty up', true, true)}
              <Pressable accessibilityLabel="Start pause ride" style={[styles.startPink, styles.startPinkNarrow]}
                onPress={() => measurePress('ride-toggle', () => {
                  toggleRunning();
                })}>
                <Text style={styles.primaryText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
                  {timerButtonLabel(timer)}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}

      {planOpen ? (
        <View style={styles.sheetOverlay}>
          <Pressable accessibilityLabel="Close programs" style={styles.sheetBackdropFill}
            onPress={() => { Keyboard.dismiss(); setPlanOpen(false); }} />
          <View style={[styles.sheet, planView === 'list' && { height: '64%' }]}>
            <View style={styles.sheetGrabZone}>
              <View style={styles.grabber} />
              <View style={styles.sheetHeaderRow}>
                <Text style={styles.sheetTitle}>
                  {planView === 'builder' ? 'Custom Program' : 'ERG Programs'}
                </Text>
                <Pressable accessibilityLabel="Close programs" style={styles.doneButton}
                  onPress={() => { Keyboard.dismiss(); setPlanOpen(false); }}>
                  <Text style={styles.doneText}>Close</Text>
                </Pressable>
              </View>
            </View>
            <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
              <View style={styles.planBody}>
                {planView === 'list' ? programsList : (<>
                  <Pressable accessibilityLabel="Back to programs" style={styles.programBackRow}
                    onPress={() => { Keyboard.dismiss(); setPlanView('list'); }}>
                    <Text style={styles.programBackText}>‹ All programs</Text>
                  </Pressable>
                  {builderContent}
                </>)}
              </View>
            </KeyboardAvoidingView>
          </View>
        </View>
      ) : null}
      {sheetMounted ? (
        <View style={styles.sheetOverlay} pointerEvents="box-none">
          <Animated.View style={[styles.sheetBackdrop, { opacity: sheetAnim }]}>
            <Pressable accessibilityLabel="Close settings" style={{ flex: 1 }} onPress={closeSettings} />
          </Animated.View>
          {/* SETTINGS SHEET START - scrolling allowed inside sheet only */}
          <Animated.View style={[styles.sheet, {
            transform: [{ translateY: sheetAnim.interpolate({ inputRange: [0, 1], outputRange: [760, 0] }) }],
          }]}>
            <View style={styles.sheetGrabZone} {...sheetPan.panHandlers}>
              <View style={styles.grabber} />
              <View style={styles.sheetHeaderRow}>
                <Text style={styles.sheetTitle}>Settings</Text>
                <Pressable accessibilityLabel="Done" style={styles.doneButton} onPress={closeSettings}>
                  <Text style={styles.doneText}>Done</Text>
                </Pressable>
              </View>
            </View>
            <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
              <ScrollView ref={settingsScrollRef} contentContainerStyle={styles.sheetScroll} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled" directionalLockEnabled scrollEnabled={!pagerLocked}>
            <Text style={styles.deviceName}>FTP</Text>
            <View style={styles.stepperRow}>
              <Pressable accessibilityLabel="FTP down" style={styles.stepButton} onPress={() => changeFtp(ftp - 5)}>
                <Text style={styles.stepText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>− 5W</Text>
              </Pressable>
              <TextInput
                accessibilityLabel="FTP watts"
                style={styles.ftpInput}
                keyboardType="number-pad" returnKeyType="done" onSubmitEditing={() => Keyboard.dismiss()}
                value={String(ftp)}
                onChangeText={(t) => { const n = Number(t); if (Number.isFinite(n) && t) changeFtp(n); }}
              />
              <Pressable accessibilityLabel="FTP up" style={styles.stepButton} onPress={() => changeFtp(ftp + 5)}>
                <Text style={styles.stepText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>+ 5W</Text>
              </Pressable>
            </View>
            <Text style={styles.deviceName}>Devices</Text>
            {scanButton('settings')}
            {deviceSettingsSection('trainer')}
            {deviceSettingsSection('controller')}

            <Text style={styles.deviceName}>Gearing</Text>
            <View style={styles.diagnosticCard}>
              {GEARING_PRESETS.map((preset) => {
                const selected = preset.id === gearingId;
                return (
                  <Pressable key={preset.id} accessibilityLabel={`Gearing ${preset.name}`}
                    accessibilityState={{ selected }}
                    style={[styles.connectionRow, selected && styles.gearingRowSelected]}
                    onPress={() => measurePress('gearing-select', () => changeGearing(preset.id))}>
                    <Text style={[styles.checklistMark, selected && styles.checklistSeen]}>
                      {selected ? '✓' : '○'}
                    </Text>
                    <Text style={styles.connectionRowText} numberOfLines={1}>
                      {preset.name}
                    </Text>
                    <Text style={styles.hint}>{presetSummary(preset)}</Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={styles.deviceName}>Controller</Text>
            <View style={styles.chipRow}>
              {CONTROLLER_KINDS.map((kind) => (
                <Pressable key={kind.id} accessibilityLabel={`Controller ${kind.label}`}
                  accessibilityState={{ selected: controllerKind === kind.id }}
                  style={[styles.chip, controllerKind === kind.id && styles.chipActive]}
                  onPress={() => changeControllerKind(kind.id)}>
                  <Text style={styles.chipText}>{kind.label}</Text>
                </Pressable>
              ))}
            </View>
            <Text style={styles.hint}>
              Click/Play use the same protocol; not yet verified on hardware.
            </Text>
            <Text style={styles.deviceName}>Button mapping</Text>
            <Text style={styles.hint}>Tap a row to cycle its action.</Text>
            <View style={styles.diagnosticCard}>
              {REMAPPABLE_BUTTONS.map(({ button, label }) => {
                const actionId = resolveButtonAction(button, gearing, buttonOverrides);
                const actionLabel = BUTTON_ACTIONS.find((a) => a.id === actionId)?.label ?? actionId;
                const custom = buttonOverrides[button] != null;
                return (
                  <Pressable key={button} accessibilityLabel={`Remap ${label}, currently ${actionLabel}`}
                    style={styles.connectionRow}
                    onPress={() => measurePress('button-remap', () => cycleButton(button))}>
                    <Text style={styles.connectionRowText}>{label}</Text>
                    <Text style={[styles.hint, custom && styles.remapCustom]}>
                      {actionLabel}{custom ? ' · custom' : ''} ›
                    </Text>
                  </Pressable>
                );
              })}
              <Pressable accessibilityLabel="Reset button mapping" style={styles.secondaryButton}
                onPress={resetButtons}>
                <Text style={styles.glassButtonText}>Reset mapping</Text>
              </Pressable>
            </View>
            <Text style={styles.deviceName}>Buttons</Text>
            <View style={styles.diagnosticCard}>
              {SHIFT_CHECKLIST.map((item) => {
                const seen = csnap.seenButtons.includes(item.button);
                const pressedNow = csnap.pressed.includes(item.button);
                return (
                  <View style={styles.connectionRow} key={item.button}>
                    <Text style={[styles.checklistMark, seen && styles.checklistSeen]}>
                      {seen ? '✓' : '○'}
                    </Text>
                    <Text style={styles.connectionRowText}>
                      {item.label} → {BUTTON_ACTIONS.find((a) => a.id === resolveButtonAction(item.button, gearing, buttonOverrides))?.label}{pressedNow ? ' ●' : ''}
                    </Text>
                  </View>
                );
              })}
              <Text style={styles.hint}>
                Last {csnap.lastButton ?? '—'} · {csnap.eventCount} events
              </Text>
              <Pressable accessibilityLabel="Reset button checklist" style={styles.secondaryButton}
                onPress={() => {
                  track({ type: 'ui.button_diagnostic', screen: 'settings', action: 'reset' });
                  controller.resetButtonDiagnostics();
                }}>
                <Text style={styles.glassButtonText}>Reset</Text>
              </Pressable>
            </View>
            {controllerConnected && csnap.needsUnlockHint ? lockCard(true) : null}
            {controllerConnected && fwLock === 'pre-lock' ? (
              <Text style={styles.hint}>
                Controller firmware {csnap.firmwareVersion} — before 1.3. Avoid firmware updates you do not need.
              </Text>
            ) : null}
                <Text style={styles.version}>{versionLine()}</Text>
              </ScrollView>
            </KeyboardAvoidingView>
          </Animated.View>
          {/* SETTINGS SHEET END */}
        </View>
      ) : null}
    </View>
  );
}

// Climb-list edge fade: stacked alpha strips = gradient (no
// linear-gradient dep). Inset 1pt so it never paints over the
// container border; corner radius matches the inner border curve.
// Rendered only when that edge actually cuts content off.
// Top fade can be strong (it covers already-cut content); bottom
// fade stays gentle so the peek row's title — the scroll hint —
// stays readable and only its bottom edge melts into the border.
const CLIMB_FADE_TOP = [0.62, 0.42, 0.24, 0.12, 0.04] as const;
const CLIMB_FADE_BOTTOM = [0.02, 0.05, 0.12, 0.22, 0.36] as const;
function ClimbListFade({ edge }: { edge: 'top' | 'bottom' }) {
  const alphas = edge === 'top' ? CLIMB_FADE_TOP : CLIMB_FADE_BOTTOM;
  return (
    <View pointerEvents="none"
      style={edge === 'top' ? styles.climbListFadeTop : styles.climbListFadeBottom}>
      {alphas.map((a) => (
        <View key={a} style={{ flex: 1, backgroundColor: `rgba(11,11,18,${a})` }} />
      ))}
    </View>
  );
}

function Metric({ label, value, valueColor, onMap, compact }: {
  label: string; value: string; valueColor?: string; onMap?: boolean; compact?: boolean;
}) {
  return (
    <View style={[styles.metric, onMap && styles.glassOnMap, compact && styles.metricCompact]}>
      <Text style={[styles.metricValue, valueColor ? { color: valueColor } : null]}
        numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>{value}</Text>
      <Text style={styles.metricLabel}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0B0B12' },
  home: { flex: 1 },
  page: { flex: 1, paddingHorizontal: 16, paddingTop: 54, paddingBottom: 20, gap: 10 },
  sheetOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  sheetBackdrop: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(4,4,10,0.45)' },
  sheet: {
    position: 'absolute', left: 10, right: 10, bottom: 10, height: '88%',
    borderRadius: 30, backgroundColor: 'rgba(22,22,34,0.88)',
    borderColor: GLASS_BORDER, borderWidth: 1, overflow: 'hidden',
  },
  sheetGrabZone: { paddingTop: 10, paddingHorizontal: 20, paddingBottom: 6 },
  grabber: { alignSelf: 'center', width: 44, height: 5, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.35)' },
  sheetHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 },
  sheetTitle: { color: INK, fontSize: 24, fontWeight: '800' },
  doneButton: { width: 76, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.06)', borderColor: GLASS_BORDER, borderWidth: 1 },
  doneText: { color: INK, fontSize: 15, fontWeight: '700' },
  sheetScroll: { padding: 20, paddingTop: 8, paddingBottom: 24, gap: 9 },
  // Climb list: one grouped container, hairline dividers, 46pt rows.
  // Fixed height (5 rows + title-only peek) scrolling internally so
  // future climbs don't need a redesign (the rider, Dec 23 2026).
  climbListWrap: {
    height: CLIMB_LIST_H, borderRadius: 20, overflow: 'hidden',
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
  },
  climbListScroll: { flex: 1 },
  climbListFadeBottom: {
    position: 'absolute', left: 1, right: 1, bottom: 1, height: 12,
    borderBottomLeftRadius: 19, borderBottomRightRadius: 19,
    overflow: 'hidden',
  },
  climbListFadeTop: {
    position: 'absolute', left: 1, right: 1, top: 1, height: 18,
    borderTopLeftRadius: 19, borderTopRightRadius: 19,
    overflow: 'hidden',
  },
  routeRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    paddingHorizontal: 12, height: CLIMB_ROW_H,
  },
  routeRowDivider: { borderTopWidth: 1, borderTopColor: 'rgba(255,255,255,0.045)' },
  routeRowSelected: { backgroundColor: 'rgba(255,90,122,0.16)' },
  routeAccent: { width: 3, height: 28, borderRadius: 2, backgroundColor: 'transparent' },
  routeAccentOn: { backgroundColor: PINK },
  routeName: { color: INK, fontSize: 15, lineHeight: 19, fontWeight: '700' },
  routeNameSelected: { color: '#FFFFFF', fontWeight: '800' },
  routeSub: { color: MUTED, fontSize: 12, lineHeight: 15, fontVariant: TABULAR },
  routeSubSelected: { color: '#EBCBD4' },
  // Grade aligns with the title line (not row centre) so the peek
  // row shows its full grade above the border cut, like its title.
  routeGrade: {
    fontSize: 16, fontWeight: '800', fontVariant: TABULAR, width: 54,
    textAlign: 'right', flexShrink: 0, alignSelf: 'flex-start', marginTop: 7,
  },
  // Elevation preview pinned below the list; flexes to remaining
  // height so the page never scrolls.
  previewCard: {
    flex: 1, minHeight: 0, borderRadius: 20, paddingHorizontal: 14,
    paddingTop: 12, paddingBottom: 10, gap: 7,
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
  },
  previewTitle: { color: INK, fontSize: 16, lineHeight: 20, fontWeight: '800', flexShrink: 1 },
  previewStatsRow: { flexDirection: 'row', gap: 8 },
  previewStat: { flex: 1, gap: 1 },
  previewStatValue: { color: INK, fontSize: 17, lineHeight: 21, fontWeight: '800', fontVariant: TABULAR },
  previewStatLabel: { color: MUTED, fontSize: 10, fontWeight: '700', letterSpacing: 1.1 },
  previewEleRow: { flexDirection: 'row', justifyContent: 'space-between' },
  previewAxisLabel: { color: '#C3CEDD', fontSize: 12, lineHeight: 15, fontWeight: '600', fontVariant: TABULAR },
  previewRegion: { color: '#C3CEDD', fontSize: 12, fontWeight: '600', fontVariant: TABULAR },
  previewChart: {
    flex: 1, minHeight: 40, flexDirection: 'row', alignItems: 'flex-end', gap: 1,
    borderBottomWidth: 1, borderBottomColor: 'rgba(255,255,255,0.22)',
  },
  previewBar: { flex: 1, borderTopLeftRadius: 2, borderTopRightRadius: 2, opacity: 0.92 },
  rideOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: '#0d1a24' },
  rideChrome: {
    position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
    paddingHorizontal: 14, paddingTop: 52, paddingBottom: 22, gap: 10,
  },
  // Recenter pill row: chrome gap (10) above the gear card is the
  // clear separation; solid glass so it never reads ghosted.
  recenterRow: { flexDirection: 'row', justifyContent: 'flex-end' },
  recenterButton: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 16,
    borderRadius: 999,
    backgroundColor: 'rgba(10,12,20,0.55)',
    borderColor: 'rgba(255,122,89,0.65)',
    borderWidth: 1,
  },
  recenterPressed: { backgroundColor: 'rgba(255,122,89,0.35)' },
  recenterGlyph: { color: '#FF7A59', fontSize: 19, fontWeight: '800' },
  recenterText: { color: '#F5F7FA', fontSize: 15, fontWeight: '700' },
  rideBanner: {
    flexDirection: 'row', alignItems: 'center', gap: 10, height: 58,
    borderColor: GLASS_BORDER, borderWidth: 1,
    borderRadius: 16, paddingHorizontal: 12,
  },
  exitButton: {
    width: 72, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.045)', borderColor: 'rgba(255,255,255,0.14)', borderWidth: 1,
  },
  exitText: { color: '#FF9A9A', fontSize: 15, fontWeight: '700' },
  rideBannerTitle: { color: INK, fontSize: 16, fontWeight: '800' },
  rideBannerSub: { color: '#9fb3cc', fontSize: 12, marginTop: 2 },
  rideChipValue: { color: '#FFFFFF', fontSize: 19, lineHeight: 23, height: 23, fontWeight: '800', fontVariant: TABULAR, width: '100%', textAlign: 'center' },
  rideChipLabel: { color: '#9fb3cc', fontSize: 9, letterSpacing: 1.2, textTransform: 'uppercase', marginTop: 1 },
  headerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', height: 40 },
  title: { color: INK, fontSize: 28, lineHeight: 34, fontWeight: '800', letterSpacing: -0.5 },
  builderHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', minHeight: 32 },
  keyboardDone: { width: 64, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center', backgroundColor: PINK },
  keyboardDoneText: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
  startButton: { flex: 1.35, backgroundColor: 'rgba(255,90,122,0.22)', borderColor: 'rgba(255,90,122,0.55)' },
  pill: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, height: 36,
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
    borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  pillText: { color: INK, fontSize: 12, fontWeight: '600', fontVariant: TABULAR, flexShrink: 1 },
  mockBadge: { color: '#FFB35C', fontSize: 12, fontWeight: '700' },
  notice: { color: '#8fd18b', fontSize: 14, lineHeight: 18, height: 18 },
  hint: { color: '#9DABC0', fontSize: 13, lineHeight: 18 },
  errorText: { color: '#FF9B9B', fontSize: 14, lineHeight: 20 },
  heroRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'stretch' },
  heroMain: { flex: 1, justifyContent: 'flex-end', paddingBottom: 2 },
  heroValue: {
    color: INK, fontSize: 34, lineHeight: 38, height: 38, fontWeight: '800',
    letterSpacing: -1, fontVariant: TABULAR, alignSelf: 'flex-start',
    transform: [{ scale: 2.24 }], transformOrigin: 'left bottom', marginTop: 44,
  },
  heroUnit: { color: PINK, fontSize: 12, lineHeight: 15, height: 15, fontWeight: '800', letterSpacing: 1.6 },
  heroSub: { color: MUTED, fontSize: 13, lineHeight: 17, height: 17, fontWeight: '600', marginTop: 3, fontVariant: TABULAR },
  gearPill: {
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
    borderRadius: 24, padding: 10, alignItems: 'center', justifyContent: 'center',
    gap: 2, width: 128, height: 132, flexShrink: 0,
  },
  gearValue: { color: INK, fontSize: 30, lineHeight: 36, height: 36, fontWeight: '800', fontVariant: TABULAR, width: '100%', textAlign: 'center' },
  gearRatio: { color: '#8B98AD', fontSize: 13, lineHeight: 18, height: 18, fontVariant: TABULAR, width: '100%', textAlign: 'center' },
  ringRow: { flexDirection: 'row', gap: 6, marginTop: 4 },
  ringButton: {
    width: 46, height: 44, borderRadius: 22, flexShrink: 0,
    alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.045)',
  },
  ringActive: { backgroundColor: PINK },
  ringTextActive: { color: '#FFFFFF', fontWeight: '800' },
  ringText: { color: INK, fontSize: 14, fontWeight: '700', fontVariant: TABULAR },
  targetBarTrack: { height: 10, borderRadius: 5, backgroundColor: 'rgba(255,255,255,0.12)', overflow: 'hidden' },
  targetBarFill: { height: '100%', borderRadius: 5 },
  metricsRow: { flexDirection: 'row', gap: 8 },
  metric: {
    flex: 1, height: 58, alignItems: 'center', justifyContent: 'center', gap: 1,
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1, borderRadius: 16, paddingHorizontal: 4,
  },
  metricValue: { color: INK, fontSize: 26, lineHeight: 30, height: 30, fontWeight: '800', fontVariant: TABULAR, width: '100%', textAlign: 'center' },
  metricLabel: { color: MUTED, fontSize: 11, letterSpacing: 1.5, textTransform: 'uppercase' },
  card: {
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
    borderRadius: 24, padding: 14, gap: 8,
  },
  cardLabel: { color: MUTED, fontSize: 11, fontWeight: '700', letterSpacing: 2 },
  cogRow: { flexDirection: 'row', gap: 5 },
  cog: {
    flex: 1, height: 58, borderRadius: 14, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.04)',
  },
  cogActive: { backgroundColor: PINK },
  cogPressed: { opacity: 0.65 },
  cogTextActive: { color: '#FFFFFF', fontWeight: '800' },
  cogText: { color: INK, fontSize: 16, fontWeight: '700', fontVariant: TABULAR },
  barTrack: { height: 12, borderRadius: 6, backgroundColor: 'rgba(255,255,255,0.12)', overflow: 'hidden' },
  barFill: { height: '100%', borderRadius: 5, backgroundColor: CORAL },
  barEndsRow: { flexDirection: 'row', justifyContent: 'space-between' },
  barEndLabel: { color: MUTED, fontSize: 10, fontWeight: '700', letterSpacing: 1.5 },
  blocksRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 3, height: 32 },
  block: { borderRadius: 4, minWidth: 6 },
  elevRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 3, height: 54 },
  elevBar: { borderRadius: 4, minWidth: 8 },
  skipRow: { flexDirection: 'row', gap: 8 },
  skipButton: {
    flex: 1, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.045)', borderColor: GLASS_BORDER, borderWidth: 1,
    paddingHorizontal: 6,
  },
  skipDisabled: { opacity: 0.35 },
  skipText: { color: INK, fontSize: 15, fontWeight: '700', width: '100%', textAlign: 'center' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    height: 44, paddingHorizontal: 12, borderRadius: 22, maxWidth: '100%', flexShrink: 1,
    alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.045)',
  },
  chipActive: { backgroundColor: 'rgba(255,90,122,0.18)', borderColor: 'rgba(255,90,122,0.65)', borderWidth: 1 },
  chipText: { color: INK, fontSize: 13, fontWeight: '600' },
  stepperRow: { flexDirection: 'row', gap: 10, alignItems: 'center' },
  stepButton: {
    flex: 1, height: 52, borderRadius: 18, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6,
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
  },
  stepText: { color: INK, fontSize: 18, fontWeight: '700', fontVariant: TABULAR, width: '100%', textAlign: 'center' },
  ftpInput: {
    width: 84, height: 54, borderRadius: 18, textAlign: 'center',
    color: INK, fontSize: 24, fontWeight: '800', fontVariant: TABULAR,
    backgroundColor: 'rgba(255,255,255,0.06)', borderColor: GLASS_BORDER, borderWidth: 1,
  },
  nameInput: {
    height: 42, borderRadius: 14, paddingHorizontal: 14, color: INK, fontSize: 17,
    backgroundColor: 'rgba(255,255,255,0.045)', borderColor: GLASS_BORDER, borderWidth: 1,
  },
  builderInput: {
    flex: 1, minHeight: 56, borderRadius: 14, paddingHorizontal: 12, paddingTop: 10, paddingBottom: 10, color: INK, fontSize: 15,
    fontFamily: 'Menlo', textAlignVertical: 'top',
    backgroundColor: 'rgba(255,255,255,0.045)', borderColor: GLASS_BORDER, borderWidth: 1,
  },
  primaryButton: {
    height: 52, borderRadius: 18, alignItems: 'center', justifyContent: 'center',
    backgroundColor: PINK,
  },
  primaryText: { color: '#FFFFFF', fontSize: 17, fontWeight: '700' },
  glassButton: {
    height: 52, borderRadius: 16, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.045)',
  },
  glassButtonText: { color: INK, fontSize: 15, fontWeight: '600' },
  deviceCard: {
    backgroundColor: 'rgba(255,255,255,0.035)', borderColor: GLASS_BORDER, borderWidth: 1,
    borderRadius: 16, padding: 14, gap: 2,
  },
  deviceName: { color: INK, fontSize: 17, fontWeight: '700' },
  connectionRow: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 18 },
  connectionRowText: { color: INK, fontSize: 14, fontWeight: '600', flex: 1 },
  connectionButtonRow: { flexDirection: 'row', gap: 8, alignItems: 'stretch' },
  connectionButton: {
    flex: 1, height: 48, borderRadius: 16, alignItems: 'center',
    justifyContent: 'center', flexDirection: 'row', gap: 8, backgroundColor: PINK,
    paddingHorizontal: 12,
  },
  stopScanButton: {
    height: 48, borderRadius: 16, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.06)', borderColor: GLASS_BORDER, borderWidth: 1,
    paddingHorizontal: 16,
  },
  secondaryButton: {
    flex: 1, height: 44, borderRadius: 16, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.045)', borderColor: GLASS_BORDER, borderWidth: 1,
    paddingHorizontal: 12,
  },
  deviceSection: { gap: 5 },
  diagnosticCard: {
    backgroundColor: 'rgba(255,255,255,0.035)', borderColor: GLASS_BORDER, borderWidth: 1,
    borderRadius: 16, padding: 12, gap: 4,
  },
  checklistMark: { color: MUTED, fontSize: 17, fontWeight: '800', width: 22, textAlign: 'center' },
  checklistSeen: { color: '#8fd18b' },
  gearingRowSelected: { backgroundColor: 'rgba(255,90,122,0.14)', borderRadius: 10 },
  remapCustom: { color: '#FFB3C2', fontWeight: '700' },
  version: { color: '#4A576E', fontSize: 11, textAlign: 'center' },
  lockCard: {
    backgroundColor: 'rgba(251,191,36,0.10)', borderColor: 'rgba(251,191,36,0.55)',
    borderWidth: 1, borderRadius: 16, padding: 12, gap: 5,
  },
  lockTitle: { color: '#FCD34D', fontSize: 15, lineHeight: 19, fontWeight: '800' },
  lockBody: { color: '#FDE68A', fontSize: 13, lineHeight: 18 },
  lockStep: { color: INK, fontSize: 13, lineHeight: 18, fontWeight: '600' },
  lockDismiss: {
    alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 7,
    borderRadius: 14, borderWidth: 1, borderColor: 'rgba(251,191,36,0.55)',
    backgroundColor: 'rgba(251,191,36,0.12)',
  },
  lockDismissText: { color: '#FCD34D', fontSize: 13, fontWeight: '700' },
  planButton: {
    height: 44, paddingHorizontal: 16, borderRadius: 19, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(139,92,246,0.20)', borderColor: 'rgba(167,139,250,0.55)', borderWidth: 1,
  },
  planButtonText: { color: '#EDE9FE', fontSize: 15, fontWeight: '700' },
  deviceStrip: {
    height: 42, borderRadius: 21, flexDirection: 'row', alignItems: 'center', gap: 7,
    paddingHorizontal: 14, backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
  },
  stripText: { color: INK, fontSize: 13, fontWeight: '600' },
  stripFtp: { color: MUTED, fontSize: 13, fontWeight: '600', fontVariant: TABULAR },
  stripChevron: { color: MUTED, fontSize: 12, width: 14, textAlign: 'center' },
  stripPanel: {
    borderRadius: 18, padding: 10, gap: 6,
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
  },
  selector: {
    height: 50, borderRadius: 25, flexDirection: 'row', padding: 3, gap: 4,
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
  },
  selectorButton: { flex: 1, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  selectorActive: { backgroundColor: PINK },
  selectorText: { color: MUTED, fontSize: 15, fontWeight: '700' },
  selectorTextActive: { color: '#FFFFFF' },
  cardHeadRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  gearEcho: { color: MUTED, fontSize: 12, fontWeight: '600', fontVariant: TABULAR },
  contentCard: { flex: 1, minHeight: 0, gap: 6 },
  cassetteCard: {
    borderRadius: 20, padding: 12, gap: 7,
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
  },
  glassOnMap: { backgroundColor: 'rgba(10,12,20,0.55)' },
  cogNow: { color: '#FFFFFF', fontSize: 8, fontWeight: '800', letterSpacing: 1, lineHeight: 10, height: 10 },
  cogNowHidden: { opacity: 0 },
  chartRow: { flex: 1, flexDirection: 'row', alignItems: 'flex-end', gap: 3, minHeight: 24 },
  chartBar: { flex: 1, borderRadius: 3, backgroundColor: 'rgba(139,92,246,0.75)' },
  targetCard: {
    height: 62, borderRadius: 18, paddingHorizontal: 14, justifyContent: 'center', gap: 2,
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
  },
  targetValue: { color: INK, fontSize: 24, lineHeight: 28, height: 28, fontWeight: '800', fontVariant: TABULAR },
  bottomRow: { flexDirection: 'row', gap: 8, height: 60 },
  stepperCard: {
    flex: 1.15, borderRadius: 18, flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingHorizontal: 12, backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
  },
  stepperText: { flex: 1, gap: 1 },
  stepperValue: { color: INK, fontSize: 24, lineHeight: 28, height: 28, fontWeight: '800', fontVariant: TABULAR },
  stepperButton: {
    width: 44, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.06)', borderColor: GLASS_BORDER, borderWidth: 1,
  },
  stepperButtonText: { color: INK, fontSize: 22, fontWeight: '700', lineHeight: 26 },
  startPink: {
    flex: 1, borderRadius: 18, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10,
    backgroundColor: PINK,
  },
  resetButton: {
    width: 48, borderRadius: 18, alignItems: 'center', justifyContent: 'center',
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
  },
  resetText: { color: MUTED, fontSize: 20, fontWeight: '700' },
  sheetBackdropFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.55)' },
  planBody: { flex: 1, paddingHorizontal: 20, paddingBottom: 20 },
  builderBody: { flex: 1, gap: 8 },

  gearPillCompact: { height: 104, padding: 7 },
  ringRowCompact: { marginTop: 1 },
  ringButtonCompact: { height: 36 },
  heroValueCompact: { transform: [{ scale: 1.59 }], marginTop: 20 },
  metricCompact: { height: 50 },
  chipRowNowrap: { flexDirection: 'row', flexWrap: 'nowrap', gap: 8 },

  dimmed: { opacity: 0.5 },
  selectorActiveTint: { backgroundColor: 'rgba(255,90,122,0.18)', borderColor: 'rgba(255,90,122,0.65)', borderWidth: 1 },
  selectorTextTint: { color: '#FF8FA5' },
  cogActiveTint: { backgroundColor: 'rgba(255,90,122,0.22)', borderColor: 'rgba(255,90,122,0.65)', borderWidth: 1 },
  ringActiveTint: { backgroundColor: 'rgba(255,90,122,0.22)', borderColor: 'rgba(255,90,122,0.65)', borderWidth: 1 },
  startSecondary: { backgroundColor: 'rgba(255,255,255,0.06)', borderColor: GLASS_BORDER, borderWidth: 1 },
  startPinkNarrow: { flex: 0.85 },
  playheadTrack: { height: 3, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.14)', overflow: 'hidden' },
  playheadFill: { height: '100%', backgroundColor: '#FFFFFF' },

  stepperLabel: { color: MUTED, fontSize: 10, fontWeight: '700', letterSpacing: 0.8 },
  blocksRowGrow: { flex: 1, height: undefined, minHeight: 0 },

  stepperCardWide: { flex: 1.45 },
  // Short watts hero (the rider Dec 23: ~20% shorter) + disc gearing.
  heroShort: { flexDirection: 'row', alignItems: 'flex-end', gap: 12, height: 88, paddingHorizontal: 2 },
  heroShortCompact: { height: 60 },
  heroShortValueWrap: { width: 168, height: 76, justifyContent: 'flex-end' },
  heroShortValueWrapCompact: { width: 132, height: 54 },
  heroShortValue: {
    color: INK, fontSize: 34, lineHeight: 38, height: 38, fontWeight: '800',
    letterSpacing: -1, fontVariant: TABULAR, alignSelf: 'flex-start',
    transform: [{ scale: 2 }], transformOrigin: 'left bottom',
  },
  heroShortValueCompact: { transform: [{ scale: 1.59 }] },
  heroShortMeta: { paddingBottom: 9, gap: 2, flexShrink: 1 },
  gearingCard: {
    borderRadius: 22, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 10,
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
  },
  discRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 2 },
  discColumn: { flex: 1, alignItems: 'center', gap: 5 },
  discBarArea: { justifyContent: 'flex-end', alignItems: 'center', width: '100%' },
  // One narrow width for all 10 bars — rings no wider than cogs.
  discBar: { width: 18, borderRadius: 7 },
  hudRow: { flexDirection: 'row', gap: 8, height: 124 },
  wattsBox: {
    flex: 1.12, alignItems: 'center', justifyContent: 'center', gap: 2,
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
    borderRadius: 20, paddingHorizontal: 6,
  },
  wattsValueWrap: { height: 66, width: '100%', justifyContent: 'flex-end', alignItems: 'center' },
  // 30pt type scaled ×2 (gate caps raw fontSize at 34; same trick as
  // the old hero) — renders ~60pt, still the biggest number on screen.
  wattsValue: {
    color: INK, fontSize: 30, lineHeight: 33, height: 33, fontWeight: '800',
    letterSpacing: -0.5, fontVariant: TABULAR, width: '52%', textAlign: 'center',
    transform: [{ scale: 2 }], transformOrigin: 'center bottom',
  },
  hudGrid: { flex: 2, gap: 8 },
  discIdle: { backgroundColor: 'rgba(255,255,255,0.10)', borderColor: 'rgba(255,255,255,0.035)', borderWidth: 1 },
  discSelected: {
    backgroundColor: PINK, borderColor: 'rgba(255,255,255,0.55)', borderWidth: 1,
    shadowColor: PINK, shadowOpacity: 0.55, shadowRadius: 9, shadowOffset: { width: 0, height: 0 },
  },
  discSelectedTint: { backgroundColor: 'rgba(255,90,122,0.32)', borderColor: 'rgba(255,90,122,0.75)', borderWidth: 1 },
  discLabel: { color: MUTED, fontSize: 11, lineHeight: 14, height: 14, fontWeight: '600', fontVariant: TABULAR },
  discLabelSelected: { color: '#FFFFFF', fontWeight: '800' },
  // Unmistakable divider between chainrings and cassette: full
  // bar-area height, brighter than the idle bars, clear air both sides.
  discDivider: {
    width: 2, borderRadius: 1, marginHorizontal: 9, marginBottom: 19,
    backgroundColor: 'rgba(255,255,255,0.5)',
  },
  chipSmall: { height: 36, borderRadius: 18 },
  // ERG program picker cards: one row of four templates (custom
  // programs wrap to a second row), selected = pink border/fill + ✓.
  programRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  programCard: {
    flexGrow: 1, flexBasis: '22%', minWidth: 70, height: 50, borderRadius: 14,
    alignItems: 'center', justifyContent: 'center', gap: 1, paddingHorizontal: 4,
    backgroundColor: 'rgba(255,255,255,0.04)',
    borderColor: GLASS_BORDER, borderWidth: 1,
  },
  programCardSelected: {
    backgroundColor: 'rgba(255,90,122,0.20)', borderColor: PINK, borderWidth: 1.5,
  },
  programCardDimmed: { opacity: 0.45 },
  programName: { color: INK, fontSize: 13, lineHeight: 16, fontWeight: '700', width: '100%', textAlign: 'center' },
  programNameSelected: { color: '#FFFFFF', fontWeight: '800' },
  programSub: { color: MUTED, fontSize: 11, lineHeight: 14, fontVariant: TABULAR },
  programRowValue: { color: INK, fontSize: 13, fontWeight: '700', fontVariant: TABULAR, flexShrink: 1 },
  programList: { gap: 8 },
  programListRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 56,
    borderRadius: 16, paddingHorizontal: 14, paddingVertical: 8,
    backgroundColor: 'rgba(255,255,255,0.04)',
    borderColor: GLASS_BORDER, borderWidth: 1,
  },
  programListName: { color: INK, fontSize: 16, lineHeight: 20, fontWeight: '700' },
  programListChevron: { color: MUTED, fontSize: 20, fontWeight: '700', width: 16, textAlign: 'center' },
  programBuildRow: {
    minHeight: 56, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 8,
    justifyContent: 'center', gap: 1,
    backgroundColor: 'rgba(139,92,246,0.10)',
    borderColor: 'rgba(167,139,250,0.55)', borderWidth: 1,
  },
  programBuildText: { color: '#EDE9FE', fontSize: 16, lineHeight: 20, fontWeight: '700' },
  programBackRow: { height: 36, justifyContent: 'center' },
  programBackText: { color: PINK, fontSize: 15, fontWeight: '700' },
  // Top bar: connection widget (left, wider) + ERG Programs (right).
  topBar: { flexDirection: 'row', gap: 8, height: 54 },
  topWidget: {
    borderRadius: 18, paddingHorizontal: 12, justifyContent: 'center', gap: 2,
    backgroundColor: GLASS, borderColor: GLASS_BORDER, borderWidth: 1,
  },
  topWidgetLeft: { flex: 1.7, paddingHorizontal: 10 },
  topWidgetRight: { flex: 0.95, backgroundColor: 'rgba(139,92,246,0.10)', borderColor: 'rgba(167,139,250,0.45)' },
  topWidgetHead: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  topDevice: { color: MUTED, fontSize: 13, lineHeight: 17, fontWeight: '700', flexShrink: 1 },
  topDeviceOn: { color: INK },
  topGear: { color: MUTED, fontSize: 15, lineHeight: 17, width: 20, textAlign: 'center' },
  topWidgetTitle: { color: INK, fontSize: 14, lineHeight: 18, fontWeight: '800' },
  topWidgetSub: { color: MUTED, fontSize: 12, lineHeight: 15, fontWeight: '600', fontVariant: TABULAR },
  topWidgetAction: { color: '#FF8FA5' },
  topWidgetDimmed: { opacity: 0.55 },
  ergBlocksRow: { flex: 1, height: undefined, minHeight: 40, gap: 5 },
  ergBlock: { minWidth: 12, borderRadius: 7 },
  ergBlockCurrent: {
    borderColor: '#FFFFFF', borderWidth: 2,
    shadowColor: '#facc15', shadowOpacity: 0.6, shadowRadius: 10, shadowOffset: { width: 0, height: 0 },
  },


});
