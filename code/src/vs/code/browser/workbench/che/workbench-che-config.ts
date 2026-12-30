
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
import { URI } from '../../../../base/common/uri.js';
import { ColorScheme } from '../../../../platform/theme/common/theme.js';
import { extractLocalHostUriMetaDataForPortMapping } from '../../../../platform/tunnel/common/tunnel.js';
import { IExternalUriResolver, IInitialColorTheme, IWindowIndicator, IWorkbenchConstructionOptions } from '../../../../workbench/browser/web.api.js';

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

/** Ports below this are never tunneled: they are usually dev servers, not ephemeral language-server ports. */
const MIN_TUNNELED_PORT = 32000;

/** Only language-server webview paths are tunneled, so a random localhost link cannot occupy the bridge. */
const TUNNELED_PATH_PREFIX = '/webview/';

/** Set once the control endpoint answered 404: the workspace has no bridge endpoint. */
let bridgeUnavailable = false;

/**
 * TEMPORARY DIAGNOSTIC LOGGING (pilot E2E): this code runs in the workbench
 * bootstrap, before logging services exist, so the browser console is the
 * only output surface. Remove when the pilot is confirmed.
 */
function bridgeLog(message: string): void {
	console.info(`[LocalhostBridge] ${message}`);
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
		const localhostMatch = extractLocalHostUriMetaDataForPortMapping(uri);
		if (!localhostMatch || uri.authority === mainWindow.location.host) {
			// not a loopback URI, or the workbench itself is served from
			// localhost (development setup) - return it unmodified
			return uri;
		}
		if (localhostMatch.port < MIN_TUNNELED_PORT) {
			bridgeLog(`port ${localhostMatch.port} is below ${MIN_TUNNELED_PORT}, leaving the URI unchanged`);
			return uri;
		}
		if (!uri.path.startsWith(TUNNELED_PATH_PREFIX)) {
			bridgeLog(`path ${uri.path} does not start with ${TUNNELED_PATH_PREFIX}, leaving the URI unchanged`);
			return uri;
		}
		if (bridgeUnavailable) {
			bridgeLog('the bridge is known to be unavailable in this workspace, leaving the URI unchanged');
			return uri;
		}

		const base = (serverBasePath ?? '').replace(/\/+$/, '');
		let response: Response;
		try {
			bridgeLog(`asking the server to point a bridge at port ${localhostMatch.port}`);
			response = await fetch(new URL(`${base}/che-tunnel?port=${localhostMatch.port}`, mainWindow.location.href).toString(), {
				headers: { 'X-Che-Tunnel': '1' },
				credentials: 'same-origin',
				cache: 'no-store',
			});
		} catch (error) {
			bridgeLog(`failed to reach the bridge control endpoint: ${error}`);
			return uri;
		}
		if (response.status === 404) {
			// no bridge endpoint in this workspace; remember for the session
			bridgeUnavailable = true;
			bridgeLog('the workspace has no bridge endpoint; not asking again in this session');
			return uri;
		}
		if (!response.ok) {
			bridgeLog(`bridge control endpoint replied ${response.status}`);
			return uri;
		}
		let result: { url?: string; key?: string } | undefined;
		try {
			result = await response.json() as { url?: string; key?: string } | undefined;
		} catch {
			bridgeLog('bridge control endpoint replied with a malformed body');
			return uri;
		}
		if (!result?.url || !result?.key) {
			bridgeLog('bridge control endpoint reply is missing url or key');
			return uri;
		}

		const bridgeUri = URI.parse(result.url.endsWith('/') ? result.url.substring(0, result.url.length - 1) : result.url);
		const bridgePath = bridgeUri.path !== '/' ? bridgeUri.path.replace(/\/+$/, '') : '';
		// keep query out of the log: it carries the language server's CSRF token
		bridgeLog(`port ${localhostMatch.port} -> ${bridgeUri.authority}${bridgePath}${uri.path}`);
		return bridgeUri.with({
			path: bridgePath + uri.path,
			query: uri.query ? `${uri.query}&che_k=${result.key}` : `che_k=${result.key}`,
			fragment: uri.fragment,
		});
	};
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
