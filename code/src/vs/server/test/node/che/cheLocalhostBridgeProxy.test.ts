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
import * as http from 'http';
import * as net from 'net';

import { DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { createBridgeKey, type CheBridge } from '../../../node/che/localhostBridge.js';
import { handleBridgeProxyRequest, handleBridgeProxyUpgrade } from '../../../node/che/localhostBridgeProxy.js';

const BRIDGE_ORIGIN = 'https://ws-bridge.domain';

interface EchoedRequest {
	method: string;
	url: string;
	headers: http.IncomingHttpHeaders;
	body: string;
}

interface BridgeContext {
	bridge: CheBridge;
	port: number;
}

function makeBridge(targetPort: number): CheBridge {
	return {
		endpoint: { name: 'duo-bridge', targetPort: 13140, url: `${BRIDGE_ORIGIN}/` },
		origin: BRIDGE_ORIGIN,
		secure: false,
		oauthProxyPort: 4180,
		workbenchOrigin: 'https://workbench.domain',
		targetPort,
		authorizedAt: undefined,
		generation: 1,
		allocatedAt: 1000,
		server: undefined,
		sockets: new Set(),
		unusable: false,
		keys: new Map(),
		sessions: new Map(),
	};
}

function listen(server: net.Server): Promise<number> {
	return new Promise(resolve => {
		server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
	});
}

function closeServer(server: http.Server): Promise<void> {
	server.closeAllConnections();
	return new Promise(resolve => server.close(() => resolve()));
}

function track(disposables: Pick<DisposableStore, 'add'>, server: http.Server): void {
	disposables.add(toDisposable(() => { void closeServer(server); }));
}

/** A target that echoes the request it received back as JSON. */
function startEchoTarget(disposables: Pick<DisposableStore, 'add'>): Promise<number> {
	const server = http.createServer((req, res) => {
		let body = '';
		req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
		req.on('end', () => {
			res.setHeader('Content-Type', 'application/json');
			res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }));
		});
	});
	track(disposables, server);
	return listen(server);
}

/** A bridge server wired to the proxy handlers, forwarding to `targetPort`. */
function startBridge(disposables: Pick<DisposableStore, 'add'>, targetPort: number): Promise<BridgeContext> {
	const bridge = makeBridge(targetPort);
	const server = http.createServer((req, res) => handleBridgeProxyRequest(bridge, req, res));
	server.on('upgrade', (req, socket, head) => handleBridgeProxyUpgrade(bridge, req, socket, head));
	track(disposables, server);
	return listen(server).then(port => ({ bridge, port }));
}

/** Redeems a fresh one-time key and returns the session cookie value. */
async function startSession(ctx: BridgeContext, targetPort: number): Promise<string> {
	const key = createBridgeKey(ctx.bridge, targetPort, Date.now());
	const response = await fetch(`http://127.0.0.1:${ctx.port}/webview/root?che_k=${key}`, { redirect: 'manual' });
	assert.strictEqual(response.status, 302);
	return (response.headers.get('set-cookie') ?? '').split(';')[0];
}

/**
 * Issues a request whose path is sent byte for byte and whose headers are
 * passed as is: the fetch API would normalize dot segments and drops the
 * `Origin` header (a forbidden header name).
 */
function rawRequest(port: number, requestPath: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request({ host: '127.0.0.1', port, path: requestPath, headers }, res => {
			let body = '';
			res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
			res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
		});
		req.on('error', reject);
		req.end();
	});
}

/** Writes a WebSocket handshake to the bridge and resolves with the response head. */
function rawUpgrade(port: number, requestPath: string, headers: Record<string, string>): Promise<{ head: string; socket: net.Socket }> {
	return new Promise((resolve, reject) => {
		const socket = net.connect(port, '127.0.0.1');
		socket.once('error', reject);
		socket.once('connect', () => {
			let request = `GET ${requestPath} HTTP/1.1\r\nHost: ws-bridge.domain\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n`;
			for (const [name, value] of Object.entries(headers)) {
				request += `${name}: ${value}\r\n`;
			}
			let received = '';
			const onData = (chunk: Buffer) => {
				received += chunk.toString();
				const end = received.indexOf('\r\n\r\n');
				if (end !== -1) {
					socket.off('data', onData);
					resolve({ head: received.substring(0, end), socket });
				}
			};
			socket.on('data', onData);
			socket.write(`${request}\r\n`);
		});
	});
}

suite('che/localhostBridgeProxy request handling', () => {

	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	test('exchanges a one-time key for a session cookie and drops it from the URL', async () => {
		const targetPort = await startEchoTarget(disposables);
		const ctx = await startBridge(disposables, targetPort);
		const key = createBridgeKey(ctx.bridge, targetPort, Date.now());
		const response = await fetch(`http://127.0.0.1:${ctx.port}/webview/root/duo?csrf=abc&che_k=${key}&x=1`, { redirect: 'manual' });
		assert.strictEqual(response.status, 302);
		assert.strictEqual(response.headers.get('location'), '/webview/root/duo?csrf=abc&x=1');
		const setCookie = response.headers.get('set-cookie') ?? '';
		assert.ok(setCookie.startsWith('__Host-che-slot='));
		assert.ok(setCookie.endsWith('; Secure; HttpOnly; Path=/; SameSite=None; Partitioned'));
		// the key is one-time: a second redemption without the cookie is rejected
		assert.strictEqual((await fetch(`http://127.0.0.1:${ctx.port}/webview/root?che_k=${key}`, { redirect: 'manual' })).status, 403);
	});

	test('redirects a spent key to the clean path when the session cookie is valid', async () => {
		const targetPort = await startEchoTarget(disposables);
		const ctx = await startBridge(disposables, targetPort);
		const key = createBridgeKey(ctx.bridge, targetPort, Date.now());
		const first = await fetch(`http://127.0.0.1:${ctx.port}/webview/root?che_k=${key}`, { redirect: 'manual' });
		const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0];
		const second = await fetch(`http://127.0.0.1:${ctx.port}/webview/root?che_k=${key}`, { headers: { cookie }, redirect: 'manual' });
		assert.strictEqual(second.status, 302);
		assert.strictEqual(second.headers.get('location'), '/webview/root');
		assert.strictEqual(second.headers.get('set-cookie'), null);
	});

	test('rejects requests without a session cookie', async () => {
		const targetPort = await startEchoTarget(disposables);
		const ctx = await startBridge(disposables, targetPort);
		assert.strictEqual((await fetch(`http://127.0.0.1:${ctx.port}/webview/root`)).status, 403);
	});

	test('rejects foreign origins', async () => {
		const targetPort = await startEchoTarget(disposables);
		const ctx = await startBridge(disposables, targetPort);
		const cookie = await startSession(ctx, targetPort);
		const response = await fetch(`http://127.0.0.1:${ctx.port}/webview/root`, { headers: { cookie, 'Origin': 'https://evil.example' } });
		assert.strictEqual(response.status, 403);
	});

	test('rejects paths outside the allowlist', async () => {
		const targetPort = await startEchoTarget(disposables);
		const ctx = await startBridge(disposables, targetPort);
		const cookie = await startSession(ctx, targetPort);
		assert.strictEqual((await fetch(`http://127.0.0.1:${ctx.port}/etc/passwd`, { headers: { cookie } })).status, 404);
	});

	test('never forwards paths with dot segments', async () => {
		const targetPort = await startEchoTarget(disposables);
		const ctx = await startBridge(disposables, targetPort);
		const cookie = await startSession(ctx, targetPort);
		// URL parsing resolves raw and percent-encoded dot segments before the
		// allowlist: such a path either leaves the allowlist (404) ...
		assert.strictEqual((await rawRequest(ctx.port, '/webview/../secret', { cookie })).status, 404);
		assert.strictEqual((await rawRequest(ctx.port, '/webview/%2e%2e/secret', { cookie })).status, 404);
		// ... or is forwarded with the resolved path, never with dot segments
		const forwarded = await rawRequest(ctx.port, '/webview/../webview/root/file', { cookie });
		assert.strictEqual(forwarded.status, 200);
		assert.strictEqual((JSON.parse(forwarded.body) as EchoedRequest).url, '/webview/root/file');
	});

	test('serves the authorization status with CORS headers for the workbench origin, without a session', async () => {
		const targetPort = await startEchoTarget(disposables);
		const ctx = await startBridge(disposables, targetPort);
		const response = await rawRequest(ctx.port, '/.che-bridge/status', { Origin: 'https://workbench.domain' });
		assert.strictEqual(response.status, 204);
		assert.strictEqual(response.headers['access-control-allow-origin'], 'https://workbench.domain');
		assert.strictEqual(response.headers['access-control-allow-credentials'], 'true');
		assert.strictEqual(response.headers['vary'], 'Origin');
	});

	test('serves the authorization status without CORS headers for other or missing origins', async () => {
		const targetPort = await startEchoTarget(disposables);
		const ctx = await startBridge(disposables, targetPort);
		const foreign = await rawRequest(ctx.port, '/.che-bridge/status', { Origin: 'https://evil.example' });
		assert.strictEqual(foreign.status, 204);
		assert.strictEqual(foreign.headers['access-control-allow-origin'], undefined);
		const noOrigin = await rawRequest(ctx.port, '/.che-bridge/status');
		assert.strictEqual(noOrigin.status, 204);
		assert.strictEqual(noOrigin.headers['access-control-allow-origin'], undefined);
	});

	test('serves the signed-in landing page', async () => {
		const targetPort = await startEchoTarget(disposables);
		const ctx = await startBridge(disposables, targetPort);
		const response = await rawRequest(ctx.port, '/.che-bridge/authorized');
		assert.strictEqual(response.status, 200);
		assert.match(response.headers['content-type'] ?? '', /^text\/html/);
		assert.match(response.body, /close this tab/);
	});

	test('answers unknown bridge service paths with 404', async () => {
		const targetPort = await startEchoTarget(disposables);
		const ctx = await startBridge(disposables, targetPort);
		assert.strictEqual((await rawRequest(ctx.port, '/.che-bridge/other')).status, 404);
	});

	test('forwards allowed requests with a desktop-shaped header set', async () => {
		const targetPort = await startEchoTarget(disposables);
		const ctx = await startBridge(disposables, targetPort);
		const cookie = await startSession(ctx, targetPort);
		const response = await fetch(`http://127.0.0.1:${ctx.port}/webview/root/file?csrf=abc`, {
			headers: {
				cookie: `${cookie}; other=1`,
				'Origin': BRIDGE_ORIGIN,
				'Authorization': 'Bearer secret',
				'X-Forwarded-For': '9.9.9.9',
				'X-Forwarded-Host': 'gateway.example',
				'User-Agent': 'test-agent',
			},
		});
		assert.strictEqual(response.status, 200);
		const echoed = JSON.parse(await response.text()) as EchoedRequest;
		assert.strictEqual(echoed.method, 'GET');
		assert.strictEqual(echoed.url, '/webview/root/file?csrf=abc');
		assert.strictEqual(echoed.headers.host, `127.0.0.1:${targetPort}`);
		assert.strictEqual(echoed.headers.origin, `http://127.0.0.1:${targetPort}`);
		assert.strictEqual(echoed.headers.authorization, undefined);
		assert.strictEqual(echoed.headers['x-forwarded-for'], undefined);
		assert.strictEqual(echoed.headers['x-forwarded-host'], undefined);
		assert.strictEqual(echoed.headers.cookie, 'other=1');
		assert.strictEqual(echoed.headers['user-agent'], 'test-agent');
	});

	test('frees the bridge when the target becomes unreachable', async () => {
		const server = http.createServer();
		const targetPort = await listen(server);
		const ctx = await startBridge(disposables, targetPort);
		const cookie = await startSession(ctx, targetPort);
		await closeServer(server);
		const response = await fetch(`http://127.0.0.1:${ctx.port}/webview/root`, { headers: { cookie } });
		assert.strictEqual(response.status, 502);
		assert.strictEqual(ctx.bridge.targetPort, undefined); // the port was released
		// the release also dropped the session: further requests are rejected before forwarding
		assert.strictEqual((await fetch(`http://127.0.0.1:${ctx.port}/webview/root`, { headers: { cookie } })).status, 403);
	});
});

suite('che/localhostBridgeProxy WebSocket upgrades', () => {

	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	/** A target that answers the handshake and echoes everything back. */
	function startEchoWebSocketTarget(): Promise<number> {
		const sockets = new Set<net.Socket>();
		const server = net.createServer(socket => {
			sockets.add(socket);
			socket.on('close', () => sockets.delete(socket));
			socket.once('data', () => {
				socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
				socket.pipe(socket);
			});
		});
		disposables.add(toDisposable(() => {
			for (const socket of sockets) {
				socket.destroy();
			}
			void new Promise<void>(resolve => server.close(() => resolve()));
		}));
		return listen(server);
	}

	test('forwards the handshake and pipes both directions', async () => {
		const wsTargetPort = await startEchoWebSocketTarget();
		const ctx = await startBridge(disposables, wsTargetPort);
		const cookie = await startSession(ctx, wsTargetPort);
		const ws = await rawUpgrade(ctx.port, '/socket.io/?EIO=4&transport=websocket', { Cookie: cookie, Origin: BRIDGE_ORIGIN });
		assert.strictEqual(ws.head.split('\r\n')[0], 'HTTP/1.1 101 Switching Protocols');
		const echoed = await new Promise<string>(resolve => {
			ws.socket.on('data', (chunk: Buffer) => resolve(chunk.toString()));
			ws.socket.write('bridge-pipe-test');
		});
		assert.strictEqual(echoed, 'bridge-pipe-test');
		ws.socket.destroy();
	});

	test('rejects upgrades without a session cookie', async () => {
		const wsTargetPort = await startEchoWebSocketTarget();
		const ctx = await startBridge(disposables, wsTargetPort);
		const ws = await rawUpgrade(ctx.port, '/socket.io/', { Origin: BRIDGE_ORIGIN });
		assert.strictEqual(ws.head.split('\r\n')[0], 'HTTP/1.1 403 Forbidden');
		ws.socket.destroy();
	});

	test('rejects upgrades carrying a key', async () => {
		const wsTargetPort = await startEchoWebSocketTarget();
		const ctx = await startBridge(disposables, wsTargetPort);
		const cookie = await startSession(ctx, wsTargetPort);
		const ws = await rawUpgrade(ctx.port, '/socket.io/?che_k=x', { Cookie: cookie, Origin: BRIDGE_ORIGIN });
		assert.strictEqual(ws.head.split('\r\n')[0], 'HTTP/1.1 403 Forbidden');
		ws.socket.destroy();
	});
});
