import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

// Prepare a clean linked staging project using npm run build output.
const root = fileURLToPath(new URL('../', import.meta.url));
if (!process.argv[2]) throw new Error('Pass the linked Poppy staging directory.');
const target = resolve(process.argv[2]);
const withinRepo = relative(root, target);
if (!withinRepo.startsWith('..') && !isAbsolute(withinRepo)) throw new Error('Choose a staging directory outside the checkout.');
const link = JSON.parse(readFileSync(join(target, '.vercel/project.json'), 'utf8'));
if (link.projectId !== 'prj_6gAIVHdFR4MRVioUpl1ZKkgTvIDn') throw new Error('Expected the Poppy workflow staging project.');
if (!existsSync(join(root, 'dist/dispatch/router.js'))) throw new Error('Build Poppy first.');
mkdirSync(join(target, 'public'), { recursive: true });
for (const name of ['package.json', 'package-lock.json']) cpSync(join(root, name), join(target, name));
cpSync(join(root, 'deploy/workflows/api'), join(target, 'api'), { recursive: true });
cpSync(join(root, 'deploy/workflows/vercel.json'), join(target, 'vercel.json'));
cpSync(join(root, 'dist'), join(target, 'lib'), { recursive: true, filter: path => !/\.(?:map|ts)$/.test(path) });

const serverFolder = join(target, 'server');
mkdirSync(serverFolder, { recursive: true });
for (const file of readdirSync(join(root, 'server')).filter(name => name.endsWith('.js'))) {
  const source = readFileSync(join(root, 'server', file), 'utf8');
  const compiledImports = source.replace(/\.\.\/src\/([a-zA-Z0-9_/-]+)\.ts/g, '../lib/$1.js');
  writeFileSync(join(serverFolder, file), compiledImports);
}
cpSync(join(root, 'public'), join(target, 'public'), {
  recursive: true,
  filter: file => !relative(join(root, 'public'), file).split(/[\\/]/).includes('android')
});
cpSync(join(root, 'supabase/migrations'), join(target, 'supabase/migrations'), { recursive: true });
