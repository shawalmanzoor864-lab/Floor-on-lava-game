import { computeSquareToQuad, FloorQuad, projectPoint } from '../lib/homography';
import { LavaGameEngine } from './engine';
import { AppPhase, TileState } from './types';

interface TileVisual {
  fill: string;
  innerGlow: string;
  stroke: string;
  lineWidth: number;
}

function drawQuadPath(
  ctx: CanvasRenderingContext2D,
  p0: { x: number; y: number },
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  p3: { x: number; y: number },
): void {
  ctx.beginPath();
  ctx.moveTo(p0.x, p0.y);
  ctx.lineTo(p1.x, p1.y);
  ctx.lineTo(p2.x, p2.y);
  ctx.lineTo(p3.x, p3.y);
  ctx.closePath();
}

function getTileColors(state: TileState, pulse: number, phase: AppPhase): TileVisual {
  if (phase === 'MARK_FLOOR' || phase === 'CALIBRATING' || phase === 'WELCOME') {
    return {
      fill: 'rgba(37, 99, 235, 0.34)',
      innerGlow: 'rgba(96, 165, 250, 0.16)',
      stroke: 'rgba(147, 197, 253, 0.85)',
      lineWidth: 1.4,
    };
  }

  switch (state) {
    case TileState.TARGET: {
      const glow = 0.72 + pulse * 0.25;
      return {
        fill: `rgba(248, 250, 252, ${glow.toFixed(2)})`,
        innerGlow: `rgba(255, 255, 255, ${(0.35 + pulse * 0.3).toFixed(2)})`,
        stroke: 'rgba(255, 255, 255, 0.98)',
        lineWidth: 2.2,
      };
    }
    case TileState.WARN: {
      const flash = pulse > 0.5 ? 0.78 : 0.42;
      return {
        fill: `rgba(245, 158, 11, ${flash.toFixed(2)})`,
        innerGlow: 'rgba(253, 224, 71, 0.28)',
        stroke: 'rgba(254, 240, 138, 0.95)',
        lineWidth: 1.9,
      };
    }
    case TileState.LAVA: {
      const heat = 0.74 + pulse * 0.14;
      return {
        fill: `rgba(220, 38, 38, ${heat.toFixed(2)})`,
        innerGlow: `rgba(251, 146, 60, ${(0.18 + pulse * 0.15).toFixed(2)})`,
        stroke: 'rgba(254, 202, 202, 0.92)',
        lineWidth: 1.8,
      };
    }
    case TileState.SAFE_ZONE:
    case TileState.CLEARED: {
      return {
        fill: 'rgba(22, 163, 74, 0.78)',
        innerGlow: 'rgba(134, 239, 172, 0.3)',
        stroke: 'rgba(187, 247, 208, 0.95)',
        lineWidth: 1.9,
      };
    }
    case TileState.SAFE:
    default: {
      return {
        fill: 'rgba(29, 78, 216, 0.58)',
        innerGlow: 'rgba(96, 165, 250, 0.16)',
        stroke: 'rgba(191, 219, 254, 0.8)',
        lineWidth: 1.4,
      };
    }
  }
}

export function renderARFloor(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  quad: FloorQuad,
  engine: LavaGameEngine,
  phase: AppPhase,
  showMotionOverlay: boolean,
  hoverCell: { col: number; row: number } | null,
  showHandheldReticle = false,
  isAirborne = false,
): void {
  ctx.clearRect(0, 0, width, height);

  const H = computeSquareToQuad(quad);
  if (!H) return;

  // Clip strictly to the marked floor block so nothing ever spills outside it
  ctx.save();
  drawQuadPath(ctx, quad[0], quad[1], quad[2], quad[3]);

  // Subtle dark LED mat base under the projected tiles for vivid color pop on bright rooms
  ctx.fillStyle =
    phase === 'MARK_FLOOR' ? 'rgba(9, 13, 22, 0.22)' : 'rgba(6, 10, 22, 0.42)';
  ctx.fill();
  ctx.clip();

  const cols = engine.cols;
  const rows = engine.rows;
  const gap = phase === 'MARK_FLOOR' ? 0.04 : 0.065;
  const t = engine.time;

  // Outer perimeter ambient glow
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = engine.idx(c, r);
      const state = engine.tiles[i];
      const pulse = 0.5 + 0.5 * Math.sin(t * (state === TileState.WARN ? 16 : 6.2) + c * 0.4 + r * 0.5);

      const u0 = (c + gap) / cols;
      const v0 = (r + gap) / rows;
      const u1 = (c + 1 - gap) / cols;
      const v1 = (r + 1 - gap) / rows;

      const p0 = projectPoint(H, u0, v0);
      const p1 = projectPoint(H, u1, v0);
      const p2 = projectPoint(H, u1, v1);
      const p3 = projectPoint(H, u0, v1);

      const visual = getTileColors(state, pulse, phase);

      drawQuadPath(ctx, p0, p1, p2, p3);
      ctx.fillStyle = visual.fill;
      ctx.fill();

      // Inner LED bevel inset for authentic physical light-tile look
      const inset = 0.2;
      const iu0 = u0 + (u1 - u0) * inset;
      const iv0 = v0 + (v1 - v0) * inset;
      const iu1 = u1 - (u1 - u0) * inset;
      const iv1 = v1 - (v1 - v0) * inset;

      drawQuadPath(
        ctx,
        projectPoint(H, iu0, iv0),
        projectPoint(H, iu1, iv0),
        projectPoint(H, iu1, iv1),
        projectPoint(H, iu0, iv1),
      );
      ctx.fillStyle = visual.innerGlow;
      ctx.fill();

      // Crisp outer tile border
      drawQuadPath(ctx, p0, p1, p2, p3);
      ctx.strokeStyle = visual.stroke;
      ctx.lineWidth = visual.lineWidth;
      ctx.stroke();

      // Subtle diagonal X pattern inside active LAVA tiles (accessible non-hue cue!)
      if (phase === 'PLAYING' && state === TileState.LAVA) {
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p3.x, p3.y);
        ctx.strokeStyle = 'rgba(255, 237, 213, 0.28)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      // Inner beacon ring on TARGET white tiles (accessible non-hue cue!)
      if (phase === 'PLAYING' && state === TileState.TARGET) {
        const center = projectPoint(H, (c + 0.5) / cols, (r + 0.5) / rows);
        const edge = projectPoint(H, (c + 0.72) / cols, (r + 0.5) / rows);
        const rad = Math.max(3, Math.hypot(edge.x - center.x, edge.y - center.y) * (0.75 + pulse * 0.25));
        ctx.beginPath();
        ctx.arc(center.x, center.y, rad, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(37, 99, 235, 0.55)';
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      // Hover / touch cursor highlight
      if (hoverCell && hoverCell.col === c && hoverCell.row === r && phase === 'PLAYING') {
        drawQuadPath(ctx, p0, p1, p2, p3);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
        ctx.lineWidth = 3;
        ctx.stroke();
      }

      // Live camera foot-motion detection highlight ring
      if (showMotionOverlay && phase === 'PLAYING') {
        const energy = engine.motionEnergies[i] ?? 0;
        if (energy > 0.25 || engine.occupiedCells.has(i)) {
          drawQuadPath(ctx, p0, p1, p2, p3);
          ctx.strokeStyle = engine.occupiedCells.has(i)
            ? 'rgba(56, 189, 248, 0.95)'
            : `rgba(56, 189, 248, ${Math.min(0.7, energy).toFixed(2)})`;
          ctx.lineWidth = engine.occupiedCells.has(i) ? 3.2 : 1.6;
          ctx.stroke();
        }
      }
    }
  }

  // Calibration scanline sweep animation
  if (phase === 'CALIBRATING') {
    const scanV = (t * 0.95) % 1;
    const sL = projectPoint(H, 0, scanV);
    const sR = projectPoint(H, 1, scanV);
    ctx.beginPath();
    ctx.moveTo(sL.x, sL.y);
    ctx.lineTo(sR.x, sR.y);
    ctx.strokeStyle = 'rgba(134, 239, 172, 0.95)';
    ctx.lineWidth = 3.5;
    ctx.stroke();
  }

  // Floor-projected particles
  for (const p of engine.particles) {
    const alpha = Math.max(0, 1 - p.age / p.maxAge);
    const pt = projectPoint(H, p.u, p.v);
    ctx.globalAlpha = alpha;
    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, p.size * (0.5 + alpha * 0.6), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  ctx.restore();

  // Crisp outer perimeter frame around the marked floor block
  ctx.save();
  drawQuadPath(ctx, quad[0], quad[1], quad[2], quad[3]);
  ctx.strokeStyle =
    phase === 'MARK_FLOOR'
      ? 'rgba(255, 255, 255, 0.92)'
      : isAirborne
        ? 'rgba(125, 211, 252, 0.95)'
        : engine.greenFlash > 0.1
          ? 'rgba(134, 239, 172, 0.95)'
          : engine.hitFlash > 0.1
            ? 'rgba(248, 113, 113, 0.98)'
            : 'rgba(191, 219, 254, 0.78)';
  ctx.lineWidth = phase === 'MARK_FLOOR' ? 2.8 : 2.4;
  ctx.stroke();

  // Subtle corner anchor L-brackets so the floor block visually feels locked onto the room
  if (phase === 'PLAYING' || phase === 'COUNTDOWN') {
    ctx.strokeStyle = isAirborne ? 'rgba(125, 211, 252, 0.95)' : 'rgba(255, 255, 255, 0.9)';
    ctx.lineWidth = 3.2;
    for (let i = 0; i < 4; i++) {
      const p = quad[i];
      const prev = quad[(i + 3) % 4];
      const next = quad[(i + 1) % 4];
      const len = 18;
      const dPrev = Math.max(1, Math.hypot(prev.x - p.x, prev.y - p.y));
      const dNext = Math.max(1, Math.hypot(next.x - p.x, next.y - p.y));
      ctx.beginPath();
      ctx.moveTo(p.x + ((prev.x - p.x) / dPrev) * len, p.y + ((prev.y - p.y) / dPrev) * len);
      ctx.lineTo(p.x, p.y);
      ctx.lineTo(p.x + ((next.x - p.x) / dNext) * len, p.y + ((next.y - p.y) / dNext) * len);
      ctx.stroke();
    }
  }
  ctx.restore();

  // Optional center aim/step reticle for handheld move-and-jump AR play
  if (showHandheldReticle && phase === 'PLAYING') {
    const rx = width * 0.5;
    const ry = height * 0.62;
    ctx.save();
    ctx.beginPath();
    ctx.arc(rx, ry, isAirborne ? 22 : 15, 0, Math.PI * 2);
    ctx.strokeStyle = isAirborne ? 'rgba(125, 211, 252, 0.95)' : 'rgba(255, 255, 255, 0.85)';
    ctx.lineWidth = isAirborne ? 3 : 2;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(rx, ry, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = isAirborne ? '#7dd3fc' : '#ffffff';
    ctx.fill();
    ctx.restore();
  }

  // Floating score / status popups rendered unclipped above the floor block
  ctx.save();
  ctx.font = '800 20px "Barlow Condensed", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const ft of engine.floatingTexts) {
    const alpha = Math.max(0, 1 - ft.age / ft.maxAge);
    const pt = projectPoint(H, Math.min(0.95, Math.max(0.05, ft.u)), Math.min(0.95, Math.max(0.05, ft.v)));
    ctx.globalAlpha = alpha;
    ctx.lineWidth = 4;
    ctx.strokeStyle = 'rgba(9, 13, 22, 0.85)';
    ctx.strokeText(ft.text, pt.x, pt.y);
    ctx.fillStyle = ft.color;
    ctx.fillText(ft.text, pt.x, pt.y);
  }
  ctx.restore();
}
