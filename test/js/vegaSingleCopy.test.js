/**
 * @vitest-environment node
 *
 * A Vega chart only draws when each of its thirty or so packages (vega-dataflow, vega-util, ...) is installed once: a
 * second copy of one leaves the admin Coverage charts blank with nothing in the console. npm adds that copy when one
 * package wants a version the shared copy doesn't satisfy, as bumping vega without vega-lite can cause.
 */
import fs from 'fs';
import path from 'path';
import { REPO_ROOT } from './loader.js';

// What our charts import; every other vega package is reached through these.
const ENTRY_PACKAGES = ['vega', 'vega-lite', 'vega-embed'];

/**
 * Finds the copy of a package that code in a folder would import: the nearest `node_modules` holding it, going up.
 * @param {string} fromDir - The folder the import is written in.
 * @param {string} name - The package's name.
 * @returns {?string} The package's real folder, or null when no copy is installed.
 */
function installedCopy(fromDir, name) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate);
    if (dir === path.dirname(dir)) return null;
  }
}

/**
 * Follows the entry packages' dependencies, however deep, and notes where each vega package is loaded from.
 * @returns {Map<string, Set<string>>} Each vega package's name, with every folder that some package loads it from.
 */
function vegaCopies() {
  const copies = new Map();
  const visited = new Set();
  const queue = ENTRY_PACKAGES.map((name) => ({ fromDir: REPO_ROOT, name }));
  while (queue.length > 0) {
    const { fromDir, name } = queue.pop();
    const dir = installedCopy(fromDir, name);
    // An optional peer that isn't installed has no copy to count.
    if (dir === null) continue;
    if (!copies.has(name)) copies.set(name, new Set());
    copies.get(name).add(dir);
    if (visited.has(dir)) continue;
    visited.add(dir);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const needs = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies });
    for (const dependency of needs.filter((dep) => dep === 'vega' || dep.startsWith('vega-'))) {
      queue.push({ fromDir: dir, name: dependency });
    }
  }
  return copies;
}

test('every vega package is installed once', () => {
  const copies = vegaCopies();
  // A walk that found nothing would pass the check below.
  expect(copies.has('vega-dataflow')).toBe(true);

  const duplicated = [...copies]
    .filter(([, dirs]) => dirs.size > 1)
    .map(([name, dirs]) => `${name}: ${[...dirs].map((dir) => path.relative(REPO_ROOT, dir)).sort().join(', ')}`);
  expect(duplicated).toEqual([]);
});
