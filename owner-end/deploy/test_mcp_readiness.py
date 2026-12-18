"""Receiver readiness integration; all credentials, responses and releases here are synthetic."""
import base64
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from test_receive_release import NEW, OLD, payload, receiver


class ReadinessTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.config = Path(temp.name) / 'config'
        self.config.mkdir(mode=0o700)
        self.releases = Path(temp.name) / 'releases'
        self.releases.mkdir()
        self.options = {'schema': 1, 'project': 'probe-project', 'subject': 'isolated-probe', 'roles': ['engineering']}
        self.proxy = 'discarded-synthetic-proxy-value-not-a-real-credential'
        self.now = int(time.time())
        self.claims = {'sub': 'isolated-probe', 'scope': 'company.work', 'ac': 'agent', 'iat': self.now, 'exp': self.now + 300}
        self.token = self.jwt()
        self.body = {'jsonrpc': '2.0', 'id': 1, 'result': {'structuredContent': {
            'scope': {'kind': 'grant', 'projects': ['probe-project'], 'tasks': [], 'roles': ['engineering']},
            'total': 0, 'tasks': [],
        }}}

    def write(self, name, data):
        file = self.config / name
        file.write_bytes(data.encode() if isinstance(data, str) else data)
        file.chmod(0o600)
        return file

    def jwt(self, **changes):
        claims = {**self.claims, **changes}
        payload_b64 = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=')
        return 'eyJhbGciOiJSUzI1NiJ9.' + payload_b64 + '.fixtureNotASignature'

    def configured(self):
        self.write('mcp-readiness.required', 'required\n')
        self.write('mcp-readiness.json', json.dumps(self.options))
        self.write('mcp-readiness.jwt', self.token)
        self.write('backend.env', f'OWNER_PROXY_KEY="{self.proxy}"\n')
        return receiver.load_mcp_readiness(self.config)

    def test_default_ignores_missing_unmanaged_settings_and_does_not_probe(self):
        self.write('mcp-readiness.json', 'intentionally not configured')
        self.assertIsNone(receiver.load_mcp_readiness(self.config))
        with patch.object(receiver, 'loopback_json') as rpc:
            d = receiver.Receiver(self.releases, Mock(), lambda *args: True)
            d.deploy(NEW, '0.11.13', payload())
            self.assertEqual((self.releases / 'current').resolve().name, NEW)
            rpc.assert_not_called()

    def test_required_missing_or_bad_configuration_refuses(self):
        self.write('mcp-readiness.required', 'required\n')
        with self.assertRaisesRegex(receiver.Rejected, '受管配置'):
            receiver.load_mcp_readiness(self.config)
        self.configured()
        for key, value in [('url', 'https://unused.invalid'), ('command', ['unused']), ('roles', ['owner'])]:
            with self.subTest(key=key):
                self.write('mcp-readiness.json', json.dumps({**self.options, key: value}))
                with self.assertRaises(receiver.Rejected):
                    receiver.load_mcp_readiness(self.config)
        self.configured()
        self.write('mcp-readiness.required', 'maybe\n')
        with self.assertRaises(receiver.Rejected):
            receiver.load_mcp_readiness(self.config)

    def test_untrusted_or_overlong_secret_inputs_never_probed(self):
        self.configured()
        for changes in ({'exp': self.now - 1}, {'exp': self.now + 901}, {'ac': 'owner'},
                        {'sub': 'another-subject'}, {'scope': 'company.work owner.control'}, {'rl': ['Owner']}):
            with self.subTest(changes=changes):
                self.write('mcp-readiness.jwt', self.jwt(**changes))
                with self.assertRaises(receiver.Rejected):
                    receiver.load_mcp_readiness(self.config)
        self.configured()
        token_file = self.config / 'mcp-readiness.jwt'
        token_file.chmod(0o644)
        with self.assertRaises(receiver.Rejected):
            receiver.load_mcp_readiness(self.config)
        token_file.rename(self.config / 'different-path')
        token_file.symlink_to(self.config / 'different-path')
        with self.assertRaises(receiver.Rejected):
            receiver.load_mcp_readiness(self.config)

    def test_fixed_read_only_call_checks_authorized_scope_and_request_id(self):
        readiness = self.configured()
        with patch.object(receiver, 'loopback_json', return_value=self.body) as rpc:
            self.assertTrue(readiness.check())
            args, opts = rpc.call_args
            self.assertEqual(args, ('POST', '/api/mcp', receiver.PROBE_RESPONSE_MAX))
            self.assertEqual(json.loads(opts['body'])['params'], {'name': 'coordination_progress', 'arguments': {}})
            self.assertEqual(opts['headers']['Authorization'], 'Bearer ' + self.token)
            self.assertEqual(opts['headers']['X-Company-Proxy-Key'], self.proxy)
            for bad in ({'projects': ['probe-project', 'unapproved']}, {'roles': ['qa']}, {'kind': 'owner'}):
                content = self.body['result']['structuredContent']
                rpc.return_value = {'jsonrpc': '2.0', 'id': 1, 'result': {'structuredContent':
                    {**content, 'scope': {**content['scope'], **bad}}}}
                self.assertFalse(readiness.check())
            rpc.return_value = {'jsonrpc': '2.0', 'id': 1, 'result': {'isError': True}}
            self.assertFalse(readiness.check())
            rpc.return_value = None
            self.assertFalse(readiness.check())

    def test_fixed_http_transport_does_not_follow_redirects(self):
        with patch.object(receiver.http.client, 'HTTPConnection') as factory:
            connection = factory.return_value
            connection.getresponse.return_value.status = 302
            self.assertIsNone(receiver.loopback_json('POST', '/api/mcp', 64))
            factory.assert_called_once_with('127.0.0.1', 39125, timeout=2)
            connection.request.assert_called_once_with('POST', '/api/mcp', body=None, headers={})
            connection.close.assert_called_once()
            with self.assertRaises(receiver.Rejected):
                receiver.loopback_json('POST', 'https://unused.invalid', 64)
            self.assertEqual(factory.call_count, 1)

    def test_mcp_failure_rolls_back_even_when_both_processes_healthy(self):
        readiness = self.configured()
        calls = Mock()
        health = Mock(return_value=True)
        with patch.object(receiver, 'loopback_json', side_effect=[self.body, None, self.body, self.body]) as rpc:
            deployment = receiver.Receiver(self.releases, calls, health, mcp_readiness=readiness)
            deployment.deploy(OLD, '0.11.12', payload(OLD, '0.11.12'))
            with self.assertRaisesRegex(receiver.Rejected, '已恢复.*MCP'):
                deployment.deploy(NEW, '0.11.13', payload())
            self.assertEqual((self.releases / 'current').resolve().name, OLD)
            self.assertEqual(rpc.call_count, 3)
            deployment.deploy(NEW, '0.11.13', payload())
            self.assertEqual((self.releases / 'current').resolve().name, NEW)
            self.assertEqual(rpc.call_count, 4)
            self.assertEqual(health.call_count, 4)

    def test_failure_to_read_rollback_does_not_claim_recovery(self):
        readiness = self.configured()
        with patch.object(receiver, 'loopback_json', side_effect=[self.body, None, None]):
            deployment = receiver.Receiver(self.releases, Mock(), lambda *args: True, mcp_readiness=readiness)
            deployment.deploy(OLD, '0.11.12', payload(OLD, '0.11.12'))
            with self.assertRaisesRegex(receiver.Rejected, '恢复未通过验证'):
                deployment.deploy(NEW, '0.11.13', payload())
            self.assertEqual((self.releases / 'current').resolve().name, OLD)
