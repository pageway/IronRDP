import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RemoteDesktopService } from './remote-desktop.service';
import { ClipboardService } from './clipboard.service';
import type { RemoteDesktopModule } from '../interfaces/RemoteDesktopModule';
import type { ClipboardData } from '../interfaces/ClipboardData';
import { ConfigBuilder } from './ConfigBuilder';

/**
 * Clipboard monitoring and the clipboard write that waits for focus belong to each component. A page can show
 * several sessions; destroying one of them used to stop monitoring for all of them (a shared "destroyed" store),
 * and writes queued by any of them ran on the next focus (a shared queue).
 */

function textData(text: string): ClipboardData {
    return {
        items: () => [{ mimeType: () => 'text/plain', value: () => text }],
        isEmpty: () => false,
    } as unknown as ClipboardData;
}

const module = {
    ClipboardData: class {
        addText() {}
        addBinary() {}
        isEmpty() {
            return false;
        }
    },
} as unknown as RemoteDesktopModule;

async function started(): Promise<{ service: RemoteDesktopService; clipboard: ClipboardService }> {
    const service = new RemoteDesktopService(module);
    const clipboard = new ClipboardService(service, module);
    await clipboard.initClipboard();
    service.sessionStartedObservable.publish(null);
    return { service, clipboard };
}

// What the service hands a clipboard update from the server to (the auto-mode callback ClipboardService installed).
function remoteCopies(service: RemoteDesktopService, text: string) {
    (service as unknown as { onRemoteClipboardChanged: (data: ClipboardData) => void }).onRemoteClipboardChanged(
        textData(text),
    );
}

// Lets pending promises (clipboard reads and writes) settle; timers are fake.
const tick = () => vi.advanceTimersByTimeAsync(1);

describe('clipboard lifecycle', () => {
    let focused: boolean;
    let written: string[];
    let reads: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        focused = true;
        written = [];
        reads = vi.fn(async () => []);
        vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
        vi.stubGlobal('isSecureContext', true);
        // jsdom's Blob can't be read back; the service only wraps the text in one.
        vi.stubGlobal(
            'Blob',
            class {
                constructor(readonly parts: string[]) {}
            },
        );
        vi.stubGlobal(
            'ClipboardItem',
            class {
                constructor(readonly items: Record<string, { parts: string[] }>) {}
            },
        );
        vi.stubGlobal('navigator', {
            ...navigator,
            clipboard: {
                read: reads,
                write: vi.fn(async ([item]: [{ items: Record<string, { parts: string[] }> }]) => {
                    written.push(item.items['text/plain'].parts[0]);
                }),
                readText: vi.fn(),
                writeText: vi.fn(),
            },
            permissions: { query: vi.fn(async () => ({ state: 'granted' })) },
        });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('keeps monitoring one session when another component is disposed', async () => {
        const one = await started();
        const two = await started();

        two.clipboard.dispose();
        reads.mockClear();
        await vi.advanceTimersByTimeAsync(500);

        // Only the remaining session polls: about once per 100 ms.
        expect(reads.mock.calls.length).toBeGreaterThanOrEqual(3);
        expect(reads.mock.calls.length).toBeLessThanOrEqual(6);
        one.clipboard.dispose();
    });

    it('stops monitoring when the session ends, and starts again with the next one', async () => {
        const { service, clipboard } = await started();

        service.shutdown();
        reads.mockClear();
        await vi.advanceTimersByTimeAsync(500);
        expect(reads).not.toHaveBeenCalled();

        service.sessionStartedObservable.publish(null);
        await vi.advanceTimersByTimeAsync(500);
        expect(reads).toHaveBeenCalled();
        clipboard.dispose();
    });

    it('stops monitoring when the session ends on its own', async () => {
        let endSession!: () => void;
        const session = {
            desktopSize: () => ({ width: 800, height: 600 }),
            run: () =>
                new Promise((resolve) => {
                    endSession = () => resolve({ reason: () => 'ended' });
                }),
            shutdown: vi.fn(),
            releaseAllInputs: vi.fn(),
            invokeExtension: vi.fn(),
        };
        // A session builder whose setters all return it, and whose connect() gives the session above.
        const connecting = {
            ...module,
            SessionBuilder: class {
                constructor() {
                    const builder: object = new Proxy(this, {
                        get: (_target, name: string) => (name === 'connect' ? async () => session : () => builder),
                    });
                    return builder;
                }
            },
            DesktopSize: class {
                constructor(
                    public width: number,
                    public height: number,
                ) {}
            },
        } as unknown as RemoteDesktopModule;
        const service = new RemoteDesktopService(connecting);
        service.setCanvas(document.createElement('canvas'));
        const clipboard = new ClipboardService(service, connecting);
        await clipboard.initClipboard();
        const config = new ConfigBuilder()
            .withDestination('host:3389')
            .withProxyAddress('ws://proxy')
            .withAuthToken('token')
            .build();
        const running = (await service.connect(config)).run();

        reads.mockClear();
        await vi.advanceTimersByTimeAsync(300);
        expect(reads).toHaveBeenCalled();

        endSession();
        await running;
        reads.mockClear();
        await vi.advanceTimersByTimeAsync(500);
        expect(reads).not.toHaveBeenCalled();
        clipboard.dispose();
    });

    it('writes only the latest remote clipboard once the window has the focus again', async () => {
        const { service, clipboard } = await started();

        focused = false;
        remoteCopies(service, 'first');
        remoteCopies(service, 'second');
        await tick();
        expect(written).toEqual([]);

        focused = true;
        clipboard.flushFocused();
        await tick();
        expect(written).toEqual(['second']);
        clipboard.dispose();
    });

    it('drops a waiting write when its component is disposed', async () => {
        const { service, clipboard } = await started();

        focused = false;
        remoteCopies(service, 'stale');
        clipboard.dispose();
        focused = true;
        clipboard.flushFocused();
        await tick();

        expect(written).toEqual([]);
    });

    it('keeps manual WebKit image/HTML transfers without probing the clipboard during initialization', async () => {
        vi.stubGlobal('navigator', {
            ...navigator,
            userAgent:
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
            permissions: {
                query: vi.fn(async () => {
                    throw new TypeError("'clipboard-read' is not a valid PermissionName");
                }),
            },
        });

        const service = new RemoteDesktopService(module);
        service.setEnableAutoClipboard(false);
        const setCallback = vi.spyOn(service, 'setOnRemoteClipboardChanged');
        const clipboard = new ClipboardService(service, module);
        await clipboard.initClipboard();
        service.sessionStartedObservable.publish(null);
        await vi.advanceTimersByTimeAsync(500);

        expect(reads).not.toHaveBeenCalled();

        const html = '<b>from-remote</b>';
        const image = new Uint8Array([137, 80, 78, 71]);
        const data = {
            items: () => [
                ...textData('from-remote').items(),
                { mimeType: () => 'text/html', value: () => html },
                { mimeType: () => 'image/png', value: () => image },
            ],
            isEmpty: () => false,
        } as ClipboardData;
        setCallback.mock.calls[0][0](data);
        await clipboard.saveRemoteClipboardData();
        expect(written).toEqual(['from-remote']);
        expect(navigator.clipboard.write).toHaveBeenCalledWith([
            expect.objectContaining({
                items: expect.objectContaining({
                    'text/html': expect.objectContaining({ parts: [html] }),
                    'image/png': expect.objectContaining({ parts: [image] }),
                }),
            }),
        ]);

        reads.mockResolvedValue([
            {
                types: ['text/html', 'image/png'],
                getType: async (type: string) =>
                    type === 'text/html' ? { text: async () => html } : { arrayBuffer: async () => image.buffer },
            },
        ]);
        const addText = vi.spyOn(module.ClipboardData.prototype, 'addText');
        const addBinary = vi.spyOn(module.ClipboardData.prototype, 'addBinary');
        const send = vi.spyOn(service, 'onClipboardChanged').mockResolvedValue(undefined);
        await clipboard.sendClipboardData();
        expect(reads).toHaveBeenCalledTimes(1);
        expect(addText).toHaveBeenCalledWith('text/html', html);
        expect(addBinary).toHaveBeenCalledWith('image/png', image);
        expect(send).toHaveBeenCalledTimes(1);
        clipboard.dispose();
    });

    it('downgrades WebKit automatic clipboard without probing or polling when permissions.query throws', async () => {
        vi.stubGlobal('navigator', {
            ...navigator,
            userAgent:
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
            permissions: {
                query: vi.fn(async () => {
                    throw new TypeError("'clipboard-read' is not a valid PermissionName");
                }),
            },
        });

        const service = new RemoteDesktopService(module);
        service.setEnableAutoClipboard(true);
        const clipboard = new ClipboardService(service, module);
        await clipboard.initClipboard();
        service.sessionStartedObservable.publish(null);
        await vi.advanceTimersByTimeAsync(500);

        expect(clipboard.supportsAutomaticClipboard()).toBe(false);
        expect(reads).not.toHaveBeenCalled();
        remoteCopies(service, 'from-remote');
        await clipboard.saveRemoteClipboardData();
        expect(navigator.clipboard.writeText).toHaveBeenCalledWith('from-remote');
        clipboard.dispose();
    });

    it('initializes Firefox without a trial read waiting for user activation', async () => {
        reads.mockImplementation(() => new Promise(() => {}));
        vi.stubGlobal('navigator', {
            ...navigator,
            userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0',
            permissions: {
                query: vi.fn(async () => {
                    throw new TypeError("'clipboard-read' is not a valid PermissionName");
                }),
            },
        });

        const service = new RemoteDesktopService(module);
        service.setEnableAutoClipboard(false);
        const clipboard = new ClipboardService(service, module);
        let initialized = false;
        const initializing = clipboard.initClipboard().then(() => {
            initialized = true;
        });
        await tick();

        expect(initialized).toBe(true);
        expect(clipboard.supportsAutomaticClipboard()).toBe(false);
        expect(reads).not.toHaveBeenCalled();
        await initializing;
        clipboard.dispose();
    });
});
