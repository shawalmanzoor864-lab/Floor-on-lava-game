import React, { useRef, useState } from 'react';
import { FloorQuad, isConvexQuad, Point } from '../lib/homography';

const CORNER_LABELS = ['Back Left', 'Back Right', 'Front Right', 'Front Left'];

interface CornerOverlayProps {
  quad: FloorQuad;
  width: number;
  height: number;
  onChangeQuad: (next: FloorQuad) => void;
  tapMode: boolean;
  tappedPoints: Point[];
  onTapCorner: (pt: Point) => void;
}

export const CornerOverlay: React.FC<CornerOverlayProps> = ({
  quad,
  width,
  height,
  onChangeQuad,
  tapMode,
  tappedPoints,
  onTapCorner,
}) => {
  const [draggingIdx, setDraggingIdx] = useState<number | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const clampPoint = (clientX: number, clientY: number): Point => {
    const rect = containerRef.current?.getBoundingClientRect();
    const ox = rect ? rect.left : 0;
    const oy = rect ? rect.top : 0;
    const pad = 20;
    return {
      x: Math.max(pad, Math.min(width - pad, clientX - ox)),
      y: Math.max(66, Math.min(height - 156, clientY - oy)),
    };
  };

  const handlePointerDown = (idx: number, e: React.PointerEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDraggingIdx(idx);
  };

  const handlePointerMove = (idx: number, e: React.PointerEvent<HTMLButtonElement>) => {
    if (draggingIdx !== idx) return;
    e.stopPropagation();
    const nextPt = clampPoint(e.clientX, e.clientY);
    const candidate: FloorQuad = [
      idx === 0 ? nextPt : quad[0],
      idx === 1 ? nextPt : quad[1],
      idx === 2 ? nextPt : quad[2],
      idx === 3 ? nextPt : quad[3],
    ];
    if (isConvexQuad(candidate)) {
      onChangeQuad(candidate);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDraggingIdx(null);
  };

  const handleSurfaceClick = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!tapMode) return;
    const pt = clampPoint(e.clientX, e.clientY);
    onTapCorner(pt);
  };

  return (
    <div
      ref={containerRef}
      onPointerDown={handleSurfaceClick}
      className={`fixed inset-0 z-20 touch-none ${tapMode ? 'cursor-crosshair' : 'pointer-events-none'}`}
    >
      {/* Tapped 4-corner progressive guide */}
      {tapMode && tappedPoints.length > 0 && (
        <svg className="absolute inset-0 w-full h-full pointer-events-none">
          <polyline
            points={tappedPoints.map((p) => `${p.x},${p.y}`).join(' ')}
            fill="none"
            stroke="#f8fafc"
            strokeWidth="2.5"
            strokeDasharray="6 6"
          />
          {tappedPoints.map((p, idx) => (
            <g key={idx} transform={`translate(${p.x}, ${p.y})`}>
              <circle r="16" fill="#2563eb" stroke="#ffffff" strokeWidth="3" />
              <text
                textAnchor="middle"
                dominantBaseline="central"
                fill="#ffffff"
                fontSize="13"
                fontWeight="700"
              >
                {idx + 1}
              </text>
            </g>
          ))}
        </svg>
      )}

      {/* Draggable corner anchor handles */}
      {!tapMode &&
        quad.map((pt, idx) => {
          const active = draggingIdx === idx;
          return (
            <button
              key={idx}
              type="button"
              aria-label={`Drag ${CORNER_LABELS[idx]} corner`}
              onPointerDown={(e) => handlePointerDown(idx, e)}
              onPointerMove={(e) => handlePointerMove(idx, e)}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              style={{
                transform: `translate3d(${pt.x}px, ${pt.y}px, 0) translate(-50%, -50%)`,
              }}
              className="pointer-events-auto absolute top-0 left-0 w-14 h-14 flex items-center justify-center touch-none focus-visible:outline-none group"
            >
              <span
                className={`w-9 h-9 rounded-full flex items-center justify-center font-mono text-xs font-bold border-2 shadow-lg transition-transform ${
                  active
                    ? 'scale-125 bg-white text-slate-950 border-sky-400'
                    : 'bg-slate-950/85 text-white border-white group-hover:scale-110'
                }`}
              >
                {idx + 1}
              </span>
            </button>
          );
        })}
    </div>
  );
};
