import type { AgentTool } from '@earendil-works/pi-agent-core';
import { CODING_COLLABORATION_CREATION_PROMPT, CODING_COLLABORATION_PROMPT, codingCollaborationDescriptions } from './coding-collaboration-input.js';

/** Request-local model descriptions; registry definitions and handlers are not
 * edited. Unknown tools keep their own instructions and remain reachable. */
const descriptions: Readonly<Record<string, string>> = {
  ...codingCollaborationDescriptions,
  discover_coding_tools: 'Expose authorized schemas next turn. files: read/edit/write/list_files/search_files/read_command_output. collaboration: spawn_agent/list_agents; management follows task lifecycle. all: all originally authorized tools, with the same limits. No operations or new permissions; use exposed tools on subsequent turns.',
  request_user_input: 'Ask one brief question (up to 6 choices); yield for the real user. Never approve operations.',
  read: 'Read text (default 120, max 2000 lines/50 KiB). Choose offset/limit around relevant code. Host tracks whole-file versions. Header: lines, fragment/eof; fragments add byte bounds. nextCursor continues, refs can expire; changed version: restart. Binary: type/bytes/SHA-256 only.',
  list_files: "List up to 200 direct children; '.' is root. entries are rows in columns order (path/kind/bytes/optional target). nextCursor continues the unchanged inventory; directory changed: restart.",
  search_files: 'Literal search (not regex), default 20/max 200 hits; 4 MiB/200 files per page. Narrow path/query first. files/hits use columns order; null=unavailable. readCursor goes unchanged to read for that path; refs can expire. nextCursor continues. complete=false/uncovered means partial coverage; hashedBytes counts whole-file verification.',
  edit: 'Replace unique exact oldText in one file; edits must not overlap. Batch independent file edits in one turn. Project-relative or /workspace/<relative> path; only the isolated copy changes.',
  write: 'Create text or replace a whole file in the copy. Inputs: path, content. Existing file: read first; the host binds its version automatically (no version input); bash reads do not count. Stale/unread overwrite: read again. Host checks new parent paths.',
  bash: "Run offline in /workspace; new shell each call. workspace defaults to working; baseline runs once in a fresh, discarded copy of the root import or child's original branch baseline, with fixed startup environment. It never changes working files or grants write-read versions. Use baseline only to investigate relevant existing failures; each call shares command/time/slot budgets. timeout requests seconds (default 30); values above 30 are capped and effectiveTimeoutSeconds is returned. pipefail makes pipeline failures (including SIGPIPE) nonzero; ';' and explicit recovery keep normal semantics. Keep check exit status and inspect diagnostics before correction/rerun. Returns exitCode/timedOut/bounded output/truncated and workspace identity; outputId supports read_command_output.",
  finish_coding: 'Submit alone to end Coding (plain text cannot). Nonempty summary: actual changes, checks/results, limits or no-change/block reason. No extra model reply; does not prove correctness or Apply to original.',
  read_command_output: 'Read retained bash outputId without executing. Unicode offset/literal query; nextOffset continues. Original exitCode/timedOut/truncated remain. Past snapshot; truncated=true means execution omitted more output. Task-local IDs can expire; unavailable/no match/end does not justify automatic rerun.',
};
const pathDescription = 'Project-relative path or fixed /workspace/<relative> alias; directory root is . or /workspace.';
const cursorDescription = 'Omit initially; reuse nextCursor for this path/query, or readCursor for read. Never invent; excludes offset.';
const parameterDescriptions: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  read: { path: pathDescription, cursor: cursorDescription, offset: 'Initial 1-based line (default 1); excludes cursor.' },
  list_files: { path: pathDescription, cursor: cursorDescription, offset: 'Initial 0-based item (default 0); excludes cursor.' },
  search_files: { path: pathDescription, cursor: cursorDescription, offset: 'Initial 0-based item (default 0); excludes cursor.' },
  edit: { path: pathDescription },
  write: { path: pathDescription },
  read_command_output: { offset: 'Zero-based Unicode character offset.', limit: 'Characters to return (default 4000).', query: 'Literal match at/after offset; page starts at first match.' },
};

export function projectCodingTools<T extends AgentTool<any>>(tools: readonly T[]): T[] {
  return tools.map(tool => {
    const description = descriptions[tool.name];
    if (description === undefined) return tool;
    // Copy only the schema branches whose prose changes. TypeBox symbols,
    // validation keywords, unknown fields and executable references survive.
    const parameters = { ...tool.parameters };
    if (tool.parameters.properties) parameters.properties = { ...tool.parameters.properties };
    for (const [field, prose] of Object.entries(parameterDescriptions[tool.name] ?? {})) {
      const property = parameters.properties[field];
      if (property && typeof property === 'object' && typeof property.description === 'string') parameters.properties[field] = { ...property, description: prose };
    }
    return { ...tool, description, parameters };
  });
}

/** Context follows trusted request lifecycle, independently of tool execution. */
export function codingCollaborationContext(discovered: boolean, hasTasks: boolean): string {
  return hasTasks ? CODING_COLLABORATION_PROMPT : discovered ? CODING_COLLABORATION_CREATION_PROMPT : '';
}
