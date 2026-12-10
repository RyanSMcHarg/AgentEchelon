/**
 * A DEPLOY CHECK READS EVERY RESOURCE OF A STACK (`scripts/lib/stack-resources.cjs`).
 *
 * `DescribeStackResources` answers at most 100 resources, and a stack past that hides the rest: a check that looks for one reads it as
 * not deployed (the person pages' web ACL, found 2026-12-02 on a 141-resource PersonApi stack), and a check that proves a rule over
 * every resource it finds proves it over the first 100 alone. So every script lists a stack's resources through `listStackResources`,
 * which pages `ListStackResources` to the end.
 */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const SCRIPTS = join(__dirname, '..', 'scripts');
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.(mjs|cjs|js|ts)$/.test(e.name) ? [join(dir, e.name)] : []));

describe('a deploy check reads every resource of a stack', () => {
  it('DENY: no script lists a stack\'s resources with DescribeStackResources', () => {
    const offenders = files(SCRIPTS).filter((f) => /DescribeStackResources(Command)?\b/.test(readFileSync(f, 'utf8').replace(/^\s*(\*|\/\/).*$/gm, '')));
    expect(offenders).toEqual([]);
  });

  it('the shared helper pages ListStackResources to its end', () => {
    const helper = readFileSync(join(SCRIPTS, 'lib', 'stack-resources.cjs'), 'utf8');
    expect(helper).toContain('new ListStackResourcesCommand({ StackName: stackName, NextToken })');
    expect(helper).toContain('} while (NextToken);');
  });
});
