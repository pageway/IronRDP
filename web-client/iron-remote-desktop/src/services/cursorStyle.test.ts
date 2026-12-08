import { describe, it, expect, beforeEach, vi } from 'vitest';
import { RemoteDesktopService } from './remote-desktop.service';
import type { RemoteDesktopModule } from '../interfaces/RemoteDesktopModule';

/**
 * The server's pointer is offered at two densities: the size it has on screen in CSS pixels, and the same cursor at
 * twice the bitmap density for screens that draw two device pixels per CSS pixel. The browser picks the image matching
 * the screen, so the dense one is drawn at its own resolution instead of being enlarged from the small one.
 *
 * A browser that cannot parse image-set() must keep the 1x cursor, including when an override ends.
 */

const IMAGE_1X = 'data:image/png;base64,AAAA';
const IMAGE_2X = 'data:image/png;base64,BBBB';

function createMockModule(): RemoteDesktopModule {
    return {
        SessionBuilder: class {} as unknown as RemoteDesktopModule['SessionBuilder'],
        DesktopSize: class {} as unknown as RemoteDesktopModule['DesktopSize'],
        InputTransaction: class {} as unknown as RemoteDesktopModule['InputTransaction'],
        ClipboardData: class {} as unknown as RemoteDesktopModule['ClipboardData'],
        DeviceEvent: {} as unknown as RemoteDesktopModule['DeviceEvent'],
    };
}

/// A canvas whose style keeps every value the browser accepts; `acceptsImageSet` stands for the browser's parser.
function createCanvas(acceptsImageSet: boolean) {
    const assigned: string[] = [];
    let current = '';
    const canvas = {
        style: {
            get cursor() {
                return current;
            },
            set cursor(value: string) {
                assigned.push(value);
                if (!acceptsImageSet && value.includes('image-set(')) {
                    return;
                }
                current = value;
            },
        },
    } as unknown as HTMLCanvasElement;
    return { canvas, assigned, current: () => current };
}

type CursorCallback = (
    kind: string,
    data: string | undefined,
    hotspotX: number | undefined,
    hotspotY: number | undefined,
    data2x: string | undefined,
) => void;

function showCursor(service: RemoteDesktopService, ...args: Parameters<CursorCallback>) {
    (service as unknown as { setCursorStyleCallback: CursorCallback }).setCursorStyleCallback(...args);
}

const URL_1X = `url(${IMAGE_1X}) 2 7, default`;
const URL_IMAGE_SET = `image-set(url(${IMAGE_1X}) 1x, url(${IMAGE_2X}) 2x) 2 7, default`;

describe('cursor style', () => {
    let service: RemoteDesktopService;

    beforeEach(() => {
        vi.clearAllMocks();
        service = new RemoteDesktopService(createMockModule());
    });

    it('offers both densities to a browser that parses image-set', () => {
        const { canvas, assigned, current } = createCanvas(true);
        service.setCanvas(canvas);

        showCursor(service, 'url', IMAGE_1X, 2, 7, IMAGE_2X);

        expect(assigned).toEqual([URL_1X, URL_IMAGE_SET]);
        expect(current()).toBe(URL_IMAGE_SET);
    });

    it('keeps the 1x cursor where image-set is not parsed', () => {
        const { canvas, current } = createCanvas(false);
        service.setCanvas(canvas);

        showCursor(service, 'url', IMAGE_1X, 2, 7, IMAGE_2X);

        expect(current()).toBe(URL_1X);
    });

    it('uses the 1x cursor alone when there is no denser image', () => {
        const { canvas, assigned, current } = createCanvas(true);
        service.setCanvas(canvas);

        showCursor(service, 'url', IMAGE_1X, 2, 7, undefined);

        expect(assigned).toEqual([URL_1X]);
        expect(current()).toBe(URL_1X);
    });

    it('restores the cursor of the screen density after an override', () => {
        const { canvas, current } = createCanvas(true);
        service.setCanvas(canvas);
        showCursor(service, 'url', IMAGE_1X, 2, 7, IMAGE_2X);

        service.setCursorStyleOverride('crosshair');
        expect(current()).toBe('crosshair');
        service.setCursorStyleOverride(null);

        expect(current()).toBe(URL_IMAGE_SET);
    });

    it('restores the 1x cursor after an override where image-set is not parsed', () => {
        const { canvas, current } = createCanvas(false);
        service.setCanvas(canvas);
        showCursor(service, 'url', IMAGE_1X, 2, 7, IMAGE_2X);

        service.setCursorStyleOverride('crosshair');
        service.setCursorStyleOverride(null);

        expect(current()).toBe(URL_1X);
    });

    it('does not keep a denser image once the cursor is no longer a bitmap', () => {
        const { canvas, current } = createCanvas(true);
        service.setCanvas(canvas);
        showCursor(service, 'url', IMAGE_1X, 2, 7, IMAGE_2X);

        showCursor(service, 'default', undefined, undefined, undefined, undefined);
        service.setCursorStyleOverride('crosshair');
        service.setCursorStyleOverride(null);

        expect(current()).toBe('default');
    });
});
