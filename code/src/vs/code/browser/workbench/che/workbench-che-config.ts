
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
import { IExternalUriResolver, IInitialColorTheme, IWindowIndicator, IWorkbenchConstructionOptions } from '../../../../workbench/browser/web.api.js';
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
		let response: Response;
		try {
			response = await fetch(new URL(`${base}/che-tunnel?port=${targetPort}`, mainWindow.location.href).toString(), {
				headers: { 'X-Che-Tunnel': '1' },
				credentials: 'same-origin',
				cache: 'no-store',
			});
		} catch (error) {
			bridgeWarn(`failed to reach the bridge control endpoint: ${error}`);
			return uri;
		}
		if (response.status === 404) {
			// no bridge endpoint in this workspace; remember for the session
			bridgeUnavailable = true;
			return uri;
		}
		if (!response.ok) {
			bridgeWarn(`the bridge control endpoint replied ${response.status}`);
			return uri;
		}
		let result: { url?: string; key?: string } | undefined;
		try {
			result = await response.json() as { url?: string; key?: string } | undefined;
		} catch {
			bridgeWarn('the bridge control endpoint replied with a malformed body');
			return uri;
		}
		if (!result?.url || !result?.key) {
			bridgeWarn('the bridge control endpoint reply is missing url or key');
			return uri;
		}

		const tunneledUri = buildTunneledUri(uri, result.url, result.key);
		bridgeLog(`port ${targetPort} -> ${tunneledUri.scheme}://${tunneledUri.authority}${tunneledUri.path}`);
		return tunneledUri;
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
