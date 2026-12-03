// One full turn, minus the browser: a model reply in, the next user message out.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseActions, squeeze, formatResults } from '../lib/blocks.mjs';
import { applyPatch, formatPatchResults } from '../lib/patch.mjs';
import { Shell, screen } from '../lib/shell.mjs';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codeweb-turn-')));
writeFileSync(join(dir, 'app.js'), 'const port = 3000;\nstart(port);\n');
const shell = new Shell(dir).start();
after(() => shell.close());

const REPLY = `I'll bump the port and check it.

\`\`\`patch
*** Begin Patch
*** Update File: app.js
 const port = 3000;
-start(port);
+start(port + 1);
*** End Patch
\`\`\`

\`\`\`sh
grep -n start app.js
nosuchcommand
\`\`\`
`;

test('a reply becomes edits, commands, and a terse results message', async () => {
  const actions = parseActions(REPLY);
  assert.deepEqual(actions.map((a) => a.kind), ['patch', 'sh']);

  const results = [];
  for (const a of actions) {
    if (a.kind === 'patch') {
      const out = formatPatchResults(applyPatch(a.body, dir));
      results.push({ label: 'patch', code: out.includes('✗') ? 1 : 0, output: out });
    } else {
      assert.equal(screen(a.body).verdict, 'ok');
      const r = await shell.run(a.body, 10_000);
      results.push({ label: 'sh', code: r.code, output: squeeze(r.output).text });
    }
  }

  assert.equal(readFileSync(join(dir, 'app.js'), 'utf8'), 'const port = 3000;\nstart(port + 1);\n');

  const msg = formatResults(results);
  assert.match(msg, /\[1\] patch\n✓ update app\.js/);
  assert.match(msg, /\[2\] sh \(exit 127\)/);
  assert.match(msg, /start\(port \+ 1\)/);
  assert.match(msg, /nosuchcommand.*not found/s);
  // The whole turn costs a few hundred bytes, not a file dump.
  assert.ok(msg.length < 400, `message was ${msg.length} bytes`);
});
