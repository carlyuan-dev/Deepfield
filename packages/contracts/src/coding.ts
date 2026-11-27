import { Type, type Static } from 'typebox';
export const CodingRepositoryValidationSchema = Type.Object({
  requestId: Type.String({ minLength: 1 }), workspaceId: Type.String({ minLength: 1 }), generation: Type.String({ minLength: 1 }),
  timestamp: Type.Number(),
  display: Type.String({ minLength: 1, maxLength: 2200 }),
  supportedCoverage: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 12 }),
  sectionIndex: Type.Array(Type.Object({
    path: Type.String({ maxLength: 64 }), version: Type.String({ pattern: '^[a-f0-9]{64}$' }),
    startLine: Type.Integer({ minimum: 1 }), endLine: Type.Integer({ minimum: 1 }), fragment: Type.Boolean(), header: Type.String({ maxLength: 80 }),
  }, { additionalProperties: false }), { maxItems: 64 }),
  omittedIndexEntries: Type.Integer({ minimum: 0 }), skippedFiles: Type.Integer({ minimum: 0 }),
  sources: Type.Array(Type.Object({
    path: Type.String({ maxLength: 64 }), version: Type.String({ pattern: '^[a-f0-9]{64}$' }),
    startLine: Type.Integer({ minimum: 1 }), endLine: Type.Integer({ minimum: 1 }), fragment: Type.Boolean(),
  }, { additionalProperties: false }), { minItems: 1, maxItems: 3 }),
}, { additionalProperties: false });
export type CodingRepositoryValidation = Static<typeof CodingRepositoryValidationSchema>;
export const CodingContextSchema = Type.Object({
  workspaceId: Type.String({ minLength: 1 }), generation: Type.String({ minLength: 1 }), name: Type.String(), editable: Type.Optional(Type.Boolean()),
  repositoryValidation: Type.Optional(CodingRepositoryValidationSchema),
}, { additionalProperties: false });
export type CodingContext = Static<typeof CodingContextSchema>;
const CodingReadCommandSchema = Type.Object({
  operation: Type.Union([Type.Literal('read'), Type.Literal('list'), Type.Literal('search')]),
  path: Type.String({ maxLength: 4096 }), query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 50000 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
}, { additionalProperties: false });
export const CodingCommandSchema = Type.Union([
  CodingReadCommandSchema,
  Type.Object({ operation: Type.Literal('read_page'), path: Type.String({ maxLength: 4096 }), cursor: Type.Optional(Type.String({ maxLength: 32768 })),
    offset: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 * 1024 * 1024 + 1 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })) }, { additionalProperties: false }),
  Type.Object({ operation: Type.Literal('list_page'), path: Type.String({ maxLength: 4096 }), cursor: Type.Optional(Type.String({ maxLength: 32768 })),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 50000 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) }, { additionalProperties: false }),
  Type.Object({ operation: Type.Literal('search_page'), path: Type.String({ maxLength: 4096 }), query: Type.String({ minLength: 1, maxLength: 200 }), cursor: Type.Optional(Type.String({ maxLength: 32768 })),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 50000 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) }, { additionalProperties: false }),
  Type.Object({ operation: Type.Literal('write'), path: Type.String({ maxLength: 4096 }), text: Type.String({ maxLength: 1024 * 1024 }), expectedVersion: Type.Union([Type.String({ pattern: '^[a-f0-9]{64}$' }), Type.Null()]) }, { additionalProperties: false }),
  Type.Object({ operation: Type.Literal('exec'), command: Type.String({ minLength: 1, maxLength: 16384 }), timeoutSeconds: Type.Number({ minimum: 0.001, maximum: 30 }), workspace: Type.Optional(Type.Union([Type.Literal('working'), Type.Literal('baseline')])) }, { additionalProperties: false }),
]);
export type CodingCommand = Static<typeof CodingCommandSchema>;
export const CodingWorkspaceSchema = Type.Object({
  workspaceId: Type.String(), name: Type.String(), files: Type.Integer({ minimum: 0 }), omitted: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
export type CodingWorkspace = Static<typeof CodingWorkspaceSchema>;
export const CodingChangePageSchema = Type.Object({
  text: Type.String({ maxLength: 50 * 1024 }), offset: Type.Integer({ minimum: 0 }),
  bytes: Type.Integer({ minimum: 0 }), nextOffset: Type.Optional(Type.Integer({ minimum: 1 })),
}, { additionalProperties: false });
export type CodingChangePage = Static<typeof CodingChangePageSchema>;
export const CodingResultSchema = Type.Object({
  taskId: Type.String(), revision: Type.String(),
  applyStatus: Type.Optional(Type.Union([Type.Literal("applied"),Type.Literal("partial"),Type.Literal("conflict"),Type.Literal("unknown")])),
  changes: Type.Array(Type.Object({ path: Type.String(), kind: Type.Union([Type.Literal('added'), Type.Literal('modified'), Type.Literal('deleted')]), before: Type.String(), after: Type.String(),
    paged: Type.Optional(Type.Boolean()), beforeBytes: Type.Optional(Type.Integer({ minimum: 0 })), afterBytes: Type.Optional(Type.Integer({ minimum: 0 })),
    beforeMode: Type.Optional(Type.Integer({ minimum: 0, maximum: 511 })), afterMode: Type.Optional(Type.Integer({ minimum: 0, maximum: 511 })),
  }, { additionalProperties: false })),
  excluded: Type.Integer({ minimum: 0 }),
  excludedDetails: Type.Optional(Type.Array(Type.Object({ path: Type.String(), reason: Type.Union([Type.Literal('protected'), Type.Literal('generated_cache'), Type.Literal('binary'), Type.Literal('size'), Type.Literal('permissions'), Type.Literal('unsupported_symlink')]) }, { additionalProperties: false }))),
}, { additionalProperties: false });
export type CodingResult = Static<typeof CodingResultSchema>;
export const CodingEnvironmentSchema = Type.Object({
  state: Type.Union([Type.Literal('unprepared'), Type.Literal('preparing'), Type.Literal('ready'), Type.Literal('repairing'), Type.Literal('failed'), Type.Literal('blocked')]),
  version: Type.String(), activeTasks: Type.Integer({ minimum: 0 }),
  lastError: Type.Optional(Type.Object({ code: Type.String(), message: Type.String() }, { additionalProperties: false })),
}, { additionalProperties: false });
export type CodingEnvironment = Static<typeof CodingEnvironmentSchema>;
export const CODING_CHANNELS = { changePage: 'deepfield:coding:change-page', environment: 'deepfield:coding:environment', repairEnvironment: 'deepfield:coding:repair-environment', prepareApply: 'deepfield:coding:prepare-apply', result: 'deepfield:coding:result', get: 'deepfield:coding:get', choose: 'deepfield:coding:choose', clear: 'deepfield:coding:clear' } as const;
export interface CodingApi {
  changePage(conversationId: string, taskId: string, revision: string, path: string, side: 'before' | 'after', offset: number): Promise<CodingChangePage>;
  environment(): Promise<CodingEnvironment>;
  repairEnvironment(): Promise<CodingEnvironment>;
  prepareApply(conversationId:string, taskId:string, revision:string):Promise<null>;
  result(conversationId: string): Promise<CodingResult | null>;
  get(conversationId: string): Promise<CodingWorkspace | null>;
  choose(conversationId: string): Promise<CodingWorkspace | null>;
  clear(conversationId: string): Promise<null>;
}
