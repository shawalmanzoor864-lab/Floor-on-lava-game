import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Crosshair,
  Hand,
  Heart,
  LocateFixed,
  Maximize2,
  Minimize2,
  Move,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Smartphone,
  Volume2,
  VolumeX,
  WifiOff,
} from 'lucide-react';
import { sound } from './audio/sound';
import { CornerOverlay } from './components/CornerOverlay';
import { PWAInstallButton } from './components/PWAInstallButton';
import { WebXROverlayView } from './components/WebXROverlayView';
import { LavaGameEngine } from './game/engine';
import { renderARFloor } from './game/renderer';
import {
  AppPhase,
  BackgroundSource,
  ControlMode,
  GameHUDState,
  GRID_PRESETS,
} from './game/types';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { ARFloorStabilizer } from './lib/arStabilizer';
import { FloorMotionTracker, SensitivityLevel } from './lib/floorTracker';
import { checkWebXRSupport } from './lib/webxrEngine';
import {
  computeSquareToQuad,
  FloorQuad,
  getDefaultNormalizedQuad,
  hitTestGridCell,
  invertMatrix3,
  isConvexQuad,
  orderFloorCorners,
  Point,
  scaleQuadToViewport,
} from './lib/homography';

const STORAGE_QUAD_KEY = 'lava_grid_saved_quad_v2';
const STORAGE_GRID_IDX_KEY = 'lava_grid_preset_idx_v2';

const DEMO_PORTRAIT_IMG = '/src/assets/images/demo_room_portrait_1797742432202.jpg';
const DEMO_LANDSCAPE_IMG = '/src/assets/images/demo_room_landscape_1797742434537.jpg';

function loadSavedQuad(isLandscape: boolean): FloorQuad {
  try {
    const raw = window.localStorage.getItem(STORAGE_QUAD_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as FloorQuad;
      if (
        Array.isArray(parsed) &&
        parsed.length === 4 &&
        parsed.every(
          (p) =>
            p &&
            typeof p.x === 'number' &&
            typeof p.y === 'number' &&
            p.x >= 0 &&
            p.x <= 1 &&
            p.y >= 0 &&
            p.y <= 1,
        ) &&
        isConvexQuad(parsed)
      ) {
        return parsed;
      }
    }
  } catch {
    // fallback to default trapezoid
  }
  return getDefaultNormalizedQuad(isLandscape);
}

function loadSavedGridIndex(): number {
  try {
    const raw = window.localStorage.getItem(STORAGE_GRID_IDX_KEY);
    if (raw !== null) {
      const idx = parseInt(raw, 10);
      if (idx >= 0 && idx < GRID_PRESETS.length) return idx;
    }
  } catch {
    // ignore
  }
  return 1; // default 4x4 (real-life foot-sized tiles)
}

export default function App() {
  const isOnline = useOnlineStatus();

  const [viewport, setViewport] = useState(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 390,
    h: typeof window !== 'undefined' ? window.innerHeight : 844,
  }));
  const isLandscape = viewport.w > viewport.h;

  const [phase, setPhase] = useState<AppPhase>('WELCOME');
  const [source, setSource] = useState<BackgroundSource>('demo');
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [isStartingCamera, setIsStartingCamera] = useState(false);

  const [gridIdx, setGridIdx] = useState<number>(() => loadSavedGridIndex());
  const gridConfig = GRID_PRESETS[gridIdx];

  const [normQuad, setNormQuad] = useState<FloorQuad>(() =>
    loadSavedQuad(
      typeof window !== 'undefined' ? window.innerWidth > window.innerHeight : false,
    ),
  );
  const [tapMode, setTapMode] = useState(false);
  const [tappedPoints, setTappedPoints] = useState<Point[]>([]);

  const [controlMode, setControlMode] = useState<ControlMode>('touch');
  const [sensitivity, setSensitivity] = useState<SensitivityLevel>('medium');
  const [muted, setMuted] = useState(false);
  const [countdownNum, setCountdownNum] = useState<number | 'GO'>(3);
  const [calibProgress, setCalibProgress] = useState(0);

  const [demoImgFailed, setDemoImgFailed] = useState(false);
  const [hoverCell, setHoverCell] = useState<{ col: number; row: number } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [gyroActive, setGyroActive] = useState(false);
  const [webxrSupported, setWebxrSupported] = useState(false);
  const [webxrActive, setWebxrActive] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<LavaGameEngine>(new LavaGameEngine(gridConfig.cols, gridConfig.rows));
  const trackerRef = useRef<FloorMotionTracker | null>(null);
  const stabilizerRef = useRef<ARFloorStabilizer | null>(null);
  const activeQuadPxRef = useRef<FloorQuad>(scaleQuadToViewport(normQuad, viewport.w, viewport.h));
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);

  const phaseRef = useRef<AppPhase>(phase);
  const sourceRef = useRef<BackgroundSource>(source);
  const controlModeRef = useRef<ControlMode>(controlMode);
  const sensitivityRef = useRef<SensitivityLevel>(sensitivity);
  const viewportRef = useRef(viewport);
  const quadPxRef = useRef<FloorQuad>(scaleQuadToViewport(normQuad, viewport.w, viewport.h));
  const hoverCellRef = useRef<{ col: number; row: number } | null>(null);

  const [hud, setHud] = useState<GameHUDState>(() => engineRef.current.getHUDState());

  phaseRef.current = phase;
  sourceRef.current = source;
  controlModeRef.current = controlMode;
  sensitivityRef.current = sensitivity;
  viewportRef.current = viewport;
  quadPxRef.current = scaleQuadToViewport(normQuad, viewport.w, viewport.h);
  hoverCellRef.current = hoverCell;

  // Resize listener + HiDPI canvas synchronization
  useEffect(() => {
    const handleResize = () => {
      setViewport({ w: window.innerWidth, h: window.innerHeight });
    };
    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleResize);
    };
  }, []);

  // Cleanup camera stream, sensors, and wake lock on unmount
  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  useEffect(() => {
    checkWebXRSupport().then((supported) => {
      setWebxrSupported(supported);
    });
    stabilizerRef.current = new ARFloorStabilizer({
      onJump: () => {
        if (phaseRef.current === 'PLAYING' && controlModeRef.current === 'handheld') {
          engineRef.current.triggerJumpDodge();
        }
      },
    });
    const onFsChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      stabilizerRef.current?.stopListeners();
      stopCamera();
      wakeLockRef.current?.release().catch(() => {});
      wakeLockRef.current = null;
    };
  }, [stopCamera]);

  // Keep Android phone screen awake during active AR play
  useEffect(() => {
    const shouldLock = phase === 'PLAYING' || phase === 'COUNTDOWN' || phase === 'CALIBRATING';
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
    };
    if (shouldLock && nav.wakeLock && !wakeLockRef.current) {
      nav.wakeLock
        .request('screen')
        .then((lock) => {
          wakeLockRef.current = lock;
        })
        .catch(() => {});
    } else if (!shouldLock && wakeLockRef.current) {
      wakeLockRef.current.release().catch(() => {});
      wakeLockRef.current = null;
    }
  }, [phase]);

  const toggleFullscreen = useCallback(async () => {
    sound.playTap();
    try {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      } else if (document.fullscreenElement && document.exitFullscreen) {
        await document.exitFullscreen();
      }
    } catch {
      // ignore unsupported fullscreen API
    }
  }, []);

  // Persist grid preset & quad
  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_GRID_IDX_KEY, String(gridIdx));
    } catch {
      // ignore
    }
    engineRef.current.configureGrid(gridConfig.cols, gridConfig.rows);
    if (trackerRef.current) {
      trackerRef.current.resetBaseline(gridConfig.cols, gridConfig.rows);
    }
  }, [gridIdx, gridConfig.cols, gridConfig.rows]);

  const saveNormalizedQuad = useCallback((next: FloorQuad) => {
    setNormQuad(next);
    try {
      window.localStorage.setItem(STORAGE_QUAD_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }, []);

  // Keep muted state synced
  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    sound.muted = next;
    if (!next) {
      sound.unlock();
      sound.playTap();
    }
  };

  // Start rear/front camera stream
  const startCamera = useCallback(
    async (desiredFacing: 'environment' | 'user' = facingMode) => {
      sound.unlock();
      setIsStartingCamera(true);
      setCameraError(null);

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setIsStartingCamera(false);
        setCameraError('Camera access is not available on this device or browser.');
        return false;
      }

      stopCamera();

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: desiredFacing },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
        });
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        setFacingMode(desiredFacing);
        setSource('camera');
        setControlMode('handheld');
        setIsStartingCamera(false);
        return true;
      } catch (err) {
        setIsStartingCamera(false);
        const name = err instanceof Error ? err.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          setCameraError('Camera permission was blocked. Allow camera access or try the demo room.');
        } else {
          setCameraError('Could not open the camera here. You can still test everything in the demo room.');
        }
        return false;
      }
    },
    [facingMode, stopCamera],
  );

  const handleOpenCamera = async () => {
    sound.unlock();
    sound.playTap();
    // Request gyroscope/motion sensors inside the user gesture (required on iOS, immediate on Android)
    const sensorOk = await stabilizerRef.current?.requestPermissionAndStart();
    if (sensorOk) {
      setGyroActive(true);
    }
    const ok = await startCamera('environment');
    if (ok) {
      setTapMode(false);
      setTappedPoints([]);
      setPhase('MARK_FLOOR');
    }
  };

  const handleOpenDemo = () => {
    sound.unlock();
    sound.playTap();
    stopCamera();
    setCameraError(null);
    setSource('demo');
    setControlMode('touch');
    setNormQuad(getDefaultNormalizedQuad(viewport.w > viewport.h));
    setTapMode(false);
    setTappedPoints([]);
    setPhase('MARK_FLOOR');
  };

  const handleSwitchCamera = async () => {
    sound.playTap();
    const next = facingMode === 'environment' ? 'user' : 'environment';
    await startCamera(next);
    if (trackerRef.current) {
      trackerRef.current.resetBaseline(gridConfig.cols, gridConfig.rows);
    }
  };

  // Handle corner dragging inside CornerOverlay
  const handleChangeQuadPx = (nextPx: FloorQuad) => {
    const nextNorm: FloorQuad = [
      { x: nextPx[0].x / viewport.w, y: nextPx[0].y / viewport.h },
      { x: nextPx[1].x / viewport.w, y: nextPx[1].y / viewport.h },
      { x: nextPx[2].x / viewport.w, y: nextPx[2].y / viewport.h },
      { x: nextPx[3].x / viewport.w, y: nextPx[3].y / viewport.h },
    ];
    saveNormalizedQuad(nextNorm);
  };

  // Handle tap-4-corners mode
  const handleTapCorner = (pt: Point) => {
    sound.playTap();
    const nextPts = [...tappedPoints, pt];
    if (nextPts.length < 4) {
      setTappedPoints(nextPts);
      return;
    }
    const ordered = orderFloorCorners(nextPts);
    if (isConvexQuad(ordered)) {
      handleChangeQuadPx(ordered);
    }
    setTappedPoints([]);
    setTapMode(false);
  };

  const handleResetCorners = () => {
    sound.playTap();
    setTappedPoints([]);
    setTapMode(false);
    saveNormalizedQuad(getDefaultNormalizedQuad(isLandscape));
  };

  // Begin calibration (for tripod camera + motion mode) or anchor gyroscope for handheld AR
  const beginPlaySequence = useCallback(
    async (forceRecalibrate = false) => {
      sound.unlock();
      sound.playTap();
      setTapMode(false);
      setTappedPoints([]);

      // Ensure gyroscope/accelerometer anchor is active for handheld OR stabilized tripod play
      if (sourceRef.current === 'camera' && stabilizerRef.current) {
        const ok = await stabilizerRef.current.requestPermissionAndStart();
        if (ok) {
          setGyroActive(true);
          if (controlModeRef.current === 'handheld') {
            stabilizerRef.current.lockAnchor(
              quadPxRef.current,
              viewportRef.current.w,
              viewportRef.current.h,
            );
          } else {
            stabilizerRef.current.clearAnchor();
          }
        }
      } else {
        stabilizerRef.current?.clearAnchor();
      }

      const useMotion = sourceRef.current === 'camera' && controlModeRef.current === 'motion';
      if (useMotion && (forceRecalibrate || !trackerRef.current?.isCalibrated())) {
        if (!trackerRef.current) {
          trackerRef.current = new FloorMotionTracker();
        }
        trackerRef.current.resetBaseline(gridConfig.cols, gridConfig.rows);
        setCalibProgress(0);
        setPhase('CALIBRATING');
      } else {
        setCountdownNum(3);
        setPhase('COUNTDOWN');
      }
    },
    [gridConfig.cols, gridConfig.rows],
  );

  const handleRecenterFloor = useCallback(() => {
    sound.playTap();
    sound.haptic(18);
    if (stabilizerRef.current) {
      stabilizerRef.current.lockAnchor(
        quadPxRef.current,
        viewportRef.current.w,
        viewportRef.current.h,
      );
    }
  }, []);

  // Calibration timer loop (1.2s empty floor scan)
  useEffect(() => {
    if (phase !== 'CALIBRATING') return;

    const durationMs = 1200;
    const start = performance.now();
    const interval = window.setInterval(() => {
      const elapsed = performance.now() - start;
      const prog = Math.min(1, elapsed / durationMs);
      setCalibProgress(prog);

      const video = videoRef.current;
      const H = computeSquareToQuad(quadPxRef.current);
      if (video && H && trackerRef.current) {
        trackerRef.current.captureBaselineFrame(
          video,
          H,
          gridConfig.cols,
          gridConfig.rows,
          viewportRef.current.w,
          viewportRef.current.h,
        );
      }

      if (prog >= 1) {
        window.clearInterval(interval);
        setCountdownNum(3);
        setPhase('COUNTDOWN');
      }
    }, 80);

    return () => window.clearInterval(interval);
  }, [phase, gridConfig.cols, gridConfig.rows]);

  // 3-2-1-GO countdown sequence
  useEffect(() => {
    if (phase !== 'COUNTDOWN') return;

    engineRef.current.startNewGame();
    setHud(engineRef.current.getHUDState());
    sound.playCountdown(false);
    setCountdownNum(3);

    const t1 = window.setTimeout(() => {
      sound.playCountdown(false);
      setCountdownNum(2);
    }, 700);
    const t2 = window.setTimeout(() => {
      sound.playCountdown(false);
      setCountdownNum(1);
    }, 1400);
    const t3 = window.setTimeout(() => {
      sound.playCountdown(true);
      setCountdownNum('GO');
    }, 2100);
    const t4 = window.setTimeout(() => {
      setPhase('PLAYING');
    }, 2550);

    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.clearTimeout(t3);
      window.clearTimeout(t4);
    };
  }, [phase]);

  // Core 60fps animation & AR tracking loop
  useEffect(() => {
    let rafId = 0;
    let lastTs = performance.now();
    let hudSyncAccum = 0;

    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - lastTs) / 1000);
      lastTs = now;

      const canvas = canvasRef.current;
      const vw = viewportRef.current.w;
      const vh = viewportRef.current.h;
      const curPhase = phaseRef.current;
      const baseQuad = quadPxRef.current;
      const engine = engineRef.current;
      const stabilizer = stabilizerRef.current;

      // Auto-latch gyro anchor if sensor initialized just after user tapped Lock Floor
      const shouldLockGyro =
        sourceRef.current === 'camera' &&
        controlModeRef.current === 'handheld' &&
        (curPhase === 'PLAYING' || curPhase === 'COUNTDOWN');

      if (shouldLockGyro && stabilizer && stabilizer.hasLiveSensor() && !stabilizer.isAnchored()) {
        stabilizer.lockAnchor(baseQuad, vw, vh);
      }

      // Apply 3-DOF gyroscope floor-anchor & adaptive jump-vibration stabilization in handheld AR
      const useGyroLock = shouldLockGyro && stabilizer && stabilizer.isAnchored();

      const curQuad = useGyroLock
        ? stabilizer.getStabilizedQuad(baseQuad, vw, vh)
        : baseQuad;
      activeQuadPxRef.current = curQuad;

      if (curPhase === 'PLAYING') {
        let activeMotion: Set<number> | undefined;
        let energies: Float32Array | undefined;

        if (
          sourceRef.current === 'camera' &&
          controlModeRef.current === 'motion' &&
          videoRef.current &&
          trackerRef.current &&
          trackerRef.current.isCalibrated()
        ) {
          // Pause background-subtraction diffs if the phone is shaking or panning
          const isShaking = stabilizer ? stabilizer.isCameraShaking() : false;
          if (!isShaking) {
            const H = computeSquareToQuad(curQuad);
            if (H) {
              const res = trackerRef.current.update(
                videoRef.current,
                H,
                engine.cols,
                engine.rows,
                vw,
                vh,
                sensitivityRef.current,
              );
              activeMotion = res.occupied;
              energies = res.energies;
            }
          }
        }

        // Handheld AR mode: evaluate floor tile directly beneath the center foot-aim reticle
        if (sourceRef.current === 'camera' && controlModeRef.current === 'handheld') {
          const H = computeSquareToQuad(curQuad);
          const invH = H ? invertMatrix3(H) : null;
          if (invH) {
            const centerHit = hitTestGridCell(invH, vw * 0.5, vh * 0.62, engine.cols, engine.rows);
            if (centerHit) {
              engine.triggerCellStep(centerHit.col, centerHit.row);
            }
          }
        }

        engine.update(dt, activeMotion, energies);

        if (engine.gameOverTriggered) {
          setHud(engine.getHUDState());
          setPhase('GAME_OVER');
        }
      } else {
        engine.time += dt;
      }

      if (canvas) {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const targetW = Math.round(vw * dpr);
        const targetH = Math.round(vh * dpr);
        if (canvas.width !== targetW || canvas.height !== targetH) {
          canvas.width = targetW;
          canvas.height = targetH;
        }
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          renderARFloor(
            ctx,
            vw,
            vh,
            curQuad,
            engine,
            curPhase,
            sourceRef.current === 'camera' && controlModeRef.current === 'motion',
            hoverCellRef.current,
            sourceRef.current === 'camera' && controlModeRef.current === 'handheld',
            engine.getHUDState().isAirborne,
          );
        }
      }

      hudSyncAccum += dt;
      if (curPhase === 'PLAYING' && hudSyncAccum >= 0.08) {
        hudSyncAccum = 0;
        setHud(engine.getHUDState());
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  // Touch / click / drag interaction on the stabilized perspective-warped AR floor tiles
  const isPointerDownRef = useRef(false);

  const handleCanvasPointer = useCallback(
    (clientX: number, clientY: number, isAction: boolean) => {
      if (phaseRef.current !== 'PLAYING') {
        setHoverCell(null);
        return;
      }
      const H = computeSquareToQuad(activeQuadPxRef.current);
      if (!H) return;
      const invH = invertMatrix3(H);
      if (!invH) return;

      const hit = hitTestGridCell(
        invH,
        clientX,
        clientY,
        engineRef.current.cols,
        engineRef.current.rows,
      );
      setHoverCell(hit ? { col: hit.col, row: hit.row } : null);

      if (hit && isAction) {
        engineRef.current.triggerCellStep(hit.col, hit.row);
        setHud(engineRef.current.getHUDState());
      }
    },
    [],
  );

  const demoImageSrc = isLandscape ? DEMO_LANDSCAPE_IMG : DEMO_PORTRAIT_IMG;
  const timerPct = hud.waveDuration > 0 ? Math.max(0, Math.min(100, (hud.waveTimer / hud.waveDuration) * 100)) : 0;

  // Mount dedicated 6-DOF WebXR ARCore session when active
  if (webxrActive) {
    return (
      <WebXROverlayView
        engine={engineRef.current}
        gridIdx={gridIdx}
        onChangeGridIdx={setGridIdx}
        muted={muted}
        onToggleMute={toggleMute}
        onExit={(errorMsg) => {
          setWebxrActive(false);
          setHud(engineRef.current.getHUDState());
          if (errorMsg) {
            setCameraError(errorMsg);
          }
          setPhase('WELCOME');
        }}
      />
    );
  }

  return (
    <div
      className={`relative w-full h-[100dvh] overflow-hidden bg-[#090d16] text-white select-none ${
        hud.hitFlash > 0.45 && phase === 'PLAYING' ? 'animate-hit-shake' : ''
      }`}
    >
      {/* Layer 1: Live Rear Camera Feed */}
      <video
        ref={videoRef}
        playsInline
        muted
        autoPlay
        className={`fixed inset-0 w-full h-full object-cover transition-opacity duration-200 ${
          source === 'camera' ? 'opacity-100' : 'opacity-0 pointer-events-none'
        } ${facingMode === 'user' ? '-scale-x-100' : ''}`}
      />

      {/* Layer 1B: Demo Room Fallback Photo (for desktop or no-camera testing) */}
      {source === 'demo' && (
        <div className="fixed inset-0 w-full h-full">
          {!demoImgFailed ? (
            <img
              src={demoImageSrc}
              alt="Open room floor ready for AR projection"
              referrerPolicy="no-referrer"
              onError={() => setDemoImgFailed(true)}
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="w-full h-full bg-gradient-to-b from-slate-800 via-slate-900 to-[#090d16]" />
          )}
          <div className="absolute inset-0 bg-gradient-to-b from-black/45 via-transparent to-black/55 pointer-events-none" />
        </div>
      )}

      {/* Subtle damage / clear screen border flashes */}
      {phase === 'PLAYING' && hud.hitFlash > 0.02 && (
        <div
          className="fixed inset-0 pointer-events-none z-10 border-[6px] border-red-500/80 bg-red-600/20"
          style={{ opacity: hud.hitFlash }}
        />
      )}
      {phase === 'PLAYING' && hud.greenFlash > 0.02 && (
        <div
          className="fixed inset-0 pointer-events-none z-10 border-[6px] border-emerald-400/80 bg-emerald-500/15"
          style={{ opacity: hud.greenFlash }}
        />
      )}

      {/* Layer 2: Perspective-Warped AR Floor Canvas (Strictly Clipped Inside Marked Block) */}
      <canvas
        ref={canvasRef}
        onPointerDown={(e) => {
          sound.unlock();
          isPointerDownRef.current = true;
          handleCanvasPointer(e.clientX, e.clientY, true);
        }}
        onPointerMove={(e) => {
          handleCanvasPointer(e.clientX, e.clientY, isPointerDownRef.current);
        }}
        onPointerUp={() => {
          isPointerDownRef.current = false;
        }}
        onPointerCancel={() => {
          isPointerDownRef.current = false;
          setHoverCell(null);
        }}
        onPointerLeave={() => {
          isPointerDownRef.current = false;
          setHoverCell(null);
        }}
        className={`fixed inset-0 w-full h-full z-10 ${
          phase === 'PLAYING' ? 'touch-none cursor-pointer' : 'pointer-events-none'
        }`}
      />

      {/* Layer 3: Interactive 4-Corner Floor Block Marking Overlay */}
      {phase === 'MARK_FLOOR' && (
        <CornerOverlay
          quad={scaleQuadToViewport(normQuad, viewport.w, viewport.h)}
          width={viewport.w}
          height={viewport.h}
          onChangeQuad={handleChangeQuadPx}
          tapMode={tapMode}
          tappedPoints={tappedPoints}
          onTapCorner={handleTapCorner}
        />
      )}

      {/* Offline notice (only when offline) */}
      {!isOnline && (
        <div className="fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-xl bg-amber-600/95 px-3 py-2 text-xs font-semibold text-white shadow-lg">
          <WifiOff className="w-3.5 h-3.5" />
          <span>Offline mode</span>
        </div>
      )}

      {/* ==================== WELCOME PHASE ==================== */}
      {phase === 'WELCOME' && (
        <div className="fixed inset-0 z-30 flex flex-col justify-between bg-gradient-to-b from-[#090d16]/80 via-[#090d16]/25 to-[#090d16]/90 px-5 pt-safe pb-safe">
          {/* Compact Top Header */}
          <div className="flex items-center justify-between min-h-[48px]">
            <span
              className="text-xl font-extrabold tracking-wide text-white whitespace-nowrap"
              style={{ fontFamily: 'var(--font-display)' }}
            >
              Lava Grid
            </span>
            <div className="flex items-center gap-2">
              <PWAInstallButton compact />
              <button
                type="button"
                onClick={toggleMute}
                aria-label={muted ? 'Unmute audio' : 'Mute audio'}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 transition-colors"
              >
                {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {/* Bottom-weighted Thumb Zone Launch Card */}
          <div className="max-w-md w-full mx-auto pb-2">
            <h1
              className="text-5xl sm:text-6xl font-extrabold leading-[0.95] tracking-tight text-white [text-wrap:balance]"
              style={{ fontFamily: 'var(--font-display)' }}
            >
              Floor Is Lava AR
            </h1>
            <p className="mt-2.5 text-sm sm:text-base text-slate-200 leading-relaxed max-w-sm">
              Point your rear camera at any open floor, mark your 4-corner play block, step on white squares, and dodge red lava.
            </p>

            <div className="mt-3 flex items-center gap-2 text-xs text-slate-300 tabular-nums">
              <span>Best score {hud.highScore}</span>
              <span aria-hidden="true">·</span>
              <span>Best level {hud.bestLevel}</span>
            </div>

            {cameraError && (
              <div className="mt-3 rounded-xl bg-red-950/85 border border-red-400/40 px-3.5 py-2.5 text-xs text-red-100">
                {cameraError}
              </div>
            )}

            <div className="mt-4 flex flex-col gap-2.5">
              <button
                type="button"
                onClick={() => {
                  sound.unlock();
                  sound.playTap();
                  if (!webxrSupported) {
                    setCameraError(
                      'Real 6-DOF floor locking needs Android Chrome with Google Play Services for AR over HTTPS. You can use 2D Camera Mode or Demo Room here.',
                    );
                    return;
                  }
                  setCameraError(null);
                  stopCamera();
                  setWebxrActive(true);
                }}
                className={`w-full min-h-[52px] px-5 rounded-xl font-bold text-sm flex items-center justify-center gap-2 shadow-lg transition-all whitespace-nowrap active:scale-[0.98] ${
                  webxrSupported
                    ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950'
                    : 'bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-100'
                }`}
              >
                <Camera className="w-4 h-4 shrink-0" />
                <span>
                  {webxrSupported
                    ? 'Start Real Floor AR (ARCore)'
                    : 'Real Floor AR (Needs ARCore Chrome)'}
                </span>
              </button>

              <div className="flex flex-col sm:flex-row gap-2.5">
                <button
                  type="button"
                  onClick={handleOpenCamera}
                  disabled={isStartingCamera}
                  className="flex-1 min-h-[48px] px-5 rounded-xl bg-blue-600 hover:bg-blue-500 active:scale-[0.98] disabled:opacity-60 text-white font-semibold text-sm flex items-center justify-center gap-2 shadow-lg shadow-blue-950/40 transition-all whitespace-nowrap"
                >
                  <Camera className="w-4 h-4 shrink-0" />
                  <span>
                    {isStartingCamera ? 'Opening Camera...' : '2D Camera Mode'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={handleOpenDemo}
                  className="flex-1 min-h-[48px] px-5 rounded-xl bg-white/14 hover:bg-white/22 active:scale-[0.98] border border-white/25 text-white font-semibold text-sm flex items-center justify-center gap-2 backdrop-blur-md transition-all whitespace-nowrap"
                >
                  <Play className="w-4 h-4 shrink-0" />
                  <span>Try Demo Room</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MARK FLOOR PHASE ==================== */}
      {phase === 'MARK_FLOOR' && (
        <>
          {/* Compact Top Bar */}
          <div className="fixed top-0 left-0 right-0 z-30 flex items-center justify-between gap-2 px-4 pt-safe pb-2 bg-gradient-to-b from-[#090d16]/80 to-transparent">
            <div className="min-w-0">
              <div
                className="text-xl font-bold tracking-wide leading-tight whitespace-nowrap"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                Mark Your Floor Block
              </div>
              <div className="text-xs text-slate-200 truncate">
                {tapMode
                  ? `Tap corner ${tappedPoints.length + 1} of 4 on the floor`
                  : 'Drag corners 1–4 to match your floor area'}
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {source === 'camera' && (
                <button
                  type="button"
                  onClick={handleSwitchCamera}
                  aria-label="Switch camera"
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl bg-slate-950/70 border border-white/20 hover:bg-slate-900"
                >
                  <RefreshCw className="w-4 h-4" />
                </button>
              )}
              <button
                type="button"
                onClick={toggleMute}
                aria-label={muted ? 'Unmute audio' : 'Mute audio'}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl bg-slate-950/70 border border-white/20 hover:bg-slate-900"
              >
                {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {/* Compact Bottom Thumb Controls */}
          <div className="fixed bottom-0 left-0 right-0 z-30 px-4 pt-6 pb-safe bg-gradient-to-t from-[#090d16]/95 via-[#090d16]/82 to-transparent">
            <div className="max-w-lg mx-auto space-y-2.5">
              {/* Row 1: Grid Size & Control Mode Segmented Buttons */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center p-1 rounded-xl bg-white/10 border border-white/15">
                  {GRID_PRESETS.map((preset, idx) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => {
                        sound.playTap();
                        setGridIdx(idx);
                      }}
                      className={`min-h-[36px] px-2.5 rounded-lg text-xs font-semibold tabular-nums whitespace-nowrap transition-colors ${
                        gridIdx === idx
                          ? 'bg-white text-slate-950'
                          : 'text-slate-200 hover:text-white'
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                <div className="flex items-center p-1 rounded-xl bg-white/10 border border-white/15">
                  <button
                    type="button"
                    onClick={() => {
                      sound.playTap();
                      setControlMode('handheld');
                    }}
                    disabled={source !== 'camera'}
                    className={`min-h-[36px] px-2 rounded-lg text-xs font-semibold flex items-center gap-1 whitespace-nowrap transition-colors disabled:opacity-40 ${
                      controlMode === 'handheld' && source === 'camera'
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-200 hover:text-white'
                    }`}
                  >
                    <Smartphone className="w-3.5 h-3.5 shrink-0" />
                    <span>AR</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      sound.playTap();
                      setControlMode('motion');
                    }}
                    disabled={source !== 'camera'}
                    className={`min-h-[36px] px-2 rounded-lg text-xs font-semibold flex items-center gap-1 whitespace-nowrap transition-colors disabled:opacity-40 ${
                      controlMode === 'motion' && source === 'camera'
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-200 hover:text-white'
                    }`}
                  >
                    <Move className="w-3.5 h-3.5 shrink-0" />
                    <span>Tripod</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      sound.playTap();
                      setControlMode('touch');
                    }}
                    className={`min-h-[36px] px-2 rounded-lg text-xs font-semibold flex items-center gap-1 whitespace-nowrap transition-colors ${
                      controlMode === 'touch' || source !== 'camera'
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-200 hover:text-white'
                    }`}
                  >
                    <Hand className="w-3.5 h-3.5 shrink-0" />
                    <span>Touch</span>
                  </button>
                </div>
              </div>

              {/* Row 2: Helper actions + Primary Lock & Play button */}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    sound.playTap();
                    setTappedPoints([]);
                    setTapMode((v) => !v);
                  }}
                  className={`min-h-[48px] px-3 rounded-xl text-xs font-semibold border flex items-center justify-center gap-1.5 whitespace-nowrap transition-colors ${
                    tapMode
                      ? 'bg-amber-500 text-slate-950 border-amber-300'
                      : 'bg-white/10 text-white border-white/20 hover:bg-white/20'
                  }`}
                >
                  <Crosshair className="w-4 h-4 shrink-0" />
                  <span>{tapMode ? 'Cancel' : 'Tap 4'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleResetCorners}
                  aria-label="Reset floor block"
                  className="min-h-[48px] min-w-[48px] rounded-xl bg-white/10 hover:bg-white/20 border border-white/20 flex items-center justify-center transition-colors"
                >
                  <RotateCcw className="w-4 h-4" />
                </button>

                <button
                  type="button"
                  onClick={() => beginPlaySequence(true)}
                  className="flex-1 min-h-[48px] px-4 rounded-xl bg-emerald-500 hover:bg-emerald-400 active:scale-[0.98] text-slate-950 font-bold text-sm flex items-center justify-center gap-2 shadow-lg transition-all whitespace-nowrap"
                >
                  <Play className="w-4 h-4 fill-current shrink-0" />
                  <span>Lock Floor & Play</span>
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {/* ==================== CALIBRATING PHASE ==================== */}
      {phase === 'CALIBRATING' && (
        <div className="fixed inset-0 z-30 flex items-end justify-center px-5 pb-safe pointer-events-none">
          <div className="w-full max-w-sm rounded-2xl bg-[#090d16]/90 border border-emerald-400/40 px-4 py-3.5 shadow-2xl">
            <div className="flex items-center justify-between text-sm font-semibold text-emerald-300">
              <span>Scanning empty floor</span>
              <span className="tabular-nums font-mono text-xs">{Math.round(calibProgress * 100)}%</span>
            </div>
            <p className="mt-1 text-xs text-slate-300">
              Keep the marked block clear and hold your phone steady.
            </p>
            <div className="mt-2.5 h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
              <div
                className="h-full bg-emerald-400 transition-transform duration-75 origin-left"
                style={{ transform: `scaleX(${calibProgress})` }}
              />
            </div>
          </div>
        </div>
      )}

      {/* ==================== COUNTDOWN PHASE ==================== */}
      {phase === 'COUNTDOWN' && (
        <div className="fixed inset-0 z-30 flex flex-col items-center justify-center pointer-events-none bg-black/25">
          <div
            className="text-8xl sm:text-9xl font-extrabold text-white drop-shadow-[0_6px_28px_rgba(0,0,0,0.8)] tabular-nums"
            style={{ fontFamily: 'var(--font-display)' }}
          >
            {countdownNum}
          </div>
          <div className="mt-2 text-sm font-semibold text-slate-100 drop-shadow">
            Step on white squares · Avoid red lava
          </div>
        </div>
      )}

      {/* ==================== ACTIVE PLAYING HUD ==================== */}
      {phase === 'PLAYING' && (
        <>
          <div className="fixed top-0 left-0 right-0 z-30 pt-safe bg-gradient-to-b from-[#090d16]/85 via-[#090d16]/55 to-transparent pointer-events-none">
            <div className="flex items-center justify-between gap-3 px-4 py-2 min-h-[52px]">
              {/* Score & Level */}
              <div className="min-w-0">
                <div className="flex items-baseline gap-2">
                  <span
                    className="text-2xl font-extrabold leading-none tabular-nums text-white"
                    style={{ fontFamily: 'var(--font-display)' }}
                  >
                    {hud.score}
                  </span>
                  <span className="text-xs text-slate-300 whitespace-nowrap tabular-nums">
                    Lv {hud.level}
                  </span>
                </div>
                <div className="mt-0.5 text-[11px] text-slate-300 tabular-nums whitespace-nowrap">
                  {hud.targetsLeft} white left
                  {hud.combo > 1 ? ` · ${hud.combo}× combo` : ''}
                </div>
              </div>

              {/* Lives */}
              <div className="flex items-center gap-1 shrink-0" aria-label={`Lives ${hud.lives} of ${hud.maxLives}`}>
                {Array.from({ length: hud.maxLives }).map((_, i) => (
                  <Heart
                    key={i}
                    className={`w-5 h-5 ${
                      i < hud.lives ? 'text-red-500 fill-red-500' : 'text-slate-600'
                    }`}
                  />
                ))}
                <span className="ml-1 text-xs font-mono tabular-nums text-slate-200">
                  {hud.lives}/{hud.maxLives}
                </span>
              </div>

              {/* Controls */}
              <div className="flex items-center gap-1.5 pointer-events-auto shrink-0">
                <button
                  type="button"
                  onClick={toggleFullscreen}
                  aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
                  className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl bg-white/10 hover:bg-white/20 border border-white/15"
                >
                  {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
                </button>
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={muted ? 'Unmute audio' : 'Mute audio'}
                  className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl bg-white/10 hover:bg-white/20 border border-white/15"
                >
                  {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    sound.playTap();
                    setPhase('PAUSED');
                  }}
                  aria-label="Pause game"
                  className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl bg-white/10 hover:bg-white/20 border border-white/15"
                >
                  <Pause className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Thin Wave Timer Bar */}
            <div className="w-full h-1 bg-white/15 overflow-hidden">
              <div
                className={`h-full transition-transform duration-100 origin-left ${
                  timerPct < 25 ? 'bg-red-500' : 'bg-sky-400'
                }`}
                style={{ transform: `scaleX(${timerPct / 100})` }}
              />
            </div>
          </div>

          {/* Wave Pattern Banner */}
          {hud.waveBanner && (
            <div className="fixed top-20 left-0 right-0 z-20 flex justify-center pointer-events-none px-4">
              <div
                className="px-4 py-1.5 rounded-xl bg-[#090d16]/80 border border-white/20 text-lg font-bold tracking-wide text-white shadow-xl"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                {hud.waveBanner}
              </div>
            </div>
          )}

          {/* Subtle Single-Line Bottom Legend + One-Thumb Recenter for Handheld AR */}
          <div className="fixed bottom-0 left-0 right-0 z-20 pb-safe px-4 pointer-events-none flex items-center justify-between gap-2">
            <div className="text-[11px] font-medium text-slate-200 bg-[#090d16]/80 px-3 py-2 rounded-lg whitespace-nowrap truncate">
              {hud.isAirborne
                ? 'Jump safe · Dodge lava'
                : source === 'camera' && controlMode === 'handheld'
                  ? gyroActive
                    ? 'White: step · Red: lava'
                    : 'Handheld · White/Red'
                  : source === 'camera' && controlMode === 'motion'
                    ? 'Tripod · White/Red'
                    : 'Tap white · Dodge red'}
            </div>

            {source === 'camera' && controlMode === 'handheld' && (
              <button
                type="button"
                onClick={handleRecenterFloor}
                aria-label="Recenter floor block"
                className="pointer-events-auto min-h-[40px] px-3 rounded-xl bg-[#090d16]/85 hover:bg-slate-800 border border-white/20 text-xs font-semibold text-white flex items-center gap-1.5 whitespace-nowrap shrink-0 active:scale-[0.97]"
              >
                <LocateFixed className="w-4 h-4 text-sky-300 shrink-0" />
                <span>Recenter</span>
              </button>
            )}
          </div>
        </>
      )}

      {/* ==================== PAUSED SHEET ==================== */}
      {phase === 'PAUSED' && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
          <div className="w-full max-w-sm rounded-2xl bg-[#111827] border border-white/15 p-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h2
                className="text-3xl font-extrabold text-white"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                Paused
              </h2>
              <span className="text-xs text-slate-400 tabular-nums">
                Score {hud.score} · Lv {hud.level}
              </span>
            </div>

            {source === 'camera' && (
              <div className="mt-4 space-y-3 border-t border-white/10 pt-3.5">
                <div className="flex items-center justify-between text-xs text-slate-300">
                  <span className="flex items-center gap-1.5 font-medium">
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    Motion Sensitivity
                  </span>
                  <div className="flex p-0.5 rounded-lg bg-white/10">
                    {(['low', 'medium', 'high'] as SensitivityLevel[]).map((lvl) => (
                      <button
                        key={lvl}
                        type="button"
                        onClick={() => {
                          sound.playTap();
                          setSensitivity(lvl);
                        }}
                        className={`px-2.5 py-1 rounded-md text-xs font-semibold capitalize ${
                          sensitivity === lvl
                            ? 'bg-white text-slate-950'
                            : 'text-slate-300 hover:text-white'
                        }`}
                      >
                        {lvl}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            <div className="mt-5 grid gap-2">
              <button
                type="button"
                onClick={() => {
                  sound.playTap();
                  setPhase('PLAYING');
                }}
                className="w-full min-h-[48px] rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-sm"
              >
                Resume
              </button>

              {source === 'camera' && controlMode === 'motion' && (
                <button
                  type="button"
                  onClick={() => beginPlaySequence(true)}
                  className="w-full min-h-[44px] rounded-xl bg-white/10 hover:bg-white/20 text-white font-semibold text-sm border border-white/15"
                >
                  Recalibrate Floor
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  sound.playTap();
                  setTapMode(false);
                  setTappedPoints([]);
                  setPhase('MARK_FLOOR');
                }}
                className="w-full min-h-[44px] rounded-xl bg-white/10 hover:bg-white/20 text-white font-semibold text-sm border border-white/15"
              >
                Edit Floor Block
              </button>

              <button
                type="button"
                onClick={() => beginPlaySequence(false)}
                className="w-full min-h-[44px] rounded-xl bg-white/10 hover:bg-white/20 text-white font-semibold text-sm border border-white/15"
              >
                Restart Game
              </button>

              <button
                type="button"
                onClick={() => {
                  sound.playTap();
                  stopCamera();
                  setSource('demo');
                  setPhase('WELCOME');
                }}
                className="w-full min-h-[44px] rounded-xl text-slate-300 hover:text-white hover:bg-white/5 font-medium text-sm"
              >
                Exit to Home
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== GAME OVER ==================== */}
      {phase === 'GAME_OVER' && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div className="w-full max-w-sm rounded-2xl bg-[#111827] border border-white/15 p-6 shadow-2xl text-center">
            <h2
              className="text-4xl font-extrabold text-white"
              style={{ fontFamily: 'var(--font-display)' }}
            >
              Game Over
            </h2>
            <p className="mt-1 text-xs text-slate-400">
              You reached Level {hud.level} · {hud.patternName}
            </p>

            <div className="mt-5 grid grid-cols-2 gap-3 border-y border-white/10 py-4">
              <div>
                <div className="text-xs text-slate-400">Final Score</div>
                <div
                  className="text-4xl font-extrabold text-white tabular-nums"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  {hud.score}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-400">Best Score</div>
                <div
                  className="text-4xl font-extrabold text-emerald-400 tabular-nums"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  {hud.highScore}
                </div>
              </div>
            </div>

            <div className="mt-5 grid gap-2.5">
              <button
                type="button"
                onClick={() => beginPlaySequence(false)}
                className="w-full min-h-[50px] rounded-xl bg-blue-600 hover:bg-blue-500 active:scale-[0.98] text-white font-bold text-sm transition-all"
              >
                Play Again
              </button>
              <button
                type="button"
                onClick={() => {
                  sound.playTap();
                  setPhase('MARK_FLOOR');
                }}
                className="w-full min-h-[44px] rounded-xl bg-white/10 hover:bg-white/20 text-white font-semibold text-sm border border-white/15"
              >
                Edit Floor Block
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
