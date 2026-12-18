import { mkdirSync, copyFileSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { staticPaths } from './cloudflare-worker.mjs';

// Run after npm run build. Only the mounted, checksum-verified public assets
// can enter the Workers asset bundle. Never publish dist/ or the old workspace.
const manifest = JSON.parse(readFileSync('dist/build-manifest.json','utf8'));
const output = resolve('dist/worker-assets');
mkdirSync(output);
for (const path of staticPaths) {
  if (path === '/') continue;
  const filename = 'web'+path, source = 'dist/'+filename, target = resolve(output,path.slice(1));
  const digest = createHash('sha256').update(readFileSync(source)).digest('hex');
  if (!target.startsWith(output+'/') || manifest.files.find(file=>file.path===filename)?.sha256!==digest) {
    throw new Error('Asset does not match the reviewed build');
  }
  mkdirSync(dirname(target),{recursive:true});
  copyFileSync(source,target);
}
