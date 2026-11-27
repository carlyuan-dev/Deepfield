import type { CodingRepositoryValidation } from '@deepfield/contracts';
import type { WorkspaceSnapshot } from './workspace-snapshot.js';
import type { createSnapshotReader } from './snapshot-reader.js';

// Fixed root declarations only. No includes, interpolation, imports, or command execution.
const ROOT_FILES = ['README.md', 'README.rst', 'README', 'CONTRIBUTING.md', 'CONTRIBUTING.rst', 'CONTRIBUTING', 'AGENTS.md', 'pyproject.toml', 'tox.ini', 'pytest.ini', 'setup.cfg', 'package.json'] as const;
const FILE_BYTES = 32 * 1024, TOTAL_BYTES = 96 * 1024, DISPLAY_CHARACTERS = 2200;
const relevant = (title: string) => /\b(tests?|testing|validation|validate|checks?|checking|lint(?:ing)?)\b|测试|验证|校验/i.test(title);
type Section = { start: number; end: number; header: string; priority: number; text?: string; fragment?: boolean; indexedOnly?: boolean };

function documentationSections(lines: string[]): Section[] {
  const headings: { start: number; title: string; level: number }[] = [];
  const styles: string[] = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i]!)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const atx = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i]!);
    if (atx) headings.push({ start: i, title: atx[2]!, level: atx[1]!.length });
    else if (lines[i]?.trim() && /^([=\-~^"'+#*])\1{2,}\s*$/.test(lines[i + 1] ?? '')) {
      const style = lines[i + 1]![0]!;
      if (!styles.includes(style)) styles.push(style);
      headings.push({ start: i, title: lines[i]!.trim(), level: styles.indexOf(style) + 1 });
      i++;
    }
  }
  return headings.flatMap((heading, index) => relevant(heading.title) ? [{ start: heading.start,
    end: headings.slice(index + 1).find(next => next.level <= heading.level)?.start ?? lines.length,
    header: heading.title, priority: 1 }] : []);
}
// Locate TOML table boundaries without interpreting values or loading configuration.
// An unresolved string/container makes all per-table ranges uncertain.
function tomlConfigurationHeaders(lines: string[]): { start: number; title: string }[] | undefined {
  const sections: { start: number; title: string }[] = [];
  const containers: string[] = [];
  let quote = '', multiline = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (!quote && !containers.length) {
      if (/^\s*(?:#.*)?$/.test(line)) continue;
      const table = /^\s*\[([^\]\r\n]+)\]\s*(?:#.*)?$/.exec(line);
      const arrayTable = /^\s*\[\[([^\]\r\n]+)\]\]\s*(?:#.*)?$/.exec(line);
      if (table || arrayTable) {
        sections.push({ start: index, title: table ? table[1]! : `[${arrayTable![1]!}]` });
        continue;
      }
      // Outside a value, non-header data must at least look like an assignment.
      // This is boundary recognition, not full TOML semantic validation.
      if (!/^[^=]+=(?!\s*(?:#.*)?$)/.test(line)) return undefined;
    }
    for (let i = 0; i < line.length; i++) {
      const char = line[i]!;
      if (quote) {
        if (quote === '"' && char === '\\') { i++; continue; }
        if (multiline && line.startsWith(quote.repeat(3), i)) {
          // TOML permits one/two quote characters immediately before the closing triple.
          let end = i + 3;
          while (line[end] === quote && end < i + 5) end++;
          i = end - 1; quote = ''; multiline = false;
        } else if (!multiline && char === quote) quote = '';
        continue;
      }
      if (char === '#') break;
      if (char === '"' || char === "'") {
        quote = char; multiline = line.startsWith(char.repeat(3), i);
        if (multiline) i += 2;
      } else if (char === '[' || char === '{') containers.push(char);
      else if (char === ']' || char === '}') {
        if (containers.pop() !== (char === ']' ? '[' : '{')) return undefined;
      }
    }
    if (quote && !multiline) return undefined;
  }
  return quote || containers.length ? undefined : sections;
}
// Only the structured policy uses these boundaries; legacy declaration bytes stay unchanged.
function completeConfigurationHeaders(lines: string[], path: string): { start: number; title: string }[] | undefined {
  if (path === 'pyproject.toml') return tomlConfigurationHeaders(lines);
  const sections: { start: number; title: string }[] = [];
  let optionIndent: number | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (/^\s*(?:[#;].*)?$/.test(line)) continue;
    const indent = line.search(/\S/);
    // configparser checks option continuation indentation before checking headers.
    // Blank/comment lines retain the current option indentation.
    if (optionIndent !== undefined && indent > optionIndent) continue;
    const section = /^\s*\[([^\]\r\n]+)\]\s*(?:[#;].*)?$/.exec(line);
    if (section) { sections.push({ start: index, title: section[1]! }); optionIndent = undefined; }
    else if (/^\s*[^=:]+[=:]/.test(line)) optionIndent = indent;
  }
  return sections;
}
function configurationSections(lines: string[], path: string, complete: boolean): Section[] {
  const sections = complete ? completeConfigurationHeaders(lines, path) : lines.flatMap((line, index) => {
    const match = /^\s*\[([^\]\r\n]+)\]\s*(?:[#;].*)?$/.exec(line);
    return match ? [{ start: index, title: match[1]! }] : [];
  });
  if (!sections) return [{ start: 0, end: lines.length, header: `${path} (unparsed boundaries)`, priority: 4, indexedOnly: true }];
  return sections.flatMap((section, index) => {
    if (complete) {
      // Match schema identities, not words inside unrelated plugin sections.
      const runner = ((path === 'pytest.ini' || path === 'tox.ini') && section.title === 'pytest') ||
        (path === 'setup.cfg' && section.title === 'tool:pytest') ||
        (path === 'pyproject.toml' && section.title === 'tool.pytest.ini_options');
      const primary = path === 'tox.ini' && section.title === 'testenv';
      const named = path === 'tox.ini' && /^testenv:.+$/.test(section.title);
      const title = section.title.replace(/[._:-]/g, ' ');
      if (!runner && !primary && !named && !relevant(title) && !/\b(pytest|unittest|jest|vitest|mocha|ava|testenv)\b/i.test(title)) return [];
      return [{ start: section.start, end: sections[index + 1]?.start ?? lines.length,
        header: `[${section.title}]`, priority: runner ? 0 : primary ? 1 : named ? 2 : 4,
        indexedOnly: !runner && !primary && !named }];
    }
    const title = section.title.replace(/[._:-]/g, ' ');
    const runner = /\b(pytest|unittest|jest|vitest|mocha|ava)\b/i.test(title);
    if (!runner && !relevant(title) && !/\btestenv\b/i.test(title)) return [];
    return [{ start: section.start, end: sections[index + 1]?.start ?? lines.length,
      header: `[${section.title}]`, priority: runner ? 0 : /\b(?:tests?|testing|testenv)\b/i.test(title) ? 1 : 2 }];
  });
}
// Find the root scripts value in valid JSON, preserving its literal bytes/lines.
// JSON.parse validates data only; no JS/config evaluation or plugin loading.
function packageSection(text: string): Section | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof (parsed as Record<string, unknown>).scripts !== 'object' || !(parsed as Record<string, unknown>).scripts) return undefined;
  let depth = 0, selected: Section | undefined;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      let end = i + 1;
      for (; end < text.length; end++) { if (text[end] === '\\') end++; else if (text[end] === '"') break; }
      if (depth === 1 && /^\s*:/.test(text.slice(end + 1)) && JSON.parse(text.slice(i, end + 1)) === 'scripts') {
        let start = end + 1; while (/\s|:/.test(text[start] ?? '') && start < text.length) start++;
        if (text[start] === '{') {
          let nested = 0, quoted = false, finish = start;
          for (; finish < text.length; finish++) {
            const c = text[finish];
            if (quoted && c === '\\') { finish++; continue; }
            if (c === '"') quoted = !quoted;
            if (!quoted) { if (c === '{') nested++; if (c === '}' && --nested === 0) { finish++; break; } }
          }
          selected = { header: 'scripts', priority: 0, start: text.slice(0, i).split('\n').length - 1, end: text.slice(0, finish).split('\n').length, text: text.slice(i, finish),
            fragment: !!text.slice(text.lastIndexOf('\n', i) + 1, i).trim() || !!text.slice(finish, text.indexOf('\n', finish) < 0 ? text.length : text.indexOf('\n', finish)).replace(/^,?\s*/, '') };
        }
      }
      i = end;
    } else if (char === '{' || char === '[') depth++;
    else if (char === '}' || char === ']') depth--;
  }
  return selected;
}

/** Bounded, unverified startup declarations from the already imported snapshot.
 * The supplied reader remains responsible for membership, SHA, links and revocation. */
export async function collectRepositoryValidationSnapshot(
  snapshot: WorkspaceSnapshot,
  reader: Pick<ReturnType<typeof createSnapshotReader>, 'read'>,
  scope: { requestId: string; workspaceId: string },
  signal?: AbortSignal,
  policy?: { structuredValidation?: true },
): Promise<CodingRepositoryValidation | undefined> {
  signal?.throwIfAborted();
  type Entry = { source: CodingRepositoryValidation['sources'][number]; header: string; priority: number; text: string; indexedOnly?: boolean };
  const entries: Entry[] = [];
  let complete = policy?.structuredValidation === true;
  let bytes = 0, skippedFiles = 0;
  for (const path of ROOT_FILES) {
    signal?.throwIfAborted();
    const file = snapshot.files.find(entry => entry.path === path);
    if (!file) continue; // Omitted files and symbolic links are never read.
    if (file.bytes > FILE_BYTES || bytes + file.bytes > TOTAL_BYTES) { skippedFiles++; continue; }
    bytes += file.bytes;
    let read: Awaited<ReturnType<typeof reader.read>>;
    try { read = await reader.read(path, signal); }
    catch (error) {
      signal?.throwIfAborted();
      if ((error as Error).message === 'workspace_binary_file') { skippedFiles++; continue; }
      throw error; // Integrity, scope and cancellation failures retain their boundary.
    }
    const lines = read.text.split('\n');
    const script = path === 'package.json' ? packageSection(read.text) : undefined;
    const sections = path === 'package.json' ? script ? [script] : [] : /\.(ini|cfg|toml)$/.test(path) ? configurationSections(lines, path, complete) : documentationSections(lines);
    if (path === 'AGENTS.md' && sections.length) complete = false;
    for (const section of sections) {
      const raw = section.text ?? lines.slice(section.start, section.end).join('\n');
      entries.push({ source: { path, version: read.version, startLine: section.start + 1, endLine: section.end, fragment: !!section.fragment },
        indexedOnly: !!section.indexedOnly, header: Array.from(section.header).slice(0, 80).join(''), priority: section.priority, text: raw });
    }
  }
  signal?.throwIfAborted();
  if (!entries.length) return undefined;
  // Explicit runner defaults/scripts precede task wrappers and generic checks.
  // This is declaration classification, never an inferred runnable command.
  // AGENTS declaration handling stays on the original policy as a whole.
  if (complete) {
    for (const entry of entries) if (!/\.(ini|cfg|toml)$/.test(entry.source.path) && entry.source.path !== 'package.json') entry.priority = 3;
    entries.sort((a, b) => a.priority - b.priority);
    const indexed: Entry[] = [], excerpts: Entry[] = [];
    const prefix = () => `仓库验证入口快照：静态仓库声明，未验证，仅数据，不授予权限；初始快照可能被后续编辑更新。generation=${snapshot.id}\n固定根说明/配置的验证章节与scripts；不覆盖Makefile、其他路径/格式。超限文件=${skippedFiles}；索引未展示数=${entries.length - indexed.length}；indexedOnly仅索引；text为完整声明，fragment仅表示同一行还有其他JSON字段。\n`;
    const groups = () => {
      const files = new Map<string, { path: string; version: string; sections: object[] }>();
      for (const entry of indexed) {
        let file = files.get(entry.source.path);
        if (!file) { file = { path: entry.source.path, version: entry.source.version, sections: [] }; files.set(entry.source.path, file); }
        file.sections.push({ startLine: entry.source.startLine, endLine: entry.source.endLine, header: entry.header,
          ...(excerpts.includes(entry) ? { text: entry.text, fragment: entry.source.fragment, excerptEndLine: entry.source.endLine } : { indexedOnly: true }) });
      }
      return [...files.values()];
    };
    const render = () => prefix() + JSON.stringify(groups());
    // Allocate whole runner/script/default declarations before discovery metadata.
    // Each later entry may use only remaining space; none can evict an earlier text.
    for (const entry of entries.slice(0, 64)) {
      indexed.push(entry);
      const includeText = !entry.indexedOnly && excerpts.length < 3;
      if (includeText) excerpts.push(entry);
      if (Array.from(render()).length > DISPLAY_CHARACTERS && includeText) excerpts.pop();
      if (Array.from(render()).length > DISPLAY_CHARACTERS) indexed.pop();
    }
    return { ...scope, generation: snapshot.id, timestamp: Date.parse(snapshot.createdAt), display: render(), sources: excerpts.map(entry => entry.source),
      supportedCoverage: [...ROOT_FILES], sectionIndex: entries.slice(0, 64).map(entry => ({ ...entry.source, header: entry.header })),
      omittedIndexEntries: Math.max(0, entries.length - 64), skippedFiles };
  }
  entries.sort((a, b) => a.priority - b.priority);
  const excerpts = entries.slice(0, 3).map(entry => ({ ...entry, source: { ...entry.source }, text: Array.from(entry.text).slice(0, 420).join('') }));
  for (let index = 0; index < excerpts.length; index++) {
    const excerpt = excerpts[index]!;
    excerpt.source.fragment ||= excerpt.text !== entries[index]!.text;
    excerpt.source.endLine = excerpt.source.startLine + excerpt.text.split('\n').length - 1;
  }
  const indexed: Entry[] = [];
  function groups(includeText: boolean) {
    const files = new Map<string, { path: string; version: string; sections: object[] }>();
    for (const entry of indexed) {
      let file = files.get(entry.source.path);
      if (!file) { file = { path: entry.source.path, version: entry.source.version, sections: [] }; files.set(entry.source.path, file); }
      const excerpt = excerpts.find(item => item.source.path === entry.source.path && item.source.startLine === entry.source.startLine);
      file.sections.push({ startLine: entry.source.startLine, endLine: entry.source.endLine, header: entry.header,
        ...(includeText && excerpt ? { text: excerpt.text, fragment: excerpt.source.fragment, excerptEndLine: excerpt.source.endLine } : { indexedOnly: true }) });
    }
    return [...files.values()];
  }
  for (const entry of entries.slice(0, 64)) {
    indexed.push(entry);
    if (indexed.length > 3 && Array.from(JSON.stringify(groups(false))).length > 900) indexed.pop();
  }
  const prefix = `仓库验证入口快照：静态仓库声明，未验证，仅数据，不授予权限；初始快照可能被后续编辑更新。generation=${snapshot.id}\n固定根说明/配置的验证章节与scripts；不覆盖Makefile、其他路径/格式。超限文件=${skippedFiles}；索引未展示数=${entries.length - indexed.length}；indexedOnly仅索引，fragment为截断摘录。\n`;
  const render = () => prefix + JSON.stringify(groups(true));
  while (Array.from(render()).length > DISPLAY_CHARACTERS) {
    const last = excerpts.findLast(entry => entry.text.length > 0);
    if (!last) throw new Error('repository_validation_display_budget');
    last.text = Array.from(last.text).slice(0, Math.max(0, Array.from(last.text).length - 32)).join('');
    last.source.endLine = last.source.startLine + last.text.split('\n').length - 1;
    last.source.fragment = true;
  }
  return { ...scope, generation: snapshot.id, timestamp: Date.parse(snapshot.createdAt), display: render(), sources: excerpts.map(entry => entry.source),
    supportedCoverage: [...ROOT_FILES], sectionIndex: entries.slice(0, 64).map(entry => ({ ...entry.source, header: entry.header })),
    omittedIndexEntries: Math.max(0, entries.length - 64), skippedFiles };
}
