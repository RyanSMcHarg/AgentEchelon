/**
 * A LAMBDA BUNDLES ONE COPY OF EACH MODULE OF `backend/lib`. The build emits each `lib/**.ts` file's compiled `.js` beside it, and
 * the bundler resolves an import that names `.js` to that compiled file and an import without an extension to the source, so a
 * function whose code did both carried two copies of the module. Where a module holds state installed at runtime, one copy got it
 * and the other did not: the deployment's declared conversation types were installed into one copy of `lib/config/conversation-types`
 * by the registry loader, and a workflow's check read the other, so a version naming a declared type was refused at import on a
 * deployed console (Jest maps `.js` back to the source, so the suite saw one copy). Lambda code imports `backend/lib` without an
 * extension, the way every import of the registry already does.
 */
import * as fs from 'fs';
import * as path from 'path';

const LAMBDA_SRC = path.join(__dirname, '..', 'lambda', 'src');
const BACKEND_LIB = path.join(__dirname, '..', 'lib') + path.sep;

function sources(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') sources(p, out); } else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

describe('a Lambda bundles one copy of each backend lib module', () => {
  it('no Lambda source imports a module of backend/lib by its compiled .js', () => {
    const offenders: string[] = [];
    for (const f of sources(LAMBDA_SRC)) {
      const src = fs.readFileSync(f, 'utf8');
      for (const m of src.matchAll(/(['"])((?:\.\.\/)+lib\/[^'"]+)\.js\1/g)) {
        const abs = path.resolve(path.dirname(f), m[2]);
        if (abs.startsWith(BACKEND_LIB) && fs.existsSync(`${abs}.ts`)) offenders.push(`${path.relative(LAMBDA_SRC, f)}: ${m[2]}.js`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
