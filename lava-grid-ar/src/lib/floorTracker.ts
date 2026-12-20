import { Matrix3, projectPoint } from './homography';

export type SensitivityLevel = 'low' | 'medium' | 'high';

const SENSITIVITY_THRESHOLDS: Record<SensitivityLevel, number> = {
  low: 42,
  medium: 28,
  high: 18,
};

/**
 * Samples the live camera <video> element inside the perspective-warped floor block
 * to detect which floor tiles a real player is standing/stepping on via empty-floor
 * background subtraction + adaptive luminance/chroma differencing.
 */
export class FloorMotionTracker {
  private sampleCanvas: HTMLCanvasElement;
  private sampleCtx: CanvasRenderingContext2D;
  private sampleW = 160;
  private sampleH = 90;

  private baseline: Float32Array | null = null;
  private cellEnergy: Float32Array = new Float32Array(0);
  private baselineSamples = 0;
  private activeCells: Set<number> = new Set();

  constructor() {
    this.sampleCanvas = document.createElement('canvas');
    this.sampleCanvas.width = this.sampleW;
    this.sampleCanvas.height = this.sampleH;
    const ctx = this.sampleCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Could not initialize 2D tracking context.');
    }
    this.sampleCtx = ctx;
  }

  public resetBaseline(cols: number, rows: number): void {
    this.baseline = null;
    this.baselineSamples = 0;
    this.cellEnergy = new Float32Array(cols * rows);
    this.activeCells.clear();
  }

  /**
   * Computes the object-cover mapping between a video's intrinsic resolution
   * and the displayed viewport size so homography coordinates align precisely.
   */
  private getCoverTransform(
    videoW: number,
    videoH: number,
    viewW: number,
    viewH: number,
  ): { scale: number; offsetX: number; offsetY: number } {
    const videoAspect = videoW / Math.max(1, videoH);
    const viewAspect = viewW / Math.max(1, viewH);
    let drawW = viewW;
    let drawH = viewH;
    let offsetX = 0;
    let offsetY = 0;

    if (videoAspect > viewAspect) {
      drawH = viewH;
      drawW = viewH * videoAspect;
      offsetX = (viewW - drawW) / 2;
    } else {
      drawW = viewW;
      drawH = viewW / videoAspect;
      offsetY = (viewH - drawH) / 2;
    }
    return {
      scale: this.sampleW / Math.max(1, videoW),
      offsetX,
      offsetY,
    };
  }

  public isCalibrated(): boolean {
    return this.baseline !== null && this.baselineSamples >= 1;
  }

  /**
   * Accumulates an empty-floor frame into the reference baseline during calibration.
   */
  public captureBaselineFrame(
    video: HTMLVideoElement,
    H: Matrix3,
    cols: number,
    rows: number,
    viewW: number,
    viewH: number,
  ): void {
    if (video.readyState < 2 || video.videoWidth === 0) return;

    const samples = this.sampleGridColors(video, H, cols, rows, viewW, viewH);
    if (!this.baseline || this.baseline.length !== samples.length) {
      this.baseline = new Float32Array(samples);
      this.baselineSamples = 1;
    } else {
      const n = this.baselineSamples + 1;
      const wOld = this.baselineSamples / n;
      const wNew = 1 / n;
      for (let i = 0; i < samples.length; i++) {
        this.baseline[i] = this.baseline[i] * wOld + samples[i] * wNew;
      }
      this.baselineSamples = n;
    }
  }

  /**
   * Runs one detection tick against the calibrated floor baseline.
   * Returns normalized cell energies [0..1] and the set of currently occupied tile indices.
   */
  public update(
    video: HTMLVideoElement,
    H: Matrix3,
    cols: number,
    rows: number,
    viewW: number,
    viewH: number,
    sensitivity: SensitivityLevel,
  ): { occupied: Set<number>; energies: Float32Array } {
    const totalCells = cols * rows;
    if (this.cellEnergy.length !== totalCells) {
      this.cellEnergy = new Float32Array(totalCells);
    }
    this.activeCells.clear();

    if (video.readyState < 2 || video.videoWidth === 0 || !this.baseline) {
      return { occupied: this.activeCells, energies: this.cellEnergy };
    }

    const current = this.sampleGridColors(video, H, cols, rows, viewW, viewH);
    const threshold = SENSITIVITY_THRESHOLDS[sensitivity];

    // Measure global lighting shift (median delta) so auto-exposure changes don't false-trigger lava
    const deltas = new Float32Array(totalCells);
    let sumDiff = 0;
    for (let i = 0; i < totalCells; i++) {
      const idx = i * 3;
      const dr = Math.abs(current[idx] - this.baseline[idx]);
      const dg = Math.abs(current[idx + 1] - this.baseline[idx + 1]);
      const db = Math.abs(current[idx + 2] - this.baseline[idx + 2]);
      const diff = dr * 0.32 + dg * 0.45 + db * 0.23;
      deltas[i] = diff;
      sumDiff += diff;
    }
    const meanDiff = sumDiff / Math.max(1, totalCells);
    const exposureOffset = meanDiff > 12 ? meanDiff * 0.45 : 0;

    for (let i = 0; i < totalCells; i++) {
      const adjusted = Math.max(0, deltas[i] - exposureOffset);
      const normalized = Math.min(1, adjusted / (threshold * 1.6));

      // Fast attack, smooth decay for responsive footsteps
      if (normalized > this.cellEnergy[i]) {
        this.cellEnergy[i] = this.cellEnergy[i] * 0.25 + normalized * 0.75;
      } else {
        this.cellEnergy[i] = this.cellEnergy[i] * 0.68 + normalized * 0.32;
      }

      if (adjusted >= threshold || this.cellEnergy[i] >= 0.62) {
        this.activeCells.add(i);
      } else {
        // Slowly adapt empty background cells to handle drifting room sunlight
        const idx = i * 3;
        this.baseline[idx] = this.baseline[idx] * 0.996 + current[idx] * 0.004;
        this.baseline[idx + 1] = this.baseline[idx + 1] * 0.996 + current[idx + 1] * 0.004;
        this.baseline[idx + 2] = this.baseline[idx + 2] * 0.996 + current[idx + 2] * 0.004;
      }
    }

    // Keep the strongest footprint cluster (cap runaway noise if whole camera moves)
    if (this.activeCells.size > Math.floor(totalCells * 0.45)) {
      this.activeCells.clear();
    }

    return { occupied: this.activeCells, energies: this.cellEnergy };
  }

  /**
   * Samples a 3x3 sub-patch per grid cell directly from the low-res video snapshot
   * mapped through the exact floor homography matrix.
   */
  private sampleGridColors(
    video: HTMLVideoElement,
    H: Matrix3,
    cols: number,
    rows: number,
    viewW: number,
    viewH: number,
  ): Float32Array {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    this.sampleCtx.drawImage(video, 0, 0, this.sampleW, this.sampleH);
    const frame = this.sampleCtx.getImageData(0, 0, this.sampleW, this.sampleH).data;

    const { offsetX, offsetY } = this.getCoverTransform(vw, vh, viewW, viewH);
    const drawW = viewW - offsetX * 2;
    const drawH = viewH - offsetY * 2;

    const out = new Float32Array(cols * rows * 3);
    const subOffsets = [0.28, 0.5, 0.72];

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let count = 0;

        for (let sy = 0; sy < subOffsets.length; sy++) {
          for (let sx = 0; sx < subOffsets.length; sx++) {
            const u = (c + subOffsets[sx]) / cols;
            const v = (r + subOffsets[sy]) / rows;
            const pt = projectPoint(H, u, v);
            const normX = (pt.x - offsetX) / Math.max(1, drawW);
            const normY = (pt.y - offsetY) / Math.max(1, drawH);
            const px = Math.min(this.sampleW - 1, Math.max(0, Math.floor(normX * this.sampleW)));
            const py = Math.min(this.sampleH - 1, Math.max(0, Math.floor(normY * this.sampleH)));
            const pIdx = (py * this.sampleW + px) * 4;
            sumR += frame[pIdx];
            sumG += frame[pIdx + 1];
            sumB += frame[pIdx + 2];
            count++;
          }
        }

        const outIdx = (r * cols + c) * 3;
        out[outIdx] = sumR / count;
        out[outIdx + 1] = sumG / count;
        out[outIdx + 2] = sumB / count;
      }
    }

    return out;
  }
}
