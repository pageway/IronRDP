import { loggingService } from './logging.service';
import { scanCode } from '../lib/scancodes';
import { ModifierKey } from '../enums/ModifierKey';
import { LockKey } from '../enums/LockKey';
import type { NewSessionInfo } from '../interfaces/NewSessionInfo';
import { SpecialCombination } from '../enums/SpecialCombination';
import type { ResizeEvent } from '../interfaces/ResizeEvent';
import { ScreenScale } from '../enums/ScreenScale';
import type { MousePosition } from '../interfaces/MousePosition';
import type { ClipboardData } from '../interfaces/ClipboardData';
import type { Session } from '../interfaces/Session';
import { RotationUnit } from '../interfaces/DeviceEvent';
import type { DeviceEvent } from '../interfaces/DeviceEvent';
import type { RemoteDesktopModule } from '../interfaces/RemoteDesktopModule';
import { ConfigBuilder } from './ConfigBuilder';
import type { Config } from './Config';
import type { Extension } from '../interfaces/Extension';
import { Observable } from '../lib/Observable';
import type { SessionTerminationInfo } from '../interfaces/SessionTerminationInfo';
import type { FileTransferProvider } from '../interfaces/FileTransferProvider';
import { IronErrorKind } from '../interfaces/Error';

const AUTO_RECONNECT_MAXIMUM_ATTEMPTS = 5;
const AUTO_RECONNECT_ROUND_MS = 20_000;
const AUTO_RECONNECT_RETRY_DELAY_MS = 5_000;

class SessionShutdownError extends Error {}

class AutoReconnectError extends Error {
    constructor(cause: unknown) {
        super(
            `IRON_AUTO_RECONNECT_FAILED|Automatic reconnection failed after ${AUTO_RECONNECT_MAXIMUM_ATTEMPTS} attempts`,
            {
                cause,
            },
        );
        this.name = 'AutoReconnectError';
    }
}

type OnRemoteClipboardChanged = (data: ClipboardData) => void;
type OnForceClipboardUpdate = () => void;
type OnCanvasResized = () => void;
type OnWarning = (data: string) => void;
type OnClipboardRemoteUpdate = () => void;
type OnReconnecting = (attempt: number, maximumAttempts: number) => void;
type OnReconnected = () => void;

export class RemoteDesktopService {
    private module: RemoteDesktopModule;
    private canvas?: HTMLCanvasElement;
    private keyboardUnicodeMode: boolean = false;
    private backendSupportsUnicodeKeyboardShortcuts: boolean | undefined = undefined;
    private onRemoteClipboardChanged?: OnRemoteClipboardChanged;
    private onForceClipboardUpdate?: OnForceClipboardUpdate;
    private onCanvasResized?: OnCanvasResized;
    private onWarningCallback?: OnWarning;
    private onClipboardRemoteUpdate?: OnClipboardRemoteUpdate;
    private onReconnecting?: OnReconnecting;
    private onReconnected?: OnReconnected;
    private fileTransferProvider?: FileTransferProvider;
    private connectionGeneration = 0;
    private sessionCallbackGeneration = 0;
    private cancelReconnectWait?: () => void;
    private cancelSessionRun?: () => void;
    private cursorHasOverride: boolean = false;
    private lastCursorStyle: string = 'default';
    private lastCursorStyle2x: string | null = null;
    private enableClipboard: boolean = true;
    private _autoClipboard: boolean = true;
    private requestedResize?: { width: number; height: number; scale: number | undefined };

    sessionStartedObservable: Observable<null> = new Observable();

    /// Published when the session ends: shut down, or its run() returned.
    sessionEndedObservable: Observable<null> = new Observable();

    resizeObservable: Observable<ResizeEvent> = new Observable();

    session?: Session;
    modifierKeyPressed: ModifierKey[] = [];

    mousePositionObservable: Observable<MousePosition> = new Observable();
    changeVisibilityObservable: Observable<boolean> = new Observable();
    scaleObservable: Observable<ScreenScale> = new Observable();

    constructor(module: RemoteDesktopModule) {
        this.module = module;
        loggingService.info('Web bridge initialized.');
    }

    get autoClipboard(): boolean {
        return this._autoClipboard;
    }

    // If set to false, the clipboard will not be enabled and the callbacks will not be registered to the Rust side
    setEnableClipboard(enable: boolean) {
        this.enableClipboard = enable;
    }

    // If set to true, automatic clipboard synchronization with the server is enabled.
    //
    // If set to false, then the client must invoke `PublicAPI.saveRemoteClipboardData` and
    // `PublicAPI.sendClipboardData` to write to clipboard and to send clipboard data to the server.
    setEnableAutoClipboard(enable: boolean) {
        this._autoClipboard = enable;
    }

    /// Callback to set the local clipboard content to data received from the remote.
    setOnRemoteClipboardChanged(callback: OnRemoteClipboardChanged) {
        this.onRemoteClipboardChanged = callback;
    }

    /// Callback which is called when the remote requests a forced clipboard update (e.g. on
    /// clipboard initialization sequence)
    setOnForceClipboardUpdate(callback: OnForceClipboardUpdate) {
        this.onForceClipboardUpdate = callback;
    }

    /// Callback which is called when the canvas is resized.
    setOnCanvasResized(callback: OnCanvasResized) {
        this.onCanvasResized = callback;
    }

    /// Callback which is called when the warning event is emitted.
    setOnWarningCallback(callback: OnWarning) {
        this.onWarningCallback = callback;
    }

    /// Callback which is called when the clipboard remote update event is emitted.
    setOnClipboardRemoteUpdate(callback: OnClipboardRemoteUpdate) {
        this.onClipboardRemoteUpdate = callback;
    }

    setOnReconnectingCallback(callback: OnReconnecting) {
        this.onReconnecting = callback;
    }

    setOnReconnectedCallback(callback: OnReconnected) {
        this.onReconnected = callback;
    }

    /**
     * Enable file transfer support. Must be called before connect().
     * Implicitly enables clipboard (required for file transfer protocol).
     *
     * @param provider - Protocol-specific file transfer provider (e.g., RdpFileTransferProvider)
     * @returns The same provider, for chaining
     */
    enableFileTransfer(provider: FileTransferProvider): FileTransferProvider {
        this.fileTransferProvider?.dispose();
        this.fileTransferProvider = provider;
        this.enableClipboard = true;
        return provider;
    }

    mouseIn(event: MouseEvent) {
        if (!this.session) return;
        this.syncModifier(event);
        // Release any button the session thinks is held but the browser no longer reports,
        // clearing stale state from buttons released outside the canvas (e.g. off-canvas mouseup).
        const buttonsMap: [number, number][] = [
            [1, 0], // left button
            [2, 2], // right button
            [4, 1], // middle button
        ];
        const releases = buttonsMap
            .filter(([mask]) => (event.buttons & mask) === 0)
            .map(([, buttonId]) => this.module.DeviceEvent.mouseButtonReleased(buttonId));
        if (releases.length > 0) {
            this.doTransactionFromDeviceEvents(releases);
        }
    }

    mouseOut(_event: MouseEvent) {
        this.releaseAllInputs();
    }

    focusLost() {
        this.releaseAllInputs();
    }

    sendKeyboardEvent(evt: KeyboardEvent) {
        this.sendKeyboard(evt);
    }

    shutdown() {
        // Forgotten before it's shut down, so nothing started asynchronously (a clipboard read) reaches it afterwards.
        const session = this.session;
        this.connectionGeneration++;
        this.sessionCallbackGeneration++;
        this.session = undefined;
        this.requestedResize = undefined;
        this.cancelSessionRun?.();
        this.cancelReconnectWait?.();
        this.sessionEndedObservable.publish(null);
        this.fileTransferProvider?.dispose();
        session?.shutdown();
    }

    abort() {
        this.session?.abort();
    }

    mouseButtonState(event: MouseEvent, isDown: boolean, preventDefault: boolean) {
        if (preventDefault) {
            event.preventDefault(); // prevent default behavior (context menu, etc)
        }
        const mouseFnc = isDown
            ? this.module.DeviceEvent.mouseButtonPressed
            : this.module.DeviceEvent.mouseButtonReleased;
        this.doTransactionFromDeviceEvents([mouseFnc(event.button)]);
    }

    updateMousePosition(position: MousePosition) {
        this.doTransactionFromDeviceEvents([this.module.DeviceEvent.mouseMove(position.x, position.y)]);
        this.mousePositionObservable.publish(position);
    }

    configBuilder(): ConfigBuilder {
        return new ConfigBuilder();
    }

    async connect(config: Config): Promise<NewSessionInfo> {
        this.requestedResize = undefined;
        const generation = ++this.connectionGeneration;
        const session = await this.createSessionBuilder(config).connect();
        if (generation !== this.connectionGeneration) {
            session.shutdown();
            throw new SessionShutdownError();
        }
        this.activateSession(session);

        return {
            sessionId: 0,
            initialDesktopSize: session.desktopSize(),
            websocketPort: 0,
            run: () => this.runSession(session, config, generation),
        };
    }

    private createSessionBuilder(config: Config, previousSession?: Session) {
        const sessionBuilder = new this.module.SessionBuilder();
        const callbackGeneration = ++this.sessionCallbackGeneration;

        sessionBuilder.proxyAddress(config.proxyAddress);
        sessionBuilder.webSocketProtocols(config.webSocketProtocols ?? []);
        sessionBuilder.destination(config.destination);
        sessionBuilder.serverDomain(config.serverDomain);
        sessionBuilder.password(config.password);
        sessionBuilder.authToken(config.authToken);
        sessionBuilder.username(config.username);
        sessionBuilder.renderCanvas(this.canvas!);
        sessionBuilder.setCursorStyleCallbackContext(this);
        sessionBuilder.setCursorStyleCallback(this.setCursorStyleCallback);

        config.extensions.forEach((extension) => {
            sessionBuilder.extension(extension);
        });

        if (previousSession) {
            sessionBuilder.autoReconnectCookie(previousSession);
        }
        if (this.onRemoteClipboardChanged != null && this.enableClipboard) {
            sessionBuilder.remoteClipboardChangedCallback((data) => {
                if (callbackGeneration === this.sessionCallbackGeneration) {
                    this.onRemoteClipboardChanged?.(data);
                }
            });
        }
        if (this.onForceClipboardUpdate != null && this.enableClipboard) {
            sessionBuilder.forceClipboardUpdateCallback(() => {
                if (callbackGeneration === this.sessionCallbackGeneration) {
                    this.onForceClipboardUpdate?.();
                }
            });
        }
        if (this.fileTransferProvider != null && this.enableClipboard) {
            for (const ext of this.fileTransferProvider.getBuilderExtensions()) {
                sessionBuilder.extension(ext);
            }
        }
        if (this.onCanvasResized != null) {
            sessionBuilder.canvasResizedCallback(this.onCanvasResized);
        }

        if (config.desktopSize != null) {
            sessionBuilder.desktopSize(
                new this.module.DesktopSize(config.desktopSize.width, config.desktopSize.height),
            );
        }

        return sessionBuilder;
    }

    private activateSession(session: Session) {
        this.session = session;
        this.backendSupportsUnicodeKeyboardShortcuts = undefined;
        this.fileTransferProvider?.setSession(session);
        this.resizeObservable.publish({
            desktopSize: session.desktopSize(),
            sessionId: 0,
        });
        if (this.requestedResize) {
            const { width, height, scale } = this.requestedResize;
            session.resize(width, height, scale);
        }
        this.sessionStartedObservable.publish(null);
    }

    private async runSession(
        initialSession: Session,
        config: Config,
        generation: number,
    ): Promise<SessionTerminationInfo> {
        let cancel!: () => void;
        const cancelled = new Promise<never>((_, reject) => {
            cancel = () => reject(new SessionShutdownError());
        });
        this.cancelSessionRun = cancel;

        try {
            return await Promise.race([this.runSessionWithReconnect(initialSession, config, generation), cancelled]);
        } finally {
            if (this.cancelSessionRun === cancel) {
                this.cancelSessionRun = undefined;
            }
        }
    }

    private async runSessionWithReconnect(
        initialSession: Session,
        config: Config,
        generation: number,
    ): Promise<SessionTerminationInfo> {
        let session = initialSession;
        let reconnectAttempt = 0;

        try {
            while (true) {
                try {
                    loggingService.info(reconnectAttempt === 0 ? 'Starting the session.' : 'Resuming the session.');
                    return await session.run();
                } catch (error) {
                    if (
                        generation !== this.connectionGeneration ||
                        this.session !== session ||
                        !this.isTransportError(error) ||
                        !session.hasAutoReconnectCookie()
                    ) {
                        throw error;
                    }

                    console.info('[IronRDP] Transport interrupted; starting automatic reconnect.');
                    this.session = undefined;
                    this.sessionCallbackGeneration++;
                    this.sessionEndedObservable.publish(null);

                    let reconnectError = error;
                    reconnectRounds: while (reconnectAttempt < AUTO_RECONNECT_MAXIMUM_ATTEMPTS) {
                        reconnectAttempt++;
                        this.onReconnecting?.(reconnectAttempt, AUTO_RECONNECT_MAXIMUM_ATTEMPTS);
                        const reconnectRoundDeadline = Date.now() + AUTO_RECONNECT_ROUND_MS;

                        while (Date.now() < reconnectRoundDeadline) {
                            this.ensureConnectionActive(generation);

                            try {
                                const nextSession = await this.createSessionBuilder(config, session).connect();
                                if (generation !== this.connectionGeneration) {
                                    nextSession.shutdown();
                                    throw new SessionShutdownError();
                                }
                                session = nextSession;
                                this.activateSession(session);
                                this.onReconnected?.();
                                reconnectAttempt = 0;
                                break reconnectRounds;
                            } catch (error) {
                                this.ensureConnectionActive(generation);
                                if (error instanceof SessionShutdownError) {
                                    throw error;
                                }
                                reconnectError = error;
                            }

                            const remainingRoundMs = reconnectRoundDeadline - Date.now();
                            if (remainingRoundMs <= 0) {
                                break;
                            }
                            await this.waitForReconnect(Math.min(AUTO_RECONNECT_RETRY_DELAY_MS, remainingRoundMs));
                            this.ensureConnectionActive(generation);
                        }
                    }

                    if (reconnectAttempt !== 0) {
                        console.warn('[IronRDP] Automatic reconnect attempts exhausted.');
                        throw new AutoReconnectError(reconnectError);
                    }
                }
            }
        } finally {
            if (generation === this.connectionGeneration) {
                this.session = undefined;
                this.sessionCallbackGeneration++;
                this.sessionEndedObservable.publish(null);
                this.setVisibility(false);
            }
        }
    }

    private isTransportError(error: unknown): boolean {
        return (
            typeof error === 'object' &&
            error !== null &&
            'kind' in error &&
            typeof error.kind === 'function' &&
            error.kind() === IronErrorKind.Transport
        );
    }

    private ensureConnectionActive(generation: number) {
        if (generation !== this.connectionGeneration) {
            throw new SessionShutdownError();
        }
    }

    private waitForReconnect(delayMs: number): Promise<void> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.cancelReconnectWait = undefined;
                resolve();
            }, delayMs);
            this.cancelReconnectWait = () => {
                clearTimeout(timer);
                this.cancelReconnectWait = undefined;
                reject(new SessionShutdownError());
            };
        });
    }

    sendSpecialCombination(specialCombination: SpecialCombination): void {
        switch (specialCombination) {
            case SpecialCombination.CTRL_ALT_DEL:
                this.ctrlAltDel();
                break;
            case SpecialCombination.META:
                this.sendMeta();
                break;
            case SpecialCombination.CTRL_C:
                this.sendCtrlC();
                break;
            case SpecialCombination.CTRL_V:
                this.sendCtrlV();
                break;
        }
    }

    rotation_unit_from_wheel_event(event: WheelEvent): RotationUnit {
        switch (event.deltaMode) {
            case event.DOM_DELTA_PIXEL:
                return RotationUnit.Pixel;
            case event.DOM_DELTA_LINE:
                return RotationUnit.Line;
            case event.DOM_DELTA_PAGE:
                return RotationUnit.Page;
            default:
                return RotationUnit.Pixel;
        }
    }

    mouseWheel(event: WheelEvent) {
        const vertical = event.deltaY !== 0;
        const rotation = vertical ? event.deltaY : event.deltaX;
        const rotation_unit = this.rotation_unit_from_wheel_event(event);

        this.doTransactionFromDeviceEvents([
            this.module.DeviceEvent.wheelRotations(vertical, -rotation, rotation_unit),
        ]);
    }

    emitWarningEvent(data: string): void {
        this.onWarningCallback?.(data);
    }

    emitClipboardRemoteUpdateEvent(): void {
        this.onClipboardRemoteUpdate?.();
    }

    setVisibility(state: boolean) {
        this.changeVisibilityObservable.publish(state);
    }

    setScale(scale: ScreenScale) {
        this.scaleObservable.publish(scale);
    }

    setCanvas(canvas: HTMLCanvasElement) {
        this.canvas = canvas;
    }

    resizeDynamic(width: number, height: number, scale?: number) {
        this.requestedResize = { width, height, scale };
        this.session?.resize(width, height, scale);
    }

    /// Triggered by the browser when local clipboard is updated. Clipboard backend should
    /// cache the content and send it to the server when it is requested.
    onClipboardChanged(data: ClipboardData): Promise<void> {
        const onClipboardChangedPromise = async () => {
            await this.session?.onClipboardPaste(data);
        };
        return onClipboardChangedPromise();
    }

    onClipboardChangedEmpty(): Promise<void> {
        const onClipboardChangedPromise = async () => {
            await this.session?.onClipboardPaste(new this.module.ClipboardData());
        };
        return onClipboardChangedPromise();
    }

    setKeyboardUnicodeMode(use_unicode: boolean) {
        this.keyboardUnicodeMode = use_unicode;
    }

    setCursorStyleOverride(style: string | null) {
        if (style == null) {
            this.cursorHasOverride = false;
            this.applyCursorStyle();
        } else {
            this.canvas!.style.cursor = style;
            this.cursorHasOverride = true;
        }
    }

    invokeExtension(ext: Extension): unknown {
        return this.session?.invokeExtension(ext);
    }

    private releaseAllInputs() {
        this.session?.releaseAllInputs();
    }

    private supportsUnicodeKeyboardShortcuts(): boolean {
        // Use cached value to reduce FFI calls
        if (this.backendSupportsUnicodeKeyboardShortcuts !== undefined) {
            return this.backendSupportsUnicodeKeyboardShortcuts;
        }

        if (this.session?.supportsUnicodeKeyboardShortcuts) {
            this.backendSupportsUnicodeKeyboardShortcuts = this.session?.supportsUnicodeKeyboardShortcuts();
            return this.backendSupportsUnicodeKeyboardShortcuts;
        }

        // By default we use unicode keyboard shortcuts for backends
        return true;
    }

    private sendKeyboard(evt: KeyboardEvent) {
        evt.preventDefault();

        let keyEvent;
        let unicodeEvent;

        if (evt.type === 'keydown') {
            keyEvent = this.module.DeviceEvent.keyPressed;
            unicodeEvent = this.module.DeviceEvent.unicodePressed;
        } else if (evt.type === 'keyup') {
            keyEvent = this.module.DeviceEvent.keyReleased;
            unicodeEvent = this.module.DeviceEvent.unicodeReleased;
        }

        let sendAsUnicode = true;

        if (!this.supportsUnicodeKeyboardShortcuts()) {
            for (const modifier of ['Alt', 'Control', 'Meta', 'AltGraph', 'OS']) {
                if (evt.getModifierState(modifier)) {
                    sendAsUnicode = false;
                    break;
                }
            }
        }

        const isModifierKey = evt.code in ModifierKey;
        const isLockKey = evt.code in LockKey;

        if (isModifierKey) {
            this.updateModifierKeyState(evt);
        }

        if (isLockKey) {
            this.syncModifier(evt);
        }

        if (!evt.repeat || (!isModifierKey && !isLockKey)) {
            const keyScanCode = scanCode(evt.code);
            const unknownScanCode = Number.isNaN(keyScanCode);

            if (!this.keyboardUnicodeMode && keyEvent && !unknownScanCode) {
                this.doTransactionFromDeviceEvents([keyEvent(keyScanCode)]);
                return;
            }

            if (this.keyboardUnicodeMode && unicodeEvent && keyEvent) {
                // `Dead` and `Unidentified` keys should be ignored
                if (['Dead', 'Unidentified'].indexOf(evt.key) != -1) {
                    return;
                }

                const keyCode = scanCode(evt.key);
                const isUnicodeCharacter = Number.isNaN(keyCode) && evt.key.length === 1 && !isModifierKey;

                if (isUnicodeCharacter && sendAsUnicode) {
                    this.doTransactionFromDeviceEvents([unicodeEvent(evt.key)]);
                } else if (!unknownScanCode) {
                    // Use scancode instead of key code for non-unicode character values
                    this.doTransactionFromDeviceEvents([keyEvent(keyScanCode)]);
                }
                return;
            }
        }
    }

    private setCursorStyleCallback(
        style: string,
        data: string | undefined,
        hotspotX: number | undefined,
        hotspotY: number | undefined,
        data2x: string | undefined,
    ) {
        let cssStyle;
        let cssStyle2x = null;

        switch (style) {
            case 'hidden': {
                cssStyle = 'none';
                break;
            }
            case 'default': {
                cssStyle = 'default';
                break;
            }
            case 'url': {
                if (data == undefined || hotspotX == undefined || hotspotY == undefined) {
                    console.error('Invalid custom cursor parameters.');
                    return;
                }

                // IMPORTANT: We need to make proxy `Image` object to actually load the image and
                // make it usable for CSS property. Without this proxy object, URL will be rejected.
                const image = new Image();
                image.src = data;

                const rounded_hotspot_x = Math.round(hotspotX);
                const rounded_hotspot_y = Math.round(hotspotY);
                const hotspot = `${rounded_hotspot_x} ${rounded_hotspot_y}`;

                cssStyle = `url(${data}) ${hotspot}, default`;

                if (data2x != undefined) {
                    const image2x = new Image();
                    image2x.src = data2x;

                    // The browser draws the image matching the screen's pixel density, so a 2x image is drawn
                    // at its own resolution instead of being enlarged from the 1x one.
                    cssStyle2x = `image-set(url(${data}) 1x, url(${data2x}) 2x) ${hotspot}, default`;
                }

                break;
            }
            default: {
                console.error(`Unsupported cursor style: ${style}.`);
                return;
            }
        }

        this.lastCursorStyle = cssStyle;
        this.lastCursorStyle2x = cssStyle2x;

        if (!this.cursorHasOverride) {
            this.applyCursorStyle();
        }
    }

    private applyCursorStyle() {
        const canvas = this.canvas!;
        canvas.style.cursor = this.lastCursorStyle;
        // A browser that cannot parse image-set() ignores this assignment and keeps the cursor above.
        if (this.lastCursorStyle2x != null) {
            canvas.style.cursor = this.lastCursorStyle2x;
        }
    }

    private syncModifier(evt: KeyboardEvent | MouseEvent): void {
        const syncCapsLockActive = evt.getModifierState(LockKey.CAPS_LOCK);
        const syncNumsLockActive = evt.getModifierState(LockKey.NUM_LOCK);
        const syncScrollLockActive = evt.getModifierState(LockKey.SCROLL_LOCK);
        const syncKanaModeActive = evt.getModifierState(LockKey.KANA_MODE);

        this.session?.synchronizeLockKeys(
            syncScrollLockActive,
            syncNumsLockActive,
            syncCapsLockActive,
            syncKanaModeActive,
        );
    }

    private updateModifierKeyState(evt: KeyboardEvent) {
        const modKey: ModifierKey = ModifierKey[evt.code as keyof typeof ModifierKey];

        if (this.modifierKeyPressed.indexOf(modKey) === -1) {
            this.modifierKeyPressed.push(modKey);
        } else if (evt.type === 'keyup') {
            this.modifierKeyPressed.splice(this.modifierKeyPressed.indexOf(modKey), 1);
        }
    }

    private doTransactionFromDeviceEvents(deviceEvents: DeviceEvent[]) {
        const transaction = new this.module.InputTransaction();
        deviceEvents.forEach((event) => transaction.addEvent(event));
        this.session?.applyInputs(transaction);
    }

    private ctrlAltDel() {
        const ctrl = parseInt('0x001D', 16);
        const alt = parseInt('0x0038', 16);
        const suppr = parseInt('0xE053', 16);

        this.doTransactionFromDeviceEvents([
            this.module.DeviceEvent.keyPressed(ctrl),
            this.module.DeviceEvent.keyPressed(alt),
            this.module.DeviceEvent.keyPressed(suppr),
            this.module.DeviceEvent.keyReleased(ctrl),
            this.module.DeviceEvent.keyReleased(alt),
            this.module.DeviceEvent.keyReleased(suppr),
        ]);
    }

    private sendMeta() {
        const meta = parseInt('0xE05B', 16);

        this.doTransactionFromDeviceEvents([
            this.module.DeviceEvent.keyPressed(meta),
            this.module.DeviceEvent.keyReleased(meta),
        ]);
    }

    private sendCtrlC() {
        const ctrl = parseInt('0x001D', 16);
        const c = parseInt('0x002E', 16);

        this.doTransactionFromDeviceEvents([
            this.module.DeviceEvent.keyPressed(ctrl),
            this.module.DeviceEvent.keyPressed(c),
            this.module.DeviceEvent.keyReleased(c),
            this.module.DeviceEvent.keyReleased(ctrl),
        ]);
    }

    private sendCtrlV() {
        const ctrl = parseInt('0x001D', 16);
        const v = parseInt('0x002F', 16);

        this.doTransactionFromDeviceEvents([
            this.module.DeviceEvent.keyPressed(ctrl),
            this.module.DeviceEvent.keyPressed(v),
            this.module.DeviceEvent.keyReleased(v),
            this.module.DeviceEvent.keyReleased(ctrl),
        ]);
    }
}
