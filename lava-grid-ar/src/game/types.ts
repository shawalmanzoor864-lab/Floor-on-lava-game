export type AppPhase =
  | 'WELCOME'
  | 'MARK_FLOOR'
  | 'CALIBRATING'
  | 'COUNTDOWN'
  | 'PLAYING'
  | 'PAUSED'
  | 'GAME_OVER';

export type BackgroundSource = 'camera' | 'demo';

export type ControlMode = 'handheld' | 'motion' | 'touch';

export enum TileState {
  SAFE = 0,
  TARGET = 1,
  WARN = 2,
  LAVA = 3,
  SAFE_ZONE = 4,
  CLEARED = 5,
}

export interface GridConfig {
  cols: number;
  rows: number;
  label: string;
}

export const GRID_PRESETS: GridConfig[] = [
  { cols: 6, rows: 6, label: '6×6' },
  { cols: 8, rows: 6, label: '8×6' },
  { cols: 10, rows: 8, label: '10×8' },
];

export interface FloatingText {
  id: number;
  u: number;
  v: number;
  text: string;
  color: string;
  age: number;
  maxAge: number;
}

export interface TileParticle {
  u: number;
  v: number;
  vu: number;
  vv: number;
  color: string;
  size: number;
  age: number;
  maxAge: number;
}

export interface GameHUDState {
  score: number;
  highScore: number;
  level: number;
  bestLevel: number;
  lives: number;
  maxLives: number;
  combo: number;
  targetsLeft: number;
  targetsTotal: number;
  waveTimer: number;
  waveDuration: number;
  waveBanner: string | null;
  patternName: string;
  isInvulnerable: boolean;
  isAirborne: boolean;
  hitFlash: number;
  greenFlash: number;
}
