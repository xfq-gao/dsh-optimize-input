// The Client artifact is loaded as a classic script through window.__ModuleLoader__.load.
// TypeScript may append `export {};` when a file is treated as a module; strip only that
// marker from lib/client.js and assert the browser artifact stays classic-script shaped.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'lib', 'client.js');
let text = fs.readFileSync(file, 'utf8');
text = text.replace(/\r?\n?export\s*\{\s*\}\s*;?\s*$/u, '\n');
if (/^\s*(import|export)\s/m.test(text)) {
  console.error('postbuild: lib/client.js must not contain static import/export statements');
  process.exit(1);
}
if (!text.includes("id: '@wangdd/dsh-optimize-input'") || !text.includes('win.__ModuleLoader__') || !text.includes('loader.load({')) {
  console.error('postbuild: client loader registration missing');
  process.exit(1);
}
fs.writeFileSync(file, text, 'utf8');
console.log('postbuild: lib/client.js is a classic-script ModuleLoader bundle (' + text.length + ' chars)');
