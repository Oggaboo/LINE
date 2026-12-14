import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The simulation must run in a worker and in Node, so these folders may not import
 * rendering, sound, physics, input or app code, or touch the DOM or Web Audio.
 */
const PURE = ['core', 'world', 'nav', 'crowd', 'population', 'objects', 'scenarios', 'social', 'events', 'time', 'sim', 'traffic'];
const FORBIDDEN_IMPORTS = [/from ['"]three/, /from ['"]@dimforge\//, /from ['"]\.\.\/(render|audio|player|input|devtools|app)\b/];
const FORBIDDEN_GLOBALS = [/\bdocument\./, /\bwindow\./, /\blocalStorage\b/, /\b(AudioContext|webkitAudioContext)\b/];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('layer rules', () => {
  const root = join(__dirname, '..', 'src');
  for (const layer of PURE) {
    it(`src/${layer} stays free of rendering, physics, input and DOM code`, () => {
      const problems: string[] = [];
      for (const file of files(join(root, layer))) {
        const text = readFileSync(file, 'utf8');
        for (const re of [...FORBIDDEN_IMPORTS, ...FORBIDDEN_GLOBALS]) {
          if (re.test(text)) problems.push(`${relative(root, file)} matches ${re}`);
        }
      }
      expect(problems).toEqual([]);
    });
  }
});
