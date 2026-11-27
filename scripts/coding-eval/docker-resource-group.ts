import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { boundedCommand } from './bounded-command.js';

/** Common parent for all worker AND keeper containers of one evaluation task.
 * tmpfs pages are charged to this same memory ceiling; swap is disabled. */
export interface ResourceGroupLimits { memoryBytes: number; cpuQuotaMicros: number; pids: number }
export const EVALUATION_GROUP_LIMITS: Readonly<ResourceGroupLimits> = Object.freeze({ memoryBytes: 3.5 * 1024 ** 3, cpuQuotaMicros: 400000, pids: 256 });
export interface ResourceGroupSnapshot {
  name: string;
  limits: Record<string, string>;
  counters: Record<string, string>;
  children: string[];
  cleaned?: boolean;
}
export interface EvaluationResourceReport {
  version: 1;
  limits: Readonly<ResourceGroupLimits>;
  final: ResourceGroupSnapshot;
}
export interface EvaluationResourceGroup {
  readonly parent: string;
  readonly limits: Readonly<ResourceGroupLimits>;
  read(): Promise<ResourceGroupSnapshot>;
  close(): Promise<ResourceGroupSnapshot>;
}

export async function createEvaluationResourceGroup(options: {
  dockerHost: string;
  /** Trusted immutable control image, never a candidate snapshot. */
  image: string;
  limits?: Readonly<ResourceGroupLimits>;
}): Promise<EvaluationResourceGroup> {
  const name = `deepfield-eval-group-${randomUUID()}`;
  const owner = randomUUID();
  const limits = { ...(options.limits ?? EVALUATION_GROUP_LIMITS) };
  const info = JSON.parse((await boundedCommand('docker', ['info', '--format', '{{json .}}'], { env: { DOCKER_HOST: options.dockerHost } })).toString());
  if (info.CgroupDriver !== 'cgroupfs' || info.CgroupVersion !== '2') throw new Error('evaluation_cgroup_backend_unsupported');
  const image = (await boundedCommand('docker', ['image', 'inspect', options.image, '--format', '{{.Id}}'], { env: { DOCKER_HOST: options.dockerHost } })).toString().trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('evaluation_control_image_invalid');
  const script = await readFile(new URL('./docker-resource-group.py', import.meta.url), 'utf8');
  let closed: ResourceGroupSnapshot | undefined;
  const control = async (action: 'create' | 'read' | 'remove'): Promise<ResourceGroupSnapshot> => {
    const helper = `${name}-control-${randomUUID()}`;
    let actionError: Error | undefined;
    try {
      const output = await boundedCommand('docker', ['run', '--rm', '-i', '--name', helper, '--pull', 'never', '--platform', 'linux/amd64',
        '--network', 'none', '--read-only', '--no-healthcheck', '--user', '0:0', '--cap-drop', 'ALL', ...(action === 'read' ? [] : ['--cap-add', 'DAC_OVERRIDE']),
        '--security-opt', 'no-new-privileges', '--pids-limit', '32', '--memory', '128m', '--memory-swap', '128m', '--cpus', '0.25',
        '--cgroupns', 'host', '--mount', `type=bind,src=/sys/fs/cgroup,dst=/control${action === 'read' ? ',readonly' : ''}`,
        '--entrypoint', '/usr/bin/python3', image, '-I', '-S', '-c', script], {
        input: JSON.stringify({name, owner, action, limits}), env: {DOCKER_HOST: options.dockerHost}, maxBytes: 32768, timeoutMs: 30000,
      });
      return JSON.parse(output.toString()) as ResourceGroupSnapshot;
    } catch (error) {
      actionError = new Error(`evaluation_cgroup_control_failed:${name}:${action}:${helper}`, {cause:error});
      throw actionError;
    } finally {
      // A killed Docker CLI may leave its helper alive. Remove only this exact
      // generated container, including after errors/timeouts; never global prune.
      try { await boundedCommand('docker', ['rm', '-f', helper], {env:{DOCKER_HOST:options.dockerHost},maxBytes:4096}); }
      catch (error) {
        if (!(error instanceof Error) || !error.message.includes('No such container')) {
          const cleanup = new Error(`evaluation_cgroup_helper_cleanup_failed:${name}:${action}:${helper}`,{cause:error});
          throw actionError ? new AggregateError([actionError,cleanup],`evaluation_cgroup_control_and_cleanup_failed:${name}:${action}`) : cleanup;
        }
      }
    }
  };
  const expected = {'memory.max':String(limits.memoryBytes),'memory.swap.max':'0','pids.max':String(limits.pids),'cpu.max':`${limits.cpuQuotaMicros} 100000`};
  const validate = (snapshot: ResourceGroupSnapshot) => {
    if (snapshot.name !== name || Object.entries(expected).some(([key,value])=>snapshot.limits[key] !== value)) throw new Error(`evaluation_cgroup_limits_mismatch:${name}`);
    return snapshot;
  };
  try { validate(await control('create')); }
  catch (error) {
    try { await control('remove'); }
    catch (cleanup) { throw new AggregateError([error,cleanup],`evaluation_cgroup_setup_and_cleanup_failed:${name}`); }
    throw error;
  }
  return {
    parent: `/${name}`, limits,
    async read() { if (closed) throw new Error('evaluation_cgroup_closed'); return validate(await control('read')); },
    async close() { closed ??= await control('remove'); return closed; },
  };
}
