import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import * as commands from './bounded-command.js';
import { boundedCommand } from './bounded-command.js';
import { createEvaluationResourceGroup } from './docker-resource-group.js';

// Explicit opt-in: this check creates and removes one dedicated Docker VM
// cgroup. Only the trusted control helper sees the host cgroup filesystem.
it.skipIf(process.env.CODING_CGROUP_INTEGRATION !== '1')('enforces aggregate CPU, memory and PID limits across containers and removes the empty group', async () => {
  const dockerHost = process.env.CODING_DOCKER_HOST ?? 'unix:///var/run/docker.sock';
  const image = process.env.CODING_CONTROL_IMAGE ?? 'deepfield-coding-eval-runner-fixture:local';
  const call = (args:string[],input?:string) => boundedCommand('docker',args,{env:{DOCKER_HOST:dockerHost},...(input?{input}:{}),timeoutMs:30000,maxBytes:16384});
  const group = await createEvaluationResourceGroup({dockerHost,image,limits:{memoryBytes:128*1024**2,cpuQuotaMicros:50000,pids:32}});
  const names = [0,1].map(()=>`deepfield-resource-test-${randomUUID()}`);
  const counter = (text:string,key:string) => Number(text.split('\n').find(row=>row.startsWith(key+' '))!.split(' ')[1]);
  try {
    for (const name of names) await call(['run','-d','--pull','never','--platform','linux/amd64','--name',name,'--cgroup-parent',group.parent,
      '--network','none','--read-only','--user','0:0','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','128m','--memory-swap','128m','--pids-limit','32','--cpus','1','--entrypoint','/bin/sleep',image,'infinity']);
    const inspect = JSON.parse((await call(['inspect',...names])).toString());
    expect(inspect.every((row:any)=>row.HostConfig.CgroupParent===group.parent && row.HostConfig.Privileged===false && row.Mounts.every((mount:any)=>mount.Destination!=='/control'))).toBe(true);
    const before = await group.read();
    expect(before.children.sort()).toEqual(inspect.map((row:any)=>row.Id).sort());
    const busy = 'import time\nend=time.monotonic()+3\nwhile time.monotonic()<end: pass';
    await Promise.all(names.map(name=>call(['exec',name,'/usr/bin/python3','-I','-S','-c',busy])));
    const cpu = await group.read();
    expect(counter(cpu.counters['cpu.stat']!,'nr_throttled')).toBeGreaterThan(counter(before.counters['cpu.stat']!,'nr_throttled'));
    const fork = 'import subprocess,time,json\nchildren=[]\nlimited=False\ntry:\n for i in range(64):\n  try: children.append(subprocess.Popen(["/bin/sleep","5"]))\n  except BlockingIOError: limited=True; break\n print(json.dumps({"limited":limited,"spawned":len(children)}))\nfinally:\n for child in children: child.terminate()\n for child in children: child.wait()';
    const pids = JSON.parse((await call(['exec',names[0]!,'/usr/bin/python3','-I','-S','-c',fork])).toString());
    expect(pids.limited).toBe(true);
    expect(pids.spawned).toBeLessThan(32);
    expect(counter((await group.read()).counters['pids.events']!,'max')).toBeGreaterThan(0);
    // Each allocation fits the 128MiB leaf limit; their aggregate does not.
    const memory = 'import time\nb=bytearray(80*1024**2)\nfor i in range(0,len(b),4096): b[i]=1\ntime.sleep(5)';
    await Promise.allSettled(names.map(name=>call(['exec',name,'/usr/bin/python3','-I','-S','-c',memory])));
    const limited = await group.read();
    expect(counter(limited.counters['memory.events']!,'oom_kill')).toBeGreaterThan(0);
    expect(limited.limits).toMatchObject({'memory.max':String(128*1024**2),'memory.swap.max':'0','pids.max':'32','cpu.max':'50000 100000'});
  } finally {
    for (const name of names) await call(['rm','-f',name]);
    const closed = await group.close();
    expect(closed.cleaned).toBe(true);
    await expect(group.read()).rejects.toThrow('evaluation_cgroup_closed');
  }
},120000);

it.skipIf(process.env.CODING_CGROUP_INTEGRATION !== '1').each(['response-lost','helper-cleanup-failed'])('reclaims its actual empty group when creation succeeds but %s', async fault => {
  const dockerHost = process.env.CODING_DOCKER_HOST ?? 'unix:///var/run/docker.sock';
  const image = process.env.CODING_CONTROL_IMAGE ?? 'deepfield-coding-eval-runner-fixture:local';
  const original = commands.boundedCommand;
  let name = '', injected = false;
  const intercepted = vi.spyOn(commands,'boundedCommand').mockImplementation(async (exe,args,options) => {
    const request = options?.input ? JSON.parse(options.input.toString()) : undefined;
    if (request?.action === 'create') name = request.name;
    if (fault === 'helper-cleanup-failed' && !injected && name && args[0] === 'rm') {
      injected = true; throw new Error('synthetic_helper_cleanup_failure');
    }
    const output = await original(exe,args,options);
    if (fault === 'response-lost' && request?.action === 'create') {
      injected = true; throw new Error('synthetic_cli_response_lost');
    }
    return output;
  });
  try {
    await expect(createEvaluationResourceGroup({dockerHost,image,limits:{memoryBytes:128*1024**2,cpuQuotaMicros:50000,pids:32}})).rejects.toThrow(/evaluation_cgroup_(control|helper_cleanup)_failed/);
    expect(injected).toBe(true);
  } finally { intercepted.mockRestore(); }
  const exists = await original('docker',['run','--rm','--pull','never','--platform','linux/amd64','--network','none','--read-only','--cap-drop','ALL',
    '--memory','128m','--memory-swap','128m','--pids-limit','32','--cpus','0.25','--cgroupns','host',
    '--mount','type=bind,src=/sys/fs/cgroup,dst=/control,readonly','--entrypoint','/usr/bin/python3',image,'-I','-S','-c',
    'from pathlib import Path; import sys; print((Path("/control")/sys.argv[1]).exists())',name],{env:{DOCKER_HOST:dockerHost},maxBytes:1024});
  expect(exists.toString().trim()).toBe('False');
},60000);
