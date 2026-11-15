import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';

const run = promisify(execFile);
async function guestScenario(scenario: string) {
  const root = await mkdtemp(join(tmpdir(), 'guest-search-'));
  try {
    const result = await run('python3', ['-I', '-S', '-c', `import runpy, sys, json, base64\nfrom pathlib import Path\nscope=runpy.run_path(sys.argv[1])\ng=scope['checked_path'].__globals__\nroot=Path(sys.argv[2]); g['WORK']=root\n${scenario}\nprint(json.dumps({'verified': True}))`, resolve('apps/desktop/native/execution/guest-supervisor.py'), root]);
    expect(JSON.parse(result.stdout)).toEqual({ verified: true });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('guest search scans the editable tree in bounded pages and accepts file scope', async () => {
  await guestScenario(`for index in range(250):
    (root / ('file-%03d.txt' % index)).write_text('original %s\\n' % index)
search=g['search_files']
assert search('.', 'needle', 0, 100) == {'matches': [], 'truncated': False, 'nextOffset': 200}
text='needle updated\\n'
g['write_file']('file-200.txt', base64.b64encode(text.encode()).decode(), g['read_file']('file-200.txt')['version'])
page=search('.', 'needle', 200, 2)
assert page == {'matches': [{'path': 'file-200.txt', 'line': 1, 'text': 'needle updated'}], 'truncated': False}, page
assert search('file-200.txt', 'updated', 0, 2) == {'matches': [{'path': 'file-200.txt', 'line': 1, 'text': 'needle updated'}], 'truncated': False}
assert search('.', 'original', 200, 2)['nextOffset'] == 203
assert search('.', 'original', 250, 2) == {'matches': [], 'truncated': False}
`);
});

test('guest search bounds bytes, result count and lines while skipping binary and invalid UTF-8', async () => {
  await guestScenario(`search=g['search_files']
for index in range(5):
    (root / ('file-%s.txt' % index)).write_bytes(b'x' * (1024 * 1024))
page=search('.', 'absent', 0, 200)
assert page == {'matches': [], 'truncated': False, 'nextOffset': 4}, page
for path in root.iterdir(): path.unlink()
(root/'a.bin').write_bytes(b'needle\\0')
(root/'b.bin').write_bytes(b'needle\\xff')
(root/'c.txt').write_text('needle' + 'x'*2000 + '\\nneedle two\\nneedle three')
page=search('.', 'needle', 0, 2)
assert len(page['matches']) == 2 and len(page['matches'][0]['text']) == 1000 and page['truncated'] is True, page
assert [row['line'] for row in page['matches']] == [1, 2]
`);
});

test('guest search rejects escaping paths, unsafe trees and invalid pagination', async () => {
  await guestScenario(`search=g['search_files']
(root/'safe.txt').write_text('needle')
for path,query,offset,limit,error in [('../outside','needle',0,1,'invalid_path'),('/tmp','needle',0,1,'invalid_path'),('.', '',0,1,'invalid_search'),('.', 'needle',-1,1,'invalid_search'),('.', 'needle',0,201,'invalid_search'),('.', 'needle',True,1,'invalid_search')]:
    try:
        search(path,query,offset,limit)
        raise AssertionError('accepted invalid search')
    except ValueError as caught:
        assert str(caught) == error, str(caught)
(root/'link').symlink_to('/etc/passwd')
try:
    search('.', 'needle', 0, 2)
    raise AssertionError('accepted symlink')
except ValueError as caught:
    assert str(caught) == 'unsafe_workspace_entry', str(caught)
`);
});
