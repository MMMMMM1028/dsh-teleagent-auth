import fs from 'node:fs/promises';
import { createRequire } from 'node:module';

// Electron rewrites .asar paths in its patched `node:fs`: an archive then looks
// like a directory (stat().isFile() is false, size 0) and sequential reads hit
// the virtual layer. Raw archive access must therefore use `original-fs`, which
// only exists inside Electron. Plain Node has no asar layer and uses node:fs.
const archiveFS = process.versions.electron ? createRequire(import.meta.url)('original-fs').promises : fs;

export default archiveFS;
