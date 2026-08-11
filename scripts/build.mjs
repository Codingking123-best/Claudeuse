// Bundles the emulator into a single self-contained gba.html.
//
// The target is a page that opens straight from the filesystem, and a file://
// page cannot load ES modules, fetch() anything, or register a service worker.
// So the modules are flattened into one classic script, the stylesheet is
// inlined, and the demo ROM is embedded as base64.
//
//   node scripts/build.mjs [output.html]

import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const OUTPUT = process.argv[2] || join(ROOT, 'gba.html');

const ENTRY = 'main.js';

// ---- Read the modules and their dependencies ----

const sources = new Map();
for (const name of readdirSync(SRC)) {
  if (name.endsWith('.js')) sources.set(name, readFileSync(join(SRC, name), 'utf8'));
}

// `import { a, b } from './x.js';`, possibly spread over several lines.
const IMPORT_PATTERN = /^import\s+[\s\S]*?from\s+'\.\/([^']+)';?[ \t]*$/gm;

function dependenciesOf(code) {
  const found = [];
  for (const match of code.matchAll(IMPORT_PATTERN)) found.push(match[1]);
  return found;
}

/** Depth-first topological sort, so a module is emitted after its imports. */
function order(entry) {
  const result = [];
  const visiting = new Set();
  const visited = new Set();

  const visit = (name, stack) => {
    if (visited.has(name)) return;
    if (visiting.has(name)) {
      throw new Error(`import cycle: ${[...stack, name].join(' -> ')}`);
    }
    const code = sources.get(name);
    if (code === undefined) throw new Error(`missing module: ${name}`);

    visiting.add(name);
    for (const dependency of dependenciesOf(code)) visit(dependency, [...stack, name]);
    visiting.delete(name);

    visited.add(name);
    result.push(name);
  };

  visit(entry, []);
  return result;
}

// ---- Flatten ----

/** Strip the module syntax, leaving plain top-level declarations. */
function flatten(code) {
  return code
    .replace(IMPORT_PATTERN, '')
    // Re-export lists are redundant once everything shares one scope.
    .replace(/^export\s*\{[^}]*\};?[ \t]*$/gm, '')
    .replace(/^export\s+(const|let|var|class|function|async)\b/gm, '$1')
    .trimEnd();
}

/**
 * Collect top-level declaration names, so a collision between two modules is
 * reported here rather than becoming a baffling runtime error.
 */
function declarations(code) {
  const names = [];
  const pattern = /^(?:const|let|var|class|function|async function)\s+([A-Za-z_$][\w$]*)/gm;
  for (const match of code.matchAll(pattern)) names.push(match[1]);
  return names;
}

const modules = order(ENTRY);
const seen = new Map();
const parts = [];

for (const name of modules) {
  const flattened = flatten(sources.get(name));
  for (const declaration of declarations(flattened)) {
    if (seen.has(declaration)) {
      throw new Error(
        `duplicate top-level name "${declaration}" in ${name} and ${seen.get(declaration)}; ` +
        'rename one of them so the modules can share a scope'
      );
    }
    seen.set(declaration, name);
  }
  parts.push(`// ===== src/${name} =====\n${flattened}`);
}

const script = `'use strict';\n(function () {\n${parts.join('\n\n')}\n})();`;

// ---- Assemble the page ----

const template = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8');
const styles = readFileSync(join(ROOT, 'web', 'styles.css'), 'utf8');

const demoPath = join(ROOT, 'demo', 'test-pattern.gba');
const demo = existsSync(demoPath) ? readFileSync(demoPath).toString('base64') : '';
if (!demo) {
  console.warn('warning: demo/test-pattern.gba is missing; the Demo ROM button will not work');
}

// Replace with functions so a `$&` in the payload is not treated as a
// backreference by String.replace.
const html = template
  .replace('/*{{STYLES}}*/', () => styles)
  .replace('/*{{DEMO}}*/', () => demo)
  .replace('/*{{SCRIPT}}*/', () => script);

if (html.includes('{{')) throw new Error('a template placeholder was left unreplaced');

writeFileSync(OUTPUT, html);

const kb = (bytes) => `${(bytes / 1024).toFixed(0)} KB`;
console.log(`wrote ${OUTPUT}`);
console.log(`  modules   ${modules.length} (${modules.join(', ')})`);
console.log(`  script    ${kb(script.length)}`);
console.log(`  demo ROM  ${kb(demo.length)} base64`);
console.log(`  total     ${kb(html.length)}`);
