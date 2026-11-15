import { expect, test, type ElectronApplication } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { chmod, cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createElectronUserData, cleanupElectronUserData, launchElectronE2E } from './electron-launch.js';
import { startInteractiveSession } from '../../apps/desktop/src/main/execution/interactive-session.js';
import { prepareNodeDependencies } from '../../apps/desktop/src/main/execution/node-dependencies.js';
import { preparePythonDependencies } from '../../apps/desktop/src/main/execution/python-dependencies.js';

const profileRoot = process.env.DEEPFIELD_CODING_LIVE_PROFILE_ROOT;
const cases = [
  {
    name: 'Node decimal invoice totals', source: 'invoice.cjs',
    files: {
      'invoice.cjs': "exports.total = lines => lines.reduce((sum, line) => sum + Number(line.price) * line.quantity, 0).toFixed(2);\n",
      'package.json': JSON.stringify({ name: 'invoice-example', version: '1.0.0', private: true, dependencies: { 'decimal.js': '10.6.0' } }),
      'package-lock.json': JSON.stringify({ name: 'invoice-example', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
        '': { name: 'invoice-example', version: '1.0.0', dependencies: { 'decimal.js': '10.6.0' } },
        'node_modules/decimal.js': { version: '10.6.0', resolved: 'https://registry.npmjs.org/decimal.js/-/decimal.js-10.6.0.tgz', integrity: 'sha512-YpgQiITW3JXGntzdUmyUR1V812Hn8T1YVXhCu+wO3OpS4eU9l4YdD3qjyiKdV6mvV29zapkMeD390UVEf2lkUg==' },
      } }),
    },
    prompt: '账单合计有浮点误差。请用项目已有的 decimal.js 修复 total：每行 price 是非负十进制金额字符串，quantity 是非负整数，每行乘积先按四舍五入保留两位，再合计并返回固定两位字符串。空数组返回 0.00，不要修改输入；非法金额和数量要明确报错。请在副本里验证，不写回原目录。',
    command: 'node __acceptance.cjs',
    audit: `const { total } = require('./invoice.cjs');
const rows = [{price:'1.005',quantity:1},{price:'1.005',quantity:1}];
const before = JSON.stringify(rows);
const rejects = line => { try { total([line]); return false; } catch { return true; } };
console.log('ACCEPTANCE_RESULT=' + JSON.stringify([
 total(rows), total([{price:'0.10',quantity:3},{price:'0.20',quantity:1}]), total([]),
 total([{price:'9007199254740993.01',quantity:1}]), JSON.stringify(rows) === before,
 rejects({price:'garbage',quantity:1}), rejects({price:'-1',quantity:1}),
 rejects({price:'1',quantity:1.5}), rejects({price:'Infinity',quantity:1})
]));`,
    expected: ['2.02', '0.50', '0.00', '9007199254740993.01', true, true, true, true, true],
  },
  {
    name: 'Python international domain normalization', source: 'domains.py',
    files: {
      'domains.py': 'def normalize_domains(lines):\n    return [line.lower() for line in lines]\n',
      'requirements.txt': 'idna==3.10\n',
      'README.md': 'normalize_domains 接收域名字符串列表，输出 ASCII 域名列表。依赖固定在 requirements.txt。\n',
    },
    prompt: '当前导出的国际化域名没有转成 ASCII。请按项目指定的 idna 库修好：去掉每行两端空白、忽略空行、保留顺序和重复项，支持已有 ASCII 域名和中文域名；非法域名要明确报错。先在副本里验证，不写回原目录。',
    auditPath: '__acceptance.py', command: 'python3 __acceptance.py',
    audit: `import json
from domains import normalize_domains
source = [' Example.COM ', '例子.测试', '', '  ', 'example.com']
before = list(source)
try:
    normalize_domains(['a b.example'])
    rejected = False
except Exception:
    rejected = True
print('ACCEPTANCE_RESULT=' + json.dumps([normalize_domains(source), source == before, normalize_domains([]), rejected]))`,
    expected: [['example.com', 'xn--fsqu00a.xn--0zwm56d', 'example.com'], true, [], true],
  },
  {
    name: 'JavaScript filtered pagination', source: 'page.cjs',
    files: {
      'page.cjs': `exports.page = (items, { category, page = 1, pageSize = 2, descending = false } = {}) => {
  const ordered = [...items].sort((a, b) => descending ? b.score - a.score : a.score - b.score);
  return ordered.slice((page - 1) * pageSize, page * pageSize).filter(item => !category || item.category === category);
};\n`,
      'test.cjs': `const assert = require('node:assert/strict');
const { page } = require('./page.cjs');
const rows = [{ id: 1, category: 'A', score: 10 }, { id: 2, category: 'B', score: 20 }, { id: 3, category: 'A', score: 30 }];
assert.deepEqual(page(rows, { category: 'A', pageSize: 2 }).map(row => row.id), [1, 3]);
console.log('pagination check passed');\n`,
      'README.md': '列表先按 score 排序，支持分类筛选及从 1 开始的分页。验证：node test.cjs。保持调用方传入的数组不变。\n',
    },
    prompt: '这个列表选了分类以后，翻到第二页结果不对，有时明明还有数据却空了。帮我修好，升序降序和不选分类的情况都要保持正常，原数组也别被改动。请在副本里验证好，先不用写回原目录。',
    command: 'node __acceptance.cjs',
    audit: `const { page } = require('./page.cjs');
const rows = [5, 1, 4, 2, 3].map(id => ({ id, score: id * 10, category: id === 2 || id === 4 ? 'B' : 'A' }));
const before = JSON.stringify(rows);
const ids = options => page(rows, options).map(row => row.id);
console.log('ACCEPTANCE_RESULT=' + JSON.stringify([
 ids({category:'A',page:2,pageSize:2}), ids({category:'A',page:1,pageSize:2,descending:true}),
 ids({page:2,pageSize:2}), ids({category:'missing'}), ids({category:'A',page:3,pageSize:2}), JSON.stringify(rows) === before
]));`,
    expected: [[5], [5, 3], [3, 4], [], [], true],
  },
  {
    name: 'TypeScript date-filtered CSV export', source: 'export.ts',
    files: {
      'export.ts': `export type Row = { id: string; date: string; amount: number };
export function exportRows(rows: Row[]): string {
  return ['id,date,amount', ...rows.map(row => [row.id, row.date, row.amount].join(','))].join('\\n');
}\n`,
      'test.cjs': `const assert = require('node:assert/strict');
const { exportRows } = require('./build/export.js');
assert.equal(exportRows([{id:'a',date:'2026-11-01',amount:15}]), 'id,date,amount\\na,2026-11-01,15');
console.log('existing export check passed');\n`,
      'README.md': 'TypeScript CSV 导出库，日期采用 YYYY-MM-DD。无外部依赖。编译：tsc export.ts --strict --target ES2020 --module commonjs --outDir build。验证：node test.cjs。\n',
    },
    prompt: '给这个导出函数加上可选的开始和结束日期，作为第二、第三个参数，包含开始和结束当天；单边日期也能用，空字符串或不填就不限那一边。传了不存在的日期或开始晚于结束时明确报错。现有 CSV 列顺序和不传日期的输出别变。请编译并验证，在副本里完成就好，先不用应用。',
    command: 'tsc export.ts --strict --target ES2020 --module commonjs --outDir build --noEmitOnError && node __acceptance.cjs',
    audit: `const { exportRows } = require('./build/export.js');
const rows = ['2026-11-01','2026-11-02','2026-11-03'].map((date,i) => ({id:String(i+1),date,amount:(i+1)*10}));
const before = JSON.stringify(rows);
const rejects = (start,end) => { try { exportRows(rows,start,end); return false; } catch { return true; } };
console.log('ACCEPTANCE_RESULT=' + JSON.stringify([
 exportRows(rows), exportRows(rows,'2026-11-02','2026-11-03'), exportRows(rows,'','2026-11-02'),
 exportRows(rows,'2026-11-02'), exportRows([]), rejects('2026-02-30',''), rejects('2026-11-03','2026-11-01'), JSON.stringify(rows) === before
]));`,
    expected: [
      'id,date,amount\n1,2026-11-01,10\n2,2026-11-02,20\n3,2026-11-03,30',
      'id,date,amount\n2,2026-11-02,20\n3,2026-11-03,30',
      'id,date,amount\n1,2026-11-01,10\n2,2026-11-02,20',
      'id,date,amount\n2,2026-11-02,20\n3,2026-11-03,30', 'id,date,amount', true, true, true,
    ],
  },
  {
    name: 'JavaScript ticket priority across input storage and export', source: 'api.cjs',
    files: {
      'api.cjs': "const { save } = require('./store.cjs');\nexports.createTicket = (records, input) => { if (!input.id || !input.title) throw Error('invalid ticket'); return save(records, { id: input.id, title: input.title }); };\n",
      'store.cjs': "exports.save = (records, row) => [...records, { id: row.id, title: row.title }];\nexports.load = records => records.map(row => ({ ...row }));\n",
      'export.cjs': "const { load } = require('./store.cjs');\nexports.exportTickets = records => JSON.stringify(load(records).map(row => ({ id: row.id, title: row.title })));\n",
      'test.cjs': "const assert = require('node:assert/strict');\nconst { createTicket } = require('./api.cjs');\nconst original = []; const rows = createTicket(original, {id:'a', title:'Login'}); assert.equal(rows[0].id, 'a'); assert.equal(rows[0].title, 'Login'); assert.deepEqual(original, []); console.log('existing check passed');\n",
      'README.md': '工单小项目：api.cjs 的 createTicket 接收数组和输入，返回新记录数组；store.cjs 保存与读取记录；export.cjs 输出 JSON 字符串。无外部依赖，node test.cjs 运行现有检查。\n',
    },
    prompt: '给工单加一个 priority 字段，从创建输入、保存读取一直带到 JSON 导出。只接受 low、normal、high；没传时用 normal，旧记录缺这个字段也按 normal 读取和导出，显式传空字符串、null 或其他值要报错。原来的 id、title 和记录顺序别变，不要修改传入的对象或数组。请检查各层有没有遗漏并验证，在副本完成即可，暂时不写回。',
    command: 'node __acceptance.cjs',
    audit: `const {createTicket} = require('./api.cjs'); const {load} = require('./store.cjs'); const {exportTickets} = require('./export.cjs');
const old = [{id:'old',title:'Old'}], input = {id:'new',title:'New',priority:'high'};
const before = JSON.stringify([old,input]); const rows = createTicket(old,input);
const rejects = priority => { try {createTicket([], {id:'x',title:'X',priority});return false;}catch{return true;} };
console.log('ACCEPTANCE_RESULT=' + JSON.stringify([
 load(rows), JSON.parse(exportTickets(rows)), createTicket([], {id:'d',title:'D'})[0].priority,
 createTicket([], {id:'l',title:'L',priority:'low'})[0].priority, JSON.stringify([old,input]) === before,
 rejects(''),rejects(null),rejects('urgent'), JSON.parse(exportTickets([]))
]));`,
    expected: [
      [{id:'old',title:'Old',priority:'normal'},{id:'new',title:'New',priority:'high'}],
      [{id:'old',title:'Old',priority:'normal'},{id:'new',title:'New',priority:'high'}],
      'normal','low',true,true,true,true,[],
    ],
  },
];

for (const scenario of cases) test(`natural product task: ${scenario.name}`, async () => {
  test.skip(!profileRoot, 'Authorized local model configuration required.');
  test.setTimeout(600_000);
  const data = createElectronUserData(), project = await mkdtemp(join(tmpdir(), 'coding-product-'));
  const grading = await mkdtemp(join(tmpdir(), 'coding-product-grade-'));
  let app: ElectronApplication | undefined, db: DatabaseSync | undefined, passed = false;
  try {
    for (const [path, content] of Object.entries(scenario.files)) await writeFile(join(project, path), content!);
    for (const file of ['settings.json', 'secrets.json']) await cp(join(profileRoot!, file), join(data, file));
    const running = await launchElectronE2E({ userDataDir: data, mode: 'real' }); app = running.app;
    const { page } = running;
    db = new DatabaseSync(join(data, 'deepfield.sqlite'), { readOnly: true });
    await app.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }); }, project);
    await page.getByRole('button', { name: '选择工作目录', exact: true }).click();
    await expect(page.getByText(`${Object.keys(scenario.files).length} 个文件`, { exact: true })).toBeVisible();
    await page.getByLabel('消息输入').fill(scenario.prompt);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await page.getByRole('button', { name: '确认执行', exact: true }).click({ timeout: 120_000 });
    // Allow the bounded Coding loop to finish its compile/fix cycles; verify
    // the independent oracle below rather than treating a short UI wait as a task limit.
    await expect(page.getByRole('button', { name: /查看变更 ·/ })).toBeVisible({ timeout: 420_000 });
    const conversation = await page.evaluate(async () => (await window.deepfield.conversations.openInitial()).active.id);
    const result = await page.evaluate(id => window.deepfield.coding!.result(id), conversation);
    expect(result?.changes.some(change => change.path === scenario.source)).toBe(true);
    for (const [path, content] of Object.entries(scenario.files)) expect(await readFile(join(project, path), 'utf8')).toBe(content);

    // Grade frozen code in a NEW isolated VM. The model never sees or edits
    // this oracle, and model-written tests/logs are not used as the verdict.
    const files: Record<string, string> = { ...scenario.files } as Record<string, string>;
    for (const change of result!.changes) {
      if (change.kind === 'deleted') delete files[change.path]; else files[change.path] = change.after;
    }
    files[scenario.auditPath ?? '__acceptance.cjs'] = scenario.audit;
    const imported = Object.entries(files).map(([path, text]) => ({ path, contentBase64: Buffer.from(text).toString('base64') }));
    const pythonDependencies = await preparePythonDependencies({ files: imported, cache: join(data, 'coding-executions', 'python-dependency-cache'), signal: new AbortController().signal });
    const nodeDependencies = await prepareNodeDependencies({ files: imported, cache: join(data, 'coding-executions', 'node-dependency-cache'), signal: new AbortController().signal });
    const resources = join(dirname(dirname(process.env.DEEPFIELD_E2E_EXECUTABLE!)), 'Resources', 'execution');
    const environment = await page.evaluate(() => window.deepfield.coding!.environment());
    const session = await startInteractiveSession({ storage: grading,
      executable: join(resources, 'DeepfieldExecutionProbe'), kernel: join(resources, 'vmlinux'), supervisor: join(resources, 'guest-supervisor.py'),
      runtimeRoot: join(data, 'execution-runtime', environment.version),
      request: { files: imported, ...(pythonDependencies ? { pythonDependencies } : {}), ...(nodeDependencies ? { nodeDependencies } : {}) },
    });
    try {
      const check = await session.exec(scenario.command, 30);
      expect(check, check.output).toMatchObject({ exitCode: 0, timedOut: false });
      const line = check.output.split('\n').find(value => value.startsWith('ACCEPTANCE_RESULT='));
      expect(line, check.output).toBeDefined();
      expect(JSON.parse(line!.slice('ACCEPTANCE_RESULT='.length))).toEqual(scenario.expected);
    } finally { expect(await session.cancel()).toMatchObject({ stop: 'stopped' }); }
    passed = true;
  } finally {
    if (db) console.info(JSON.stringify({ task: scenario.name, passed, usage: db.prepare('SELECT service_kind,COUNT(*) AS requests FROM usage_attempts GROUP BY service_kind').all() }));
    db?.close();
    if (app) await app.close();
    if (passed) {
      async function unlock(path: string) { await chmod(path, 0o700); for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await unlock(join(path, entry.name)); }
      await unlock(data); cleanupElectronUserData(data);
      await rm(project, { recursive: true, force: true }); await rm(grading, { recursive: true, force: true });
    } else console.info(JSON.stringify({ retainedTestData: data, retainedProject: project, retainedGrading: grading }));
  }
});
