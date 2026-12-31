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

import * as vscode from 'vscode';

import { Endpoint } from '../../src/endpoint';
import { EndpointExposure } from '../../src/endpoint-exposure';
import { ListeningPort } from '../../src/listening-port';
import { PortsPlugin } from '../../src/ports-plugin';

describe('Test ports plugin', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	const createPluginWithEndpoints = (...endpoints: Endpoint[]): PortsPlugin => {
		const plugin = new PortsPlugin({} as any);
		// the devfile endpoints are normally loaded in start(), which also
		// starts port scanning; inject them directly to test onOpenPort()
		(plugin as any).devfileEndpoints = endpoints;
		(plugin as any).excludedPorts = [];
		return plugin;
	};

	test('does not prompt to open a localhost bridge endpoint', async () => {
		const duoBridge: Endpoint = {
			name: 'duo-bridge',
			exposure: EndpointExposure.FROM_DEVFILE_PUBLIC,
			targetPort: 13140,
			url: 'https://workspace-duo-bridge.example.com',
			protocol: 'https',
		};
		const plugin = createPluginWithEndpoints(duoBridge);

		const listeningPort: ListeningPort = { portNumber: 13140, interfaceListen: '0.0.0.0' };
		await plugin.onOpenPort(listeningPort);

		expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
	});

	test('does not prompt to open a numbered localhost bridge endpoint', async () => {
		const plugin = createPluginWithEndpoints({
			name: 'duo-bridge-2',
			exposure: EndpointExposure.FROM_DEVFILE_PUBLIC,
			targetPort: 13141,
			url: 'https://workspace-duo-bridge-2.example.com',
		});

		await plugin.onOpenPort({ portNumber: 13141, interfaceListen: '0.0.0.0' });

		expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
	});

	test('prompts to open a regular public endpoint', async () => {
		const plugin = createPluginWithEndpoints({
			name: 'my-endpoint',
			exposure: EndpointExposure.FROM_DEVFILE_PUBLIC,
			targetPort: 4400,
			url: 'https://workspace-my-endpoint.example.com',
			protocol: 'https',
		});

		await plugin.onOpenPort({ portNumber: 4400, interfaceListen: '0.0.0.0' });

		expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
			expect.stringContaining('my-endpoint is now listening on port 4400'),
			{},
			{ title: 'Open In New Tab' },
			{ title: 'Open In Preview' },
		);
	});
});
