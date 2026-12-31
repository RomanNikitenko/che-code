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

import { URI } from '../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { buildTunneledUri, getBridgeTargetPort } from '../../../common/che/localhostBridgeUri.js';

suite('che/localhostBridgeUri URI policy', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('tunnels loopback webview URIs on ephemeral ports', () => {
		assert.strictEqual(getBridgeTargetPort(URI.parse('http://127.0.0.1:39553/webview/root/'), 'workbench-host'), 39553);
		assert.strictEqual(getBridgeTargetPort(URI.parse('https://localhost:40001/webview/x?csrf=1'), 'workbench-host'), 40001);
	});

	test('leaves URIs that are not language-server webviews unchanged', () => {
		assert.strictEqual(getBridgeTargetPort(URI.parse('https://gitlab.com/webview/root/'), 'workbench-host'), undefined); // not loopback
		assert.strictEqual(getBridgeTargetPort(URI.parse('http://127.0.0.1:3100/webview/root/'), 'workbench-host'), undefined); // port below the ephemeral range
		assert.strictEqual(getBridgeTargetPort(URI.parse('http://127.0.0.1:39553/index.html'), 'workbench-host'), undefined); // not a webview path
		assert.strictEqual(getBridgeTargetPort(URI.parse('file:///webview/root'), 'workbench-host'), undefined); // not http(s)
	});

	test('leaves the URI unchanged when the workbench itself is served from that host', () => {
		// a development setup: the workbench server and the language server share the loopback
		assert.strictEqual(getBridgeTargetPort(URI.parse('http://127.0.0.1:8000/webview/root/'), '127.0.0.1:8000'), undefined);
	});

	test('rewrites a loopback URI to the bridge URL and appends the one-time key', () => {
		const tunneled = buildTunneledUri(URI.parse('http://127.0.0.1:39553/webview/root/page?csrf=1#frag'), 'https://ws-bridge.domain/', 'KEY');
		// toString(true) keeps the query raw: consumers of the resolved URI (e.g. the
		// GitLab extension webview) stringify it with skipEncoding, see
		// https://github.com/microsoft/vscode/issues/248416
		assert.strictEqual(tunneled.toString(true), 'https://ws-bridge.domain/webview/root/page?csrf=1&che_k=KEY#frag');
	});

	test('keeps the path of the bridge URL and works without a query', () => {
		assert.strictEqual(
			buildTunneledUri(URI.parse('http://127.0.0.1:39553/webview/root/'), 'https://ws-bridge.domain/base/', 'KEY').toString(true),
			'https://ws-bridge.domain/base/webview/root/?che_k=KEY'
		);
		assert.strictEqual(
			buildTunneledUri(URI.parse('http://0.0.0.0:39553/webview/root/'), 'https://ws-bridge.domain', 'KEY').toString(true),
			'https://ws-bridge.domain/webview/root/?che_k=KEY'
		);
	});
});
