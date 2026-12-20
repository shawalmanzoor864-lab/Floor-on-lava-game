import { FloorQuad, isConvexQuad, Point } from './homography';

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

type Mat3 = [
  number, number, number,
  number, number, number,
  number, number, number,
];

function degToRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Converts W3C DeviceOrientation Euler angles (alpha=Z, beta=X', gamma=Y'')
 * into a 3x3 world-to-device rotation matrix, accounting for screen orientation.
 */
function eulerToMatrix(alphaDeg: number, betaDeg: number, gammaDeg: number, screenOrientDeg: number): Mat3 {
  const z = degToRad(alphaDeg);
  const x = degToRad(betaDeg);
  const y = degToRad(gammaDeg);
  const o = degToRad(screenOrientDeg);

  const cX = Math.cos(x), sX = Math.sin(x);
  const cY = Math.cos(y), sY = Math.sin(y);
  const cZ = Math.cos(z), sZ = Math.sin(z);

  // R = Rz(alpha) * Rx(beta) * Ry(gamma)
  const r00 = cZ * cY - sZ * sX * sY;
  const r01 = -cX * sZ;
  const r02 = cY * sZ * sX + cZ * sY;

  const r10 = cY * sZ + cZ * sX * sY;
  const r11 = cZ * cX;
  const r12 = sZ * sY - cZ * cY * sX;

  const r20 = -cX * sY;
  const r21 = sX;
  const r22 = cX * cY;

  const R: Mat3 = [
    r00, r01, r02,
    r10, r11, r12,
    r20, r21, r22,
  ];

  // Rotate around device Z axis by -screenOrientDeg so landscape/portrait match view plane
  if (Math.abs(o) < 1e-4) return R;
  const cO = Math.cos(-o);
  const sO = Math.sin(-o);
  return mulMat3(R, [
    cO, -sO, 0,
    sO, cO, 0,
    0, 0, 1,
  ]);
}

function transposeMat3(m: Mat3): Mat3 {
  return [
    m[0], m[3], m[6],
    m[1], m[4], m[7],
    m[2], m[5], m[8],
  ];
}

function mulMat3(a: Mat3, b: Mat3): Mat3 {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],

    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],

    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

function mulMat3Vec(m: Mat3, v: Vec3): Vec3 {
  return {
    x: m[0] * v.x + m[1] * v.y + m[2] * v.z,
    y: m[3] * v.x + m[4] * v.y + m[5] * v.z,
    z: m[6] * v.x + m[7] * v.y + m[8] * v.z,
  };
}

function getScreenOrientationDeg(): number {
  if (typeof window === 'undefined') return 0;
  if (window.screen && window.screen.orientation && typeof window.screen.orientation.angle === 'number') {
    return window.screen.orientation.angle;
  }
  const legacy = (window as unknown as { orientation?: number }).orientation;
  return typeof legacy === 'number' ? legacy : 0;
}

export interface StabilizerCallbacks {
  onJump?: () => void;
}

/**
 * 3-DOF gyroscope floor-anchor & jump-vibration stabilizer for mobile AR.
 * Keeps the marked 4-corner floor block pinned in 3D space relative to the room
 * when the player tilts, pans, squats, or jumps with their phone.
 */
export class ARFloorStabilizer {
  private supported = false;
  private listening = false;
  private hasOrientationData = false;

  private rawMat: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  private anchorInvMat: Mat3 | null = null;
  private anchorRays: [Vec3, Vec3, Vec3, Vec3] | null = null;
  private anchorQuad: FloorQuad | null = null;
  private smoothedQuad: FloorQuad | null = null;

  private lastAlpha = 0;
  private lastBeta = 0;
  private lastGamma = 0;

  // Motion & jump state
  private angularVelocity = 0;
  private shakeEnergy = 0;
  private lastJumpTs = 0;
  private airUntilTs = 0;
  private gravityMag = 9.81;
  private callbacks: StabilizerCallbacks = {};

  private orientationHandler: ((e: DeviceOrientationEvent) => void) | null = null;
  private motionHandler: ((e: DeviceMotionEvent) => void) | null = null;

  constructor(callbacks?: StabilizerCallbacks) {
    if (callbacks) this.callbacks = callbacks;
    this.supported = typeof window !== 'undefined' && 'DeviceOrientationEvent' in window;
  }

  public isSupported(): boolean {
    return this.supported;
  }

  public hasLiveSensor(): boolean {
    return this.hasOrientationData;
  }

  public isAnchored(): boolean {
    return this.anchorInvMat !== null && this.anchorRays !== null;
  }

  public isAirborne(nowMs = performance.now()): boolean {
    return nowMs < this.airUntilTs;
  }

  public isCameraShaking(): boolean {
    return this.angularVelocity > 16 || this.shakeEnergy > 4.2;
  }

  public getAirborneRemaining(nowMs = performance.now()): number {
    return Math.max(0, (this.airUntilTs - nowMs) / 1000);
  }

  /**
   * Requests iOS 13+ sensor permissions (no-op / immediate grant on Android Chrome).
   * Must be called inside a user gesture handler (button click/tap).
   */
  public async requestPermissionAndStart(): Promise<boolean> {
    if (!this.supported) return false;

    try {
      const DOE = DeviceOrientationEvent as unknown as {
        requestPermission?: () => Promise<'granted' | 'denied'>;
      };
      if (typeof DOE.requestPermission === 'function') {
        const res = await DOE.requestPermission();
        if (res !== 'granted') return false;
      }
    } catch {
      return false;
    }

    try {
      const DME = DeviceMotionEvent as unknown as {
        requestPermission?: () => Promise<'granted' | 'denied'>;
      };
      if (typeof DME.requestPermission === 'function') {
        await DME.requestPermission().catch(() => {});
      }
    } catch {
      // Motion permission is optional — orientation alone still anchors the floor
    }

    this.startListeners();
    return true;
  }

  public startListeners(): void {
    if (this.listening || typeof window === 'undefined') return;
    this.listening = true;

    this.orientationHandler = (e: DeviceOrientationEvent) => {
      if (e.alpha === null || e.beta === null || e.gamma === null) return;

      const da = Math.abs(angleDiff(e.alpha, this.lastAlpha));
      const db = Math.abs(angleDiff(e.beta, this.lastBeta));
      const dg = Math.abs(angleDiff(e.gamma, this.lastGamma));
      const stepDeg = da + db + dg;

      // Exponentially smoothed angular speed to distinguish deliberate pan vs jump vibration
      this.angularVelocity = this.angularVelocity * 0.72 + stepDeg * 0.28;

      this.lastAlpha = e.alpha;
      this.lastBeta = e.beta;
      this.lastGamma = e.gamma;
      this.hasOrientationData = true;

      this.rawMat = eulerToMatrix(e.alpha, e.beta, e.gamma, getScreenOrientationDeg());
    };

    this.motionHandler = (e: DeviceMotionEvent) => {
      const ag = e.accelerationIncludingGravity;
      const a = e.acceleration;

      // Estimate linear acceleration magnitude without gravity
      let linearMag = 0;
      if (a && a.x !== null && a.y !== null && a.z !== null) {
        linearMag = Math.hypot(a.x, a.y, a.z);
      } else if (ag && ag.x !== null && ag.y !== null && ag.z !== null) {
        const mag = Math.hypot(ag.x, ag.y, ag.z);
        this.gravityMag = this.gravityMag * 0.96 + mag * 0.04;
        linearMag = Math.abs(mag - this.gravityMag);
      }

      // Smooth shake energy for anti-disturbance damping during jumps/steps
      this.shakeEnergy = this.shakeEnergy * 0.78 + linearMag * 0.22;

      // Detect crisp upward jump impulse (debounced >= 680ms)
      const now = performance.now();
      if (linearMag > 7.8 && now - this.lastJumpTs > 680) {
        this.lastJumpTs = now;
        this.airUntilTs = now + 580; // 0.58s jump-safe window over sweeping lava
        if (this.callbacks.onJump) {
          this.callbacks.onJump();
        }
      }
    };

    const eventName =
      typeof window !== 'undefined' && 'ondeviceorientationabsolute' in window
        ? 'deviceorientationabsolute'
        : 'deviceorientation';
    window.addEventListener(eventName as 'deviceorientation', this.orientationHandler, true);
    window.addEventListener('devicemotion', this.motionHandler, true);
  }

  public stopListeners(): void {
    if (!this.listening || typeof window === 'undefined') return;
    if (this.orientationHandler) {
      window.removeEventListener('deviceorientationabsolute' as 'deviceorientation', this.orientationHandler, true);
      window.removeEventListener('deviceorientation', this.orientationHandler, true);
      this.orientationHandler = null;
    }
    if (this.motionHandler) {
      window.removeEventListener('devicemotion', this.motionHandler, true);
      this.motionHandler = null;
    }
    this.listening = false;
  }

  /**
   * Computes realistic pinhole focal length in pixels for a typical smartphone rear camera (~62° vertical FOV).
   */
  private getFocalLength(viewW: number, viewH: number): number {
    const fovDeg = viewH >= viewW ? 64 : 52;
    return (viewH * 0.5) / Math.tan(degToRad(fovDeg * 0.5));
  }

  /**
   * Pins the 4 screen-space floor corners to the phone's current 3D orientation frame.
   */
  public lockAnchor(quadPx: FloorQuad, viewW: number, viewH: number): void {
    this.anchorQuad = [
      { ...quadPx[0] },
      { ...quadPx[1] },
      { ...quadPx[2] },
      { ...quadPx[3] },
    ];
    this.smoothedQuad = [
      { ...quadPx[0] },
      { ...quadPx[1] },
      { ...quadPx[2] },
      { ...quadPx[3] },
    ];

    if (!this.hasOrientationData) {
      this.anchorInvMat = null;
      this.anchorRays = null;
      return;
    }

    const f = this.getFocalLength(viewW, viewH);
    const cx = viewW * 0.5;
    const cy = viewH * 0.5;

    // Store unit rays in anchor-device coordinates
    this.anchorInvMat = transposeMat3(this.rawMat);
    const rays: Vec3[] = quadPx.map((p) => {
      const rx = (p.x - cx) / f;
      const ry = -(p.y - cy) / f; // camera +Y up, screen +Y down
      const rz = -1; // forward out the back camera
      const len = Math.hypot(rx, ry, rz);
      return { x: rx / len, y: ry / len, z: rz / len };
    });

    this.anchorRays = [rays[0], rays[1], rays[2], rays[3]];
  }

  public clearAnchor(): void {
    this.anchorInvMat = null;
    this.anchorRays = null;
    this.anchorQuad = null;
    this.smoothedQuad = null;
  }

  /**
   * Returns the stabilized screen-space FloorQuad locked to the real room floor
   * as the user moves, tilts, or jumps with their phone.
   */
  public getStabilizedQuad(fallbackQuadPx: FloorQuad, viewW: number, viewH: number): FloorQuad {
    if (!this.hasOrientationData || !this.anchorInvMat || !this.anchorRays || !this.anchorQuad) {
      return fallbackQuadPx;
    }

    // Relative rotation from anchor camera pose to current camera pose:
    // v_cur = R_cur^T * R_anchor * v_anchor
    const R_cur_inv = transposeMat3(this.rawMat);
    const R_anchor = transposeMat3(this.anchorInvMat);
    const R_rel = mulMat3(R_cur_inv, R_anchor);

    const f = this.getFocalLength(viewW, viewH);
    const cx = viewW * 0.5;
    const cy = viewH * 0.5;

    const projected: Point[] = [];
    let anyBehind = false;

    for (let i = 0; i < 4; i++) {
      const r = mulMat3Vec(R_rel, this.anchorRays[i]);
      if (r.z > -0.12) {
        anyBehind = true;
        break;
      }
      const x = cx + (r.x / -r.z) * f;
      const y = cy - (r.y / -r.z) * f;
      projected.push({ x, y });
    }

    if (anyBehind || projected.length !== 4) {
      return this.smoothedQuad ?? fallbackQuadPx;
    }

    const rawQuad: FloorQuad = [projected[0], projected[1], projected[2], projected[3]];
    if (!isConvexQuad(rawQuad)) {
      return this.smoothedQuad ?? fallbackQuadPx;
    }

    // Clamp extreme runaway drift so floor block stays recoverable
    const maxOffset = Math.max(viewW, viewH) * 1.4;
    const centerCurX = (rawQuad[0].x + rawQuad[1].x + rawQuad[2].x + rawQuad[3].x) * 0.25;
    const centerCurY = (rawQuad[0].y + rawQuad[1].y + rawQuad[2].y + rawQuad[3].y) * 0.25;
    if (
      Math.abs(centerCurX - cx) > maxOffset ||
      Math.abs(centerCurY - cy) > maxOffset
    ) {
      return this.smoothedQuad ?? fallbackQuadPx;
    }

    // Adaptive jump-vibration smoothing (tighter smoothing when bouncing/jumping!)
    if (!this.smoothedQuad) {
      this.smoothedQuad = rawQuad;
      return rawQuad;
    }

    // Crisp direct tracking (minimal lag so the floor doesn't trail behind phone movement)
    const isJumping = this.shakeEnergy > 4.2;
    const alpha = isJumping ? 0.52 : 0.88;

    const next: FloorQuad = [
      lerpPt(this.smoothedQuad[0], rawQuad[0], alpha),
      lerpPt(this.smoothedQuad[1], rawQuad[1], alpha),
      lerpPt(this.smoothedQuad[2], rawQuad[2], alpha),
      lerpPt(this.smoothedQuad[3], rawQuad[3], alpha),
    ];

    if (isConvexQuad(next)) {
      this.smoothedQuad = next;
    }
    return this.smoothedQuad;
  }
}

function lerpPt(a: Point, b: Point, t: number): Point {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  };
}

function angleDiff(a: number, b: number): number {
  let d = a - b;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}
