import { useEffect, useState } from 'react';
import type { CodingApi, CodingChangePage, CodingEnvironment, CodingResult, CodingWorkspace as Workspace } from '@deepfield/contracts';

export function CodingWorkspace({ api, conversationId, disabled, onBusy }: {
  api: CodingApi; conversationId: string; disabled: boolean; onBusy(busy: boolean): void;
}) {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [result, setResult] = useState<CodingResult | null>(null);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [environment, setEnvironment] = useState<CodingEnvironment | null>(null);
  const [repairing, setRepairing] = useState(false);
  useEffect(() => {
    if (!workspace) return;
    let alive = true;
    const refresh = () => { void api.environment().then(value => { if (alive) setEnvironment(value); }, () => { if (alive) setEnvironment(null); }); };
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => { alive = false; clearInterval(timer); };
  }, [api, workspace]);
  async function repairEnvironment() {
    setRepairing(true); setError('');
    try { setEnvironment(await api.repairEnvironment()); }
    catch { setError('环境修复未完成，请等待任务结束后重试。'); void api.environment().then(setEnvironment, () => {}); }
    finally { setRepairing(false); }
  }
  useEffect(() => {
    let alive = true;
    setWorkspace(null); setResult(null); setReview(false); setError('');
    void api.get(conversationId).then(value => { if (alive) setWorkspace(value); }, () => { if (alive) setError('工作目录状态读取失败。'); });
    return () => { alive = false; };
  }, [api, conversationId]);
  useEffect(() => {
    let alive = true;
    if (!disabled) void api.result(conversationId).then(value => { if (alive) setResult(value); }, () => { if (alive) setError('代码任务结果读取失败。'); });
    return () => { alive = false; };
  }, [api, conversationId, disabled]);
  async function change(clear: boolean) {
    setBusy(true); onBusy(true); setError('');
    try { setWorkspace(await (clear ? api.clear(conversationId) : api.choose(conversationId))); }
    catch { setError('工作目录未变更，请等待当前任务结束，或换一个项目目录重试。'); }
    finally { setBusy(false); onBusy(false); }
  }
  return <div className="coding-workspace">
    <button type="button" className="coding-workspace-link" disabled={disabled || busy} onClick={() => void change(false)}
      title="选择项目目录后可读取和分析代码；相关源码会按需发送给当前模型。修改和测试在隔离副本中进行。">
      {busy ? '正在准备目录…' : workspace ? `工作目录：${workspace.name}` : '选择工作目录'}
    </button>
    {workspace && <>
      <span className="muted">{workspace.files} 个文件{workspace.omitted ? ` · 已排除 ${workspace.omitted} 项` : ''}</span>
      <button type="button" className="coding-workspace-link" disabled={disabled || busy} onClick={() => void change(true)}>解除</button>
    </>}
    {workspace && environment && <details className="coding-environment">
      <summary>执行环境 · {repairing ? '正在修复…' : environment.activeTasks > 0 && environment.state !== 'blocked' ? '使用中' : ({ unprepared: '首次执行时准备', preparing: '正在准备…', ready: '就绪', repairing: '正在修复…', failed: '需要修复', blocked: '请重启应用' } as const)[environment.state]}</summary>
      <p className="muted">Python / Node · 隔离副本 · 离线执行</p>
      {environment.lastError && <p role="status">{environment.lastError.message}</p>}
      {environment.state !== 'blocked' && <button type="button" disabled={disabled || repairing || environment.activeTasks > 0 || environment.state === 'preparing' || environment.state === 'repairing'} onClick={() => void repairEnvironment()}>
        {repairing ? '正在修复…' : environment.state === 'unprepared' ? '准备环境' : '修复环境'}
      </button>}
    </details>}
    {result && <button type="button" className="coding-workspace-link" onClick={() => setReview(true)}>查看变更 · {result.changes.length} 个文件</button>}
    {review && result && <section className="coding-review" role="dialog" aria-label="代码变更" aria-modal="false">
      <header><strong>代码变更</strong><button type="button" onClick={() => setReview(false)} aria-label="关闭代码变更">×</button></header>
      <p className="muted">{result.applyStatus?({applied:'已应用到原目录。',partial:'部分文件已应用，请先核对原目录；恢复记录已保留。',conflict:'原目录变化或不支持安全写回，成果已保留。',unknown:'写回结果待核实，恢复记录已保留，请勿重复提交。'} as const)[result.applyStatus]:'这是隔离副本中的成果，尚未写回原目录。'}</p>
      {result.excluded > 0 && <details>
        <summary>未列入交付的文件 · {result.excluded} 项</summary>
        {result.excludedDetails ? <ul>{result.excludedDetails.map(item => <li key={item.path}>{({ generated_cache: '新增运行缓存', protected: '受保护文件', binary: '二进制文件', size: '超出预览大小', permissions: '执行权限变更', unsupported_symlink: '新增符号链接，不支持交付' } as const)[item.reason]} · {item.path}</li>)}</ul> : <p>受保护文件、二进制或超出预览大小的文件未列入文本变更。</p>}
      </details>}
      {result.changes.length > 100 && <p role="status">本次有 {result.changes.length} 个文本文件变更，超过单次写回的 100 个文件上限。完整成果已保留。</p>}
      {result.changes.length>0 && result.changes.length <= 100 && !result.applyStatus && <button type="button" disabled={disabled||busy} onClick={()=>{
        setBusy(true);setError('');
        void api.prepareApply(conversationId,result.taskId,result.revision).then(()=>setReview(false),()=>setError('无法准备应用，请重新选择成果所属的原目录，并确认没有其他待处理操作。')).finally(()=>setBusy(false));
      }}>应用变更</button>}
      <div className="coding-review-files">
        {result.changes.length === 0 && <p>{result.excluded > 0 ? '仅有未交付项，没有可写回的源码变更。' : '没有文本文件变更。'}</p>}
        {result.changes.map(change => <ChangeReview key={`${result.taskId}:${result.revision}:${change.path}`} api={api} conversationId={conversationId} result={result} change={change} />)}
      </div>
    </section>}
    {error && <span role="alert" className="error">{error}</span>}
  </div>;
}

function ChangeReview({ api, conversationId, result, change }: { api: CodingApi; conversationId: string; result: CodingResult; change: CodingResult['changes'][number] }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{({ added: '新增', modified: '修改', deleted: '删除' } as const)[change.kind]} · {change.path}</summary>
    {change.beforeMode !== undefined && change.afterMode !== undefined && change.beforeMode !== change.afterMode && <p>权限：{change.beforeMode.toString(8)} → {change.afterMode.toString(8)}</p>}
    {open && <>
      {change.kind !== 'added' && <><h4>修改前</h4><ChangePage api={api} conversationId={conversationId} result={result} change={change} side="before" /></>}
      {change.kind !== 'deleted' && <><h4>修改后</h4><ChangePage api={api} conversationId={conversationId} result={result} change={change} side="after" /></>}
    </>}
  </details>;
}
function ChangePage({ api, conversationId, result, change, side }: { api: CodingApi; conversationId: string; result: CodingResult; change: CodingResult['changes'][number]; side: 'before' | 'after' }) {
  const [offsets, setOffsets] = useState([0]);
  const offset = offsets[offsets.length - 1]!;
  const [page, setPage] = useState<CodingChangePage>();
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!change.paged) return;
    let active = true; setPage(undefined); setError(false);
    void api.changePage(conversationId, result.taskId, result.revision, change.path, side, offset).then(value => { if (active) setPage(value); }, () => { if (active) setError(true); });
    return () => { active = false; };
  }, [api, conversationId, result.taskId, result.revision, change.path, change.paged, side, offset]);
  if (!change.paged) return <pre>{change[side]}</pre>;
  if (error) return <p role="alert">此页读取失败，成果可能已变化，请重新打开变更。</p>;
  if (!page) return <p role="status">正在读取…</p>;
  return <div>
    <pre>{page.text || '（空文件）'}</pre>
    {(offset > 0 || page.nextOffset !== undefined) && <nav aria-label={`${side === 'before' ? '修改前' : '修改后'}分页`}>
      <button type="button" disabled={offsets.length === 1} onClick={() => setOffsets(value => value.slice(0, -1))}>上一页</button>
      <span className="muted">第 {offsets.length} 页 · 共 {page.bytes.toLocaleString()} 字节</span>
      <button type="button" disabled={page.nextOffset === undefined} onClick={() => setOffsets(value => [...value, page.nextOffset!])}>下一页</button>
    </nav>}
  </div>;
}
