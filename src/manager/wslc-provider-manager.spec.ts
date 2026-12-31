/**********************************************************************
 * Copyright (C) 2026 Red Hat, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * SPDX-License-Identifier: Apache-2.0
 ***********************************************************************/

import type {
  ContainerProviderConnection,
  Disposable,
  ExtensionContext,
  Logger,
  Provider,
  TelemetryLogger,
} from '@podman-desktop/api';
import { process as podmanProcess, provider } from '@podman-desktop/api';
import { Container } from 'inversify';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { BridgeConfiguration } from '/@/config/bridge-config';
import { ExtensionContextSymbol, TelemetryLoggerSymbol } from '/@/inject/symbol';
import { type BridgeDoctorResult, WslcBridgeManager } from './wslc-bridge-manager';
import { WslcProviderManager } from './wslc-provider-manager';

vi.mock(import('./wslc-bridge-manager'));

const extensionContext = { subscriptions: [] } as unknown as ExtensionContext;
const telemetryLogger = { logError: vi.fn(), logUsage: vi.fn() } as unknown as TelemetryLogger;
const logger: Logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn() };
const bridgeConfiguration: BridgeConfiguration = {
  executableName: 'wslc-bridge.exe',
  pipeName: String.raw`\\.\pipe\wslc_test_engine`,
  startupTimeoutMs: 500,
  requestTimeoutMs: 200,
  shutdownTimeoutMs: 50,
  maxConsecutiveStartupFailures: 3,
  refreshIntervalMs: 30_000,
};
const installationDisposable: Disposable = { dispose: vi.fn() };
const updateDisposable: Disposable = { dispose: vi.fn() };
const connectionDisposable = { dispose: vi.fn() } as unknown as Disposable;
const wslcProvider = {
  updateStatus: vi.fn(),
  updateVersion: vi.fn(),
  registerInstallation: vi.fn(),
  registerUpdate: vi.fn(),
  registerContainerProviderConnection: vi.fn(),
  dispose: vi.fn(),
} as unknown as Provider;
const bridgeManager = new WslcBridgeManager(extensionContext, bridgeConfiguration);
const wslcMissingResult: BridgeDoctorResult = { exitCode: 3, error: 'wslc.exe was not found on PATH' };
const wslTooOldResult: BridgeDoctorResult = { exitCode: 4, error: 'WSL 2.9.2 is older than 2.9.3' };

let manager: WslcProviderManager;
let bridgeReady: boolean;
let unexpectedExit: ((error: Error) => void) | undefined;

async function startProviderAndWaitForConnection(): Promise<ContainerProviderConnection | undefined> {
  await manager.init();
  await vi.waitFor(() => expect(wslcProvider.registerContainerProviderConnection).toHaveBeenCalledOnce());
  return vi.mocked(wslcProvider.registerContainerProviderConnection).mock.calls[0]?.[0];
}

function deferPing(): () => void {
  let resolvePing: () => void = () => {};
  vi.mocked(bridgeManager.ping).mockReturnValueOnce(
    new Promise<void>(resolve => {
      resolvePing = resolve;
    }),
  );
  return () => resolvePing();
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  console.error = vi.fn();
  console.warn = vi.fn();
  console.trace = vi.fn();
  extensionContext.subscriptions.length = 0;

  bridgeReady = false;
  unexpectedExit = undefined;
  vi.mocked(bridgeManager.isReady).mockImplementation(() => bridgeReady);
  vi.mocked(bridgeManager.start).mockImplementation((_signal, onUnexpectedExit) => {
    unexpectedExit = onUnexpectedExit;
    bridgeReady = true;
    return Promise.resolve();
  });
  vi.mocked(bridgeManager.ping).mockResolvedValue();
  vi.mocked(bridgeManager.stop).mockImplementation(() => {
    bridgeReady = false;
    return Promise.resolve();
  });
  vi.mocked(wslcProvider.registerInstallation).mockReturnValue(installationDisposable);
  vi.mocked(wslcProvider.registerUpdate).mockReturnValue(updateDisposable);
  vi.mocked(wslcProvider.registerContainerProviderConnection).mockReturnValue(connectionDisposable);
  vi.mocked(provider.createProvider).mockReturnValue(wslcProvider);
  vi.mocked(bridgeManager.doctor).mockResolvedValue({ exitCode: 0, wslcVersion: '0.1.0' });
  vi.mocked(podmanProcess.exec).mockResolvedValue({ command: 'wsl --update', stdout: '', stderr: '' });

  const container = new Container();
  container.bind(ExtensionContextSymbol).toConstantValue(extensionContext);
  container.bind(TelemetryLoggerSymbol).toConstantValue(telemetryLogger);
  container.bind(BridgeConfiguration).toConstantValue(bridgeConfiguration);
  container.bind(WslcBridgeManager).toConstantValue(bridgeManager);
  container.bind(WslcProviderManager).toSelf();
  manager = await container.getAsync(WslcProviderManager);
  await manager.dispose();
  extensionContext.subscriptions.length = 0;
  bridgeReady = false;
  vi.clearAllMocks();
});

describe('WslcProviderManager', () => {
  test('creates the provider with the expected icon metadata', async () => {
    await startProviderAndWaitForConnection();

    expect(provider.createProvider).toHaveBeenCalledWith({
      name: 'WSL Containers',
      id: 'wslc',
      status: 'unknown',
      images: { icon: './icon.png', logo: './icon.png' },
    });
  });

  test('checks the prerequisites through the bridge doctor during startup', async () => {
    await startProviderAndWaitForConnection();

    expect(bridgeManager.doctor).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(podmanProcess.exec).not.toHaveBeenCalled();
    expect(wslcProvider.updateVersion).toHaveBeenCalledWith('0.1.0');
    expect(telemetryLogger.logUsage).toHaveBeenCalledWith('runtimeDetected', { version: '0.1.0' });
  });

  test('registers a started Docker connection on the Windows named pipe once the bridge is ready', async () => {
    const connection = await startProviderAndWaitForConnection();

    expect(connection?.name).toBe('WSL Containers');
    expect(connection?.type).toBe('docker');
    expect(connection?.endpoint).toEqual({ socketPath: bridgeConfiguration.pipeName });
    expect(connection?.status()).toBe('started');
    expect(bridgeManager.start).toHaveBeenCalledWith(expect.any(AbortSignal), expect.any(Function));
    expect(bridgeManager.ping).toHaveBeenCalledOnce();
    expect(wslcProvider.updateStatus).toHaveBeenCalledWith('ready');
  });

  test('waits for bridge health ping before registering its connection', async () => {
    const resolvePing = deferPing();

    await manager.init();
    await vi.waitFor(() => expect(bridgeManager.ping).toHaveBeenCalledOnce());
    expect(wslcProvider.registerContainerProviderConnection).not.toHaveBeenCalled();

    resolvePing();
    await vi.waitFor(() => expect(wslcProvider.registerContainerProviderConnection).toHaveBeenCalledOnce());
  });

  test('does not register a connection when the bridge does not become ready', async () => {
    vi.mocked(bridgeManager.start).mockResolvedValue();

    await manager.init();
    await vi.waitFor(() => expect(wslcProvider.updateStatus).toHaveBeenCalledWith('error'));

    expect(bridgeManager.ping).not.toHaveBeenCalled();
    expect(wslcProvider.registerContainerProviderConnection).not.toHaveBeenCalled();
  });

  test('marks WSLC not installed when the doctor reports it missing', async () => {
    vi.mocked(bridgeManager.doctor).mockResolvedValueOnce(wslcMissingResult);

    await manager.init();
    await vi.waitFor(() => expect(wslcProvider.registerInstallation).toHaveBeenCalledOnce());

    expect(wslcProvider.updateStatus).toHaveBeenCalledWith('not-installed');
    expect(wslcProvider.updateVersion).toHaveBeenCalledWith();
    expect(bridgeManager.start).not.toHaveBeenCalled();
  });

  test('runs wsl --update from the installation action and refreshes provider status', async () => {
    vi.mocked(bridgeManager.doctor).mockResolvedValueOnce(wslcMissingResult);

    await manager.init();
    await vi.waitFor(() => expect(wslcProvider.registerInstallation).toHaveBeenCalledOnce());
    const installation = vi.mocked(wslcProvider.registerInstallation).mock.calls[0]?.[0];
    await installation?.install(logger);

    expect(podmanProcess.exec).toHaveBeenCalledWith('wsl', ['--update'], { encoding: 'utf16le' });
    expect(installationDisposable.dispose).toHaveBeenCalledOnce();
    expect(wslcProvider.registerContainerProviderConnection).toHaveBeenCalledOnce();
  });

  test('leaves Install registered when the WSL update command fails', async () => {
    vi.mocked(bridgeManager.doctor).mockResolvedValueOnce(wslcMissingResult);
    vi.mocked(podmanProcess.exec).mockRejectedValueOnce(new Error('update failed'));

    await manager.init();
    await vi.waitFor(() => expect(wslcProvider.registerInstallation).toHaveBeenCalledOnce());
    const installation = vi.mocked(wslcProvider.registerInstallation).mock.calls[0]?.[0];

    await expect(installation?.install(logger)).rejects.toThrow('update failed');

    expect(wslcProvider.updateStatus).toHaveBeenCalledWith('not-installed');
    expect(wslcProvider.registerInstallation).toHaveBeenCalledOnce();
    expect(bridgeManager.start).not.toHaveBeenCalled();
  });

  test('keeps WSLC installed and registers an update when WSL is missing or too old', async () => {
    vi.mocked(bridgeManager.doctor).mockResolvedValueOnce(wslTooOldResult);

    await manager.init();
    await vi.waitFor(() => expect(wslcProvider.registerUpdate).toHaveBeenCalledOnce());

    expect(vi.mocked(wslcProvider.registerUpdate).mock.calls[0]?.[0].version).toBe('2.9.3');
    expect(wslcProvider.updateStatus).toHaveBeenCalledWith('installed');
    expect(wslcProvider.registerInstallation).not.toHaveBeenCalled();
    expect(bridgeManager.start).not.toHaveBeenCalled();
  });

  test('runs wsl --update from the update action and refreshes provider status', async () => {
    vi.mocked(bridgeManager.doctor).mockResolvedValueOnce(wslTooOldResult);

    await manager.init();
    await vi.waitFor(() => expect(wslcProvider.registerUpdate).toHaveBeenCalledOnce());
    const update = vi.mocked(wslcProvider.registerUpdate).mock.calls[0]?.[0];
    await update?.update(logger);

    expect(podmanProcess.exec).toHaveBeenCalledWith('wsl', ['--update'], { encoding: 'utf16le' });
    expect(updateDisposable.dispose).toHaveBeenCalledOnce();
    expect(wslcProvider.registerContainerProviderConnection).toHaveBeenCalledOnce();
  });

  test('marks runtime stopped when the doctor reports the guest Docker API unavailable', async () => {
    vi.mocked(bridgeManager.doctor).mockResolvedValueOnce({ exitCode: 6, error: 'guest Docker API unavailable' });

    await manager.init();
    await vi.waitFor(() => expect(wslcProvider.updateStatus).toHaveBeenCalledWith('stopped'));

    expect(bridgeManager.start).not.toHaveBeenCalled();
    expect(wslcProvider.registerContainerProviderConnection).not.toHaveBeenCalled();
  });

  test('sets provider error for an unknown doctor exit code without registering actions', async () => {
    vi.mocked(bridgeManager.doctor).mockResolvedValueOnce({ exitCode: 1, error: 'unexpected failure' });

    await manager.init();
    await vi.waitFor(() => expect(wslcProvider.updateStatus).toHaveBeenCalledWith('error'));

    expect(wslcProvider.registerInstallation).not.toHaveBeenCalled();
    expect(wslcProvider.registerUpdate).not.toHaveBeenCalled();
    expect(bridgeManager.start).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith('WSL Containers prerequisites check failed', 'unexpected failure');
  });

  test('publishes the prerequisite status even when the bridge cannot be stopped', async () => {
    vi.mocked(bridgeManager.doctor).mockResolvedValueOnce({ exitCode: 6, error: 'guest Docker API unavailable' });
    vi.mocked(bridgeManager.stop).mockRejectedValueOnce(new Error('bridge did not exit'));

    await manager.init();
    await vi.waitFor(() => expect(bridgeManager.stop).toHaveBeenCalledOnce());

    expect(wslcProvider.updateStatus).toHaveBeenCalledWith('stopped');
  });

  test('sets provider error when the doctor cannot run', async () => {
    const doctorError = new Error('WSL Containers bridge executable is missing');
    vi.mocked(bridgeManager.doctor).mockRejectedValueOnce(doctorError);

    await manager.init();
    await vi.waitFor(() => expect(wslcProvider.updateStatus).toHaveBeenCalledWith('error'));

    expect(bridgeManager.start).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith('WSL Containers prerequisites could not be checked', doctorError);
  });

  test('refreshes bridge health without registering a duplicate connection', async () => {
    await startProviderAndWaitForConnection();

    await manager.updateContainerSystemStatus(wslcProvider);

    expect(bridgeManager.ping).toHaveBeenCalledTimes(2);
    expect(bridgeManager.doctor).toHaveBeenCalledOnce();
    expect(wslcProvider.registerContainerProviderConnection).toHaveBeenCalledOnce();
  });

  test('restarts the bridge when the health check fails', async () => {
    await startProviderAndWaitForConnection();
    vi.mocked(bridgeManager.ping).mockRejectedValueOnce(new Error('ping failed'));

    await manager.updateContainerSystemStatus(wslcProvider);

    expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
    expect(bridgeManager.stop).toHaveBeenCalledOnce();
    expect(bridgeManager.start).toHaveBeenCalledTimes(2);
    expect(wslcProvider.registerContainerProviderConnection).toHaveBeenCalledTimes(2);
  });

  test('cleans up the registered connection after an unexpected bridge exit', async () => {
    await startProviderAndWaitForConnection();

    unexpectedExit?.(new Error('bridge exited'));
    await vi.waitFor(() => expect(telemetryLogger.logUsage).toHaveBeenCalledWith('bridgeExited'));

    expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
    expect(bridgeManager.stop).toHaveBeenCalled();
    expect(wslcProvider.updateStatus).toHaveBeenCalledWith('installed');
    expect(extensionContext.subscriptions).not.toContain(connectionDisposable);
  });

  test('logs a bridge stop failure after an unexpected bridge exit', async () => {
    await startProviderAndWaitForConnection();
    const stopError = new Error('bridge did not exit');
    vi.mocked(bridgeManager.stop).mockRejectedValueOnce(stopError);

    unexpectedExit?.(new Error('bridge exited'));

    await vi.waitFor(() =>
      expect(console.error).toHaveBeenCalledWith(
        'WSL Containers bridge cleanup failed after an unexpected exit',
        stopError,
      ),
    );
    expect(telemetryLogger.logUsage).not.toHaveBeenCalledWith('bridgeExited');
  });

  test('does not overlap concurrent refreshes', async () => {
    await startProviderAndWaitForConnection();
    const resolvePing = deferPing();

    const firstRefresh = manager.refresh();
    await vi.waitFor(() => expect(bridgeManager.ping).toHaveBeenCalledTimes(2));
    const overlappingRefresh = manager.refresh();
    resolvePing();
    await Promise.all([firstRefresh, overlappingRefresh]);

    expect(bridgeManager.ping).toHaveBeenCalledTimes(2);
  });

  test('polls again after the refresh interval', async () => {
    await startProviderAndWaitForConnection();
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));

    await vi.advanceTimersByTimeAsync(bridgeConfiguration.refreshIntervalMs);

    await vi.waitFor(() => expect(bridgeManager.ping).toHaveBeenCalledTimes(2));
  });

  test('bounds consecutive bridge startup retries', async () => {
    vi.mocked(bridgeManager.start).mockRejectedValue(new Error('bridge startup failed'));

    await manager.init();
    await vi.waitFor(() => expect(bridgeManager.start).toHaveBeenCalledTimes(1));
    for (let attempt = 2; attempt <= bridgeConfiguration.maxConsecutiveStartupFailures; attempt += 1) {
      await vi.advanceTimersByTimeAsync(bridgeConfiguration.refreshIntervalMs);
      await vi.waitFor(() => expect(bridgeManager.start).toHaveBeenCalledTimes(attempt));
    }
    await vi.advanceTimersByTimeAsync(bridgeConfiguration.refreshIntervalMs);

    expect(bridgeManager.start).toHaveBeenCalledTimes(bridgeConfiguration.maxConsecutiveStartupFailures);
    expect(wslcProvider.updateStatus).toHaveBeenCalledWith('error');
  });

  test('stops the bridge and disposes the connection on deactivation', async () => {
    await startProviderAndWaitForConnection();

    await manager.dispose();

    expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
    expect(bridgeManager.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
