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

import { URI } from '../../../base/common/uri.js';
import { extractLocalHostUriMetaDataForPortMapping } from '../../../platform/tunnel/common/tunnel.js';

/** Ports below this are never tunneled: they are usually dev servers, not ephemeral language-server ports. */
const MIN_TUNNELED_PORT = 32000;

/** Only language-server webview paths are tunneled, so a random localhost link cannot occupy the bridge. */
const TUNNELED_PATH_PREFIX = '/webview/';

/**
 * Pure URI policy of the browser-side resolver that points loopback webview
 * URIs (e.g. of GitLab Duo) at the public localhost bridge endpoint of the
 * workspace. See code/src/vs/server/node/che/localhostBridge.ts for the
 * server side and workbench-che-config.ts for the resolver using it.
 */

/**
 * Returns the local port a URI should be bridged to, or `undefined` when the
 * URI must be left unchanged: not an http(s) loopback URI, the workbench
 * itself is served from that host (a development setup), the port is below
 * the ephemeral range or the path is not a language-server webview path.
 */
export function getBridgeTargetPort(uri: URI, workbenchHost: string | undefined): number | undefined {
	const localhostMatch = extractLocalHostUriMetaDataForPortMapping(uri);
	if (!localhostMatch || (workbenchHost !== undefined && uri.authority === workbenchHost)) {
		return undefined;
	}
	if (localhostMatch.port < MIN_TUNNELED_PORT) {
		return undefined;
	}
	if (!uri.path.startsWith(TUNNELED_PATH_PREFIX)) {
		return undefined;
	}
	return localhostMatch.port;
}

/**
 * Rewrites a loopback URI to the bridge endpoint URL replied by the control
 * endpoint, passing the one-time key as the `che_k` query parameter (the
 * first iframe request exchanges it for a session cookie).
 *
 * The query component is stored raw: stringify the result with
 * `uri.toString(true)` (skipEncoding), because the plain `toString()`
 * percent-encodes `=` inside queries, see
 * https://github.com/microsoft/vscode/issues/248416
 */
export function buildTunneledUri(uri: URI, bridgeUrl: string, key: string): URI {
	const bridgeUri = URI.parse(bridgeUrl.endsWith('/') ? bridgeUrl.substring(0, bridgeUrl.length - 1) : bridgeUrl);
	const bridgePath = bridgeUri.path !== '/' ? bridgeUri.path.replace(/\/+$/, '') : '';
	return bridgeUri.with({
		path: bridgePath + uri.path,
		query: uri.query ? `${uri.query}&che_k=${key}` : `che_k=${key}`,
		fragment: uri.fragment,
	});
}
