import type { ExecutionListPage, ExecutionReadPage, ExecutionSearchPage } from '@deepfield/base/execution';
import type { RecordedCommandOutput } from './coding-command-output.js';

/** Pure model observations. Call these while the host's typed receipt still
 * exists; never recover metadata by parsing source text or an earlier display. */
export function formatReadObservation(page: ExecutionReadPage, nextCursor = page.kind === 'text' ? page.nextCursor : undefined): string {
  if (page.kind === 'binary') return JSON.stringify({ kind: page.kind, path: page.path, bytes: page.bytes, sha256: page.version });
  return JSON.stringify({ path: page.path, lines: [page.startLine, page.endLine], fragment: page.fragment, eof: page.eof,
    ...(page.fragment ? { bytes: [page.startByte, page.endByte, page.bytes] } : {}), ...(nextCursor ? { nextCursor } : {}),
  }) + '\n' + page.text;
}
export function formatListObservation(page: ExecutionListPage & { nextOffset?: number }): string {
  const { entries, version: _version, ...coverage } = page;
  return JSON.stringify({ ...coverage, columns: ['path', 'kind', 'bytes', 'target?'], entries: entries.map(entry =>
    [entry.path, entry.kind, entry.bytes, ...(entry.kind === 'symlink' ? [entry.target] : [])]) });
}
export interface CommandObservationReceipt extends RecordedCommandOutput {
  outputId?: string; outputAvailable?: boolean;
  recorded?: boolean; startCharacter?: number; endCharacter?: number; totalCharacters?: number; nextOffset?: number; matched?: boolean;
}
export const COMMAND_PREVIEW_CHARACTERS = 10000;
export function formatCommandObservation(output: CommandObservationReceipt, startupEnvironment?: string): string {
  const metadata = {
    status: output.status, exitCode: output.exitCode, timedOut: output.timedOut, truncated: output.truncated,
    ...(output.effectiveTimeoutSeconds === undefined ? {} : { effectiveTimeoutSeconds: output.effectiveTimeoutSeconds }),
    ...(output.workspace ? { workspace: output.workspace } : {}), ...(output.workspacePaths ? { workspacePaths: output.workspacePaths } : {}),
    ...(output.workspacePaths && output.workspacePaths.sameCopyPaths.length > 1 ? { workspaceNotice: 'Same copy within this execution.' } : {}),
    ...(startupEnvironment ? { startupEnvironment } : {}),
    ...(output.environmentId ? { environmentNotice: 'startup configuration only; files/dependencies may change.' } : {}),
    ...Object.fromEntries(['outputId', 'outputAvailable', 'recorded', 'startCharacter', 'endCharacter', 'totalCharacters', 'nextOffset', 'matched']
      .flatMap(field => output[field as keyof CommandObservationReceipt] === undefined ? [] : [[field, output[field as keyof CommandObservationReceipt]]])),
  };
  const characters = Array.from(output.output);
  // Explicit retained pages already have a caller-selected bound and nextOffset.
  // Truncating them again would hide the middle while advancing past it.
  if (output.recorded || characters.length <= COMMAND_PREVIEW_CHARACTERS) return `${JSON.stringify(metadata)}\n${output.output}`;
  const omittedCharacters = characters.length - COMMAND_PREVIEW_CHARACTERS;
  return JSON.stringify({ ...metadata, modelTruncated: true, omittedCharacters,
    notice: 'Model display only; execution truncation is reported by truncated. ' + (output.outputId
      ? 'Use read_command_output with outputId and query or offset/limit; references can expire.'
      : 'The command already ran; recorded output is unavailable. Do not rerun merely to retrieve output.'),
  }) + `\n${characters.slice(0, COMMAND_PREVIEW_CHARACTERS / 2).join('')}\n[${omittedCharacters} characters omitted from model display]\n${characters.slice(-COMMAND_PREVIEW_CHARACTERS / 2).join('')}`;
}

/** A replay may pass already-recorded short refs through unchanged. Production
 * supplies only references validated by the owning session store. */
export function formatSearchObservation(page: ExecutionSearchPage, referenceFor: (path: string, cursor: string) => string | undefined): string {
  const raw = JSON.stringify(page);
  const files: Array<{ path: string; hits: unknown[][] }> = [];
  let previousKey: string | undefined;
  for (const match of page.matches) {
    if (Object.keys(match).some(key => !['path', 'version', 'readCursor', 'line', 'byteOffset', 'text'].includes(key))) return raw;
    const { path, version, readCursor, line, byteOffset, text } = match;
    const key = JSON.stringify([path, version]);
    const ref = readCursor === undefined ? undefined : referenceFor(path, readCursor);
    if (readCursor !== undefined && !ref) return raw;
    // Contiguous groups preserve global hit order, including interleaved
    // versions and different excerpts of a single very long line.
    if (key !== previousKey) { files.push({ path, hits: [] }); previousKey = key; }
    files.at(-1)!.hits.push([line, byteOffset ?? null, ref ?? null, text]);
  }
  const { matches: _matches, ...coverage } = page;
  const projected = JSON.stringify({ ...coverage, columns: ['line', 'byteOffset', 'readCursor', 'text'], files });
  return Buffer.byteLength(projected) < Buffer.byteLength(raw) ? projected : raw;
}
