const protectedNames = new Set([
  '.git', '.hg', '.svn', '.ssh', '.aws', '.azure', '.gnupg', '.config', '.codex', '.claude', '.gemini', '.kube', '.docker',
  '.npmrc', '.pypirc', '.netrc', '.envrc', '.gitconfig', '.git-credentials', '.ds_store',
  'secrets.json', 'deepfield.sqlite', 'deepfield.sqlite-wal', 'deepfield.sqlite-shm',
  'trace.sqlite', 'trace.sqlite-wal', 'trace.sqlite-shm', 'trace-content.sqlite', 'trace-content.sqlite-wal', 'trace-content.sqlite-shm',
]);
const environments = new Set(['node_modules', '.venv', 'venv', '.pnpm-store']);
export function snapshotOmission(name: string): 'protected' | 'dependency_environment' | undefined {
  name = name.toLowerCase();
  if (protectedNames.has(name) || name === '.env' || name.startsWith('.env.') || /\.(pem|key|p12|pfx)$/i.test(name)) return 'protected';
  if (environments.has(name)) return 'dependency_environment';
  return undefined;
}
