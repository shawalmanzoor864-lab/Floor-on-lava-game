import { sound } from '../audio/sound';
import { FloatingText, GameHUDState, TileParticle, TileState } from './types';

const STORAGE_HIGH_SCORE = 'lava_grid_high_score_v1';
const STORAGE_BEST_LEVEL = 'lava_grid_best_level_v1';

interface ScheduledLava {
  col: number;
  row: number;
  timer: number;
  duration: number;
  active: boolean;
}

interface SweeperBar {
  axis: 'row' | 'col';
  pos: number;
  dir: 1 | -1;
  speed: number;
  thickness: number;
  gapStart: number;
  gapSize: number;
}

export class LavaGameEngine {
  public cols = 8;
  public rows = 6;
  public tiles: TileState[] = [];
  public tileTimers: Float32Array = new Float32Array(0);
  public occupiedCells: Set<number> = new Set();
  public motionEnergies: Float32Array = new Float32Array(0);

  public particles: TileParticle[] = [];
  public floatingTexts: FloatingText[] = [];
  private nextTextId = 1;

  public score = 0;
  public highScore = 0;
  public level = 1;
  public bestLevel = 1;
  public lives = 3;
  public readonly maxLives = 3;
  public combo = 0;
  public targetsTotal = 0;
  public targetsLeft = 0;

  public waveTimer = 0;
  public waveDuration = 22;
  public waveBanner: string | null = null;
  private waveBannerTimer = 0;
  public patternName = 'Step Light';

  private invulnTimer = 0;
  private airborneTimer = 0;
  public hitFlash = 0;
  public greenFlash = 0;
  private clearSweepTimer = 0;
  private hazardTickTimer = 0;

  private scheduledLava: ScheduledLava[] = [];
  private sweepers: SweeperBar[] = [];
  private safeZoneCells: Set<number> = new Set();
  public gameOverTriggered = false;
  public time = 0;

  constructor(cols = 8, rows = 6) {
    this.highScore = this.readNumber(STORAGE_HIGH_SCORE, 0);
    this.bestLevel = this.readNumber(STORAGE_BEST_LEVEL, 1);
    this.configureGrid(cols, rows);
  }

  private readNumber(key: string, fallback: number): number {
    try {
      const val = window.localStorage.getItem(key);
      if (val !== null) {
        const parsed = parseInt(val, 10);
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
      }
    } catch {
      // ignore storage errors
    }
    return fallback;
  }

  private writeNumber(key: string, value: number): void {
    try {
      window.localStorage.setItem(key, String(value));
    } catch {
      // ignore storage errors
    }
  }

  public configureGrid(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    const total = cols * rows;
    this.tiles = new Array<TileState>(total).fill(TileState.SAFE);
    this.tileTimers = new Float32Array(total);
    this.motionEnergies = new Float32Array(total);
    this.occupiedCells.clear();
    this.particles = [];
    this.floatingTexts = [];
    this.scheduledLava = [];
    this.sweepers = [];
    this.safeZoneCells.clear();
  }

  public idx(col: number, row: number): number {
    return row * this.cols + col;
  }

  public startNewGame(): void {
    this.score = 0;
    this.level = 1;
    this.lives = this.maxLives;
    this.combo = 0;
    this.invulnTimer = 0.4;
    this.airborneTimer = 0;
    this.hitFlash = 0;
    this.greenFlash = 0;
    this.clearSweepTimer = 0;
    this.gameOverTriggered = false;
    this.particles = [];
    this.floatingTexts = [];
    this.occupiedCells.clear();
    this.startWave(1);
  }

  public startWave(levelNum: number): void {
    this.level = levelNum;
    if (levelNum > this.bestLevel) {
      this.bestLevel = levelNum;
      this.writeNumber(STORAGE_BEST_LEVEL, this.bestLevel);
    }

    const total = this.cols * this.rows;
    this.tiles.fill(TileState.SAFE);
    this.tileTimers.fill(0);
    this.scheduledLava = [];
    this.sweepers = [];
    this.safeZoneCells.clear();
    this.hazardTickTimer = 0.8;

    this.waveDuration = Math.max(12, 24 - Math.min(10, (levelNum - 1) * 1.2));
    this.waveTimer = this.waveDuration;

    const patternIdx = (levelNum - 1) % 5;
    if (levelNum === 1) {
      this.patternName = 'Step Light';
      this.setupStepLightWave(levelNum);
    } else if (patternIdx === 1) {
      this.patternName = 'Lava Border';
      this.setupLavaBorderWave(levelNum);
    } else if (patternIdx === 2) {
      this.patternName = 'Moving Sweeper';
      this.setupSweeperWave(levelNum);
    } else if (patternIdx === 3) {
      this.patternName = 'Crossfire';
      this.setupCrossfireWave(levelNum);
    } else {
      this.patternName = 'Lava Flood';
      this.setupLavaFloodWave(levelNum);
    }

    this.recountTargets();
    this.waveBanner = `Level ${levelNum} · ${this.patternName}`;
    this.waveBannerTimer = 1.6;
  }

  private setupSafeZones(): void {
    // Classic green safe-zone strip along back corners (matches PixelXL video)
    const c1 = this.idx(0, 0);
    const c2 = this.idx(this.cols - 1, 0);
    this.safeZoneCells.add(c1);
    this.safeZoneCells.add(c2);
    this.tiles[c1] = TileState.SAFE_ZONE;
    this.tiles[c2] = TileState.SAFE_ZONE;
  }

  private setupStepLightWave(levelNum: number): void {
    this.setupSafeZones();
    const total = this.cols * this.rows;
    const targetCount = Math.max(2, Math.min(Math.floor(total * 0.28), 3 + Math.floor(levelNum / 2)));
    const lavaCount = Math.max(1, Math.min(Math.floor(total * 0.22), 2 + levelNum));

    this.placeRandomTiles(TileState.LAVA, lavaCount, true);
    this.placeRandomTiles(TileState.TARGET, targetCount, false);
  }

  private setupLavaBorderWave(levelNum: number): void {
    const total = this.cols * this.rows;
    for (let c = 0; c < this.cols; c++) {
      this.tiles[this.idx(c, 0)] = TileState.LAVA;
      if (this.rows >= 4) {
        this.tiles[this.idx(c, this.rows - 1)] = TileState.LAVA;
      }
    }
    this.setupSafeZones();
    const extraLava = Math.max(0, Math.min(Math.floor(total * 0.16), Math.floor(levelNum / 2)));
    this.placeRandomTiles(TileState.WARN, extraLava, true);
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const i = this.idx(c, r);
        if (this.tiles[i] === TileState.WARN) {
          this.scheduledLava.push({ col: c, row: r, timer: 1.1, duration: 1.1, active: false });
        }
      }
    }
    const targetCount = Math.max(2, Math.min(Math.floor(total * 0.3), 3 + Math.floor(levelNum / 2)));
    this.placeRandomTiles(TileState.TARGET, targetCount, false);
  }

  private setupSweeperWave(levelNum: number): void {
    this.setupSafeZones();
    const total = this.cols * this.rows;
    const speed = Math.min(2.4, 0.85 + levelNum * 0.14);
    const gapSize = Math.max(1, Math.min(2, this.cols - 2));
    this.sweepers.push({
      axis: 'row',
      pos: 1,
      dir: 1,
      speed,
      thickness: 1,
      gapStart: Math.floor(Math.random() * Math.max(1, this.cols - gapSize)),
      gapSize,
    });
    if (levelNum >= 5 && this.cols >= 4 && this.rows >= 4) {
      this.sweepers.push({
        axis: 'col',
        pos: this.cols - 2,
        dir: -1,
        speed: speed * 0.85,
        thickness: 1,
        gapStart: Math.floor(Math.random() * Math.max(1, this.rows - 2)),
        gapSize: 2,
      });
    }
    const targetCount = Math.max(2, Math.min(Math.floor(total * 0.32), 4 + Math.floor(levelNum / 2)));
    this.placeRandomTiles(TileState.TARGET, targetCount, false);
  }

  private setupCrossfireWave(levelNum: number): void {
    this.setupSafeZones();
    const total = this.cols * this.rows;
    const midCol = Math.floor(this.cols / 2);
    const midRow = Math.floor(this.rows / 2);
    for (let r = 0; r < this.rows; r++) {
      if (r === midRow || r === 0) continue;
      const i = this.idx(midCol, r);
      this.tiles[i] = TileState.WARN;
      this.scheduledLava.push({ col: midCol, row: r, timer: 1.0, duration: 1.0, active: false });
    }
    for (let c = 0; c < this.cols; c++) {
      if (c === midCol || c === 0 || c === this.cols - 1) continue;
      const i = this.idx(c, midRow);
      this.tiles[i] = TileState.WARN;
      this.scheduledLava.push({ col: c, row: midRow, timer: 1.2, duration: 1.2, active: false });
    }
    const targetCount = Math.max(2, Math.min(Math.floor(total * 0.32), 4 + Math.floor(levelNum / 2)));
    this.placeRandomTiles(TileState.TARGET, targetCount, false);
  }

  private setupLavaFloodWave(levelNum: number): void {
    this.setupSafeZones();
    const total = this.cols * this.rows;
    const lavaPatches = Math.max(1, Math.min(Math.floor(total * 0.25), 2 + levelNum));
    this.placeRandomTiles(TileState.LAVA, lavaPatches, true);
    const targetCount = Math.max(2, Math.min(Math.floor(total * 0.32), 4 + Math.floor(levelNum / 2)));
    this.placeRandomTiles(TileState.TARGET, targetCount, false);
    const gapSize = Math.max(1, Math.min(2, this.rows - 2));
    this.sweepers.push({
      axis: 'col',
      pos: 1,
      dir: 1,
      speed: Math.min(2.6, 0.9 + levelNum * 0.12),
      thickness: 1,
      gapStart: Math.min(1, Math.max(0, this.rows - gapSize)),
      gapSize,
    });
  }

  private placeRandomTiles(state: TileState, count: number, avoidOccupied: boolean): void {
    const candidates: number[] = [];
    for (let i = 0; i < this.tiles.length; i++) {
      if (this.tiles[i] !== TileState.SAFE) continue;
      if (this.safeZoneCells.has(i)) continue;
      if (avoidOccupied && this.occupiedCells.has(i)) continue;
      candidates.push(i);
    }
    for (let k = candidates.length - 1; k > 0; k--) {
      const j = Math.floor(Math.random() * (k + 1));
      const tmp = candidates[k];
      candidates[k] = candidates[j];
      candidates[j] = tmp;
    }
    const n = Math.min(count, candidates.length);
    for (let i = 0; i < n; i++) {
      this.tiles[candidates[i]] = state;
      this.tileTimers[candidates[i]] = 0;
    }
  }

  private recountTargets(): void {
    let left = 0;
    for (let i = 0; i < this.tiles.length; i++) {
      if (this.tiles[i] === TileState.TARGET) left++;
    }
    this.targetsLeft = left;
    if (left > this.targetsTotal || this.targetsTotal === 0) {
      this.targetsTotal = Math.max(left, 1);
    }
  }

  /**
   * Direct player interaction (touch/click/drag on a specific cell).
   */
  public triggerCellStep(col: number, row: number): void {
    if (this.gameOverTriggered || this.clearSweepTimer > 0) return;
    if (col < 0 || col >= this.cols || row < 0 || row >= this.rows) return;
    const i = this.idx(col, row);
    this.evaluateCellContact(i, col, row);
  }

  public triggerJumpDodge(): void {
    if (this.gameOverTriggered || this.clearSweepTimer > 0) return;
    this.airborneTimer = 0.6;
    sound.playJump();
    sound.haptic(20);
    this.spawnText(0.5, 0.5, 'JUMP SAFE', '#7dd3fc');
  }

  private evaluateCellContact(i: number, col: number, row: number): void {
    const state = this.tiles[i];
    const u = (col + 0.5) / this.cols;
    const v = (row + 0.5) / this.rows;

    if (state === TileState.TARGET) {
      this.tiles[i] = TileState.CLEARED;
      this.tileTimers[i] = 0.55;
      this.combo += 1;
      const pts = 100 * Math.min(6, this.combo);
      this.addScore(pts);
      sound.playTargetCollect(this.combo);
      sound.haptic(15);
      this.spawnBurst(u, v, '#f8fafc', 12);
      this.spawnBurst(u, v, '#4ade80', 8);
      this.spawnText(u, v, this.combo > 1 ? `+${pts} ×${this.combo}` : `+${pts}`, '#ffffff');

      this.targetsLeft = Math.max(0, this.targetsLeft - 1);
      if (this.targetsLeft === 0) {
        this.triggerWaveClear();
      }
    } else if (state === TileState.LAVA && this.invulnTimer <= 0 && this.airborneTimer <= 0) {
      this.damagePlayer(u, v);
    }
  }

  private damagePlayer(u: number, v: number): void {
    this.lives = Math.max(0, this.lives - 1);
    this.combo = 0;
    this.invulnTimer = 0.95;
    this.hitFlash = 1.0;
    sound.playLavaHit();
    sound.haptic([60, 40, 80]);
    this.spawnBurst(u, v, '#ef4444', 18);
    this.spawnBurst(u, v, '#fbbf24', 8);
    this.spawnText(u, v, '-1 Life', '#fca5a5');

    if (this.lives <= 0) {
      this.gameOverTriggered = true;
      sound.playGameOver();
    }
  }

  private triggerWaveClear(): void {
    const bonus = 500 * this.level;
    this.addScore(bonus);
    this.greenFlash = 0.9;
    this.clearSweepTimer = 1.05;
    sound.playWaveClear();
    sound.haptic([25, 30, 25, 30, 40]);
    this.spawnText(0.5, 0.45, `Clear +${bonus}`, '#86efac');
    for (let i = 0; i < this.tiles.length; i++) {
      this.tiles[i] = TileState.SAFE_ZONE;
    }
  }

  private addScore(points: number): void {
    this.score += points;
    if (this.score > this.highScore) {
      this.highScore = this.score;
      this.writeNumber(STORAGE_HIGH_SCORE, this.highScore);
    }
  }

  private spawnBurst(u: number, v: number, color: string, count: number): void {
    for (let i = 0; i < count; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 0.08 + Math.random() * 0.22;
      this.particles.push({
        u,
        v,
        vu: Math.cos(ang) * spd,
        vv: Math.sin(ang) * spd,
        color,
        size: 3 + Math.random() * 4.5,
        age: 0,
        maxAge: 0.35 + Math.random() * 0.3,
      });
    }
  }

  private spawnText(u: number, v: number, text: string, color: string): void {
    this.floatingTexts.push({
      id: this.nextTextId++,
      u,
      v,
      text,
      color,
      age: 0,
      maxAge: 0.85,
    });
  }

  public update(dt: number, activeMotionCells?: Set<number>, energies?: Float32Array): void {
    const safeDt = Math.min(0.05, Math.max(0, dt));
    this.time += safeDt;

    if (this.hitFlash > 0) this.hitFlash = Math.max(0, this.hitFlash - safeDt * 2.8);
    if (this.greenFlash > 0) this.greenFlash = Math.max(0, this.greenFlash - safeDt * 1.4);
    if (this.invulnTimer > 0) this.invulnTimer = Math.max(0, this.invulnTimer - safeDt);
    if (this.airborneTimer > 0) this.airborneTimer = Math.max(0, this.airborneTimer - safeDt);
    if (this.waveBannerTimer > 0) {
      this.waveBannerTimer -= safeDt;
      if (this.waveBannerTimer <= 0) this.waveBanner = null;
    }

    if (energies) {
      this.motionEnergies = energies;
    }
    if (activeMotionCells) {
      this.occupiedCells = activeMotionCells;
    }

    // Update particles & floating texts even during wave clear
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.age += safeDt;
      p.u += p.vu * safeDt;
      p.v += p.vv * safeDt;
      p.vu *= 0.94;
      p.vv *= 0.94;
      if (p.age >= p.maxAge) this.particles.splice(i, 1);
    }

    for (let i = this.floatingTexts.length - 1; i >= 0; i--) {
      const t = this.floatingTexts[i];
      t.age += safeDt;
      t.v -= safeDt * 0.11;
      if (t.age >= t.maxAge) this.floatingTexts.splice(i, 1);
    }

    if (this.gameOverTriggered) return;

    // Wait out celebratory green safe-zone sweep between waves
    if (this.clearSweepTimer > 0) {
      this.clearSweepTimer -= safeDt;
      if (this.clearSweepTimer <= 0) {
        this.targetsTotal = 0;
        this.startWave(this.level + 1);
      }
      return;
    }

    // Update wave countdown timer
    this.waveTimer = Math.max(0, this.waveTimer - safeDt);
    if (this.waveTimer <= 0) {
      this.damagePlayer(0.5, 0.5);
      if (!this.gameOverTriggered) {
        this.waveTimer = this.waveDuration;
      }
      return;
    }

    // Decay cleared tiles back to blue safe tiles
    for (let i = 0; i < this.tiles.length; i++) {
      if (this.tiles[i] === TileState.CLEARED) {
        this.tileTimers[i] -= safeDt;
        if (this.tileTimers[i] <= 0) {
          this.tiles[i] = this.safeZoneCells.has(i) ? TileState.SAFE_ZONE : TileState.SAFE;
        }
      }
    }

    // Update scheduled WARN -> LAVA flips
    for (let i = this.scheduledLava.length - 1; i >= 0; i--) {
      const s = this.scheduledLava[i];
      s.timer -= safeDt;
      if (s.timer <= 0) {
        const cellIdx = this.idx(s.col, s.row);
        if (this.tiles[cellIdx] === TileState.WARN) {
          this.tiles[cellIdx] = TileState.LAVA;
        }
        this.scheduledLava.splice(i, 1);
      }
    }

    // Update moving sweeper bars (clear previous sweeper tiles gently using a rebuild pass on non-permanent cells)
    if (this.sweepers.length > 0) {
      this.updateSweepers(safeDt);
    }

    // Periodic dynamic hazard pulse on higher levels
    this.hazardTickTimer -= safeDt;
    if (this.hazardTickTimer <= 0) {
      const interval = Math.max(1.3, 3.2 - this.level * 0.22);
      this.hazardTickTimer = interval;
      const warnCount = Math.min(4, 1 + Math.floor(this.level / 2));
      const added: number[] = [];
      for (let k = 0; k < warnCount; k++) {
        const c = Math.floor(Math.random() * this.cols);
        const r = Math.floor(Math.random() * this.rows);
        const cellIdx = this.idx(c, r);
        if (this.tiles[cellIdx] === TileState.SAFE && !this.safeZoneCells.has(cellIdx)) {
          this.tiles[cellIdx] = TileState.WARN;
          this.scheduledLava.push({ col: c, row: r, timer: 1.05, duration: 1.05, active: false });
          added.push(cellIdx);
        }
      }
      if (added.length > 0) {
        sound.playWarn();
      }
    }

    // Evaluate live AR camera foot-motion contacts
    if (activeMotionCells && activeMotionCells.size > 0) {
      for (const cellIdx of activeMotionCells) {
        if (cellIdx >= 0 && cellIdx < this.tiles.length) {
          const row = Math.floor(cellIdx / this.cols);
          const col = cellIdx % this.cols;
          this.evaluateCellContact(cellIdx, col, row);
        }
      }
    }
  }

  private updateSweepers(dt: number): void {
    // Advance sweeper positions and render them cleanly without erasing TARGET/SAFE_ZONE/WARN
    const sweeperSet = new Set<number>();

    for (const sw of this.sweepers) {
      const limit = sw.axis === 'row' ? this.rows - 1 : this.cols - 1;
      sw.pos += sw.dir * sw.speed * dt;
      if (sw.pos >= limit) {
        sw.pos = limit;
        sw.dir = -1;
        sw.gapStart = Math.floor(Math.random() * Math.max(1, (sw.axis === 'row' ? this.cols : this.rows) - sw.gapSize));
      } else if (sw.pos <= 0) {
        sw.pos = 0;
        sw.dir = 1;
        sw.gapStart = Math.floor(Math.random() * Math.max(1, (sw.axis === 'row' ? this.cols : this.rows) - sw.gapSize));
      }

      const lineIdx = Math.round(sw.pos);
      if (sw.axis === 'row') {
        for (let c = 0; c < this.cols; c++) {
          if (c >= sw.gapStart && c < sw.gapStart + sw.gapSize) continue;
          const cell = this.idx(c, lineIdx);
          if (!this.safeZoneCells.has(cell) && this.tiles[cell] !== TileState.TARGET) {
            sweeperSet.add(cell);
          }
        }
      } else {
        for (let r = 0; r < this.rows; r++) {
          if (r >= sw.gapStart && r < sw.gapStart + sw.gapSize) continue;
          const cell = this.idx(lineIdx, r);
          if (!this.safeZoneCells.has(cell) && this.tiles[cell] !== TileState.TARGET) {
            sweeperSet.add(cell);
          }
        }
      }
    }

    // Tag sweeper cells as active lava when sweeping, restore safe when passing on pure sweeper waves
    const pureSweeper = this.patternName === 'Moving Sweeper';
    for (let i = 0; i < this.tiles.length; i++) {
      if (this.tiles[i] === TileState.TARGET || this.tiles[i] === TileState.WARN || this.tiles[i] === TileState.CLEARED) {
        continue;
      }
      if (this.safeZoneCells.has(i)) {
        this.tiles[i] = TileState.SAFE_ZONE;
        continue;
      }
      if (sweeperSet.has(i)) {
        this.tiles[i] = TileState.LAVA;
      } else if (pureSweeper && this.tiles[i] === TileState.LAVA) {
        this.tiles[i] = TileState.SAFE;
      }
    }
  }

  public getHUDState(): GameHUDState {
    return {
      score: this.score,
      highScore: this.highScore,
      level: this.level,
      bestLevel: this.bestLevel,
      lives: this.lives,
      maxLives: this.maxLives,
      combo: this.combo,
      targetsLeft: this.targetsLeft,
      targetsTotal: this.targetsTotal,
      waveTimer: this.waveTimer,
      waveDuration: this.waveDuration,
      waveBanner: this.waveBanner,
      patternName: this.patternName,
      isInvulnerable: this.invulnTimer > 0,
      isAirborne: this.airborneTimer > 0,
      hitFlash: this.hitFlash,
      greenFlash: this.greenFlash,
    };
  }
}
