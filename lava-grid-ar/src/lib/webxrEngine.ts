import * as THREE from 'three';
import { LavaGameEngine } from '../game/engine';
import { TileState } from '../game/types';

export interface FloorSizePreset {
  label: string;
  widthM: number;
  depthM: number;
}

export const FLOOR_SIZE_PRESETS: FloorSizePreset[] = [
  { label: '2m × 1.5m', widthM: 2.0, depthM: 1.5 },
  { label: '3m × 2.2m', widthM: 3.0, depthM: 2.2 },
  { label: '4m × 3m', widthM: 4.0, depthM: 3.0 },
];

export type WebXRPhase = 'SCANNING' | 'COUNTDOWN' | 'PLAYING' | 'PAUSED' | 'GAME_OVER';

export interface WebXRCallbacks {
  onFloorDetected: (detected: boolean) => void;
  onSessionEnd: () => void;
  onGameFrame: (dt: number) => void;
  onError: (msg: string) => void;
}

// Pre-allocated scratch math objects (zero GC in 60-90fps AR loop)
const _worldPos = new THREE.Vector3();
const _localPos = new THREE.Vector3();
const _invGroupMat = new THREE.Matrix4();
const _hitMat = new THREE.Matrix4();
const _hitPos = new THREE.Vector3();
const _hitQuat = new THREE.Quaternion();
const _hitScale = new THREE.Vector3();
const _euler = new THREE.Euler(0, 0, 0, 'YXZ');
const _upVec = new THREE.Vector3(0, 1, 0);

/**
 * Checks whether this mobile browser supports real 6-DOF WebXR ARCore floor tracking.
 */
export async function checkWebXRSupport(): Promise<boolean> {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & {
    xr?: { isSessionSupported: (mode: string) => Promise<boolean> };
  };
  if (!nav.xr || typeof nav.xr.isSessionSupported !== 'function') {
    return false;
  }
  try {
    return await nav.xr.isSessionSupported('immersive-ar');
  } catch {
    return false;
  }
}

function createTileTexture(
  kind: 'safe' | 'target' | 'warn' | 'lava' | 'green',
  maxAnisotropy: number,
): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    // Dark LED housing bezel
    ctx.fillStyle = '#070b14';
    ctx.fillRect(0, 0, size, size);

    const pad = 12;
    const inner = size - pad * 2;

    if (kind === 'safe') {
      ctx.fillStyle = '#1d4ed8';
      ctx.fillRect(pad, pad, inner, inner);
      ctx.fillStyle = '#2563eb';
      ctx.fillRect(pad + 22, pad + 22, inner - 44, inner - 44);
      ctx.strokeStyle = '#bfdbfe';
      ctx.lineWidth = 8;
      ctx.strokeRect(pad + 4, pad + 4, inner - 8, inner - 8);
    } else if (kind === 'target') {
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(pad, pad, inner, inner);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 10;
      ctx.strokeRect(pad + 5, pad + 5, inner - 10, inner - 10);
      // Blue accessible inner beacon ring
      ctx.beginPath();
      ctx.arc(size / 2, size / 2, 54, 0, Math.PI * 2);
      ctx.strokeStyle = '#2563eb';
      ctx.lineWidth = 16;
      ctx.stroke();
    } else if (kind === 'warn') {
      ctx.fillStyle = '#f59e0b';
      ctx.fillRect(pad, pad, inner, inner);
      ctx.fillStyle = '#fbbf24';
      ctx.fillRect(pad + 24, pad + 24, inner - 48, inner - 48);
      ctx.strokeStyle = '#fef08a';
      ctx.lineWidth = 10;
      ctx.strokeRect(pad + 5, pad + 5, inner - 10, inner - 10);
    } else if (kind === 'lava') {
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(pad, pad, inner, inner);
      ctx.fillStyle = '#b91c1c';
      ctx.fillRect(pad + 22, pad + 22, inner - 44, inner - 44);
      // Crisp accessible X hazard cross
      ctx.strokeStyle = 'rgba(254, 202, 202, 0.72)';
      ctx.lineWidth = 10;
      ctx.beginPath();
      ctx.moveTo(pad + 18, pad + 18);
      ctx.lineTo(size - pad - 18, size - pad - 18);
      ctx.moveTo(size - pad - 18, pad + 18);
      ctx.lineTo(pad + 18, size - pad - 18);
      ctx.stroke();
      ctx.strokeStyle = '#fecaca';
      ctx.lineWidth = 8;
      ctx.strokeRect(pad + 4, pad + 4, inner - 8, inner - 8);
    } else {
      ctx.fillStyle = '#16a34a';
      ctx.fillRect(pad, pad, inner, inner);
      ctx.fillStyle = '#22c55e';
      ctx.fillRect(pad + 22, pad + 22, inner - 44, inner - 44);
      ctx.strokeStyle = '#bbf7d0';
      ctx.lineWidth = 8;
      ctx.strokeRect(pad + 4, pad + 4, inner - 8, inner - 8);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = Math.max(1, maxAnisotropy);
  tex.needsUpdate = true;
  return tex;
}

/**
 * True 6-DOF WebXR ARCore floor-anchored Lava Grid renderer & player position tracker.
 * Pins the 3D LED tile board directly to the physical room floor using ARCore hit-test
 * planes and anchors so it never drifts or slides even when walking around the room.
 */
export class WebXRLavaController {
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private session: XRSession | null = null;
  private hitTestSource: XRHitTestSource | null = null;
  private hitTestRequested = false;
  private localRefSpace: XRReferenceSpace | null = null;
  private floorAnchor: XRAnchor | null = null;

  private gridGroup: THREE.Group;
  private baseMesh: THREE.Mesh | null = null;
  private borderLines: THREE.LineLoop | null = null;
  private tileMeshes: THREE.Mesh[] = [];
  private playerRing: THREE.Mesh;
  private reticleMesh: THREE.Mesh;

  private textures: Record<'safe' | 'target' | 'warn' | 'lava' | 'green', THREE.CanvasTexture>;
  private materials: Record<'safe' | 'target' | 'warn' | 'lava' | 'green', THREE.MeshBasicMaterial>;
  private lastTileStates: TileState[] = [];

  private engine: LavaGameEngine;
  private callbacks: WebXRCallbacks;
  private phase: WebXRPhase = 'SCANNING';

  private sizePreset: FloorSizePreset = FLOOR_SIZE_PRESETS[1];
  private yawOffsetRad = 0;
  private floorDetected = false;
  private isLocked = false;
  private lastHitPose: XRHitTestResult | null = null;
  private standingHeightSum = 0;
  private standingHeightSamples = 0;
  private baselineHeadY = 1.45;
  private lastJumpTriggerTs = 0;
  private lastTimeMs = 0;
  private lastActiveCellIdx = -1;

  constructor(
    mountEl: HTMLElement,
    engine: LavaGameEngine,
    callbacks: WebXRCallbacks,
  ) {
    this.engine = engine;
    this.callbacks = callbacks;

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.xr.enabled = true;
    this.renderer.setClearColor(0x000000, 0);
    mountEl.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.05, 30);

    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    this.textures = {
      safe: createTileTexture('safe', maxAniso),
      target: createTileTexture('target', maxAniso),
      warn: createTileTexture('warn', maxAniso),
      lava: createTileTexture('lava', maxAniso),
      green: createTileTexture('green', maxAniso),
    };

    const makeMat = (map: THREE.CanvasTexture, opacity: number) =>
      new THREE.MeshBasicMaterial({
        map,
        transparent: true,
        opacity,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });

    this.materials = {
      safe: makeMat(this.textures.safe, 0.88),
      target: makeMat(this.textures.target, 0.96),
      warn: makeMat(this.textures.warn, 0.92),
      lava: makeMat(this.textures.lava, 0.92),
      green: makeMat(this.textures.green, 0.92),
    };

    // Floor-anchored 3D LED board group (stays locked to real-world floor!)
    this.gridGroup = new THREE.Group();
    this.gridGroup.visible = false;
    this.scene.add(this.gridGroup);

    // Center floor target reticle shown while scanning floor plane
    const retGeo = new THREE.RingGeometry(0.11, 0.145, 32).rotateX(-Math.PI / 2);
    const retMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
    });
    this.reticleMesh = new THREE.Mesh(retGeo, retMat);
    this.reticleMesh.visible = false;
    this.scene.add(this.reticleMesh);

    // Player real-world foot-position ring drawn flat on the floor beneath the user
    const prGeo = new THREE.RingGeometry(0.16, 0.21, 32).rotateX(-Math.PI / 2);
    const prMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.92,
      side: THREE.DoubleSide,
    });
    this.playerRing = new THREE.Mesh(prGeo, prMat);
    this.playerRing.visible = false;
    this.scene.add(this.playerRing);

    this.rebuildGridGeometry();
  }

  public rebuildGridGeometry(): void {
    // Clean up old meshes
    if (this.baseMesh) {
      this.gridGroup.remove(this.baseMesh);
      this.baseMesh.geometry.dispose();
      (this.baseMesh.material as THREE.Material).dispose();
      this.baseMesh = null;
    }
    if (this.borderLines) {
      this.gridGroup.remove(this.borderLines);
      this.borderLines.geometry.dispose();
      (this.borderLines.material as THREE.Material).dispose();
      this.borderLines = null;
    }
    for (const mesh of this.tileMeshes) {
      this.gridGroup.remove(mesh);
      mesh.geometry.dispose();
    }
    this.tileMeshes = [];
    this.lastTileStates = [];

    const cols = this.engine.cols;
    const rows = this.engine.rows;
    const totalW = this.sizePreset.widthM;
    const totalD = this.sizePreset.depthM;
    const cellW = totalW / cols;
    const cellD = totalD / rows;
    const gap = Math.min(cellW, cellD) * 0.055;

    // Dark rubber LED mat underneath all tiles so bright sunlight concrete still pops
    const baseGeo = new THREE.PlaneGeometry(totalW + 0.06, totalD + 0.06).rotateX(-Math.PI / 2);
    const baseMat = new THREE.MeshBasicMaterial({
      color: 0x050912,
      transparent: true,
      opacity: 0.56,
      depthWrite: false,
    });
    this.baseMesh = new THREE.Mesh(baseGeo, baseMat);
    this.baseMesh.position.y = 0.002;
    this.gridGroup.add(this.baseMesh);

    // Crisp outer perimeter glowing border rail
    const hw = totalW / 2 + 0.03;
    const hd = totalD / 2 + 0.03;
    const borderPts = [
      new THREE.Vector3(-hw, 0.012, -hd),
      new THREE.Vector3(hw, 0.012, -hd),
      new THREE.Vector3(hw, 0.012, hd),
      new THREE.Vector3(-hw, 0.012, hd),
    ];
    const borderGeo = new THREE.BufferGeometry().setFromPoints(borderPts);
    const borderMat = new THREE.LineBasicMaterial({ color: 0xe0f2fe });
    this.borderLines = new THREE.LineLoop(borderGeo, borderMat);
    this.gridGroup.add(this.borderLines);

    // Individual LED tile planes laid perfectly flat on the real floor (Y = 0.006m)
    const tileGeo = new THREE.PlaneGeometry(cellW - gap, cellD - gap).rotateX(-Math.PI / 2);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const mesh = new THREE.Mesh(tileGeo, this.materials.safe);
        const lx = -totalW / 2 + (c + 0.5) * cellW;
        const lz = -totalD / 2 + (r + 0.5) * cellD;
        mesh.position.set(lx, 0.008, lz);
        this.gridGroup.add(mesh);
        this.tileMeshes.push(mesh);
        this.lastTileStates.push(TileState.SAFE);
      }
    }
  }

  public setSizePreset(preset: FloorSizePreset): void {
    this.sizePreset = preset;
    this.rebuildGridGeometry();
  }

  public rotateGrid(deltaDeg: number): void {
    this.yawOffsetRad += THREE.MathUtils.degToRad(deltaDeg);
    if (!this.isLocked && this.floorDetected) {
      this.gridGroup.rotation.y = this.yawOffsetRad;
    }
  }

  public setPhase(phase: WebXRPhase): void {
    this.phase = phase;
    if (phase === 'SCANNING') {
      this.unlockFloor();
    }
  }

  public isFloorDetected(): boolean {
    return this.floorDetected;
  }

  public isFloorLocked(): boolean {
    return this.isLocked;
  }

  public async startSession(overlayRoot: HTMLElement): Promise<boolean> {
    const nav = navigator as Navigator & {
      xr?: { requestSession: (mode: string, opts: Record<string, unknown>) => Promise<XRSession> };
    };
    if (!nav.xr) {
      this.callbacks.onError('WebXR AR is not available in this browser.');
      return false;
    }

    try {
      const session = await nav.xr.requestSession('immersive-ar', {
        requiredFeatures: ['hit-test', 'local-floor'],
        optionalFeatures: ['dom-overlay', 'anchors'],
        domOverlay: { root: overlayRoot },
      }).catch(async () => {
        // Fallback if 'local-floor' isn't advertised (still real ARCore 6-DOF with 'local')
        return nav.xr!.requestSession('immersive-ar', {
          requiredFeatures: ['hit-test', 'local'],
          optionalFeatures: ['dom-overlay', 'anchors'],
          domOverlay: { root: overlayRoot },
        });
      });

      this.session = session;
      this.renderer.xr.setReferenceSpaceType('local-floor');
      try {
        await this.renderer.xr.setSession(session);
      } catch {
        this.renderer.xr.setReferenceSpaceType('local');
        await this.renderer.xr.setSession(session);
      }

      this.localRefSpace = this.renderer.xr.getReferenceSpace();
      this.hitTestRequested = false;
      this.hitTestSource = null;
      this.floorDetected = false;
      this.isLocked = false;
      this.floorAnchor = null;
      this.standingHeightSum = 0;
      this.standingHeightSamples = 0;
      this.lastTimeMs = performance.now();

      session.addEventListener('end', () => {
        this.cleanupSession();
        this.callbacks.onSessionEnd();
      });

      this.renderer.setAnimationLoop((timeMs, frame) => {
        this.onXRFrame(timeMs, frame);
      });

      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not start ARCore camera session.';
      this.callbacks.onError(msg);
      return false;
    }
  }

  /**
   * Locks the 3D LED floor block permanently to the currently detected physical floor plane!
   * Uses a real ARCore XRAnchor when supported so it never slides away even when walking across the room.
   */
  public async lockFloorToCurrentPlane(): Promise<boolean> {
    if (!this.floorDetected) return false;
    this.isLocked = true;
    this.reticleMesh.visible = false;
    this.standingHeightSum = 0;
    this.standingHeightSamples = 0;
    this.lastActiveCellIdx = -1;

    // Create native ARCore persistent anchor if the browser supports anchors
    if (this.lastHitPose) {
      const hitWithAnchor = this.lastHitPose as XRHitTestResult & {
        createAnchor?: () => Promise<XRAnchor>;
      };
      if (typeof hitWithAnchor.createAnchor === 'function') {
        try {
          if (this.floorAnchor) {
            this.floorAnchor.delete?.();
            this.floorAnchor = null;
          }
          this.floorAnchor = await hitWithAnchor.createAnchor();
        } catch {
          // Safe fallback: local-floor 6-DOF world position stays anchored too
          this.floorAnchor = null;
        }
      }
    }

    return true;
  }

  public unlockFloor(): void {
    this.isLocked = false;
    if (this.floorAnchor) {
      try {
        this.floorAnchor.delete?.();
      } catch {
        // ignore
      }
      this.floorAnchor = null;
    }
    this.playerRing.visible = false;
    this.lastActiveCellIdx = -1;
  }

  private onXRFrame(timeMs: number, frame: XRFrame | undefined): void {
    const dt = Math.min(0.05, Math.max(0, (timeMs - this.lastTimeMs) / 1000));
    this.lastTimeMs = timeMs;

    if (!frame || !this.session) {
      this.renderer.render(this.scene, this.camera);
      return;
    }

    const refSpace = this.localRefSpace ?? this.renderer.xr.getReferenceSpace();
    if (!refSpace) {
      this.renderer.render(this.scene, this.camera);
      return;
    }

    // Request viewer hit-test source once session starts
    if (!this.hitTestRequested) {
      this.hitTestRequested = true;
      this.session
        .requestReferenceSpace('viewer')
        .then((viewerSpace) => {
          return this.session?.requestHitTestSource?.({ space: viewerSpace });
        })
        .then((source) => {
          if (source) this.hitTestSource = source;
        })
        .catch(() => {});
    }

    // 1. SCANNING: live ARCore floor plane detection
    if (!this.isLocked && this.hitTestSource) {
      const results = frame.getHitTestResults(this.hitTestSource);
      if (results.length > 0) {
        const hit = results[0];
        this.lastHitPose = hit;
        const pose = hit.getPose(refSpace);
        if (pose) {
          _hitMat.fromArray(pose.transform.matrix);
          _hitMat.decompose(_hitPos, _hitQuat, _hitScale);

          // Keep grid strictly flat/horizontal on the real floor (only allow yaw rotation!)
          this.gridGroup.position.copy(_hitPos);
          this.gridGroup.quaternion.setFromAxisAngle(_upVec, this.yawOffsetRad);
          this.gridGroup.visible = true;

          this.reticleMesh.position.set(_hitPos.x, _hitPos.y + 0.015, _hitPos.z);
          this.reticleMesh.visible = true;

          if (!this.floorDetected) {
            this.floorDetected = true;
            this.callbacks.onFloorDetected(true);
          }
        }
      } else if (this.floorDetected && !this.isLocked) {
        // Keep last valid placement visible while sweeping camera slightly
      }
    }

    // 2. LOCKED: continuously track native ARCore XRAnchor pose (if created)
    if (this.isLocked && this.floorAnchor) {
      const anchorPose = frame.getPose(this.floorAnchor.anchorSpace, refSpace);
      if (anchorPose) {
        _hitMat.fromArray(anchorPose.transform.matrix);
        _hitMat.decompose(_hitPos, _hitQuat, _hitScale);
        this.gridGroup.position.copy(_hitPos);
        this.gridGroup.quaternion.setFromAxisAngle(_upVec, this.yawOffsetRad);
      }
    }

    // 3. REAL-WORLD 6-DOF PLAYER TRACKING (step onto white tiles, jump over lava!)
    if (this.isLocked && this.phase === 'PLAYING') {
      const viewerPose = frame.getViewerPose(refSpace);
      if (viewerPose) {
        const p = viewerPose.transform.position;
        _worldPos.set(p.x, p.y, p.z);

        // Learn standing phone height gently during first ~1.5s for accurate jump detection
        if (this.standingHeightSamples < 45) {
          this.standingHeightSum += p.y;
          this.standingHeightSamples++;
          this.baselineHeadY = this.standingHeightSum / this.standingHeightSamples;
        } else if (p.y < this.baselineHeadY + 0.06 && p.y > this.baselineHeadY - 0.12) {
          this.baselineHeadY = this.baselineHeadY * 0.992 + p.y * 0.008;
        }

        // Physical upward jump detection! (> 11cm vertical rise above baseline)
        if (
          p.y - this.baselineHeadY > 0.11 &&
          timeMs - this.lastJumpTriggerTs > 680
        ) {
          this.lastJumpTriggerTs = timeMs;
          this.engine.triggerJumpDodge();
        }

        // Convert player's real-world position into the anchored floor block's local meter coords
        this.gridGroup.updateMatrixWorld(true);
        _invGroupMat.copy(this.gridGroup.matrixWorld).invert();
        _localPos.copy(_worldPos).applyMatrix4(_invGroupMat);

        const hw = this.sizePreset.widthM / 2;
        const hd = this.sizePreset.depthM / 2;
        const u = (_localPos.x + hw) / this.sizePreset.widthM;
        const v = (_localPos.z + hd) / this.sizePreset.depthM;

        if (u >= 0 && u <= 1 && v >= 0 && v <= 1) {
          const col = Math.min(this.engine.cols - 1, Math.max(0, Math.floor(u * this.engine.cols)));
          const row = Math.min(this.engine.rows - 1, Math.max(0, Math.floor(v * this.engine.rows)));
          const cellIdx = this.engine.idx(col, row);

          // Show blue foot-position ring projected straight down onto the real floor!
          this.playerRing.visible = true;
          this.playerRing.position.set(p.x, this.gridGroup.position.y + 0.02, p.z);

          if (cellIdx !== this.lastActiveCellIdx || this.engine.tiles[cellIdx] === TileState.LAVA) {
            this.lastActiveCellIdx = cellIdx;
            this.engine.triggerCellStep(col, row);
          }
        } else {
          this.playerRing.visible = false;
          this.lastActiveCellIdx = -1;
        }
      }
    }

    // Advance game loop & sync tile materials
    this.callbacks.onGameFrame(dt);
    this.syncTilesToEngine();

    this.renderer.render(this.scene, this.camera);
  }

  private syncTilesToEngine(): void {
    const count = Math.min(this.tileMeshes.length, this.engine.tiles.length);
    const pulse = 0.5 + 0.5 * Math.sin(this.engine.time * 12);
    this.materials.warn.opacity = 0.65 + pulse * 0.3;
    this.materials.target.opacity = 0.85 + pulse * 0.14;

    for (let i = 0; i < count; i++) {
      const state =
        this.phase === 'SCANNING' ? TileState.SAFE : this.engine.tiles[i];
      if (state === this.lastTileStates[i]) continue;
      this.lastTileStates[i] = state;

      const mesh = this.tileMeshes[i];
      switch (state) {
        case TileState.TARGET:
          mesh.material = this.materials.target;
          break;
        case TileState.WARN:
          mesh.material = this.materials.warn;
          break;
        case TileState.LAVA:
          mesh.material = this.materials.lava;
          break;
        case TileState.SAFE_ZONE:
        case TileState.CLEARED:
          mesh.material = this.materials.green;
          break;
        case TileState.SAFE:
        default:
          mesh.material = this.materials.safe;
          break;
      }
    }
  }

  public async endSession(): Promise<void> {
    if (this.session) {
      try {
        await this.session.end();
      } catch {
        this.cleanupSession();
      }
    } else {
      this.cleanupSession();
    }
  }

  private cleanupSession(): void {
    this.renderer.setAnimationLoop(null);
    if (this.hitTestSource) {
      try {
        this.hitTestSource.cancel();
      } catch {
        // ignore
      }
      this.hitTestSource = null;
    }
    this.unlockFloor();
    this.session = null;
    this.localRefSpace = null;
    this.hitTestRequested = false;
    this.floorDetected = false;
    this.gridGroup.visible = false;
    this.reticleMesh.visible = false;
    this.playerRing.visible = false;
  }

  public dispose(): void {
    this.cleanupSession();
    for (const mesh of this.tileMeshes) {
      mesh.geometry.dispose();
    }
    this.tileMeshes = [];
    if (this.baseMesh) {
      this.baseMesh.geometry.dispose();
      (this.baseMesh.material as THREE.Material).dispose();
    }
    if (this.borderLines) {
      this.borderLines.geometry.dispose();
      (this.borderLines.material as THREE.Material).dispose();
    }
    this.reticleMesh.geometry.dispose();
    (this.reticleMesh.material as THREE.Material).dispose();
    this.playerRing.geometry.dispose();
    (this.playerRing.material as THREE.Material).dispose();

    Object.values(this.materials).forEach((m) => m.dispose());
    Object.values(this.textures).forEach((t) => t.dispose());

    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
