/**
 * A RELAY IDENTITY IS TAGGED WITH WHAT ITS GRANT MAY WRITE. Every tagging grant refuses the ownership and role keys
 * (`every-tag-grant-excludes-ownership`), so a relay's create that carried a `role` tag was refused at deploy. A relay is known by
 * its id (`ae-transcriber-<classification>`, `person-arn.ts`), never by a tag, so it carries its classification alone.
 */
import * as fs from 'fs';
import * as path from 'path';

describe('a relay identity is tagged with what its grant may write', () => {
  it('carries its classification and no ownership or role key, which every tagging grant refuses', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../lambda/src/create-transcriber-identity.ts'), 'utf8');
    const tags = src.match(/Tags: \[([^\]]*)\]/)?.[1] ?? '';
    expect(tags).toContain("Key: 'classification'");
    for (const k of ['role', 'assistant', 'owner-team']) expect(tags).not.toContain(`Key: '${k}'`);
  });
});
