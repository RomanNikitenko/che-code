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

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as jsYaml from 'js-yaml';

import type { ILogService } from '../../../platform/log/common/log.js';
import { handleBridgeProxyRequest, handleBridgeProxyUpgrade, setBridgeProxyLogService } from './localhostBridgeProxy.js';

/**
 * The localhost bridge lets webviews of extensions that run local HTTP
 * servers inside the workspace container (e.g. GitLab Duo webviews) be
 * reached from a browser-based workbench.
 *
 * Such a webview must be loaded from the root of its own origin: the
 * server behind it references its assets with absolute paths and connects
 * its sockets relative to the origin root, so a path-based proxy cannot
 * serve it. The bridge therefore listens on the port of a dedicated public
 * devfile endpoint (`duo-bridge`, its own subdomain origin) and forwards
 * requests and WebSocket upgrades to `127.0.0.1:<port>` of the container.
 *
 * The workbench asks the server to point a bridge at a given port through
 * the control endpoint below (authenticated like the rest of the server
 * traffic), and receives a one-time key that the first iframe request
 * exchanges for a session cookie (see localhostBridgeProxy.ts).
 */

/**
 * Control endpoint path (after the server base path has been stripped):
 * `GET /che-tunnel?port=<port>` points a bridge at a local port and
 * replies `{ url, key, mode }`. Consumed by the browser-side resolver
 * in workbench-che-config.ts.
 */
export const CHE_TUNNEL_PATH = '/che-tunnel';

/**
 * Endpoints of the flattened devfile with this name (or `<name>-<n>`) are
 * bridges. They must be public subdomain endpoints (no
 * `urlRewriteSupported` attribute), declared by the editor definition or
 * the workspace devfile.
 */
const BRIDGE_ENDPOINT_NAME = 'duo-bridge';

/** One-time keys live long enough for the iframe to make its first request. */
const KEY_TTL_MS = 60 * 1000;

/** Only ephemeral ports can be bridged; matches the resolver-side policy. */
const MIN_TARGET_PORT = 32000;

/** Default port of the oauth-proxy sidecar (endpoint attribute `oauthProxyPort`). */
const DEFAULT_OAUTH_PROXY_PORT = 4180;

/**
 * Lifecycle logging goes to the `Server` output channel (the remote agent
 * logger mirrors into it). Never log query strings (they carry the language
 * server's CSRF token and the one-time key) or cookie values.
 */
let logService: ILogService | undefined;

function setLogService(service: ILogService): void {
	if (logService !== service) {
		logService = service;
		setBridgeProxyLogService(service);
	}
}

function logInfo(message: string): void {
	if (logService) {
		logService.info(`[LocalhostBridge] ${message}`);
	} else {
		console.info(`[LocalhostBridge] ${message}`);
	}
}

function logWarn(message: string): void {
	if (logService) {
		logService.warn(`[LocalhostBridge] ${message}`);
	} else {
		console.warn(`[LocalhostBridge] ${message}`);
	}
}

function logError(message: string): void {
	if (logService) {
		logService.error(`[LocalhostBridge] ${message}`);
	} else {
		console.error(`[LocalhostBridge] ${message}`);
	}
}

export interface CheBridgeEndpoint {
	readonly name: string;
	readonly targetPort: number;
	readonly url: string;
}

export interface CheBridgeKey {
	readonly key: string;
	readonly targetPort: number;
	readonly generation: number;
	readonly expiresAt: number;
}

export interface CheBridgeSession {
	readonly sessionId: string;
	readonly generation: number;
}

export interface CheBridge {
	readonly endpoint: CheBridgeEndpoint;
	/** Origin of the endpoint (e.g. `https://<workspace>-duo-bridge.<domain>`), used for the Origin check. */
	readonly origin: string;
	/** The endpoint is `secure: true`: an oauth-proxy sidecar must front the bridge (che-operator #2274). */
	readonly secure: boolean;
	/** Health-check port of the oauth-proxy sidecar; the bridge refuses to serve without it. */
	readonly oauthProxyPort: number;
	/** Origin of the workbench (the `che-code` endpoint); the authorization status sends CORS headers only for it. */
	workbenchOrigin: string | undefined;
	/** Local port the bridge currently forwards to, or `undefined` while unallocated. */
	targetPort: number | undefined;
	/** When the signed-in landing page was last served: reaching it proves an oauth-proxy session. */
	authorizedAt: number | undefined;
	/** Bumped on every (re)allocation; invalidates keys and sessions. */
	generation: number;
	/** Allocation timestamp; the oldest allocation is stolen first. */
	allocatedAt: number;
	server: http.Server | undefined;
	/** Live client sockets; destroyed when the bridge is retargeted. */
	readonly sockets: Set<net.Socket>;
	unusable: boolean;
	readonly keys: Map<string, CheBridgeKey>;
	readonly sessions: Map<string, CheBridgeSession>;
}

interface DevfileEndpointLike {
	name?: unknown;
	targetPort?: unknown;
	secure?: unknown;
	attributes?: Record<string, unknown> | undefined;
}

interface DevfileComponentLike {
	container?: { endpoints?: DevfileEndpointLike[] } | undefined;
}

let bridges: CheBridge[] | undefined;
let bridgesPromise: Promise<CheBridge[]> | undefined;

function isBridgeEndpointName(name: string): boolean {
	return name === BRIDGE_ENDPOINT_NAME || name.startsWith(`${BRIDGE_ENDPOINT_NAME}-`);
}

function parseOAuthProxyPort(value: unknown): number {
	if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535) {
		return value;
	}
	if (typeof value === 'string' && /^\d+$/.test(value)) {
		const parsed = parseInt(value, 10);
		if (parsed >= 1 && parsed <= 65535) {
			return parsed;
		}
	}
	return DEFAULT_OAUTH_PROXY_PORT;
}

/**
 * Collects the bridge endpoints of a flattened devfile (already parsed).
 * Endpoints with a missing or invalid `targetPort` or
 * `controller.devfile.io/endpoint-url` attribute are skipped and reported.
 */
export function parseDevfileBridges(devfile: unknown): { bridges: CheBridge[]; warnings: string[] } {
	const warnings: string[] = [];
	const result: CheBridge[] = [];
	let workbenchOrigin: string | undefined;
	const components = (devfile as { components?: DevfileComponentLike[] } | undefined)?.components ?? [];
	for (const component of components) {
		for (const endpoint of component.container?.endpoints ?? []) {
			const url = endpoint.attributes?.['controller.devfile.io/endpoint-url'];
			if (typeof endpoint.name === 'string' && endpoint.name === 'che-code' && typeof url === 'string') {
				try {
					workbenchOrigin ??= new URL(url).origin;
				} catch {
					// the bridge status endpoint will not send CORS headers in this workspace
				}
			}
			if (typeof endpoint.name !== 'string' || !isBridgeEndpointName(endpoint.name)) {
				continue;
			}
			const targetPort = endpoint.targetPort;
			if (typeof targetPort !== 'number' || targetPort < 1 || targetPort > 65535 || typeof url !== 'string' || url.length === 0) {
				warnings.push(`ignoring bridge endpoint ${String(endpoint.name)}: targetPort or controller.devfile.io/endpoint-url attribute is missing or invalid`);
				continue;
			}
			let origin: string;
			try {
				origin = new URL(url).origin;
			} catch (error) {
				warnings.push(`ignoring bridge endpoint ${endpoint.name}: controller.devfile.io/endpoint-url is not a valid URL (${String(error)})`);
				continue;
			}
			result.push({
				endpoint: { name: endpoint.name, targetPort, url },
				origin,
				secure: endpoint.secure === true,
				oauthProxyPort: parseOAuthProxyPort(endpoint.attributes?.oauthProxyPort),
				workbenchOrigin: undefined,
				targetPort: undefined,
				authorizedAt: undefined,
				generation: 0,
				allocatedAt: 0,
				server: undefined,
				sockets: new Set(),
				unusable: false,
				keys: new Map(),
				sessions: new Map(),
			});
		}
	}
	for (const bridge of result) {
		bridge.workbenchOrigin = workbenchOrigin;
	}
	return { bridges: result, warnings };
}

async function loadBridges(): Promise<CheBridge[]> {
	const devfilePath = process.env.DEVWORKSPACE_FLATTENED_DEVFILE;
	if (!devfilePath) {
		logInfo('DEVWORKSPACE_FLATTENED_DEVFILE is not set; the bridge is disabled');
		return [];
	}
	try {
		const content = await fs.promises.readFile(devfilePath, 'utf8');
		const { bridges: parsed, warnings } = parseDevfileBridges(jsYaml.load(content));
		for (const warning of warnings) {
			logWarn(warning);
		}
		logInfo(`discovered ${parsed.length} bridge endpoint(s): ${parsed.map(bridge => `${bridge.endpoint.name}:${bridge.endpoint.targetPort}`).join(', ') || 'none'}`);
		return parsed;
	} catch (error) {
		logWarn(`failed to read the flattened devfile; the bridge is disabled: ${error}`);
		return [];
	}
}

function getBridges(): Promise<CheBridge[]> {
	if (bridges) {
		return Promise.resolve(bridges);
	}
	if (!bridgesPromise) {
		bridgesPromise = loadBridges().then(loaded => (bridges = loaded));
	}
	return bridgesPromise;
}

/** Test hook: drops the cached discovery result and closes live bridge servers. */
export function resetBridgesForTest(): void {
	const all = bridges;
	bridges = undefined;
	bridgesPromise = undefined;
	if (all) {
		for (const bridge of all) {
			bridge.keys.clear();
			bridge.sessions.clear();
			for (const socket of bridge.sockets) {
				socket.destroy();
			}
			bridge.sockets.clear();
			bridge.server?.closeAllConnections();
			bridge.server?.close();
			bridge.server = undefined;
			bridge.targetPort = undefined;
		}
	}
}

/** Test hook: the currently discovered bridges. */
export function getBridgesForTest(): readonly CheBridge[] {
	return bridges ?? [];
}

function sweepExpiredKeys(bridge: CheBridge, now: number): void {
	for (const [key, entry] of bridge.keys) {
		if (entry.expiresAt <= now) {
			bridge.keys.delete(key);
		}
	}
}

/**
 * (Re)points a bridge at a local port (or frees it with `undefined`),
 * invalidating all previous keys, sessions and live sockets.
 */
function retargetBridge(bridge: CheBridge, targetPort: number | undefined, now: number): void {
	bridge.generation++;
	bridge.targetPort = targetPort;
	bridge.allocatedAt = now;
	bridge.keys.clear();
	bridge.sessions.clear();
	for (const socket of bridge.sockets) {
		socket.destroy();
	}
	bridge.sockets.clear();
}

/**
 * Picks a bridge for a port: the one already pointing at it, a free one,
 * or - when all are busy - the oldest allocation. After a browser reload
 * the previous extension host keeps its language server alive for a while
 * together with its port; the newest window must win, otherwise the
 * feature would stall for minutes.
 */
export function allocateBridge(all: CheBridge[], port: number, now: number): CheBridge | undefined {
	const usable = all.filter(bridge => !bridge.unusable);
	const samePort = usable.find(bridge => bridge.targetPort === port);
	if (samePort) {
		sweepExpiredKeys(samePort, now);
		logInfo(`${samePort.endpoint.name}: already forwarding to 127.0.0.1:${port}; issuing a new key`);
		return samePort;
	}
	const free = usable.find(bridge => bridge.targetPort === undefined);
	if (free) {
		retargetBridge(free, port, now);
		logInfo(`${free.endpoint.name}: allocated for 127.0.0.1:${port} (was free), generation ${free.generation}`);
		return free;
	}
	const victim = [...usable].sort((a, b) => a.allocatedAt - b.allocatedAt)[0];
	if (!victim) {
		return undefined;
	}
	const previousTarget = victim.targetPort;
	retargetBridge(victim, port, now);
	logInfo(`${victim.endpoint.name}: stolen from 127.0.0.1:${previousTarget} for 127.0.0.1:${port}, generation ${victim.generation} (previous keys, sessions and sockets invalidated)`);
	return victim;
}

function ensureBridgeServer(bridge: CheBridge): Promise<void> {
	if (bridge.server) {
		return Promise.resolve();
	}
	// behind a live oauth-proxy sidecar the bridge is reachable only through it:
	// loopback binding removes the direct path to the container port entirely
	const host = bridge.secure ? '127.0.0.1' : '0.0.0.0';
	return new Promise((resolve, reject) => {
		const server = http.createServer((req, res) => handleBridgeProxyRequest(bridge, req, res));
		server.on('upgrade', (req, socket, head) => handleBridgeProxyUpgrade(bridge, req, socket, head));
		server.on('connection', socket => {
			bridge.sockets.add(socket);
			socket.on('close', () => bridge.sockets.delete(socket));
		});
		let settled = false;
		server.on('error', error => {
			if (!settled) {
				bridge.unusable = true;
				logError(`bridge ${bridge.endpoint.name} failed to listen on port ${bridge.endpoint.targetPort}: ${error}`);
				reject(error);
				return;
			}
			logWarn(`bridge ${bridge.endpoint.name} server error: ${error}`);
		});
		server.listen(bridge.endpoint.targetPort, host, () => {
			settled = true;
			bridge.server = server;
			logInfo(`bridge ${bridge.endpoint.name} listening on ${host}:${bridge.endpoint.targetPort}`);
			resolve();
		});
	});
}

function checkPortListening(port: number): Promise<boolean> {
	return new Promise(resolve => {
		const probe = net.connect({ port, host: '127.0.0.1' });
		probe.setTimeout(1000);
		probe.on('connect', () => {
			probe.destroy();
			resolve(true);
		});
		probe.on('timeout', () => {
			probe.destroy();
			resolve(false);
		});
		probe.on('error', () => {
			resolve(false);
		});
	});
}

/**
 * Checks whether the oauth-proxy sidecar of a `secure: true` endpoint is
 * running. `secure` alone does not mean it: on Kubernetes and on OpenShift
 * without the OAuth server che-operator silently ignores the attribute and
 * the endpoint stays public, so the bridge must not rely on it.
 * The result is deliberately not cached: the sidecar can start later.
 */
function checkOAuthProxy(port: number): Promise<boolean> {
	return new Promise(resolve => {
		const probe = http.get({ host: '127.0.0.1', port, path: '/oauth/healthz', timeout: 500 }, response => {
			response.resume();
			resolve((response.statusCode ?? 0) >= 200 && (response.statusCode ?? 0) < 400);
		});
		probe.on('timeout', () => {
			probe.destroy();
			resolve(false);
		});
		probe.on('error', () => {
			resolve(false);
		});
	});
}

export function createBridgeKey(bridge: CheBridge, port: number, now: number): string {
	const key = crypto.randomBytes(32).toString('base64url');
	sweepExpiredKeys(bridge, now);
	bridge.keys.set(key, { key, targetPort: port, generation: bridge.generation, expiresAt: now + KEY_TTL_MS });
	logInfo(`issued a one-time key for ${bridge.endpoint.name} -> 127.0.0.1:${port}`);
	return key;
}

function firstHeader(req: http.IncomingMessage, name: string): string | undefined {
	const value = req.headers[name];
	return Array.isArray(value) ? value[0] : value;
}

/**
 * Handles `GET /che-tunnel?port=<port>` (see CHE_TUNNEL_PATH). Guarded by a
 * custom header (a cross-origin request carrying it would need a preflight,
 * which the server rejects) and the `Sec-Fetch-Site` header when present;
 * the caller is authenticated by the connection token like any other
 * request that reaches the web client server.
 */
export async function handleCheTunnelRequest(req: http.IncomingMessage, res: http.ServerResponse, parsedUrl: URL, service: ILogService): Promise<void> {
	setLogService(service);
	const respond = (statusCode: number, body: string) => {
		res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
		res.end(JSON.stringify({ error: body }));
		if (statusCode !== 200) {
			logWarn(`che-tunnel request for port ${parsedUrl.searchParams.get('port') ?? '<none>'} answered ${statusCode}: ${body}`);
		}
	};

	if (firstHeader(req, 'x-che-tunnel') !== '1') {
		return respond(403, 'missing X-Che-Tunnel header');
	}
	const secFetchSite = firstHeader(req, 'sec-fetch-site');
	if (secFetchSite !== undefined && secFetchSite !== 'same-origin') {
		return respond(403, 'cross-origin requests are rejected');
	}
	const portParam = parsedUrl.searchParams.get('port');
	const port = portParam !== null && /^\d+$/.test(portParam) ? parseInt(portParam, 10) : NaN;
	if (!(port >= MIN_TARGET_PORT && port <= 65535)) {
		return respond(400, `port must be an integer between ${MIN_TARGET_PORT} and 65535`);
	}

	const allBridges = await getBridges();
	// authorization probe for the oauth-proxy sign-in flow: the resolver asks
	// whether the signed-in landing page was served since a given time. It must
	// not poll the bridge itself: an unauthenticated request to the bridge makes
	// the oauth-proxy restart its authorize flow, which rotates the CSRF cookie
	// under the sign-in that is in flight in the other tab.
	const authorizedSinceParam = parsedUrl.searchParams.get('authorizedSince');
	if (authorizedSinceParam !== null) {
		const since = /^\d+$/.test(authorizedSinceParam) ? parseInt(authorizedSinceParam, 10) : NaN;
		if (!Number.isFinite(since)) {
			return respond(400, 'authorizedSince must be a timestamp in milliseconds');
		}
		const bridge = allBridges.find(candidate => candidate.targetPort === port);
		const authorized = bridge?.authorizedAt !== undefined && bridge.authorizedAt >= since;
		res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
		return void res.end(JSON.stringify({ authorized }));
	}
	// a `secure: true` endpoint is only protected when the oauth-proxy sidecar
	// actually runs; without it the endpoint is public and the bridge refuses to
	// rely on its own cookie layer alone (decision D3 of the design review).
	// Probe on every request: a negative result is not cached, the sidecar can start later.
	const candidates: CheBridge[] = [];
	for (const bridge of allBridges) {
		if (bridge.unusable) {
			continue;
		}
		if (bridge.secure && !(await checkOAuthProxy(bridge.oauthProxyPort))) {
			logWarn(`${bridge.endpoint.name}: secure endpoint has no oauth-proxy sidecar on 127.0.0.1:${bridge.oauthProxyPort}; refusing to bridge`);
			continue;
		}
		candidates.push(bridge);
	}
	if (candidates.length === 0) {
		return respond(404, 'the localhost bridge is not available in this workspace');
	}

	if (!await checkPortListening(port)) {
		return respond(409, `nothing is listening on port ${port}`);
	}

	const now = Date.now();
	const bridge = allocateBridge(candidates, port, now);
	if (!bridge) {
		return respond(503, 'no bridge endpoint is available');
	}
	if (!bridge.server) {
		try {
			await ensureBridgeServer(bridge);
		} catch (error) {
			logWarn(`failed to start bridge ${bridge.endpoint.name}: ${error}`);
			return respond(503, `failed to start the bridge on port ${bridge.endpoint.targetPort}`);
		}
	}

	const key = createBridgeKey(bridge, port, now);
	// `mode` tells the resolver which authentication fronts the bridge;
	// `now` is the server clock, the epoch for the authorizedSince probe above
	res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
	res.end(JSON.stringify({ url: bridge.endpoint.url, key, mode: bridge.secure ? 'oauth-proxy' : 'direct', now }));
}
