import React, { useEffect, useRef, useState } from 'react';
import {
  Box,
  Heart,
  Move,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { sound } from '../audio/sound';
import { LavaGameEngine } from '../game/engine';
import { GameHUDState, GRID_PRESETS } from '../game/types';
import {
  FLOOR_SIZE_PRESETS,
  WebXRLavaController,
  WebXRPhase,
} from '../lib/webxrEngine';

interface WebXROverlayViewProps {
  engine: LavaGameEngine;
  gridIdx: number;
  onChangeGridIdx: (idx: number) => void;
  muted: boolean;
  onToggleMute: () => void;
  onExit: (errorMsg?: string) => void;
}

export const WebXROverlayView: React.FC<WebXROverlayViewProps> = ({
  engine,
  gridIdx,
  onChangeGridIdx,
  muted,
  onToggleMute,
  onExit,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const overlayRootRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<WebXRLavaController | null>(null);

  const [phase, setPhase] = useState<WebXRPhase>('SCANNING');
  const phaseRef = useRef<WebXRPhase>('SCANNING');
  phaseRef.current = phase;

  const [floorDetected, setFloorDetected] = useState(false);
  const [sizeIdx, setSizeIdx] = useState(1); // default 3.2m x 3.2m
  const [countdownNum, setCountdownNum] = useState<number | 'GO'>(3);
  const [hud, setHud] = useState<GameHUDState>(() => engine.getHUDState());
  const [whiteModelName, setWhiteModelName] = useState<string | null>(null);
  const [greenModelName, setGreenModelName] = useState<string | null>(null);
  const whiteInputRef = useRef<HTMLInputElement | null>(null);
  const greenInputRef = useRef<HTMLInputElement | null>(null);
  const hudAccumRef = useRef(0);

  // Initialize Three.js WebXR session once on mount
  useEffect(() => {
    const mountEl = mountRef.current;
    const overlayEl = overlayRootRef.current;
    if (!mountEl || !overlayEl) return;

    const controller = new WebXRLavaController(mountEl, engine, {
      onFloorDetected: (detected) => {
        setFloorDetected(detected);
      },
      onSessionEnd: () => {
        onExit();
      },
      onGameFrame: (dt) => {
        if (phaseRef.current === 'PLAYING') {
          engine.update(dt);
          if (engine.gameOverTriggered) {
            setHud(engine.getHUDState());
            setPhase('GAME_OVER');
            controller.setPhase('GAME_OVER');
          }
        } else {
          engine.time += dt;
        }

        hudAccumRef.current += dt;
        if (hudAccumRef.current >= 0.08 && phaseRef.current === 'PLAYING') {
          hudAccumRef.current = 0;
          setHud(engine.getHUDState());
        }
      },
      onError: (msg) => {
        onExit(msg);
      },
    });

    controller.setSizePreset(FLOOR_SIZE_PRESETS[sizeIdx]);
    controllerRef.current = controller;

    controller.startSession(overlayEl).then((ok) => {
      if (!ok) {
        // Error callback handles exit cleanly
      }
    });

    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
    // Intentionally run once for stable WebGL/WebXR lifecycle
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Countdown sequence
  useEffect(() => {
    if (phase !== 'COUNTDOWN') return;

    engine.startNewGame();
    setHud(engine.getHUDState());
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
      controllerRef.current?.setPhase('PLAYING');
    }, 2550);

    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.clearTimeout(t3);
      window.clearTimeout(t4);
    };
  }, [phase, engine]);

  const handleSizeChange = (idx: number) => {
    sound.playTap();
    setSizeIdx(idx);
    controllerRef.current?.setSizePreset(FLOOR_SIZE_PRESETS[idx]);
  };

  const handleGridChange = (idx: number) => {
    sound.playTap();
    onChangeGridIdx(idx);
    engine.configureGrid(GRID_PRESETS[idx].cols, GRID_PRESETS[idx].rows);
    controllerRef.current?.rebuildGridGeometry();
  };

  const handleLockAndPlay = async () => {
    sound.unlock();
    sound.playTap();
    const ok = await controllerRef.current?.lockFloorToCurrentPlane();
    if (!ok) return;
    sound.haptic(25);
    setPhase('COUNTDOWN');
    controllerRef.current?.setPhase('COUNTDOWN');
  };

  const handleUnlockFloor = () => {
    sound.playTap();
    controllerRef.current?.unlockFloor();
    setPhase('SCANNING');
    controllerRef.current?.setPhase('SCANNING');
  };

  const handleExit = async () => {
    sound.playTap();
    if (controllerRef.current) {
      await controllerRef.current.endSession();
    } else {
      onExit();
    }
  };

  const handleImportModel = async (
    kind: 'white' | 'green',
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (!file || !controllerRef.current) return;
    const ok = await controllerRef.current.loadCustomTileGLB(kind, file);
    if (ok) {
      sound.playTargetCollect(1);
      if (kind === 'white') setWhiteModelName(file.name);
      else setGreenModelName(file.name);
    }
    e.target.value = '';
  };

  const timerPct =
    hud.waveDuration > 0
      ? Math.max(0, Math.min(100, (hud.waveTimer / hud.waveDuration) * 100))
      : 0;

  return (
    <div className="fixed inset-0 z-50 bg-transparent">
      {/* Isolated WebGL / ARCore canvas mount */}
      <div ref={mountRef} className="fixed inset-0 w-full h-full" />

      {/* Native Android Chrome WebXR DOM Overlay Root (no backdrop-blur over WebGL!) */}
      <div
        ref={overlayRootRef}
        className="fixed inset-0 w-full h-full pointer-events-none select-none text-white flex flex-col justify-between"
      >
        {/* Damage / Clear edge vignette */}
        {phase === 'PLAYING' && hud.hitFlash > 0.02 && (
          <div
            className="fixed inset-0 pointer-events-none border-[6px] border-red-500/85 bg-red-600/20"
            style={{ opacity: hud.hitFlash }}
          />
        )}
        {phase === 'PLAYING' && hud.greenFlash > 0.02 && (
          <div
            className="fixed inset-0 pointer-events-none border-[6px] border-emerald-400/85 bg-emerald-500/15"
            style={{ opacity: hud.greenFlash }}
          />
        )}

        {/* ==================== SCANNING PHASE ==================== */}
        {phase === 'SCANNING' && (
          <>
            <div className="flex items-center justify-between gap-2 px-4 pt-safe pb-3 bg-gradient-to-b from-[#090d16]/85 to-transparent">
              <div className="min-w-0">
                <div
                  className="text-xl font-extrabold tracking-wide whitespace-nowrap"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  Real Floor AR
                </div>
                <div className="text-xs text-slate-200 whitespace-nowrap truncate">
                  {floorDetected
                    ? 'Floor locked · Adjust size and rotate'
                    : 'Point slowly at open floor until grid appears'}
                </div>
              </div>
              <button
                type="button"
                onClick={handleExit}
                aria-label="Exit AR"
                className="pointer-events-auto min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl bg-[#090d16]/80 border border-white/25"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="pointer-events-auto px-4 pt-5 pb-safe bg-gradient-to-t from-[#090d16]/95 via-[#090d16]/85 to-transparent">
              <div className="max-w-md mx-auto space-y-2.5">
                {/* Real-world Floor Size in Meters */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center p-1 rounded-xl bg-white/10 border border-white/15">
                    {FLOOR_SIZE_PRESETS.map((preset, idx) => (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => handleSizeChange(idx)}
                        className={`min-h-[36px] px-2.5 rounded-lg text-xs font-semibold tabular-nums whitespace-nowrap ${
                          sizeIdx === idx
                            ? 'bg-white text-slate-950'
                            : 'text-slate-200'
                        }`}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        sound.playTap();
                        controllerRef.current?.rotateGrid(-15);
                      }}
                      aria-label="Rotate floor left"
                      className="min-h-[40px] min-w-[40px] rounded-xl bg-white/12 border border-white/20 flex items-center justify-center"
                    >
                      <RotateCcw className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        sound.playTap();
                        controllerRef.current?.rotateGrid(15);
                      }}
                      aria-label="Rotate floor right"
                      className="min-h-[40px] min-w-[40px] rounded-xl bg-white/12 border border-white/20 flex items-center justify-center"
                    >
                      <RotateCw className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {/* Grid Density + Primary Anchor Lock Button */}
                <div className="flex items-center gap-2">
                  <div className="flex items-center p-1 rounded-xl bg-white/10 border border-white/15 shrink-0">
                    {GRID_PRESETS.map((preset, idx) => (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => handleGridChange(idx)}
                        className={`min-h-[38px] px-2.5 rounded-lg text-xs font-semibold tabular-nums whitespace-nowrap ${
                          gridIdx === idx
                            ? 'bg-blue-600 text-white'
                            : 'text-slate-200'
                        }`}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    onClick={handleLockAndPlay}
                    disabled={!floorDetected}
                    className="flex-1 min-h-[48px] px-4 rounded-xl bg-emerald-500 disabled:bg-slate-600 disabled:text-slate-300 text-slate-950 font-bold text-sm flex items-center justify-center gap-2 whitespace-nowrap active:scale-[0.98]"
                  >
                    <Play className="w-4 h-4 fill-current shrink-0" />
                    <span>{floorDetected ? 'Lock Floor & Play' : 'Scanning...'}</span>
                  </button>
                </div>

                {/* Optional Local Custom 3D Tile Model Import (.glb / .gltf) */}
                <div className="flex items-center gap-2">
                  <input
                    ref={whiteInputRef}
                    type="file"
                    accept=".glb,.gltf"
                    onChange={(e) => handleImportModel('white', e)}
                    className="hidden"
                  />
                  <input
                    ref={greenInputRef}
                    type="file"
                    accept=".glb,.gltf"
                    onChange={(e) => handleImportModel('green', e)}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => whiteInputRef.current?.click()}
                    className="flex-1 min-h-[38px] px-2.5 rounded-lg bg-white/10 border border-white/15 text-[11px] font-medium text-slate-100 flex items-center justify-center gap-1.5 whitespace-nowrap truncate"
                  >
                    <Box className="w-3.5 h-3.5 shrink-0" />
                    <span>{whiteModelName ? 'White GLB Loaded' : 'White Tile GLB'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => greenInputRef.current?.click()}
                    className="flex-1 min-h-[38px] px-2.5 rounded-lg bg-white/10 border border-white/15 text-[11px] font-medium text-emerald-200 flex items-center justify-center gap-1.5 whitespace-nowrap truncate"
                  >
                    <Box className="w-3.5 h-3.5 shrink-0" />
                    <span>{greenModelName ? 'Green GLB Loaded' : 'Green Tile GLB'}</span>
                  </button>
                </div>
              </div>
            </div>
          </>
        )}

        {/* ==================== COUNTDOWN ==================== */}
        {phase === 'COUNTDOWN' && (
          <div className="flex-1 flex flex-col items-center justify-center">
            <div
              className="text-8xl font-extrabold text-white tabular-nums drop-shadow-[0_6px_24px_rgba(0,0,0,0.85)]"
              style={{ fontFamily: 'var(--font-display)' }}
            >
              {countdownNum}
            </div>
            <div className="mt-2 text-sm font-semibold text-white bg-[#090d16]/75 px-3.5 py-1.5 rounded-lg whitespace-nowrap">
              Floor anchored · Walk & jump inside block
            </div>
          </div>
        )}

        {/* ==================== PLAYING ==================== */}
        {phase === 'PLAYING' && (
          <>
            <div className="pt-safe bg-gradient-to-b from-[#090d16]/85 to-transparent">
              <div className="flex items-center justify-between gap-2 px-4 py-2 min-h-[52px]">
                <div className="min-w-0">
                  <div className="flex items-baseline gap-2">
                    <span
                      className="text-2xl font-extrabold leading-none tabular-nums"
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
                    {hud.combo > 1 ? ` · ${hud.combo}×` : ''}
                  </div>
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  {Array.from({ length: hud.maxLives }).map((_, i) => (
                    <Heart
                      key={i}
                      className={`w-5 h-5 ${
                        i < hud.lives ? 'text-red-500 fill-red-500' : 'text-slate-600'
                      }`}
                    />
                  ))}
                  <span className="ml-1 text-xs font-mono tabular-nums">
                    {hud.lives}/{hud.maxLives}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 pointer-events-auto shrink-0">
                  <button
                    type="button"
                    onClick={onToggleMute}
                    aria-label={muted ? 'Unmute audio' : 'Mute audio'}
                    className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl bg-[#090d16]/75 border border-white/20"
                  >
                    {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      sound.playTap();
                      setPhase('PAUSED');
                      controllerRef.current?.setPhase('PAUSED');
                    }}
                    aria-label="Pause game"
                    className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl bg-[#090d16]/75 border border-white/20"
                  >
                    <Pause className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <div className="w-full h-1 bg-white/15 overflow-hidden">
                <div
                  className={`h-full origin-left ${timerPct < 25 ? 'bg-red-500' : 'bg-sky-400'}`}
                  style={{ transform: `scaleX(${timerPct / 100})` }}
                />
              </div>
            </div>

            {hud.waveBanner && (
              <div className="fixed top-20 left-0 right-0 flex justify-center pointer-events-none px-4">
                <div
                  className="px-4 py-1.5 rounded-xl bg-[#090d16]/85 border border-white/20 text-lg font-bold whitespace-nowrap"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  {hud.waveBanner}
                </div>
              </div>
            )}

            <div className="px-4 pb-safe flex items-center justify-between gap-2">
              <div className="text-[11px] font-medium text-slate-100 bg-[#090d16]/80 px-3 py-2 rounded-lg whitespace-nowrap shrink-0">
                {hud.isAirborne ? 'Jump safe · Dodge lava' : 'White: step · Red: lava'}
              </div>
              <button
                type="button"
                onClick={handleUnlockFloor}
                className="pointer-events-auto min-h-[40px] px-3 rounded-xl bg-[#090d16]/85 border border-white/25 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <Move className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                <span>Move Floor</span>
              </button>
            </div>
          </>
        )}

        {/* ==================== PAUSED ==================== */}
        {phase === 'PAUSED' && (
          <div className="pointer-events-auto fixed inset-0 flex items-center justify-center bg-black/65 p-4">
            <div className="w-full max-w-xs rounded-2xl bg-[#111827] border border-white/15 p-5 shadow-2xl">
              <div className="flex items-center justify-between">
                <h2
                  className="text-3xl font-extrabold"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  Paused
                </h2>
                <span className="text-xs text-slate-400 tabular-nums whitespace-nowrap">
                  {hud.score} · Lv {hud.level}
                </span>
              </div>
              <div className="mt-4 grid gap-2">
                <button
                  type="button"
                  onClick={() => {
                    sound.playTap();
                    setPhase('PLAYING');
                    controllerRef.current?.setPhase('PLAYING');
                  }}
                  className="w-full min-h-[46px] rounded-xl bg-emerald-500 text-slate-950 font-bold text-sm"
                >
                  Resume
                </button>
                <button
                  type="button"
                  onClick={handleUnlockFloor}
                  className="w-full min-h-[44px] rounded-xl bg-white/10 border border-white/15 text-white font-semibold text-sm"
                >
                  Move Floor Block
                </button>
                <button
                  type="button"
                  onClick={() => {
                    sound.playTap();
                    setPhase('COUNTDOWN');
                    controllerRef.current?.setPhase('COUNTDOWN');
                  }}
                  className="w-full min-h-[44px] rounded-xl bg-white/10 border border-white/15 text-white font-semibold text-sm"
                >
                  Restart Game
                </button>
                <button
                  type="button"
                  onClick={handleExit}
                  className="w-full min-h-[44px] rounded-xl text-slate-300 font-medium text-sm"
                >
                  Exit AR
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ==================== GAME OVER ==================== */}
        {phase === 'GAME_OVER' && (
          <div className="pointer-events-auto fixed inset-0 flex items-center justify-center bg-black/70 p-4">
            <div className="w-full max-w-xs rounded-2xl bg-[#111827] border border-white/15 p-6 shadow-2xl text-center">
              <h2
                className="text-4xl font-extrabold"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                Game Over
              </h2>
              <p className="mt-1 text-xs text-slate-400">
                Level {hud.level} · {hud.patternName}
              </p>
              <div className="mt-4 grid grid-cols-2 gap-3 border-y border-white/10 py-3">
                <div>
                  <div className="text-xs text-slate-400">Score</div>
                  <div
                    className="text-3xl font-extrabold tabular-nums"
                    style={{ fontFamily: 'var(--font-display)' }}
                  >
                    {hud.score}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-slate-400">Best</div>
                  <div
                    className="text-3xl font-extrabold text-emerald-400 tabular-nums"
                    style={{ fontFamily: 'var(--font-display)' }}
                  >
                    {hud.highScore}
                  </div>
                </div>
              </div>
              <div className="mt-4 grid gap-2">
                <button
                  type="button"
                  onClick={() => {
                    sound.playTap();
                    setPhase('COUNTDOWN');
                    controllerRef.current?.setPhase('COUNTDOWN');
                  }}
                  className="w-full min-h-[48px] rounded-xl bg-blue-600 text-white font-bold text-sm"
                >
                  Play Again
                </button>
                <button
                  type="button"
                  onClick={handleUnlockFloor}
                  className="w-full min-h-[44px] rounded-xl bg-white/10 border border-white/15 text-white font-semibold text-sm"
                >
                  Move Floor Block
                </button>
                <button
                  type="button"
                  onClick={handleExit}
                  className="w-full min-h-[44px] rounded-xl text-slate-300 font-medium text-sm"
                >
                  Exit AR
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
