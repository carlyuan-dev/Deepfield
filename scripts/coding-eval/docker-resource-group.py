"""Trusted benchmark controller: touches only a freshly named task cgroup."""
import json
import re
import sys
from pathlib import Path

request = json.loads(sys.stdin.buffer.read(4097))
name = request['name']
if not re.fullmatch(r'deepfield-eval-group-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}', name):
    raise ValueError('invalid_group_name')
root = Path('/control')
group = root / name
owner_id = request['owner']
if not re.fullmatch(r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}', owner_id):
    raise ValueError('invalid_group_owner')
owner = group / ('owner-' + owner_id)
action = request['action']

def write(key, value):
    (group / key).write_text(str(value))

def read(key):
    return (group / key).read_text().strip()

def snapshot():
    return {'name': name, 'limits': {key: read(key) for key in
            ['memory.max', 'memory.swap.max', 'pids.max', 'cpu.max', 'cgroup.subtree_control']},
            'counters': {key: read(key) for key in
            ['memory.current', 'memory.peak', 'memory.events', 'pids.current', 'pids.events', 'cpu.stat', 'cgroup.events']},
            'children': sorted(child.name for child in group.iterdir() if child.is_dir() and child != owner)}

def remove_owned():
    if not owner.is_dir():
        raise ValueError('group_ownership_missing')
    if 'populated 1' in read('cgroup.events') or any(child.is_dir() and child != owner for child in group.iterdir()):
        raise ValueError('group_still_in_use')
    owner.rmdir()  # Refuses a marker with nested groups.
    try:
        group.rmdir()
    except BaseException:
        if group.exists():
            owner.mkdir()  # Preserve the ownership check for a later cleanup.
        raise

if action == 'create':
    limits = request['limits']
    memory, cpu, pids = limits['memoryBytes'], limits['cpuQuotaMicros'], limits['pids']
    if any(type(value) is not int for value in [memory, cpu, pids]):
        raise ValueError('invalid_limits')
    if not (64 * 1024**2 <= memory <= 4 * 1024**3 and 10000 <= cpu <= 400000 and 16 <= pids <= 512):
        raise ValueError('invalid_limits')
    if not {'cpu', 'memory', 'pids'} <= set((root / 'cgroup.subtree_control').read_text().split()):
        raise ValueError('controllers_unavailable')
    group.mkdir()  # Never adopt or delete a pre-existing group.
    try:
        owner.mkdir()
        write('memory.max', memory)
        write('memory.swap.max', 0)
        write('pids.max', pids)
        write('cpu.max', f'{cpu} 100000')
        write('cgroup.subtree_control', '+cpu +memory +pids')
        result = snapshot()
    except BaseException:
        if owner.exists():
            remove_owned()
        else:
            group.rmdir()
        raise
elif action == 'read':
    if not owner.is_dir():
        raise ValueError('group_ownership_missing')
    result = snapshot()
elif action == 'remove':
    # Never kill processes, recurse, migrate tasks or alter an ancestor.
    if group.exists():
        result = snapshot()
        remove_owned()
    else:
        result = {'name': name, 'limits': {}, 'counters': {}, 'children': []}
    result['cleaned'] = not group.exists()
else:
    raise ValueError('invalid_action')
print(json.dumps(result))
