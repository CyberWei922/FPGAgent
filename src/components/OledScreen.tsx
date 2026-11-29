import { useEffect, useMemo, useRef, useState } from 'react';
import { decodeScreenCell } from '../engine';
import {
  decodeColorQuadrants,
  QUADRANT_COLOR_PALETTE,
  resolveGlyphBitmap,
} from '../services/oledGlyphs';
import { paletteSnapshot, subscribePaletteChange } from '../services/screenPalette';
import { BOARD_SCREEN_COLS, BOARD_SCREEN_ROWS } from '../types/contracts';

export { decodeColorQuadrants, QUADRANT_COLOR_PALETTE, resolveGlyphBitmap };

export type OledTint = 'white' | 'green' | 'ice';

export const OLED_TINT_CONFIG: Record<
  OledTint,
  { lit: string; glow: string; off: string; bg: string; labelZh: string; labelEn: string }
> = {
  white: {
    lit: '#eff5f1',
    glow: 'rgba(239, 245, 241, 0.28)',
    off: '#121714',
    bg: '#060807',
    labelZh: '白光',
    labelEn: 'White',
  },
  green: {
    lit: '#8ce014',
    glow: 'rgba(118, 185, 0, 0.34)',
    off: '#11190c',
    bg: '#060904',
    labelZh: '荧光绿',
    labelEn: 'Phosphor',
  },
  ice: {
    lit: '#82e6ff',
    glow: 'rgba(130, 230, 255, 0.32)',
    off: '#0d171c',
    bg: '#05090b',
    labelZh: '冰蓝',
    labelEn: 'Ice Blue',
  },
};

const QUADRANT_OFFSETS: readonly (readonly [number, number])[] = [
  [0, 0],
  [4, 0],
  [0, 4],
  [4, 4],
];

// Render at 4px pitch per OLED dot (512x256 backing store for crisp 128x64 dot matrix)
const PIXEL_PITCH = 4;
const PIXEL_SIZE = 3;
const CANVAS_W = BOARD_SCREEN_COLS * 8 * PIXEL_PITCH;
const CANVAS_H = BOARD_SCREEN_ROWS * 8 * PIXEL_PITCH;

const substrateCache = new Map<OledTint, HTMLCanvasElement>();

function getSubstrateCanvas(tint: OledTint): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const cached = substrateCache.get(tint);
  if (cached) return cached;
  const offscreen = document.createElement('canvas');
  offscreen.width = CANVAS_W;
  offscreen.height = CANVAS_H;
  const ctx = offscreen.getContext('2d');
  if (!ctx) return null;
  const palette = OLED_TINT_CONFIG[tint];
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
  ctx.fillStyle = palette.off;
  for (let py = 0; py < BOARD_SCREEN_ROWS * 8; py++) {
    const yPos = py * PIXEL_PITCH;
    for (let px = 0; px < BOARD_SCREEN_COLS * 8; px++) {
      ctx.fillRect(px * PIXEL_PITCH, yPos, PIXEL_SIZE, PIXEL_SIZE);
    }
  }
  substrateCache.set(tint, offscreen);
  return offscreen;
}

function hexToRgba(hex: string, alpha: number): string {
  const value = hex.replace('#', '');
  const r = Number.parseInt(value.slice(0, 2), 16);
  const g = Number.parseInt(value.slice(2, 4), 16);
  const b = Number.parseInt(value.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function resolveCellVisual(
  packed: number,
  tint: OledTint,
  paletteHex: readonly string[],
  paletteGlow: readonly string[],
): { lit: string; glow: string } {
  const { color } = decodeScreenCell(packed);
  if (color > 0) {
    return {
      lit: paletteHex[color] ?? paletteHex[0],
      glow: paletteGlow[color] ?? paletteGlow[0],
    };
  }
  const palette = OLED_TINT_CONFIG[tint];
  return { lit: palette.lit, glow: palette.glow };
}

export function OledScreen({
  buffer,
  tint = 'white',
  ariaLabel,
}: {
  buffer?: number[];
  tint?: OledTint;
  ariaLabel?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [paletteVersion, setPaletteVersion] = useState(0);

  useEffect(() => subscribePaletteChange(() => setPaletteVersion((v) => v + 1)), []);

  const resolvedPalette = useMemo(() => {
    const hex = paletteSnapshot();
    const glow = hex.map((c) => hexToRgba(c, 0.3));
    return { hex, glow };
  }, [paletteVersion]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const substrate = getSubstrateCanvas(tint);
    if (substrate) {
      ctx.drawImage(substrate, 0, 0);
    } else {
      const palette = OLED_TINT_CONFIG[tint];
      ctx.fillStyle = palette.bg;
      ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
      ctx.fillStyle = palette.off;
      for (let py = 0; py < BOARD_SCREEN_ROWS * 8; py++) {
        const yPos = py * PIXEL_PITCH;
        for (let px = 0; px < BOARD_SCREEN_COLS * 8; px++) {
          ctx.fillRect(px * PIXEL_PITCH, yPos, PIXEL_SIZE, PIXEL_SIZE);
        }
      }
    }

    if (!buffer || buffer.length === 0) return;

    // Pass 1: subtle phosphor bloom for lit pixels (per-cell & per-quadrant color aware)
    for (let row = 0; row < BOARD_SCREEN_ROWS; row++) {
      for (let col = 0; col < BOARD_SCREEN_COLS; col++) {
        const packed = buffer[row * BOARD_SCREEN_COLS + col] ?? 0;
        const baseX = col * 8;
        const baseY = row * 8;
        const colorQuads = decodeColorQuadrants(packed);
        if (colorQuads) {
          for (let q = 0; q < 4; q++) {
            const cid = colorQuads[q];
            if (cid === 0) continue;
            const paletteIdx = QUADRANT_COLOR_PALETTE[cid] ?? 0;
            ctx.fillStyle = resolvedPalette.glow[paletteIdx] ?? resolvedPalette.glow[0];
            const [qx, qy] = QUADRANT_OFFSETS[q];
            for (let gy = 0; gy < 4; gy++) {
              const py = (baseY + qy + gy) * PIXEL_PITCH - 1;
              for (let gx = 0; gx < 4; gx++) {
                ctx.fillRect((baseX + qx + gx) * PIXEL_PITCH - 1, py, PIXEL_SIZE + 2, PIXEL_SIZE + 2);
              }
            }
          }
          continue;
        }
        const glyph = resolveGlyphBitmap(packed);
        if (!glyph) continue;
        ctx.fillStyle = resolveCellVisual(packed, tint, resolvedPalette.hex, resolvedPalette.glow).glow;
        for (let gy = 0; gy < 8; gy++) {
          const bits = glyph[gy];
          if (!bits) continue;
          for (let gx = 0; gx < 8; gx++) {
            if (bits & (0x80 >> gx)) {
              ctx.fillRect(
                (baseX + gx) * PIXEL_PITCH - 1,
                (baseY + gy) * PIXEL_PITCH - 1,
                PIXEL_SIZE + 2,
                PIXEL_SIZE + 2,
              );
            }
          }
        }
      }
    }

    // Pass 2: crisp OLED pixels (color 0 keeps the phosphor tint, 1..255 use 256-color palette)
    for (let row = 0; row < BOARD_SCREEN_ROWS; row++) {
      for (let col = 0; col < BOARD_SCREEN_COLS; col++) {
        const packed = buffer[row * BOARD_SCREEN_COLS + col] ?? 0;
        const baseX = col * 8;
        const baseY = row * 8;
        const colorQuads = decodeColorQuadrants(packed);
        if (colorQuads) {
          for (let q = 0; q < 4; q++) {
            const cid = colorQuads[q];
            if (cid === 0) continue;
            const paletteIdx = QUADRANT_COLOR_PALETTE[cid] ?? 0;
            ctx.fillStyle = resolvedPalette.hex[paletteIdx] ?? resolvedPalette.hex[0];
            const [qx, qy] = QUADRANT_OFFSETS[q];
            for (let gy = 0; gy < 4; gy++) {
              const py = (baseY + qy + gy) * PIXEL_PITCH;
              for (let gx = 0; gx < 4; gx++) {
                ctx.fillRect((baseX + qx + gx) * PIXEL_PITCH, py, PIXEL_SIZE, PIXEL_SIZE);
              }
            }
          }
          continue;
        }
        const glyph = resolveGlyphBitmap(packed);
        if (!glyph) continue;
        ctx.fillStyle = resolveCellVisual(packed, tint, resolvedPalette.hex, resolvedPalette.glow).lit;
        for (let gy = 0; gy < 8; gy++) {
          const bits = glyph[gy];
          if (!bits) continue;
          for (let gx = 0; gx < 8; gx++) {
            if (bits & (0x80 >> gx)) {
              ctx.fillRect(
                (baseX + gx) * PIXEL_PITCH,
                (baseY + gy) * PIXEL_PITCH,
                PIXEL_SIZE,
                PIXEL_SIZE,
              );
            }
          }
        }
      }
    }
  }, [buffer, tint, resolvedPalette]);

  return (
    <div className="oled-bezel" data-tint={tint}>
      <canvas
        ref={canvasRef}
        className="oled-canvas"
        width={CANVAS_W}
        height={CANVAS_H}
        role="img"
        aria-label={ariaLabel ?? '16×8 Color OLED Display (128×64)'}
      />
    </div>
  );
}
