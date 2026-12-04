import { describe, expect, it } from 'vitest';
import { OFFICE_STYLES } from '../api';
import { styledShell, styleFloor, styleRug, styleVariant, styleWall } from './style';

describe('estilos do escritório', () => {
  const wall = { base: '#eef1f4', trim: '#9fb0c4', pattern: 'plain' as const };

  it('o original não muda nada', () => {
    const floors = [{ kind: 'carpet' as const, x: 0, y: 0, w: 8, h: 8, seed: 1, tint: '#c9d1dc' }];
    const shell = styledShell('classic', floors, []);
    expect(shell.floors).toBe(floors);
    expect(styleWall('classic', wall, 3)).toBe(wall);
    expect(styleRug('classic', '#123456', 2)).toBe('#123456');
    expect(styleVariant('classic', 'desk', 'wood', 5)).toBe('wood');
  });

  it('área externa e parede de fora ficam iguais em qualquer estilo', () => {
    const ext = { base: '#cfc8bd', trim: '#8a8174', pattern: 'brick' as const, exterior: true };
    for (const s of OFFICE_STYLES) {
      expect(styleFloor(s, { kind: 'grass' }, 1)).toEqual({ kind: 'grass' });
      expect(styleWall(s, ext, 1)).toBe(ext);
    }
  });

  it('cada estilo troca piso, parede e móveis', () => {
    expect(styleWall('medieval', wall, 0).pattern).toBe('brick');
    expect(styleFloor('medieval', { kind: 'carpet', tint: '#fff' }, 0).kind).toBe('wood');
    expect(styleFloor('futuristic', { kind: 'carpet' }, 0).kind).toBe('tile_white');
    expect(styleVariant('corporate', 'desk', 'wood', 0)).toBe('dark');
    expect(styleVariant('futuristic', 'office_chair', 'red', 0)).toBe('gray');
    expect(styleVariant('medieval', 'desk', 'wood', 0)).toBe('medieval');
    expect(styleVariant('medieval', 'office_chair_front', 'red', 0)).toBe('medieval');
    // sem variante (móvel único), continua sem
    expect(styleVariant('medieval', 'sofa', undefined, 0)).toBeUndefined();
  });

  it('colorido: a mesma sala sempre com as mesmas cores', () => {
    expect(styleFloor('colorful', { kind: 'carpet' }, 7)).toEqual(styleFloor('colorful', { kind: 'carpet' }, 7));
    expect(styleWall('colorful', wall, 7)).toEqual(styleWall('colorful', wall, 7));
  });
});
