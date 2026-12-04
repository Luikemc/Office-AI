// Estilos do escritório (Configurações › Aparência › Estilo): trocam cores de piso, paredes, tapetes e móveis e
// enfeitam as paredes, sem mexer em layout, caminhos ou colisões. 'classic' é o escritório original, sem mudança.
import type { FloorKind, FurnitureKind, ScreenMode, WallStyle } from '../../art/api';
import { mix } from '../../art/core/color';
import type { OfficeStyle } from '../api';
import type { AreaLayout, WallSegment } from '../layout/types';

interface FloorReq {
  kind: FloorKind;
  tint?: string;
  tint2?: string;
}

/** Pisos externos ficam como estão em qualquer estilo. */
const OUTDOOR = new Set<FloorKind>(['grass', 'sidewalk', 'street']);

const pick = <T,>(list: readonly T[], seed: number): T => list[((seed >>> 0) % list.length + list.length) % list.length];

const COLORFUL = ['#f7b2c4', '#ffd98a', '#a8e0b5', '#9fd0f5', '#c9b2f2', '#ffb98f'] as const;
const COLORFUL_WALL = ['#fff3c9', '#ffe1ea', '#dff6e6', '#ddefff', '#ede3ff', '#ffe7d6'] as const;
const COLORFUL_TRIM = ['#ff7aa2', '#ffb53d', '#3fbf72', '#3d9cf0', '#9a6ff0', '#ff8a4c'] as const;

export function styleFloor(style: OfficeStyle, f: FloorReq, seed: number): FloorReq {
  if (style === 'classic' || OUTDOOR.has(f.kind)) return f;
  switch (style) {
    case 'corporate':
      if (f.kind === 'carpet' || f.kind === 'marble') return { kind: 'carpet', tint: '#b7bdc7', tint2: '#adb4bf' };
      if (f.kind === 'wood') return { kind: 'carpet', tint: '#a9b1be', tint2: '#a0a8b6' };
      return f;
    case 'futuristic':
      if (f.kind === 'carpet' || f.kind === 'wood' || f.kind === 'concrete' || f.kind === 'marble') return { kind: 'tile_white', tint: undefined, tint2: undefined };
      return f;
    case 'medieval':
      if (f.kind === 'carpet' || f.kind === 'marble' || f.kind === 'tile_white') return { kind: 'wood', tint: undefined, tint2: undefined };
      return f;
    case 'colorful': {
      if (f.kind !== 'carpet' && f.kind !== 'marble') return f;
      const c = pick(COLORFUL, seed);
      return { kind: 'carpet', tint: c, tint2: mix(c, '#ffffff', 0.25) };
    }
  }
}

/** Cor multiplicada por cima do piso inteiro da área (null: nenhuma). */
export function styleFloorGrade(style: OfficeStyle): string | null {
  if (style === 'futuristic') return '#c9d6ea';
  if (style === 'medieval') return '#e6cfa8';
  return null;
}

export function styleWall(style: OfficeStyle, w: WallStyle, seed: number): WallStyle {
  if (style === 'classic' || w.exterior) return w;
  switch (style) {
    case 'corporate':
      if (w.pattern === 'glass') return { ...w, trim: '#45556f' };
      return { ...w, base: mix(w.base, '#e4e7ec', 0.7), trim: '#45556f', pattern: w.pattern === 'tiles' ? 'tiles' : 'plain' };
    case 'futuristic':
      if (w.pattern === 'glass') return { ...w, base: '#c4e6f5', trim: '#2fd4e6' };
      return { ...w, base: '#d6dfe9', trim: '#4a5a73', pattern: 'tiles' };
    case 'medieval':
      if (w.pattern === 'glass') return { ...w, base: '#cfd9c8', trim: '#5e4128' };
      return { base: '#c2b293', trim: '#5e4128', pattern: 'brick' };
    case 'colorful':
      if (w.pattern === 'glass') return w;
      return { ...w, base: pick(COLORFUL_WALL, seed), trim: pick(COLORFUL_TRIM, seed), pattern: 'stripes' };
  }
}

export function styleRug(style: OfficeStyle, color: string, seed: number): string {
  switch (style) {
    case 'classic':
      return color;
    case 'corporate':
      return '#3d4b66';
    case 'futuristic':
      return '#2b3654';
    case 'medieval':
      return pick(['#8a2f2f', '#2f4f7a', '#3d6b3d'], seed);
    case 'colorful':
      return pick(COLORFUL_TRIM, seed);
  }
}

const DESKS = new Set<FurnitureKind>(['desk', 'desk_back']);
const CHAIRS = new Set<FurnitureKind>(['office_chair', 'office_chair_front']);

export function styleVariant(style: OfficeStyle, kind: FurnitureKind, variant: string | undefined, seed: number): string | undefined {
  if (style === 'classic' || !variant) return variant;
  if (DESKS.has(kind)) return { corporate: 'dark', futuristic: 'white', medieval: 'medieval', colorful: 'white' }[style];
  if (CHAIRS.has(kind)) {
    if (style === 'corporate') return 'black';
    if (style === 'futuristic') return 'gray';
    if (style === 'medieval') return 'medieval';
    return pick(['red', 'blue', 'green'], seed);
  }
  if (kind === 'beanbag' && style === 'colorful') return pick(['red', 'blue', 'yellow', 'green'], seed);
  return variant;
}

/** Aplica o estilo às listas de piso e parede de uma área (cópias; o layout original não muda). */
export function styledShell(style: OfficeStyle, floors: AreaLayout['floors'], walls: WallSegment[], seed = 0): { floors: AreaLayout['floors']; walls: WallSegment[] } {
  if (style === 'classic') return { floors, walls };
  return {
    floors: floors.map((f) => ({ ...f, ...styleFloor(style, f, seed) })),
    walls: walls.map((w) => ({ ...w, style: styleWall(style, w.style, seed) })),
  };
}

const isFree = (wall: WallSegment, x: number, pad: number) => wall.kind === 'cap' || !wall.doorways?.some((d) => x >= d.x - pad && x <= d.x + d.w + pad);

/** Enfeites fixos no alto da parede (cacheados com a parede). */
export function decorateStyleWall(ctx: CanvasRenderingContext2D, style: OfficeStyle, wall: WallSegment): void {
  if (wall.kind !== 'face' || wall.style.pattern === 'glass') return;
  const x0 = Math.round(wall.x + 3), end = Math.floor(wall.x + wall.w - 3), y = Math.round(wall.y);
  ctx.save();
  if (style === 'futuristic') {
    // faixa de neon no alto e no rodapé
    for (let x = x0; x < end; x++) {
      if (!isFree(wall, x, 1)) continue;
      ctx.fillStyle = '#2fd4e6';
      ctx.fillRect(x, y + 3, 1, 1);
      ctx.fillStyle = '#b06cff';
      ctx.fillRect(x, y + 30, 1, 1);
    }
  } else if (style === 'medieval') {
    // tochas de ferro com chama
    for (let x = x0 + 20; x < end - 8; x += 64) {
      if (!isFree(wall, x, 10)) continue;
      ctx.fillStyle = '#3a2a1e';
      ctx.fillRect(x, y + 12, 2, 7);
      ctx.fillRect(x - 2, y + 11, 6, 2);
      ctx.fillStyle = '#ff8a2a';
      ctx.fillRect(x - 1, y + 7, 4, 4);
      ctx.fillStyle = '#ffd45e';
      ctx.fillRect(x, y + 6, 2, 3);
    }
  } else if (style === 'colorful') {
    // varal de bandeirinhas
    let i = 0;
    for (let x = x0; x < end - 6; x += 8, i++) {
      if (!isFree(wall, x, 4) || !isFree(wall, x + 6, 4)) continue;
      ctx.fillStyle = COLORFUL_TRIM[i % COLORFUL_TRIM.length];
      for (let r = 0; r < 4; r++) ctx.fillRect(x + r, y + 4 + r, 6 - r * 2, 1);
    }
  } else if (style === 'corporate') {
    // faixa fina de acabamento
    ctx.fillStyle = '#45556f';
    for (let x = x0; x < end; x++) if (isFree(wall, x, 1)) ctx.fillRect(x, y + 8, 1, 1);
  }
  ctx.restore();
}

const glows = new Map<string, HTMLCanvasElement>();
function glow(color: string): HTMLCanvasElement {
  let canvas = glows.get(color);
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.width = canvas.height = 40;
    const ctx = canvas.getContext('2d')!;
    const g = ctx.createRadialGradient(20, 20, 1, 20, 20, 20);
    g.addColorStop(0, color);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 40, 40);
    glows.set(color, canvas);
  }
  return canvas;
}

/** Brilho das tochas (medieval) e do neon (futurista), por cima da escuridão da noite. */
export function drawStyleLights(ctx: CanvasRenderingContext2D, style: OfficeStyle, layout: AreaLayout, light: number, now: number): void {
  if ((style !== 'medieval' && style !== 'futuristic') || light <= 0.01) return;
  ctx.save();
  for (const wall of layout.walls) {
    if (wall.kind !== 'face' || wall.style.pattern === 'glass') continue;
    const x0 = Math.round(wall.x + 3), end = Math.floor(wall.x + wall.w - 3);
    if (style === 'medieval') {
      for (let x = x0 + 20; x < end - 8; x += 64) {
        if (!isFree(wall, x, 10)) continue;
        const flicker = 0.85 + 0.15 * Math.sin(now / 90 + x);
        ctx.globalAlpha = light * 0.45 * flicker;
        ctx.drawImage(glow('#ffb55e'), x + 1 - 20, wall.y + 8 - 20);
      }
    } else {
      for (let x = x0 + 16; x < end - 8; x += 32) {
        if (!isFree(wall, x, 8)) continue;
        ctx.globalAlpha = light * 0.22;
        ctx.drawImage(glow('#2fd4e6'), x - 20, wall.y + 3 - 20);
      }
    }
  }
  ctx.restore();
}

/**
 * Pergaminho da mesa medieval no lugar da tela do monitor: em branco com a sala apagada ou sem ninguém, linhas de
 * tinta surgindo enquanto o agente trabalha e um lacre vermelho piscando quando ele precisa de você.
 */
export function drawParchment(ctx: CanvasRenderingContext2D, r: { x: number; y: number; w: number; h: number }, mode: ScreenMode, now: number, seed: number): void {
  if (mode === 'off') return;
  ctx.save();
  if (mode === 'alert') {
    if (Math.floor(now / 500) % 2 === 0) {
      ctx.fillStyle = '#b3242c';
      ctx.fillRect(Math.round(r.x + r.w / 2 - 2), Math.round(r.y + r.h / 2 - 2), 5, 5);
      ctx.fillStyle = '#e0474f';
      ctx.fillRect(Math.round(r.x + r.w / 2 - 1), Math.round(r.y + r.h / 2 - 1), 2, 2);
    }
    ctx.restore();
    return;
  }
  ctx.fillStyle = '#4a3a2a';
  const lines = Math.max(1, Math.floor((r.h - 2) / 2));
  const writing = mode !== 'idle' && mode !== 'standby';
  // escrevendo: as linhas enchem e recomeçam; parado: só o que já estava escrito
  const t = writing ? (now / 120 + (seed % 97)) % (lines * (r.w - 4) + 20) : (seed % 3) * (r.w - 4) + 4;
  let left = t;
  for (let i = 0; i < lines && left > 0; i++) {
    const len = Math.min(r.w - 4, Math.floor(left));
    const y = Math.round(r.y + 2 + i * 2);
    for (let x = 0; x < len; x++) if ((x + i + seed) % 5 !== 0) ctx.fillRect(Math.round(r.x + 2 + x), y, 1, 1);
    left -= r.w - 4;
  }
  ctx.restore();
}
