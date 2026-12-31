/**********************************************************************
 * Copyright (c) 2026 Red Hat, Inc.
 *
 * This program and the accompanying materials are made
 * available under the terms of the Eclipse Public License 2.0
 * which is available at https://www.eclipse.org/legal/epl-2.0/
 *
 * SPDX-License-Identifier: EPL-2.0
 ***********************************************************************/
/* eslint-disable header/header */

import assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';

import * as path from '../../../../base/common/path.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { NullLogService } from '../../../../platform/log/common/log.js';
import { allocateBridge, CHE_TUNNEL_PATH, createBridgeKey, getBridgesForTest, handleCheTunnelRequest, parseDevfileBridges, resetBridgesForTest, type CheBridge } from '../../../node/che/localhostBridge.js';
import { takeBridgeKey } from '../../../node/che/localhostBridgeProxy.js';

function bridgeEndpoint(name: string, targetPort: number, url: string): unknown {
	return { name, targetPort, exposure: 'public', attributes: { 'controller.devfile.io/endpoint-url': url } };
}

function secureBridgeEndpoint(oauthProxyPort: number): unknown {
	return { name: 'duo-bridge', targetPort: 13140, exposure: 'public', secure: true, attributes: { 'controller.devfile.io/endpoint-url': 'https://ws-bridge.domain/', oauthProxyPort } };
}

function workbenchEndpoint(url: string): unknown {
	return { name: 'che-code', targetPort: 3100, exposure: 'public', attributes: { 'controller.devfile.io/endpoint-url': url } };
}

function devfileWith(...endpoints: unknown[]): unknown {
	return { components: [{ name: 'tools', container: { endpoints } }] };
}

function bridgesFrom(devfile: unknown): CheBridge[] {
	return parseDevfileBridges(devfile).bridges;
}

function listen(server: http.Server): Promise<number> {
	return new Promise(resolve => {
		server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
	});
}

function closeServer(server: http.Server): Promise<void> {
	server.closeAllConnections();
	return new Promise(resolve => server.close(() => resolve()));
}

/** A port in the ephemeral range that no server currently listens on. */
async function freeEphemeralPort(): Promise<number> {
	const probe = http.createServer();
	const port = await listen(probe);
	await closeServer(probe);
	return port;
}

suite('che/localhostBridge devfile parsing', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('discovers bridge endpoints by exact and suffixed name', () => {
		const { bridges, warnings } = parseDevfileBridges(devfileWith(
			bridgeEndpoint('che-code', 3100, 'https://ws-3100.domain/'),
			bridgeEndpoint('duo-bridge', 13140, 'https://ws-bridge.domain/'),
			bridgeEndpoint('duo-bridge-2', 13141, 'https://ws-bridge-2.domain/path'),
		));
		assert.deepStrictEqual(bridges.map(bridge => [bridge.endpoint.name, bridge.endpoint.targetPort, bridge.endpoint.url, bridge.origin]), [
			['duo-bridge', 13140, 'https://ws-bridge.domain/', 'https://ws-bridge.domain'],
			['duo-bridge-2', 13141, 'https://ws-bridge-2.domain/path', 'https://ws-bridge-2.domain'],
		]);
		assert.deepStrictEqual(warnings, []);
	});

	test('starts bridges unallocated at generation 0', () => {
		const [bridge] = bridgesFrom(devfileWith(bridgeEndpoint('duo-bridge', 13140, 'https://ws-bridge.domain/')));
		assert.strictEqual(bridge.targetPort, undefined);
		assert.strictEqual(bridge.generation, 0);
		assert.strictEqual(bridge.keys.size, 0);
		assert.strictEqual(bridge.sessions.size, 0);
		assert.strictEqual(bridge.unusable, false);
	});

	test('ignores endpoints with missing or invalid targetPort or endpoint-url', () => {
		const { bridges, warnings } = parseDevfileBridges(devfileWith(
			{ name: 'duo-bridge-string-port', targetPort: '13140', attributes: {} },
			{ name: 'duo-bridge-zero-port', targetPort: 0, attributes: { 'controller.devfile.io/endpoint-url': 'https://ok.domain/' } },
			{ name: 'duo-bridge-no-url', targetPort: 13142, attributes: {} },
			{ name: 'duo-bridge-bad-url', targetPort: 13143, attributes: { 'controller.devfile.io/endpoint-url': 'not a url' } },
		));
		assert.strictEqual(bridges.length, 0);
		assert.strictEqual(warnings.length, 4);
	});

	test('handles devfiles without components or endpoints', () => {
		assert.deepStrictEqual(parseDevfileBridges(undefined), { bridges: [], warnings: [] });
		assert.deepStrictEqual(parseDevfileBridges({}), { bridges: [], warnings: [] });
		assert.deepStrictEqual(parseDevfileBridges({ components: [{ name: 'tools' }] }), { bridges: [], warnings: [] });
	});

	test('captures secure endpoints, their oauth-proxy port and the workbench origin', () => {
		const { bridges, warnings } = parseDevfileBridges(devfileWith(
			bridgeEndpoint('duo-bridge', 13140, 'https://ws-bridge.domain/'),
			secureBridgeEndpoint(1234),
			// the che-code endpoint comes last: the workbench origin must be
			// captured regardless of the endpoint order in the devfile
			workbenchEndpoint('https://workbench.domain/3100'),
		));
		assert.deepStrictEqual(warnings, []);
		assert.deepStrictEqual(bridges.map(bridge => [bridge.secure, bridge.oauthProxyPort, bridge.workbenchOrigin]), [
			[false, 4180, 'https://workbench.domain'],
			[true, 1234, 'https://workbench.domain'],
		]);
	});
});

suite('che/localhostBridge allocation policy', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	const makeBridges = () => bridgesFrom(devfileWith(
		bridgeEndpoint('duo-bridge', 13140, 'https://a.domain/'),
		bridgeEndpoint('duo-bridge-2', 13141, 'https://b.domain/'),
	));

	test('allocates a free bridge and bumps its generation', () => {
		const all = makeBridges();
		const allocated = allocateBridge(all, 40001, 1000);
		assert.ok(allocated);
		assert.strictEqual(allocated.endpoint.name, 'duo-bridge');
		assert.strictEqual(allocated.targetPort, 40001);
		assert.strictEqual(allocated.generation, 1);
		assert.strictEqual(allocated.allocatedAt, 1000);
	});

	test('keeps pointing the same bridge at the same port without a generation bump', () => {
		const all = makeBridges();
		allocateBridge(all, 40001, 1000);
		const again = allocateBridge(all, 40001, 2000);
		assert.ok(again);
		assert.strictEqual(again.endpoint.name, 'duo-bridge');
		assert.strictEqual(again.targetPort, 40001);
		assert.strictEqual(again.generation, 1); // a rekey, not a retarget
	});

	test('steals the oldest bridge when all are busy', () => {
		const all = makeBridges();
		allocateBridge(all, 40001, 1000);
		const second = allocateBridge(all, 40002, 2000);
		assert.ok(second);
		assert.strictEqual(second.endpoint.name, 'duo-bridge-2');
		const stolen = allocateBridge(all, 40003, 3000);
		assert.ok(stolen);
		assert.strictEqual(stolen.endpoint.name, 'duo-bridge'); // the oldest allocation
		assert.strictEqual(stolen.targetPort, 40003);
		assert.strictEqual(stolen.generation, 2);
	});

	test('invalidates keys and sessions of a stolen bridge', () => {
		const [bridge] = bridgesFrom(devfileWith(bridgeEndpoint('duo-bridge', 13140, 'https://a.domain/')));
		const first = allocateBridge([bridge], 40001, 1000);
		assert.strictEqual(first, bridge);
		createBridgeKey(bridge, 40001, 1000);
		bridge.sessions.set('session-id', { sessionId: 'session-id', generation: bridge.generation });
		const stolen = allocateBridge([bridge], 40003, 3000); // no free bridge left: steal the only one
		assert.strictEqual(stolen, bridge);
		assert.strictEqual(stolen.keys.size, 0);
		assert.strictEqual(stolen.sessions.size, 0);
	});

	test('skips unusable bridges and reports when none is left', () => {
		const all = makeBridges();
		all[0].unusable = true;
		all[1].unusable = true;
		assert.strictEqual(allocateBridge(all, 40001, 1000), undefined);
	});
});

suite('che/localhostBridge one-time keys', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	const makeBridge = () => bridgesFrom(devfileWith(bridgeEndpoint('duo-bridge', 13140, 'https://a.domain/')))[0];

	test('redeems a key exactly once', () => {
		const bridge = makeBridge();
		allocateBridge([bridge], 40001, 1000);
		const key = createBridgeKey(bridge, 40001, 1000);
		assert.strictEqual(takeBridgeKey(bridge, key, 2000), true);
		assert.strictEqual(takeBridgeKey(bridge, key, 3000), false);
	});

	test('expires a key after its TTL', () => {
		const bridge = makeBridge();
		allocateBridge([bridge], 40001, 1000);
		const key = createBridgeKey(bridge, 40001, 1000);
		assert.strictEqual(takeBridgeKey(bridge, key, 1000 + 59_999), true);
		const later = createBridgeKey(bridge, 40001, 2000);
		assert.strictEqual(takeBridgeKey(bridge, later, 2000 + 60_000), false);
	});

	test('rejects keys from an older bridge generation', () => {
		const bridge = makeBridge();
		allocateBridge([bridge], 40001, 1000); // generation 1
		bridge.keys.set('stale', { key: 'stale', targetPort: 40001, generation: 0, expiresAt: Number.MAX_SAFE_INTEGER });
		assert.strictEqual(takeBridgeKey(bridge, 'stale', 1000), false);
	});
});

suite('che/localhostBridge che-tunnel endpoint', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	const logService = new NullLogService();
	let controlServer: http.Server;
	let controlPort = -1;
	let devfileDir: string;
	let devfilePath: string;
	let originalEnv: string | undefined;

	suiteSetup(async () => {
		originalEnv = process.env.DEVWORKSPACE_FLATTENED_DEVFILE;
		devfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'che-bridge-test-'));
		devfilePath = path.join(devfileDir, 'flattened.devworkspace.yaml');
		controlServer = http.createServer((req, res) => {
			void handleCheTunnelRequest(req, res, new URL(req.url ?? '/', 'http://localhost'), logService);
		});
		controlPort = await listen(controlServer);
	});

	suiteTeardown(async () => {
		await closeServer(controlServer);
		resetBridgesForTest();
		if (originalEnv === undefined) {
			delete process.env.DEVWORKSPACE_FLATTENED_DEVFILE;
		} else {
			process.env.DEVWORKSPACE_FLATTENED_DEVFILE = originalEnv;
		}
		fs.rmSync(devfileDir, { recursive: true, force: true });
	});

	setup(() => {
		resetBridgesForTest();
		process.env.DEVWORKSPACE_FLATTENED_DEVFILE = devfilePath;
	});

	function writeDevfile(devfile: unknown): void {
		// JSON is valid YAML, so the fixture goes through the same parser as a real devfile
		fs.writeFileSync(devfilePath, JSON.stringify(devfile));
	}

	async function cheTunnel(search: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
		const response = await fetch(`http://127.0.0.1:${controlPort}${CHE_TUNNEL_PATH}${search}`, { headers, redirect: 'manual' });
		return { status: response.status, body: await response.text() };
	}

	test('rejects requests without the X-Che-Tunnel header', async () => {
		const { status, body } = await cheTunnel('?port=40001', {});
		assert.strictEqual(status, 403);
		assert.match(body, /missing X-Che-Tunnel header/);
	});

	test('rejects cross-origin requests', async () => {
		const { status } = await cheTunnel('?port=40001', { 'x-che-tunnel': '1', 'sec-fetch-site': 'cross-site' });
		assert.strictEqual(status, 403);
	});

	test('rejects ports outside the ephemeral range', async () => {
		assert.strictEqual((await cheTunnel('?port=3100', { 'x-che-tunnel': '1' })).status, 400);
		assert.strictEqual((await cheTunnel('?port=abc', { 'x-che-tunnel': '1' })).status, 400);
		assert.strictEqual((await cheTunnel('', { 'x-che-tunnel': '1' })).status, 400);
	});

	test('answers 404 when the devfile declares no bridge endpoints', async () => {
		writeDevfile(devfileWith(bridgeEndpoint('che-code', 3100, 'https://ws-3100.domain/')));
		assert.strictEqual((await cheTunnel('?port=40001', { 'x-che-tunnel': '1' })).status, 404);
	});

	test('answers 404 when the flattened devfile variable is not set', async () => {
		delete process.env.DEVWORKSPACE_FLATTENED_DEVFILE;
		assert.strictEqual((await cheTunnel('?port=40001', { 'x-che-tunnel': '1' })).status, 404);
	});

	test('answers 409 when nothing listens on the target port', async () => {
		writeDevfile(devfileWith(bridgeEndpoint('duo-bridge', 13140, 'https://ws-bridge.domain/')));
		const port = await freeEphemeralPort();
		assert.strictEqual((await cheTunnel(`?port=${port}`, { 'x-che-tunnel': '1' })).status, 409);
	});

	test('points a bridge at a listening port and replies with url, key and mode', async () => {
		const target = http.createServer((_req, res) => res.end('ok'));
		const targetPort = await listen(target);
		try {
			writeDevfile(devfileWith(bridgeEndpoint('duo-bridge', 13140, 'https://ws-bridge.domain/')));
			const { status, body } = await cheTunnel(`?port=${targetPort}`, { 'x-che-tunnel': '1', 'sec-fetch-site': 'same-origin' });
			assert.strictEqual(status, 200);
			const result = JSON.parse(body) as { url?: string; key?: string; mode?: string };
			assert.deepStrictEqual({ url: result.url, mode: result.mode }, { url: 'https://ws-bridge.domain/', mode: 'direct' });
			assert.match(result.key ?? '', /^[A-Za-z0-9_-]{43}$/); // 32 random bytes, base64url
			// the bridge now listens on the endpoint port and the key redeems for a session
			const through = await fetch(`http://127.0.0.1:13140/webview/root?che_k=${result.key}`, { redirect: 'manual' });
			assert.strictEqual(through.status, 302);
			assert.match(through.headers.get('set-cookie') ?? '', /^__Host-che-slot=/);
		} finally {
			await closeServer(target);
		}
	});

	test('steals the single bridge for a second port and invalidates the first key', async () => {
		const target1 = http.createServer((_req, res) => res.end('one'));
		const target2 = http.createServer((_req, res) => res.end('two'));
		const port1 = await listen(target1);
		const port2 = await listen(target2);
		try {
			writeDevfile(devfileWith(bridgeEndpoint('duo-bridge', 13140, 'https://ws-bridge.domain/')));
			const first = JSON.parse((await cheTunnel(`?port=${port1}`, { 'x-che-tunnel': '1' })).body) as { key: string };
			const second = JSON.parse((await cheTunnel(`?port=${port2}`, { 'x-che-tunnel': '1' })).body) as { key: string };
			const stale = await fetch(`http://127.0.0.1:13140/webview/root?che_k=${first.key}`, { redirect: 'manual' });
			assert.strictEqual(stale.status, 403);
			const valid = await fetch(`http://127.0.0.1:13140/webview/root?che_k=${second.key}`, { redirect: 'manual' });
			assert.strictEqual(valid.status, 302);
		} finally {
			await closeServer(target1);
			await closeServer(target2);
		}
	});

	test('refuses a secure endpoint without the oauth-proxy sidecar', async () => {
		const target = http.createServer((_req, res) => res.end('ok'));
		const targetPort = await listen(target);
		const deadSidecarPort = await freeEphemeralPort();
		try {
			writeDevfile(devfileWith(secureBridgeEndpoint(deadSidecarPort)));
			const { status } = await cheTunnel(`?port=${targetPort}`, { 'x-che-tunnel': '1' });
			assert.strictEqual(status, 404);
			// nothing was allocated or bound
			const [bridge] = getBridgesForTest();
			assert.strictEqual(bridge.targetPort, undefined);
			assert.strictEqual(bridge.server, undefined);
		} finally {
			await closeServer(target);
		}
	});

	test('bridges secure endpoints through the oauth-proxy sidecar on loopback only', async () => {
		const sidecar = http.createServer((_req, res) => res.end('ok')); // stand-in for the sidecar health endpoint
		const sidecarPort = await listen(sidecar);
		const target = http.createServer((_req, res) => res.end('ok'));
		const targetPort = await listen(target);
		try {
			writeDevfile(devfileWith(
				secureBridgeEndpoint(sidecarPort),
				workbenchEndpoint('https://workbench.domain/'),
			));
			const { status, body } = await cheTunnel(`?port=${targetPort}`, { 'x-che-tunnel': '1' });
			assert.strictEqual(status, 200);
			const result = JSON.parse(body) as { mode?: string };
			assert.strictEqual(result.mode, 'oauth-proxy');
			// the bridge listens on loopback only: reachable through the sidecar, not by pod IP
			const [bridge] = getBridgesForTest();
			assert.strictEqual((bridge.server?.address() as net.AddressInfo).address, '127.0.0.1');
			// the one-time key still redeems for a session
			const key = (JSON.parse(body) as { key: string }).key;
			const through = await fetch(`http://127.0.0.1:13140/webview/root?che_k=${key}`, { redirect: 'manual' });
			assert.strictEqual(through.status, 302);
			// the resolver waits for the sign-in through the control endpoint:
			// before the landing page is served it reports false ...
			const since = (JSON.parse(body) as { now: number }).now;
			const pending = JSON.parse((await cheTunnel(`?port=${targetPort}&authorizedSince=${since}`, { 'x-che-tunnel': '1' })).body) as { authorized?: boolean };
			assert.strictEqual(pending.authorized, false);
			// ... and after the landing page - reachable only behind the sidecar - true
			const landing = await fetch('http://127.0.0.1:13140/.che-bridge/authorized');
			assert.strictEqual(landing.status, 200);
			const completed = JSON.parse((await cheTunnel(`?port=${targetPort}&authorizedSince=${since}`, { 'x-che-tunnel': '1' })).body) as { authorized?: boolean };
			assert.strictEqual(completed.authorized, true);
			// an authorization from before the probe epoch does not count
			const stale = JSON.parse((await cheTunnel(`?port=${targetPort}&authorizedSince=${Date.now() + 60_000}`, { 'x-che-tunnel': '1' })).body) as { authorized?: boolean };
			assert.strictEqual(stale.authorized, false);
		} finally {
			await closeServer(sidecar);
			await closeServer(target);
		}
	});
});
