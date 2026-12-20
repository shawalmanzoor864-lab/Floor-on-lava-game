export interface Point {
  x: number;
  y: number;
}

/**
 * Quad corners ordered clockwise starting from Back-Left (top-left on floor):
 * [0] BL (Back-Left / u=0, v=0)
 * [1] BR (Back-Right / u=1, v=0)
 * [2] FR (Front-Right / u=1, v=1)
 * [3] FL (Front-Left / u=0, v=1)
 */
export type FloorQuad = [Point, Point, Point, Point];

/**
 * 3x3 row-major homography matrix mapping (u, v, 1) -> (x, y, w).
 */
export type Matrix3 = [
  number, number, number,
  number, number, number,
  number, number, number,
];

/**
 * Computes exact 3x3 projective homography from unit square [0,1]^2 to quad.
 * Uses closed-form Heckbert algorithm (fast & numerically exact for quads).
 */
export function computeSquareToQuad(quad: FloorQuad): Matrix3 | null {
  const [p0, p1, p2, p3] = quad;
  const dx1 = p1.x - p2.x;
  const dy1 = p1.y - p2.y;
  const dx2 = p3.x - p2.x;
  const dy2 = p3.y - p2.y;
  const sx = p0.x - p1.x + p2.x - p3.x;
  const sy = p0.y - p1.y + p2.y - p3.y;

  const EPS = 1e-8;
  let g = 0;
  let h = 0;

  if (Math.abs(sx) < EPS && Math.abs(sy) < EPS) {
    // Affine parallelogram
    return [
      p1.x - p0.x, p3.x - p0.x, p0.x,
      p1.y - p0.y, p3.y - p0.y, p0.y,
      0, 0, 1,
    ];
  } else {
    const det = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(det) < EPS) {
      return null;
    }
    g = (sx * dy2 - sy * dx2) / det;
    h = (dx1 * sy - dy1 * sx) / det;
  }

  const a = p1.x - p0.x + g * p1.x;
  const b = p3.x - p0.x + h * p3.x;
  const c = p0.x;
  const d = p1.y - p0.y + g * p1.y;
  const e = p3.y - p0.y + h * p3.y;
  const f = p0.y;

  return [a, b, c, d, e, f, g, h, 1];
}

export function invertMatrix3(m: Matrix3): Matrix3 | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const D = -(b * i - c * h);
  const E = a * i - c * g;
  const F = -(a * h - b * g);
  const G = b * f - c * e;
  const H = -(a * f - c * d);
  const I = a * e - b * d;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-10) {
    return null;
  }
  const inv = 1 / det;
  return [
    A * inv, D * inv, G * inv,
    B * inv, E * inv, H * inv,
    C * inv, F * inv, I * inv,
  ];
}

export function projectPoint(m: Matrix3, u: number, v: number): Point {
  const w = m[6] * u + m[7] * v + m[8];
  const safeW = Math.abs(w) < 1e-6 ? 1e-6 : w;
  return {
    x: (m[0] * u + m[1] * v + m[2]) / safeW,
    y: (m[3] * u + m[4] * v + m[5]) / safeW,
  };
}

/**
 * Checks whether a 4-point quad is strictly convex and non-degenerate
 * so perspective warping never twists or folds over itself.
 */
export function isConvexQuad(quad: FloorQuad): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-5) {
      return false;
    }
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) {
      sign = s;
    } else if (sign !== s) {
      return false;
    }
  }
  return true;
}

/**
 * Ensures quad points are arranged clockwise around their centroid starting
 * from Back-Left so users can tap 4 floor corners in ANY order.
 */
export function orderFloorCorners(pts: Point[]): FloorQuad {
  const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
  const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;

  const sorted = [...pts].sort(
    (a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx),
  );

  // Pick the point closest to top-left corner (min x + y) as Back-Left [0]
  let blIdx = 0;
  let minScore = Infinity;
  for (let i = 0; i < 4; i++) {
    const score = sorted[i].x + sorted[i].y * 1.15;
    if (score < minScore) {
      minScore = score;
      blIdx = i;
    }
  }

  return [
    sorted[blIdx],
    sorted[(blIdx + 1) % 4],
    sorted[(blIdx + 2) % 4],
    sorted[(blIdx + 3) % 4],
  ];
}

/**
 * Normalized default floor trapezoid suited to portrait/landscape phone cameras.
 * Coordinates are fractions [0..1] of the viewport width & height.
 */
export function getDefaultNormalizedQuad(isLandscape: boolean): FloorQuad {
  if (isLandscape) {
    return [
      { x: 0.31, y: 0.44 },
      { x: 0.69, y: 0.44 },
      { x: 0.88, y: 0.86 },
      { x: 0.12, y: 0.86 },
    ];
  }
  return [
    { x: 0.20, y: 0.43 },
    { x: 0.80, y: 0.43 },
    { x: 0.94, y: 0.83 },
    { x: 0.06, y: 0.83 },
  ];
}

export function scaleQuadToViewport(
  norm: FloorQuad,
  width: number,
  height: number,
): FloorQuad {
  return [
    { x: norm[0].x * width, y: norm[0].y * height },
    { x: norm[1].x * width, y: norm[1].y * height },
    { x: norm[2].x * width, y: norm[2].y * height },
    { x: norm[3].x * width, y: norm[3].y * height },
  ];
}

export function hitTestGridCell(
  invH: Matrix3,
  screenX: number,
  screenY: number,
  cols: number,
  rows: number,
): { col: number; row: number; u: number; v: number } | null {
  const uv = projectPoint(invH, screenX, screenY);
  if (uv.x < 0 || uv.x > 1 || uv.y < 0 || uv.y > 1) {
    return null;
  }
  const col = Math.min(cols - 1, Math.max(0, Math.floor(uv.x * cols)));
  const row = Math.min(rows - 1, Math.max(0, Math.floor(uv.y * rows)));
  return { col, row, u: uv.x, v: uv.y };
}
