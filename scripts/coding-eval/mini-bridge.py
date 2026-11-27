"""Fixed upstream Agent loop with narrow, credential-free Model/Environment RPC."""
import json
import logging
from pathlib import Path
from types import SimpleNamespace
import sys

initial = json.loads(sys.stdin.readline())
sys.path.insert(0, str(Path(initial['miniRoot']) / 'src'))
import yaml
from minisweagent import __version__
from minisweagent.agents.default import DefaultAgent
from minisweagent.environments.docker import DockerEnvironment
from minisweagent.exceptions import FormatError, LimitsExceeded, TimeExceeded, UserInterruption
from minisweagent.models.utils.actions_toolcall import BASH_TOOL, parse_toolcall_actions, format_toolcall_observation_messages
from minisweagent.models.utils.retry import retry

responses_api = initial.get('modelApi') == 'responses'
if responses_api:
    from minisweagent.models.utils.actions_toolcall_response import (
        BASH_TOOL_RESPONSE_API, finish_reason_from_responses_api,
        parse_toolcall_actions_response,
        format_toolcall_observation_messages as format_response_observations,
    )

logging.getLogger('minisweagent').handlers = [logging.NullHandler()]
logging.basicConfig(stream=sys.stderr, level=logging.ERROR)
config = yaml.safe_load((Path(initial['miniRoot']) / 'src/minisweagent/config/benchmarks/swebench.yaml').read_text())
sequence = 0
def rpc(method, payload):
    global sequence
    sequence += 1
    print(json.dumps(dict(kind='rpc', id=sequence, method=method, payload=payload)), flush=True)
    reply = json.loads(sys.stdin.readline())
    if reply.get('id') != sequence:
        raise RuntimeError('mini_rpc_identity_invalid')
    if 'error' in reply:
        error = reply['error']
        status = dict(role='exit', content=error['code'], extra=dict(exit_status=error['code'], submission=''))
        if error['code'] == 'cancelled':
            raise UserInterruption(status)
        if error['code'] == 'time_budget_exhausted':
            raise TimeExceeded(status)
        if error['code'].endswith('budget_exhausted'):
            raise LimitsExceeded(status)
        if not error.get('retryable', False):
            raise NonRetryable(error['code'])
        raise RuntimeError(error['code'])
    return reply['value']

class NonRetryable(Exception):
    pass

def prepare_response_messages(messages):
    # Same stateless flattening as pinned LitellmResponseModel._prepare_messages_for_api;
    # importing that transport would add its optional litellm dependency to this relay.
    return [{k: v for k, v in item.items() if k != 'extra'}
            for message in messages
            for item in (message.get('output', []) if message.get('object') == 'response' else [message])]

class RelayModel:
    def __init__(self):
        self.config = dict(config['model'], model_name=initial['modelName'])
    def query(self, messages, **kwargs):
        for attempt in retry(logger=logging.getLogger('mini-model'), abort_exceptions=[NonRetryable, LimitsExceeded, TimeExceeded, UserInterruption]):
            with attempt:
                response = rpc('model', dict(decision=agent.n_calls, messages=prepare_response_messages(messages) if responses_api else [{k: v for k, v in msg.items() if k != 'extra'} for msg in messages], tools=[BASH_TOOL_RESPONSE_API] if responses_api else [BASH_TOOL]))
        if responses_api:
            try:
                actions = parse_toolcall_actions_response(response['output'], format_error_template=self.config['format_error_template'], template_kwargs={'finish_reason': finish_reason_from_responses_api(response)})
            except FormatError as error:
                error.messages[0].setdefault('extra', {})['response'] = response
                raise
            return dict(response, extra=dict(actions=actions, response=response))
        choice = response['choices'][0]
        tool_calls = [SimpleNamespace(id=item['id'], function=SimpleNamespace(**item['function'])) for item in choice['message'].get('tool_calls', [])]
        try:
            actions = parse_toolcall_actions(tool_calls, format_error_template=self.config['format_error_template'], template_kwargs={'finish_reason': choice.get('finish_reason')})
        except FormatError as error:
            error.messages[0].setdefault('extra', {})['response'] = response
            raise
        return dict(choice['message'], extra=dict(actions=actions, response=response))
    def format_message(self, **kwargs):
        return kwargs
    def format_observation_messages(self, message, outputs, template_vars=None):
        formatter = format_response_observations if responses_api else format_toolcall_observation_messages
        return formatter(actions=message.get('extra', {}).get('actions', []), outputs=outputs, observation_template=self.config['observation_template'], template_vars=template_vars)
    def get_template_vars(self, **kwargs):
        return self.config
    def serialize(self):
        return dict(info=dict(config=dict(model=self.config, model_type='trusted-node-relay')))

class RelayEnvironment:
    def execute(self, action, cwd='', **kwargs):
        output = rpc('exec', action)
        lines = output.get('output', '').lstrip().splitlines()
        if output.get('extra', {}).get('truncated') and lines and lines[0].strip() == 'COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT':
            raise LimitsExceeded(dict(role='exit', content='submission_truncated', extra=dict(exit_status='submission_truncated', submission='')))
        DockerEnvironment._check_finished(self, output)
        return output
    def get_template_vars(self, **kwargs):
        return dict(cwd='/testbed', timeout=30, interpreter=['bash', '-c'])
    def serialize(self):
        return dict(info=dict(config=dict(environment=self.get_template_vars(), environment_type='trusted-coding-docker-relay')))

agent = DefaultAgent(RelayModel(), RelayEnvironment(), **dict(config['agent'], step_limit=32, cost_limit=0, wall_time_limit_seconds=1200, output_path=None))
failure = None
try:
    outcome = agent.run(initial['problem'])
except Exception:
    failure = 'agent_exception'
    outcome = agent.messages[-1].get('extra', {}) if agent.messages else {}
trajectory = agent.serialize()
# Upstream's disabled monetary counter is not a measured price.
trajectory['info']['model_stats'].pop('instance_cost', None)
trajectory['info']['model_stats']['pricing'] = 'unpriced'
print(json.dumps(dict(kind='done', outcome=outcome, decisions=agent.n_calls, miniVersion=__version__, trajectory=trajectory, failure=failure)), flush=True)
