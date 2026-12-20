import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { LavaGameEngine } from '../game/engine';
import { TileState } from '../game/types';

export interface FloorSizePreset {
  label: string;
  widthM: number;
  depthM: number;
}

export const FLOOR_SIZE_PRESETS: FloorSizePreset[] = [
  { label: '2.4m × 2.4m', widthM: 2.4, depthM: 2.4 },
  { label: '3.2m × 3.2m', widthM: 3.2, depthM: 3.2 },
  { label: '4.2m × 4.2m', widthM: 4.2, depthM: 4.2 },
];

export type WebXRPhase = 'SCANNING' | 'COUNTDOWN' | 'PLAYING' | 'PAUSED' | 'GAME_OVER';

export interface WebXRCallbacks {
  onFloorDetected: (detected: boolean) => void;
  onSessionEnd: () => void;
  onGameFrame: (dt: number) => void;
  onError: (msg: string) => void;
}

interface TileRig {
  group: THREE.Group;
  diffuser: THREE.Mesh;
  neonRing: THREE.Mesh;
  customWhite?: THREE.Object3D;
  customGreen?: THREE.Object3D;
  targetY: number;
  currentY: number;
  lastState: TileState;
}

// Pre-allocated scratch math objects (zero GC in 60-90fps AR loop)
const _worldPos = new THREE.Vector3();
const _localPos = new THREE.Vector3();
const _invGroupMat = new THREE.Matrix4();
const _hitMat = new THREE.Matrix4();
const _hitPos = new THREE.Vector3();
const _hitQuat = new THREE.Quaternion();
const _hitScale = new THREE.Vector3();
const _box = new THREE.Box3();
const _size = new THREE.Vector3();
const _center = new THREE.Vector3();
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

function createDiffuserTexture(
  kind: 'safe' | 'target' | 'warn' | 'lava' | 'green',
  maxAnisotropy: number,
): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    // Subtle micro-frosted polycarbonate surface grain so tiles look physically manufactured
    const baseColors = {
      safe: ['#1e3a8a', '#2563eb'],
      target: ['#e2e8f0', '#ffffff'],
      warn: ['#d97706', '#fbbf24'],
      lava: ['#991b1b', '#ef4444'],
      green: ['#14532d', '#22c55e'],
    }[kind];

    const grad = ctx.createRadialGradient(size / 2, size / 2, 18, size / 2, size / 2, size * 0.65);
    grad.addColorStop(0, baseColors[1]);
    grad.addColorStop(1, baseColors[0]);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    // Subtle LED matrix grid lines etched inside the glass diffuser
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 2;
    const step = 32;
    for (let i = step; i < size; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, size);
      ctx.moveTo(0, i);
      ctx.lineTo(size, i);
      ctx.stroke();
    }

    // Distinct accessible geometric symbols etched into diffuser face
    if (kind === 'target') {
      ctx.beginPath();
      ctx.arc(size / 2, size / 2, 56, 0, Math.PI * 2);
      ctx.strokeStyle = '#2563eb';
      ctx.lineWidth = 14;
      ctx.stroke();
    } else if (kind === 'lava') {
      ctx.strokeStyle = 'rgba(254, 202, 202, 0.72)';
      ctx.lineWidth = 12;
      ctx.beginPath();
      ctx.moveTo(46, 46);
      ctx.lineTo(size - 46, size - 46);
      ctx.moveTo(size - 46, 46);
      ctx.lineTo(46, size - 46);
      ctx.stroke();
    } else if (kind === 'green') {
      ctx.strokeStyle = 'rgba(220, 252, 231, 0.55)';
      ctx.lineWidth = 10;
      ctx.strokeRect(44, 44, size - 88, size - 88);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = Math.max(1, maxAnisotropy);
  tex.needsUpdate = true;
  return tex;
}

function makeRoundedSlabGeometry(w: number, d: number, h: number, radius: number): THREE.ExtrudeGeometry {
  const hw = w / 2;
  const hd = d / 2;
  const r = Math.min(radius, hw * 0.25, hd * 0.25);

  const shape = new THREE.Shape();
  shape.moveTo(-hw + r, -hd);
  shape.lineTo(hw - r, -hd);
  shape.quadraticCurveTo(hw, -hd, hw, -hd + r);
  shape.lineTo(hw, hd - r);
  shape.quadraticCurveTo(hw, hd, hw - r, hd);
  shape.lineTo(-hw + r, hd);
  shape.quadraticCurveTo(-hw, hd, -hw, hd - r);
  shape.lineTo(-hw, -hd + r);
  shape.quadraticCurveTo(-hw, -hd, -hw + r, -hd);

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: h,
    bevelEnabled: true,
    bevelThickness: Math.min(0.008, h * 0.35),
    bevelSize: Math.min(0.008, r * 0.45),
    bevelSegments: 2,
  });
  geo.rotateX(-Math.PI / 2);
  return geo;
}

/**
 * True 6-DOF WebXR ARCore 3D floor-tile arena controller.
 * Renders multi-part beveled 3D LED floor hardware slabs fitted into a raised
 * dark perimeter curb frame, with mechanical step-depression physics and optional
 * custom local .glb/.gltf model support for White & Green tiles.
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
  private frameObjects: THREE.Object3D[] = [];
  private tileRigs: TileRig[] = [];
  private sharedTileGeos: THREE.BufferGeometry[] = [];
  private sharedFrameMats: THREE.Material[] = [];

  private playerRing: THREE.Mesh;
  private reticleMesh: THREE.Mesh;

  private textures: Record<'safe' | 'target' | 'warn' | 'lava' | 'green', THREE.CanvasTexture>;
  private diffuserMats: Record<'safe' | 'target' | 'warn' | 'lava' | 'green', THREE.MeshStandardMaterial>;
  private neonMats: Record<'safe' | 'target' | 'warn' | 'lava' | 'green', THREE.MeshBasicMaterial>;
  private housingMat: THREE.MeshStandardMaterial;
  private curbMat: THREE.MeshStandardMaterial;
  private deckMat: THREE.MeshStandardMaterial;
  private rivetMat: THREE.MeshStandardMaterial;

  // Optional user-imported GLB/GLTF prototypes for custom white & green tiles
  private customWhiteTemplate: THREE.Group | null = null;
  private customGreenTemplate: THREE.Group | null = null;
  private gltfLoader = new GLTFLoader();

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
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.xr.enabled = true;
    this.renderer.setClearColor(0x000000, 0);
    mountEl.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.05, 30);

    // Procedural studio reflection map so brushed aluminum bezels & polycarbonate glass shine realistically
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();

    // Balanced warm key + cool hemisphere lighting rig
    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 1.0);
    this.scene.add(hemi);
    const keyLight = new THREE.DirectionalLight(0xfff7ed, 1.4);
    keyLight.position.set(2.5, 5.0, 3.0);
    this.scene.add(keyLight);

    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    this.textures = {
      safe: createDiffuserTexture('safe', maxAniso),
      target: createDiffuserTexture('target', maxAniso),
      warn: createDiffuserTexture('warn', maxAniso),
      lava: createDiffuserTexture('lava', maxAniso),
      green: createDiffuserTexture('green', maxAniso),
    };

    const makeDiffuser = (
      map: THREE.CanvasTexture,
      emissiveHex: number,
      emissiveIntensity: number,
      opacity: number,
    ) =>
      new THREE.MeshStandardMaterial({
        map,
        emissive: emissiveHex,
        emissiveMap: map,
        emissiveIntensity,
        roughness: 0.16,
        metalness: 0.08,
        transparent: true,
        opacity,
      });

    this.diffuserMats = {
      safe: makeDiffuser(this.textures.safe, 0x2563eb, 0.55, 0.88),
      target: makeDiffuser(this.textures.target, 0xffffff, 1.05, 0.96),
      warn: makeDiffuser(this.textures.warn, 0xf59e0b, 0.95, 0.92),
      lava: makeDiffuser(this.textures.lava, 0xdc2626, 1.15, 0.94),
      green: makeDiffuser(this.textures.green, 0x16a34a, 0.85, 0.92),
    };

    this.neonMats = {
      safe: new THREE.MeshBasicMaterial({ color: 0x93c5fd }),
      target: new THREE.MeshBasicMaterial({ color: 0xffffff }),
      warn: new THREE.MeshBasicMaterial({ color: 0xfef08a }),
      lava: new THREE.MeshBasicMaterial({ color: 0xfca5a5 }),
      green: new THREE.MeshBasicMaterial({ color: 0x86efac }),
    };

    this.housingMat = new THREE.MeshStandardMaterial({
      color: 0x111827,
      roughness: 0.62,
      metalness: 0.72,
    });
    this.curbMat = new THREE.MeshStandardMaterial({
      color: 0x0f172a,
      roughness: 0.48,
      metalness: 0.8,
    });
    this.deckMat = new THREE.MeshStandardMaterial({
      color: 0x090d16,
      roughness: 0.88,
      metalness: 0.15,
      transparent: true,
      opacity: 0.68,
    });
    this.rivetMat = new THREE.MeshStandardMaterial({
      color: 0x94a3b8,
      roughness: 0.25,
      metalness: 0.92,
    });

    // Floor-anchored 3D LED board group (stays locked to real-world floor!)
    this.gridGroup = new THREE.Group();
    this.gridGroup.visible = false;
    this.scene.add(this.gridGroup);

    // Center floor target reticle shown while scanning floor plane
    const retGeo = new THREE.RingGeometry(0.11, 0.15, 32).rotateX(-Math.PI / 2);
    const retMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.92,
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

  /**
   * Lets the user import their own local .glb/.gltf tile model from phone storage
   * for either 'white' (target) or 'green' (safe zone) tiles.
   */
  public async loadCustomTileGLB(kind: 'white' | 'green', file: File): Promise<boolean> {
    try {
      const arrayBuf = await file.arrayBuffer();
      const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
        this.gltfLoader.parse(arrayBuf, '', resolve, reject);
      });

      const template = gltf.scene;
      // Normalize model pivot to bottom-center inside a 1x1x1 reference unit box
      _box.setFromObject(template);
      _box.getSize(_size);
      _box.getCenter(_center);
      const maxSpan = Math.max(_size.x, _size.z, 0.001);
      const normScale = 1 / maxSpan;
      template.scale.setScalar(normScale);
      template.position.set(
        -_center.x * normScale,
        -_box.min.y * normScale,
        -_center.z * normScale,
      );

      const wrapper = new THREE.Group();
      wrapper.add(template);

      if (kind === 'white') {
        this.customWhiteTemplate = wrapper;
      } else {
        this.customGreenTemplate = wrapper;
      }
      this.rebuildGridGeometry();
      return true;
    } catch {
      return false;
    }
  }

  public clearGridMeshes(): void {
    for (const obj of this.frameObjects) {
      this.gridGroup.remove(obj);
    }
    this.frameObjects = [];
    for (const rig of this.tileRigs) {
      this.gridGroup.remove(rig.group);
    }
    this.tileRigs = [];
    for (const g of this.sharedTileGeos) {
      g.dispose();
    }
    this.sharedTileGeos = [];
    for (const m of this.sharedFrameMats) {
      m.dispose();
    }
    this.sharedFrameMats = [];
  }

  public rebuildGridGeometry(): void {
    this.clearGridMeshes();

    const cols = this.engine.cols;
    const rows = this.engine.rows;
    const totalW = this.sizePreset.widthM;
    const totalD = this.sizePreset.depthM;
    const cellW = totalW / cols;
    const cellD = totalD / rows;
    const gap = Math.min(cellW, cellD) * 0.075;
    const tileW = cellW - gap;
    const tileD = cellD - gap;

    // 1. Recessed dark sub-floor mat / grout deck sitting flush on the physical floor
    const deckGeo = new THREE.BoxGeometry(totalW + 0.08, 0.012, totalD + 0.08);
    const deckMesh = new THREE.Mesh(deckGeo, this.deckMat);
    deckMesh.position.y = 0.006;
    this.gridGroup.add(deckMesh);
    this.frameObjects.push(deckMesh);
    this.sharedTileGeos.push(deckGeo);

    // 2. Raised metallic perimeter curb frame enclosing all 4 sides of the arena
    const curbH = 0.044;
    const curbThick = 0.055;
    const hw = totalW / 2 + 0.04;
    const hd = totalD / 2 + 0.04;

    const northGeo = new THREE.BoxGeometry(totalW + 0.08 + curbThick * 2, curbH, curbThick);
    const north = new THREE.Mesh(northGeo, this.curbMat);
    north.position.set(0, curbH / 2, -hd - curbThick / 2);
    const south = new THREE.Mesh(northGeo, this.curbMat);
    south.position.set(0, curbH / 2, hd + curbThick / 2);

    const sideGeo = new THREE.BoxGeometry(curbThick, curbH, totalD + 0.08);
    const west = new THREE.Mesh(sideGeo, this.curbMat);
    west.position.set(-hw - curbThick / 2, curbH / 2, 0);
    const east = new THREE.Mesh(sideGeo, this.curbMat);
    east.position.set(hw + curbThick / 2, curbH / 2, 0);

    this.gridGroup.add(north, south, west, east);
    this.frameObjects.push(north, south, west, east);
    this.sharedTileGeos.push(northGeo, sideGeo);

    // 3. 4 physical corner anchor beacons (metallic bases + glowing light cap)
    const basePostGeo = new THREE.CylinderGeometry(0.042, 0.058, 0.085, 16);
    const capGeo = new THREE.CylinderGeometry(0.032, 0.036, 0.025, 16);
    const capMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
    this.sharedTileGeos.push(basePostGeo, capGeo);
    this.sharedFrameMats.push(capMat);

    const corners: [number, number][] = [
      [-hw - curbThick / 2, -hd - curbThick / 2],
      [hw + curbThick / 2, -hd - curbThick / 2],
      [hw + curbThick / 2, hd + curbThick / 2],
      [-hw - curbThick / 2, hd + curbThick / 2],
    ];
    for (const [cx, cz] of corners) {
      const post = new THREE.Mesh(basePostGeo, this.housingMat);
      post.position.set(cx, 0.0425, cz);
      const cap = new THREE.Mesh(capGeo, capMat);
      cap.position.set(cx, 0.095, cz);
      this.gridGroup.add(post, cap);
      this.frameObjects.push(post, cap);
    }

    // 4. Shared multi-part 3D beveled LED tile geometries (zero geometry duplication!)
    const housingGeo = makeRoundedSlabGeometry(tileW, tileD, 0.026, 0.032);
    const diffuserGeo = makeRoundedSlabGeometry(tileW * 0.86, tileD * 0.86, 0.012, 0.024);
    const ringGeo = new THREE.BoxGeometry(tileW * 0.90, 0.008, tileD * 0.90);
    const rivetGeo = new THREE.CylinderGeometry(0.008, 0.008, 0.006, 10);
    this.sharedTileGeos.push(housingGeo, diffuserGeo, ringGeo, rivetGeo);

    const rx = tileW * 0.44;
    const rz = tileD * 0.44;

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const rigGroup = new THREE.Group();
        const lx = -totalW / 2 + (c + 0.5) * cellW;
        const lz = -totalD / 2 + (r + 0.5) * cellD;
        rigGroup.position.set(lx, 0.012, lz);

        // Part A: Matte black beveled aluminum bezel housing
        const housing = new THREE.Mesh(housingGeo, this.housingMat);
        rigGroup.add(housing);

        // Part B: Thin glowing neon collar strip between bezel and glass diffuser
        const neonRing = new THREE.Mesh(ringGeo, this.neonMats.safe);
        neonRing.position.y = 0.027;
        rigGroup.add(neonRing);

        // Part C: Frosted glowing polycarbonate LED diffuser slab on top
        const diffuser = new THREE.Mesh(diffuserGeo, this.diffuserMats.safe);
        diffuser.position.y = 0.024;
        rigGroup.add(diffuser);

        // Part D: 4 corner stainless hex rivets anchoring each hardware slab
        for (const [ox, oz] of [[-rx, -rz], [rx, -rz], [rx, rz], [-rx, rz]] as [number, number][]) {
          const rivet = new THREE.Mesh(rivetGeo, this.rivetMat);
          rivet.position.set(ox, 0.032, oz);
          rigGroup.add(rivet);
        }

        // Optional custom user-uploaded GLB tile models scaled to exact tile footprint
        let customWhite: THREE.Object3D | undefined;
        if (this.customWhiteTemplate) {
          customWhite = this.customWhiteTemplate.clone(true);
          const s = Math.min(tileW, tileD) * 0.94;
          customWhite.scale.set(s, s, s);
          customWhite.position.y = 0.008;
          customWhite.visible = false;
          rigGroup.add(customWhite);
        }

        let customGreen: THREE.Object3D | undefined;
        if (this.customGreenTemplate) {
          customGreen = this.customGreenTemplate.clone(true);
          const s = Math.min(tileW, tileD) * 0.94;
          customGreen.scale.set(s, s, s);
          customGreen.position.y = 0.008;
          customGreen.visible = false;
          rigGroup.add(customGreen);
        }

        this.gridGroup.add(rigGroup);
        this.tileRigs.push({
          group: rigGroup,
          diffuser,
          neonRing,
          customWhite,
          customGreen,
          targetY: 0.012,
          currentY: 0.012,
          lastState: TileState.SAFE,
        });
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
      const session = await nav.xr
        .requestSession('immersive-ar', {
          requiredFeatures: ['hit-test', 'local-floor'],
          optionalFeatures: ['dom-overlay', 'anchors'],
          domOverlay: { root: overlayRoot },
        })
        .catch(async () => {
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

  public async lockFloorToCurrentPlane(): Promise<boolean> {
    if (!this.floorDetected) return false;
    this.isLocked = true;
    this.reticleMesh.visible = false;
    this.standingHeightSum = 0;
    this.standingHeightSamples = 0;
    this.lastActiveCellIdx = -1;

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

    if (!this.hitTestRequested) {
      this.hitTestRequested = true;
      this.session
        .requestReferenceSpace('viewer')
        .then((viewerSpace) => this.session?.requestHitTestSource?.({ space: viewerSpace }))
        .then((source) => {
          if (source) this.hitTestSource = source;
        })
        .catch(() => {});
    }

    // 1. Live ARCore floor plane scanning
    if (!this.isLocked && this.hitTestSource) {
      const results = frame.getHitTestResults(this.hitTestSource);
      if (results.length > 0) {
        const hit = results[0];
        this.lastHitPose = hit;
        const pose = hit.getPose(refSpace);
        if (pose) {
          _hitMat.fromArray(pose.transform.matrix);
          _hitMat.decompose(_hitPos, _hitQuat, _hitScale);

          this.gridGroup.position.copy(_hitPos);
          this.gridGroup.quaternion.setFromAxisAngle(_upVec, this.yawOffsetRad);
          this.gridGroup.visible = true;

          this.reticleMesh.position.set(_hitPos.x, _hitPos.y + 0.045, _hitPos.z);
          this.reticleMesh.visible = true;

          if (!this.floorDetected) {
            this.floorDetected = true;
            this.callbacks.onFloorDetected(true);
          }
        }
      }
    }

    // 2. Persistent ARCore XRAnchor tracking
    if (this.isLocked && this.floorAnchor) {
      const anchorPose = frame.getPose(this.floorAnchor.anchorSpace, refSpace);
      if (anchorPose) {
        _hitMat.fromArray(anchorPose.transform.matrix);
        _hitMat.decompose(_hitPos, _hitQuat, _hitScale);
        this.gridGroup.position.copy(_hitPos);
        this.gridGroup.quaternion.setFromAxisAngle(_upVec, this.yawOffsetRad);
      }
    }

    // 3. Real-world 6-DOF player position & jump tracking
    let steppedIdx = -1;
    if (this.isLocked && this.phase === 'PLAYING') {
      const viewerPose = frame.getViewerPose(refSpace);
      if (viewerPose) {
        const p = viewerPose.transform.position;
        _worldPos.set(p.x, p.y, p.z);

        if (this.standingHeightSamples < 45) {
          this.standingHeightSum += p.y;
          this.standingHeightSamples++;
          this.baselineHeadY = this.standingHeightSum / this.standingHeightSamples;
        } else if (p.y < this.baselineHeadY + 0.06 && p.y > this.baselineHeadY - 0.12) {
          this.baselineHeadY = this.baselineHeadY * 0.992 + p.y * 0.008;
        }

        if (p.y - this.baselineHeadY > 0.11 && timeMs - this.lastJumpTriggerTs > 680) {
          this.lastJumpTriggerTs = timeMs;
          this.engine.triggerJumpDodge();
        }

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
          steppedIdx = cellIdx;

          this.playerRing.visible = true;
          this.playerRing.position.set(p.x, this.gridGroup.position.y + 0.056, p.z);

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

    this.callbacks.onGameFrame(dt);
    this.syncTilesToEngine(dt, steppedIdx);

    this.renderer.render(this.scene, this.camera);
  }

  private syncTilesToEngine(dt: number, steppedIdx: number): void {
    const count = Math.min(this.tileRigs.length, this.engine.tiles.length);
    const pulse = 0.5 + 0.5 * Math.sin(this.engine.time * 10);

    // Subtle emissive breathing on warn/target/lava
    this.diffuserMats.warn.emissiveIntensity = 0.55 + pulse * 0.75;
    this.diffuserMats.target.emissiveIntensity = 0.8 + pulse * 0.55;
    this.diffuserMats.lava.emissiveIntensity = 0.9 + pulse * 0.45;

    for (let i = 0; i < count; i++) {
      const rig = this.tileRigs[i];
      const state = this.phase === 'SCANNING' ? TileState.SAFE : this.engine.tiles[i];

      // Mechanical press-down animation when player physically stands on a tile!
      const isStepped = i === steppedIdx;
      const baseRise = state === TileState.TARGET ? 0.022 : state === TileState.LAVA ? 0.015 : 0.012;
      rig.targetY = isStepped ? 0.002 : baseRise;
      rig.currentY = THREE.MathUtils.damp(rig.currentY, rig.targetY, 16, dt);
      rig.group.position.y = rig.currentY;

      if (state === rig.lastState) continue;
      rig.lastState = state;

      // Toggle custom imported GLB model if the user provided one
      const useCustomWhite = Boolean(rig.customWhite && state === TileState.TARGET);
      const useCustomGreen = Boolean(
        rig.customGreen && (state === TileState.SAFE_ZONE || state === TileState.CLEARED),
      );
      if (rig.customWhite) rig.customWhite.visible = useCustomWhite;
      if (rig.customGreen) rig.customGreen.visible = useCustomGreen;
      rig.diffuser.visible = !useCustomWhite && !useCustomGreen;
      rig.neonRing.visible = !useCustomWhite && !useCustomGreen;

      if (useCustomWhite || useCustomGreen) continue;

      switch (state) {
        case TileState.TARGET:
          rig.diffuser.material = this.diffuserMats.target;
          rig.neonRing.material = this.neonMats.target;
          break;
        case TileState.WARN:
          rig.diffuser.material = this.diffuserMats.warn;
          rig.neonRing.material = this.neonMats.warn;
          break;
        case TileState.LAVA:
          rig.diffuser.material = this.diffuserMats.lava;
          rig.neonRing.material = this.neonMats.lava;
          break;
        case TileState.SAFE_ZONE:
        case TileState.CLEARED:
          rig.diffuser.material = this.diffuserMats.green;
          rig.neonRing.material = this.neonMats.green;
          break;
        case TileState.SAFE:
        default:
          rig.diffuser.material = this.diffuserMats.safe;
          rig.neonRing.material = this.neonMats.safe;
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
    this.clearGridMeshes();
    this.reticleMesh.geometry.dispose();
    (this.reticleMesh.material as THREE.Material).dispose();
    this.playerRing.geometry.dispose();
    (this.playerRing.material as THREE.Material).dispose();

    Object.values(this.diffuserMats).forEach((m) => m.dispose());
    Object.values(this.neonMats).forEach((m) => m.dispose());
    Object.values(this.textures).forEach((t) => t.dispose());
    this.housingMat.dispose();
    this.curbMat.dispose();
    this.deckMat.dispose();
    this.rivetMat.dispose();

    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
