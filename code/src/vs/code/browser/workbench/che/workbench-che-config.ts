
/**********************************************************************
 * Copyright (c) 2022 Red Hat, Inc.
 *
 * This program and the accompanying materials are made
 * available under the terms of the Eclipse Public License 2.0
 * which is available at https://www.eclipse.org/legal/epl-2.0/
 *
 * SPDX-License-Identifier: EPL-2.0
 ***********************************************************************/
/* eslint-disable header/header */

import { mainWindow } from '../../../../base/browser/window.js';
import { Action } from '../../../../base/common/actions.js';
import { URI } from '../../../../base/common/uri.js';
import { ProgressLocation } from '../../../../platform/progress/common/progress.js';
import { ColorScheme } from '../../../../platform/theme/common/theme.js';
import { IExternalUriResolver, IInitialColorTheme, IWindowIndicator, IWorkbenchConstructionOptions } from '../../../../workbench/browser/web.api.js';
import { env as embedderEnv, window as embedderWindow } from '../../../../workbench/browser/web.factory.js';
import { buildTunneledUri, getBridgeTargetPort } from '../../../common/che/localhostBridgeUri.js';

/**
 * Built time configuration (do NOT modify the value below)
 * Modify workbench-config.json file to apply a change for the configuration
 */
const workbenchConfiguration = { /*BUILD->INSERT_WORKBENCH_CONFIGURATION*/ } as IWorkbenchConstructionOptions;

const windowIndicator: IWindowIndicator = {
	label: `$(eclipse-che) Eclipse Che`,
	tooltip: 'Eclipse Che'
};

const statusBarColorCustomizations: { [colorId: string]: string } = {
	// use colors from che logo: yellow/#FDB940 and blue/#525C86
	'statusBarItem.remoteBackground': '#FDB940',
	'statusBarItem.remoteForeground': '#525C86',
}

const configurationDefaults: Record<string, any> = {
	'workbench.colorTheme': 'Dark',
	'workbench.colorCustomizations': statusBarColorCustomizations,
	// the Modern UI derives modernUI.shellBackground from titleBar.activeBackground,
	// which leaks the title bar color (e.g. customer warning banners set via
	// window.header) into all workbench gutters; users can still enable it explicitly
	'workbench.experimental.modernUI': false,
	// the terminal initial hint only advertises the `copilot` command (Copilot CLI is not
	// preinstalled in workspace containers); users can still enable it explicitly
	'terminal.integrated.initialHint': false
}

const initialColorTheme: IInitialColorTheme = {
	themeType: ColorScheme.DARK,
	colors: statusBarColorCustomizations
}

// the configuration should be applied if built time configuration is not handled
// the values are the same as in the workbench-config.json file
const defaultWorkbenchConfiguration = {
	windowIndicator,
	configurationDefaults,
	initialColorTheme
};

/** Set once the control endpoint answered 404: the workspace has no bridge endpoint. */
let bridgeUnavailable = false;

/** Polling the bridge authorization status while the user signs in. */
const AUTHORIZED_POLL_INTERVAL_MS = 2000;
const AUTHORIZED_POLL_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Bounding the pre-flow session probe: after a workspace restart the browser
 * may hold a session cookie the new oauth-proxy cannot decrypt, and the probe
 * fetch then chases the full authorize redirect chain; a stalled hop must not
 * hold up the sign-in prompt for as long as the browser is willing to wait.
 */
const PROBE_TIMEOUT_MS = 10 * 1000;

interface CheTunnelReply {
	readonly url: string;
	readonly key: string;
	readonly mode: 'direct' | 'oauth-proxy';
	/** Server clock at reply time; the epoch for the authorizedSince probe. */
	readonly now: number;
}

interface BridgeAuthorization {
	readonly authorized: boolean;
	/** true when a sign-in flow ran; the one-time key may have expired by its end */
	readonly ranSignInFlow: boolean;
}

/** One shared sign-in flow: concurrent webview resolutions await the same notification. */
let pendingAuthorization: Promise<BridgeAuthorization> | undefined;

/**
 * This code runs in the workbench bootstrap, before logging services exist,
 * so the browser console is the only output surface. Keep query strings out
 * of the messages: they carry the language server's CSRF token.
 */
function bridgeLog(message: string): void {
	console.info(`[LocalhostBridge] ${message}`);
}

function bridgeWarn(message: string): void {
	console.warn(`[LocalhostBridge] ${message}`);
}

function delay(ms: number): Promise<void> {
	return new Promise(resolve => mainWindow.setTimeout(resolve, ms));
}

/**
 * Resolves loopback webview URIs (e.g. of GitLab Duo) to the public bridge
 * endpoint of the workspace: the browser cannot reach `127.0.0.1` of the
 * container, and the webview behind such a URI requires its server at the
 * root of its own origin, which only a dedicated endpoint provides. See
 * code/src/vs/server/node/che/localhostBridge.ts for the server side.
 */
function createResolveExternalUri(serverBasePath: string | undefined): IExternalUriResolver {
	return async (uri: URI): Promise<URI> => {
		const targetPort = getBridgeTargetPort(uri, mainWindow.location.host);
		if (targetPort === undefined) {
			return uri;
		}
		if (bridgeUnavailable) {
			// the workspace has no bridge endpoint; the control endpoint said so once
			return uri;
		}

		const base = (serverBasePath ?? '').replace(/\/+$/, '');
		bridgeLog(`resolving a webview on port ${targetPort} through the bridge`);
		const result = await requestCheTunnel(base, targetPort);
		if (!result) {
			return uri;
		}
		let reply = result;
		if (result.mode === 'oauth-proxy') {
			const authorization = await ensureBridgeAuthorization(base, targetPort, result.now, new URL(result.url).origin);
			if (!authorization.authorized) {
				bridgeWarn('the bridge is not authorized; leaving the URI unchanged');
				return uri;
			}
			if (authorization.ranSignInFlow) {
				// the sign-in can take minutes: the key of the first reply has expired
				const fresh = await requestCheTunnel(base, targetPort);
				if (!fresh) {
					return uri;
				}
				reply = fresh;
			}
		}
		const tunneledUri = buildTunneledUri(uri, reply.url, reply.key);
		bridgeLog(`port ${targetPort} -> ${tunneledUri.scheme}://${tunneledUri.authority}${tunneledUri.path}`);
		return tunneledUri;
	};
}

/**
 * Asks the server to point a bridge at the port. Answers `undefined` when
 * the workspace has no bridge endpoint (a 404 is remembered for the session)
 * or when the control endpoint fails.
 */
async function requestCheTunnel(base: string, port: number): Promise<CheTunnelReply | undefined> {
	let response: Response;
	try {
		response = await fetch(new URL(`${base}/che-tunnel?port=${port}`, mainWindow.location.href).toString(), {
			headers: { 'X-Che-Tunnel': '1' },
			credentials: 'same-origin',
			cache: 'no-store',
		});
	} catch (error) {
		bridgeWarn(`failed to reach the bridge control endpoint: ${error}`);
		return undefined;
	}
	if (response.status === 404) {
		// no bridge endpoint in this workspace; remember for the session
		bridgeUnavailable = true;
		return undefined;
	}
	if (!response.ok) {
		bridgeWarn(`the bridge control endpoint replied ${response.status}`);
		return undefined;
	}
	let result: { url?: string; key?: string; mode?: string; now?: number } | undefined;
	try {
		result = await response.json() as { url?: string; key?: string; mode?: string; now?: number } | undefined;
	} catch {
		bridgeWarn('the bridge control endpoint replied with a malformed body');
		return undefined;
	}
	if (!result?.url || !result?.key || typeof result.now !== 'number') {
		bridgeWarn('the bridge control endpoint reply is missing url, key or now');
		return undefined;
	}
	return { url: result.url, key: result.key, mode: result.mode === 'oauth-proxy' ? 'oauth-proxy' : 'direct', now: result.now };
}

/**
 * Checks whether the oauth-proxy in front of the bridge already has a
 * signed-in platform session: without one it answers with a redirect that
 * a CORS fetch cannot follow, so the request throws. Used once before the
 * sign-in flow starts; while the flow is in flight the bridge must not be
 * polled (see runBridgeAuthorization).
 */
async function probeBridgeAuthorization(origin: string): Promise<boolean> {
	const controller = new AbortController();
	const timeoutHandle = mainWindow.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
	try {
		const response = await fetch(`${origin}/.che-bridge/status`, { credentials: 'include', mode: 'cors', cache: 'no-store', signal: controller.signal });
		return response.ok;
	} catch {
		return false;
	} finally {
		mainWindow.clearTimeout(timeoutHandle);
	}
}

/**
 * Asks the workbench server - not the bridge - whether the sign-in completed.
 * The bridge records when it served its signed-in landing page, which only
 * an oauth-proxy-authenticated request can reach.
 */
async function requestBridgeAuthorizationStatus(base: string, port: number, since: number): Promise<boolean> {
	try {
		const response = await fetch(new URL(`${base}/che-tunnel?port=${port}&authorizedSince=${since}`, mainWindow.location.href).toString(), {
			headers: { 'X-Che-Tunnel': '1' },
			credentials: 'same-origin',
			cache: 'no-store',
		});
		if (!response.ok) {
			return false;
		}
		const result = await response.json() as { authorized?: boolean } | undefined;
		return result?.authorized === true;
	} catch {
		return false;
	}
}

function ensureBridgeAuthorization(base: string, port: number, since: number, origin: string): Promise<BridgeAuthorization> {
	if (!pendingAuthorization) {
		pendingAuthorization = runBridgeAuthorization(base, port, since, origin).finally(() => {
			pendingAuthorization = undefined;
		});
	}
	return pendingAuthorization;
}

async function runBridgeAuthorization(base: string, port: number, since: number, origin: string): Promise<BridgeAuthorization> {
	if (await probeBridgeAuthorization(origin)) {
		bridgeLog('platform session is active; no sign-in needed');
		return { authorized: true, ranSignInFlow: false };
	}
	// the sign-in happens in a top-level tab: the OAuth server forbids framing
	let deadline = Date.now() + AUTHORIZED_POLL_TIMEOUT_MS;
	const signIn = new Action('che.localhostBridge.signIn', 'Sign in', undefined, true, async () => {
		signIn.enabled = false; // one tab is enough; re-enabled below if it failed to open
		// the consent can take minutes on its own: restart the timeout
		deadline = Date.now() + AUTHORIZED_POLL_TIMEOUT_MS;
		bridgeLog('opening the platform sign-in tab');
		try {
			if (!await embedderEnv.openUri(URI.parse(`${origin}/.che-bridge/authorized`))) {
				signIn.enabled = true;
			}
		} catch {
			signIn.enabled = true;
		}
	});
	// a notification with active progress never auto-hides, so the prompt stays
	// on screen for the whole flow and cannot be missed the way a toast can
	return await embedderWindow.withProgress({
		location: ProgressLocation.Notification,
		title: 'Signing in to the workspace platform is required to open this webview',
		primaryActions: [signIn],
	}, async progress => {
		bridgeLog('platform sign-in required; showing a persistent prompt');
		// Never poll the bridge while the sign-in is in flight: an unauthenticated
		// request makes the oauth-proxy restart its authorize flow, and the fresh
		// CSRF cookie it sets breaks the sign-in in the other tab ("csrf failed").
		// The workbench server reports completion instead.
		while (Date.now() < deadline) {
			if (await requestBridgeAuthorizationStatus(base, port, since)) {
				bridgeLog('platform sign-in completed');
				return { authorized: true, ranSignInFlow: true };
			}
			progress.report({ message: signIn.enabled ? 'Click "Sign in" to continue.' : 'Waiting for the sign-in to complete...' });
			await delay(AUTHORIZED_POLL_INTERVAL_MS);
		}
		return { authorized: false, ranSignInFlow: true };
	});
}

/**
 * @param serverBasePath the base path the workbench server is mounted under
 * (e.g. `/namespace/workspace/port` in path-routed workspaces); used to build
 * absolute URLs back to the workbench server
 */
export function getCheConfig(serverBasePath?: string): IWorkbenchConstructionOptions {
	if (Object.keys(workbenchConfiguration).length === 0) {
		Object.assign(workbenchConfiguration, defaultWorkbenchConfiguration);
	}
	return {
		...workbenchConfiguration,
		resolveExternalUri: createResolveExternalUri(serverBasePath),
	};
}
