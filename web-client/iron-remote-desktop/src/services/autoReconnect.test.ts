import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteDesktopService } from './remote-desktop.service';
import { ConfigBuilder } from './ConfigBuilder';
import { IronErrorKind } from '../interfaces/Error';
import type { RemoteDesktopModule } from '../interfaces/RemoteDesktopModule';
import type { Session } from '../interfaces/Session';
import type { SessionTerminationInfo } from '../interfaces/SessionTerminationInfo';
import type { ClipboardData } from '../interfaces/ClipboardData';

const transportError = { kind: () => IronErrorKind.Transport };
const ended = { reason: () => 'ended' } as SessionTerminationInfo;

function mockSession(run: () => Promise<SessionTerminationInfo>, hasCookie = true) {
    return {
        run: vi.fn(run),
        desktopSize: () => ({ width: 800, height: 600 }),
        hasAutoReconnectCookie: () => hasCookie,
        shutdown: vi.fn(),
        releaseAllInputs: vi.fn(),
    } as unknown as Session;
}

function mockModule(connections: Array<Session | unknown>) {
    const builders: Array<{
        connect: ReturnType<typeof vi.fn>;
        autoReconnectCookie: ReturnType<typeof vi.fn>;
        clipboardCallback?: (data: ClipboardData) => void;
    }> = [];

    class SessionBuilder {
        constructor() {
            const record: (typeof builders)[number] = {
                connect: vi.fn(async () => {
                    const connection = await connections.shift();
                    if (connection && typeof connection === 'object' && 'run' in connection) {
                        return connection;
                    }
                    throw connection;
                }),
                autoReconnectCookie: vi.fn(),
            };
            const builder = new Proxy(record, {
                get(target, property: string) {
                    if (property in target) {
                        const value = target[property as keyof typeof target];
                        return typeof value === 'function' ? value.bind(target) : value;
                    }
                    if (property === 'remoteClipboardChangedCallback') {
                        return (callback: (data: ClipboardData) => void) => {
                            target.clipboardCallback = callback;
                            return builder;
                        };
                    }
                    return () => builder;
                },
            });
            builders.push(record);
            record.autoReconnectCookie.mockReturnValue(builder);
            return builder;
        }
    }

    return {
        module: {
            SessionBuilder,
            DesktopSize: class {
                constructor(
                    public width: number,
                    public height: number,
                ) {}
            },
        } as unknown as RemoteDesktopModule,
        builders,
    };
}

function config() {
    return new ConfigBuilder()
        .withDestination('host:3389')
        .withProxyAddress('ws://proxy')
        .withAuthToken('token')
        .build();
}

async function start(module: RemoteDesktopModule) {
    const service = new RemoteDesktopService(module);
    service.setCanvas(document.createElement('canvas'));
    const info = await service.connect(config());
    return { service, running: info.run() };
}

describe('automatic reconnect', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('inherits the cookie internally and activates the recovered session', async () => {
        const first = mockSession(async () => {
            throw transportError;
        });
        const second = mockSession(async () => ended);
        const { module, builders } = mockModule([first, second]);
        const service = new RemoteDesktopService(module);
        service.setCanvas(document.createElement('canvas'));
        const reconnecting = vi.fn();
        const reconnected = vi.fn();
        service.setOnReconnectingCallback(reconnecting);
        service.setOnReconnectedCallback(reconnected);
        const started = vi.fn();
        const endedCallback = vi.fn();
        service.sessionStartedObservable.subscribe(started);
        service.sessionEndedObservable.subscribe(endedCallback);

        const running = (await service.connect(config())).run();
        await vi.advanceTimersByTimeAsync(1000);

        await expect(running).resolves.toBe(ended);
        expect(builders).toHaveLength(2);
        expect(builders[1].autoReconnectCookie).toHaveBeenCalledWith(first);
        expect(second.run).toHaveBeenCalledOnce();
        expect(reconnecting).toHaveBeenCalledWith(1, 20);
        expect(reconnected).toHaveBeenCalledOnce();
        expect(started).toHaveBeenCalledTimes(2);
        expect(endedCallback).toHaveBeenCalledTimes(2);
        expect(service.session).toBeUndefined();
    });

    it('does not reconnect without a cookie or for a non-transport error', async () => {
        for (const [hasCookie, error] of [
            [false, transportError],
            [true, { kind: () => IronErrorKind.General }],
        ] as Array<[boolean, unknown]>) {
            const first = mockSession(async () => {
                throw error;
            }, hasCookie);
            const { module, builders } = mockModule([first]);
            const { running } = await start(module);

            await expect(running).rejects.toBe(error);
            expect(builders).toHaveLength(1);
        }
    });

    it('does not reconnect after an active session is shut down', async () => {
        let finish!: (info: SessionTerminationInfo) => void;
        const first = mockSession(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        const { module, builders } = mockModule([first]);
        const { service, running } = await start(module);

        service.shutdown();
        expect(first.shutdown).toHaveBeenCalledOnce();
        expect(builders).toHaveLength(1);

        finish(ended);
        await expect(running).resolves.toBe(ended);
        expect(builders).toHaveLength(1);
    });

    it('cancels a pending reconnect wait when shut down', async () => {
        const first = mockSession(async () => {
            throw transportError;
        });
        const { module, builders } = mockModule([first]);
        const { service, running } = await start(module);
        await vi.advanceTimersByTimeAsync(0);

        service.shutdown();

        await expect(running).rejects.toThrow();
        expect(builders).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('does not start another retry when shut down during a reconnect attempt', async () => {
        const first = mockSession(async () => {
            throw transportError;
        });
        let rejectReconnect!: (error: Error) => void;
        const pendingReconnect = new Promise<Session>((_, reject) => {
            rejectReconnect = reject;
        });
        const { module, builders } = mockModule([first, pendingReconnect]);
        const service = new RemoteDesktopService(module);
        service.setCanvas(document.createElement('canvas'));
        const reconnecting = vi.fn();
        service.setOnReconnectingCallback(reconnecting);

        const running = (await service.connect(config())).run();
        await vi.advanceTimersByTimeAsync(1000);
        expect(builders).toHaveLength(2);

        service.shutdown();
        const rejection = expect(running).rejects.toThrow();
        rejectReconnect(new Error('offline'));
        await rejection;

        expect(reconnecting).toHaveBeenCalledTimes(1);
        expect(reconnecting).toHaveBeenCalledWith(1, 20);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('stops after twenty failed reconnect attempts', async () => {
        const first = mockSession(async () => {
            throw transportError;
        });
        const connectError = new Error('offline');
        const { module, builders } = mockModule([first, ...Array(20).fill(connectError)]);
        const service = new RemoteDesktopService(module);
        service.setCanvas(document.createElement('canvas'));
        const reconnecting = vi.fn();
        service.setOnReconnectingCallback(reconnecting);

        const running = (await service.connect(config())).run();
        const rejection = expect(running).rejects.toBe(connectError);
        await vi.advanceTimersByTimeAsync(20_000);

        await rejection;
        expect(builders).toHaveLength(21);
        expect(reconnecting).toHaveBeenCalledTimes(20);
        expect(reconnecting).toHaveBeenLastCalledWith(20, 20);
    });

    it('drops late callbacks from the previous session', async () => {
        let finishSecond!: (info: SessionTerminationInfo) => void;
        const first = mockSession(async () => {
            throw transportError;
        });
        const second = mockSession(
            () =>
                new Promise((resolve) => {
                    finishSecond = resolve;
                }),
        );
        const { module, builders } = mockModule([first, second]);
        const service = new RemoteDesktopService(module);
        service.setCanvas(document.createElement('canvas'));
        const clipboardChanged = vi.fn();
        service.setOnRemoteClipboardChanged(clipboardChanged);
        const running = (await service.connect(config())).run();
        await vi.advanceTimersByTimeAsync(1000);

        builders[0].clipboardCallback?.({} as ClipboardData);
        expect(clipboardChanged).not.toHaveBeenCalled();
        builders[1].clipboardCallback?.({} as ClipboardData);
        expect(clipboardChanged).toHaveBeenCalledOnce();

        finishSecond(ended);
        await expect(running).resolves.toBe(ended);
    });
});
