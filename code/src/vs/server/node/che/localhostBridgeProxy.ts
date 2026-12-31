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

import * as cookie from 'cookie';
import * as crypto from 'crypto';
import * as http from 'http';
import * as net from 'net';
import * as stream from 'stream';

import type { CheBridge, CheBridgeSession } from './localhostBridge.js';
import type { ILogService } from '../../../platform/log/common/log.js';

/**
 * Request and WebSocket handling for one localhost bridge (see
 * localhostBridge.ts for the overall design). The bridge is addressed by
 * a public devfile endpoint, so the webview it serves is reachable from
 * the internet: every request must carry the capability cookie that the
 * first request exchanges for a one-time key, and requests with a foreign
 * Origin are rejected.
 */

/** Session cookie; `__Host-` pins it to the bridge origin (Secure, Path=/, no Domain). */
const SESSION_COOKIE_NAME = '__Host-che-slot';

/** Paths the bridge may forward; everything else is a 404. */
const ALLOWED_PATH_PREFIXES = ['/webview/', '/socket.io/'];

/**
 * Lifecycle logging goes to the `Server` output channel (the remote agent
 * logger mirrors into it). Never log query strings (they carry the language
 * server's CSRF token and the one-time key) or cookie values.
 */
let logService: ILogService | undefined;

export function setBridgeProxyLogService(service: ILogService): void {
	logService = service;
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

function getBridgeSession(bridge: CheBridge, req: http.IncomingMessage): CheBridgeSession | undefined {
	const cookieHeader = req.headers.cookie;
	if (!cookieHeader) {
		return undefined;
	}
	const sessionId = cookie.parse(cookieHeader)[SESSION_COOKIE_NAME];
	if (!sessionId) {
		return undefined;
	}
	const session = bridge.sessions.get(sessionId);
	if (!session || session.generation !== bridge.generation) {
		return undefined;
	}
	return session;
}

/** Starts a session bound to the current bridge generation; its id becomes the cookie value. */
function createBridgeSession(bridge: CheBridge): string {
	const sessionId = crypto.randomBytes(32).toString('base64url');
	bridge.sessions.set(sessionId, { sessionId, generation: bridge.generation });
	logInfo(`${bridge.endpoint.name}: one-time key redeemed, session started (generation ${bridge.generation})`);
	return sessionId;
}

/** Redeems a one-time key: valid once, within its TTL and bridge generation. */
export function takeBridgeKey(bridge: CheBridge, key: string, now: number): boolean {
	for (const [entryKey, entry] of bridge.keys) {
		if (entry.expiresAt <= now) {
			bridge.keys.delete(entryKey);
		}
	}
	const entry = bridge.keys.get(key);
	if (!entry || entry.generation !== bridge.generation) {
		return false;
	}
	bridge.keys.delete(key);
	return true;
}

/**
 * Frees a bridge whose target stopped responding. Mirrors retargetBridge()
 * in localhostBridge.ts (kept local to avoid a module cycle between the two).
 */
function releaseBridgeTarget(bridge: CheBridge): void {
	logInfo(`releasing ${bridge.endpoint.name}: target ${bridge.targetPort ?? 'none'} is unreachable`);
	bridge.generation++;
	bridge.targetPort = undefined;
	bridge.keys.clear();
	bridge.sessions.clear();
	for (const socket of bridge.sockets) {
		socket.destroy();
	}
	bridge.sockets.clear();
}

/** Rejects dot segments, including their percent-encoded forms. */
function isUnsafePath(pathname: string): boolean {
	for (const segment of pathname.split('/')) {
		if (segment === '.' || segment === '..') {
			return true;
		}
		let decoded: string;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			return true; // malformed percent-encoding
		}
		if (decoded === '.' || decoded === '..') {
			return true;
		}
	}
	return false;
}

function isAllowedPath(pathname: string): boolean {
	return ALLOWED_PATH_PREFIXES.some(prefix => pathname.startsWith(prefix));
}

function hasAllowedOrigin(bridge: CheBridge, req: http.IncomingMessage): boolean {
	const originHeader = req.headers.origin;
	if (!originHeader) {
		return true;
	}
	const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
	return origin === bridge.origin;
}

/** Removes a query parameter by string surgery, preserving every other byte. */
function stripSearchParam(search: string, name: string): string {
	const query = search.startsWith('?') ? search.substring(1) : search;
	const kept = query.split('&').filter(part => part !== name && !part.startsWith(`${name}=`));
	return kept.length > 0 ? `?${kept.join('&')}` : '';
}

const HOP_BY_HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/**
 * Builds the headers forwarded to the target: the request shape a desktop
 * would produce (Host and Origin point at 127.0.0.1:<port>), the session
 * cookie and oauth-proxy cookies stripped, credentials and proxy headers
 * removed. WebSocket handshakes keep their Connection/Upgrade headers.
 */
function buildForwardHeaders(bridge: CheBridge, req: http.IncomingMessage, isUpgrade: boolean): http.OutgoingHttpHeaders {
	const port = bridge.targetPort;
	if (port === undefined) {
		throw new Error('bridge is unallocated');
	}
	const headers: http.OutgoingHttpHeaders = {};
	const cookieValues: string[] = [];
	for (let i = 0; i < req.rawHeaders.length; i += 2) {
		const rawName = req.rawHeaders[i];
		const name = rawName.toLowerCase();
		if (isUpgrade) {
			// the WebSocket handshake needs its Connection/Upgrade headers;
			// drop the remaining hop-by-hop headers
			if (name !== 'connection' && name !== 'upgrade' && HOP_BY_HOP_HEADERS.has(name)) {
				continue;
			}
		} else if (HOP_BY_HOP_HEADERS.has(name)) {
			continue;
		}
		if (name === 'host' || name === 'origin' || name === 'authorization' || name === 'forwarded' || name.startsWith('x-forwarded-')) {
			continue;
		}
		if (name === 'cookie') {
			cookieValues.push(req.rawHeaders[i + 1]);
			continue;
		}
		headers[rawName] = req.rawHeaders[i + 1];
	}
	const forwardedCookies = filterCookies(cookieValues);
	if (forwardedCookies !== undefined) {
		headers['Cookie'] = forwardedCookies;
	}
	headers['Host'] = `127.0.0.1:${port}`;
	if (req.headers.origin !== undefined) {
		headers['Origin'] = `http://127.0.0.1:${port}`;
	}
	return headers;
}

function filterCookies(cookieValues: string[]): string | undefined {
	const kept: string[] = [];
	for (const cookieValue of cookieValues) {
		for (const pair of cookieValue.split(';')) {
			const trimmed = pair.trim();
			if (!trimmed) {
				continue;
			}
			const equalsIndex = trimmed.indexOf('=');
			const name = equalsIndex === -1 ? trimmed : trimmed.substring(0, equalsIndex);
			if (name === SESSION_COOKIE_NAME || name.startsWith('_oauth_proxy')) {
				continue;
			}
			kept.push(trimmed);
		}
	}
	return kept.length > 0 ? kept.join('; ') : undefined;
}

function parseRequest(bridge: CheBridge, req: http.IncomingMessage): URL | undefined {
	if (!req.url || !req.url.startsWith('/')) {
		return undefined; // only origin-form requests
	}
	try {
		return new URL(req.url, bridge.origin);
	} catch {
		return undefined;
	}
}

/**
 * Serves the bridge's own service paths. They need no session cookie: the
 * browser-side resolver uses them to find out whether the oauth-proxy in
 * front of the bridge already has a signed-in platform session, and to give
 * the user a landing page after signing in. `/.che-bridge/status` carries
 * CORS headers for the workbench origin only, so that no other site can
 * probe the bridge with the user's credentials.
 */
function handleBridgeServicePath(bridge: CheBridge, req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
	if (pathname === '/.che-bridge/status') {
		const headers: http.OutgoingHttpHeaders = { 'Cache-Control': 'no-store' };
		const origin = req.headers.origin;
		const originValue = Array.isArray(origin) ? origin[0] : origin;
		if (bridge.workbenchOrigin !== undefined && originValue === bridge.workbenchOrigin) {
			headers['Access-Control-Allow-Origin'] = bridge.workbenchOrigin;
			headers['Access-Control-Allow-Credentials'] = 'true';
			headers.Vary = 'Origin';
		}
		res.writeHead(204, headers);
		return void res.end();
	}
	if (pathname === '/.che-bridge/authorized') {
		// reaching this page means the oauth-proxy has an authenticated session:
		// remember when, so the resolver can wait for the sign-in through the
		// control endpoint instead of polling the bridge (an unauthenticated
		// poll restarts the authorize flow and breaks the sign-in in flight)
		bridge.authorizedAt = Date.now();
		res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
		res.end('<!doctype html><html><head><meta charset="utf-8"><title>Signed in</title></head><body style="font-family: system-ui; display: grid; place-items: center; height: 100vh; margin: 0;"><p>Signed in. You can close this tab.</p></body></html>');
		return;
	}
	res.writeHead(404, { 'Content-Type': 'text/plain' });
	return void res.end();
}

/**
 * Handles a request that reached the bridge endpoint. The first request
 * (carrying the one-time key) is answered with a redirect that drops the
 * key from the URL and sets the session cookie; everything else must carry
 * that cookie.
 */
export function handleBridgeProxyRequest(bridge: CheBridge, req: http.IncomingMessage, res: http.ServerResponse): void {
	const reject = (statusCode: number, reason: string) => {
		logWarn(`${bridge.endpoint.name}: ${req.method} rejected ${statusCode} (${reason})`);
		res.writeHead(statusCode, { 'Content-Type': 'text/plain' });
		res.end();
	};
	const parsedUrl = parseRequest(bridge, req);
	if (!parsedUrl) {
		return reject(400, `not an origin-form request: ${req.url ?? '<none>'}`);
	}
	const pathname = parsedUrl.pathname || '/';
	if (pathname.startsWith('/.che-bridge/')) {
		return handleBridgeServicePath(bridge, req, res, pathname);
	}
	if (isUnsafePath(pathname)) {
		return reject(403, `unsafe path ${pathname}`);
	}

	const cheK = parsedUrl.searchParams.get('che_k');
	if (cheK !== null) {
		if (takeBridgeKey(bridge, cheK, Date.now())) {
			const sessionId = createBridgeSession(bridge);
			res.writeHead(302, {
				'Location': `${pathname}${stripSearchParam(parsedUrl.search, 'che_k')}`,
				'Set-Cookie': `${SESSION_COOKIE_NAME}=${sessionId}; Secure; HttpOnly; Path=/; SameSite=None; Partitioned`,
				'Cache-Control': 'no-store',
			});
			return void res.end();
		}
		if (getBridgeSession(bridge, req)) {
			// the iframe was reloaded with the same (already spent) key in its URL
			res.writeHead(302, {
				'Location': `${pathname}${stripSearchParam(parsedUrl.search, 'che_k')}`,
				'Cache-Control': 'no-store',
			});
			return void res.end();
		}
		return reject(403, `invalid one-time key and no session cookie for ${pathname}`);
	}

	if (!getBridgeSession(bridge, req)) {
		return reject(403, `no session cookie for ${pathname}`);
	}
	if (!hasAllowedOrigin(bridge, req)) {
		return reject(403, `foreign origin for ${pathname}`);
	}
	if (!isAllowedPath(pathname)) {
		return reject(404, `path ${pathname} is not allowed`);
	}
	const port = bridge.targetPort;
	if (port === undefined) {
		return reject(503, 'bridge is unallocated');
	}

	const proxyReq = http.request(
		{
			host: '127.0.0.1',
			port,
			path: pathname + parsedUrl.search,
			method: req.method,
			headers: buildForwardHeaders(bridge, req, false),
		},
		proxyRes => {
			res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
			proxyRes.pipe(res);
		}
	);
	proxyReq.on('error', error => {
		logError(`${bridge.endpoint.name}: failed to forward ${req.method} ${pathname} to 127.0.0.1:${port}: ${error}`);
		if (!res.headersSent) {
			res.writeHead(502, { 'Content-Type': 'text/plain' });
		}
		res.end('Bad Gateway', () => {
			if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') {
				releaseBridgeTarget(bridge);
			}
		});
	});
	req.on('error', () => proxyReq.destroy());
	req.pipe(proxyReq);
}

/**
 * Handles a WebSocket upgrade that reached the bridge endpoint. Requires a
 * valid session cookie; the handshake is then forwarded to the target with
 * rewritten headers by piping the raw sockets. The socket type matches the
 * http server's 'upgrade' event (a stream.Duplex in the node typings).
 */
export function handleBridgeProxyUpgrade(bridge: CheBridge, req: http.IncomingMessage, socket: stream.Duplex, head: Buffer | undefined): void {
	const reject = (statusCode: number, reason: string) => {
		logWarn(`${bridge.endpoint.name}: WebSocket upgrade rejected ${statusCode} (${reason})`);
		socket.end(`HTTP/1.1 ${statusCode} Forbidden\r\nConnection: close\r\n\r\n`);
	};
	const parsedUrl = parseRequest(bridge, req);
	if (!parsedUrl) {
		return reject(400, `not an origin-form request: ${req.url ?? '<none>'}`);
	}
	const pathname = parsedUrl.pathname || '/';
	if (isUnsafePath(pathname)) {
		return reject(403, `unsafe path ${pathname}`);
	}
	if (parsedUrl.searchParams.has('che_k')) {
		return reject(403, `unexpected key in an upgrade request for ${pathname}`);
	}
	if (!getBridgeSession(bridge, req)) {
		return reject(403, `no session cookie for ${pathname}`);
	}
	if (!hasAllowedOrigin(bridge, req)) {
		return reject(403, `foreign origin for ${pathname}`);
	}
	if (!isAllowedPath(pathname)) {
		return reject(404, `path ${pathname} is not allowed`);
	}
	const port = bridge.targetPort;
	if (port === undefined) {
		return reject(503, 'bridge is unallocated');
	}

	const headers = buildForwardHeaders(bridge, req, true);
	const target = net.connect(port, '127.0.0.1', () => {
		// rawHeaders preserves the header casing of the WebSocket handshake
		let request = `${req.method} ${pathname + parsedUrl.search} HTTP/${req.httpVersion}\r\n`;
		for (const name of Object.keys(headers)) {
			const value = headers[name];
			if (Array.isArray(value)) {
				for (const item of value) {
					request += `${name}: ${item}\r\n`;
				}
			} else if (value !== undefined) {
				request += `${name}: ${value}\r\n`;
			}
		}
		request += '\r\n';
		target.write(request);
		if (head && head.length > 0) {
			target.write(head);
		}
		socket.pipe(target);
		target.pipe(socket);
		logInfo(`${bridge.endpoint.name}: WebSocket ${pathname} forwarded to 127.0.0.1:${port}`);
	});
	target.on('error', error => {
		logError(`${bridge.endpoint.name}: failed to proxy WebSocket ${pathname} to 127.0.0.1:${port}: ${error}`);
		socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n', () => {
			if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') {
				releaseBridgeTarget(bridge);
			}
		});
	});
	socket.on('error', error => {
		logWarn(`${bridge.endpoint.name}: bridge side of the WebSocket ${pathname} failed: ${error}`);
		target.destroy();
	});
}
