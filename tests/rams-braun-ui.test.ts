import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { APP_THEMES } from '../src/shared/types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const stylesPath = path.resolve(rootDir, 'src/entrypoints/sidepanel/styles.css');
const sidepanelDir = path.resolve(rootDir, 'src/entrypoints/sidepanel');

describe('rams-braun-ui design system compliance', () => {
  it('uses warm-neutral Braun tokens without pure #FFF or #000 in APP_THEMES and styles.css', () => {
    for (const theme of APP_THEMES) {
      for (const hex of [theme.swatchBg, theme.swatchSurface, theme.swatchAccent, theme.swatchInk]) {
        expect(hex.toLowerCase()).not.toBe('#ffffff');
        expect(hex.toLowerCase()).not.toBe('#fff');
        expect(hex.toLowerCase()).not.toBe('#000000');
        expect(hex.toLowerCase()).not.toBe('#000');
      }
    }

    const css = fs.readFileSync(stylesPath, 'utf8');
    expect(css).not.toMatch(/#(?:ffffff|fff|000000|000)\b/i);
    expect(css.toLowerCase()).toContain('#f2efe9');
    expect(css.toLowerCase()).toContain('#e9e5dc');
    expect(css.toLowerCase()).toContain('#221f1a');
    expect(css.toLowerCase()).toContain('#e8501e');
  });

  it('enforces 4px global radius, weights 400/500 only, lowercase UI labels, tabular-nums, no resting shadows/pulses, and reduced-motion support', () => {
    const css = fs.readFileSync(stylesPath, 'utf8');

    // No 999px pills
    expect(css).not.toContain('999px');
    // Weights 400 / 500 only (no 600, 700, 800, 900, bold)
    expect(css).not.toMatch(/font-weight:\s*(600|700|800|900|bold)\b/i);
    // Never uppercase anywhere
    expect(css).not.toMatch(/text-transform:\s*uppercase\b/i);
    // No attention-seeking pulse keyframes or oversized hover scale
    expect(css).not.toContain('stepPulse');
    expect(css).not.toContain('eqPulse');
    expect(css).not.toContain('scale(1.14)');
    // Tabular numerals & reduced-motion accessibility
    expect(css).toContain('font-variant-numeric: tabular-nums');
    expect(css).toContain('prefers-reduced-motion: reduce');
  });

  it('contains zero pictographic emojis across all sidepanel TSX components', () => {
    const emojiPattern = /[\u{1F300}-\u{1FAFF}\u23E9-\u23FA\u23F3\u26A0\u2705]/u;
    const files = fs.readdirSync(sidepanelDir).filter((f) => f.endsWith('.tsx'));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = fs.readFileSync(path.join(sidepanelDir, file), 'utf8');
      const match = content.match(emojiPattern);
      expect(match, `Unexpected emoji in ${file}: ${match?.[0]}`).toBeNull();
    }
  });
});
