import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    HEX_READY_FALLBACK_MS, HEX_VIEWER_MAX_FILE_SIZE, HexEditorProvider, hexPanelRegistry, openHexFromClipboard, openHexViewerFile,
    requestHexContextCopy, resetHexClipboardMemoryForTest, validateHexViewerSelection,
} from '../hexViewer';

/**
 * Hex Viewer의 **실제 진입점**을 실행하는 테스트 (0.6.47).
 *
 * 지금까지 Hex Viewer 테스트는 순수 함수(`buildHexViewerHtml`)만 불렀다.
 * `openHexViewerFile` — 파일 크기 검사, 패널 생성, HTML 주입, 데이터 전송이
 * 모두 그 안에 있다 — 은 **어느 테스트도 실행하지 않았다**. Memory Map 만
 * `panelRegistry` 라는 seam 을 갖고 실제 진입점을 돌리고 있었다.
 *
 * 그 공백 때문에 "HTML 설정 직후 postMessage" 구간의 결함은 재현할 하네스
 * 자체가 없었다. 여기서 그 구간을 실제로 지난다.
 */
suite('Hex Viewer 진입점 (openHexViewerFile)', () => {
    let tempDir: string;
    let originalCreateWebviewPanel: typeof vscode.window.createWebviewPanel;
    let originalShowError: typeof vscode.window.showErrorMessage;
    const shownErrors: string[] = [];
    let fallbackClock: { advance(ms: number): void; pending(): number; dispose(): void } | undefined;

    /** 가짜 패널의 폴백 타이머만 진행한다. 파일 접근·0ms 양보·브라우저 시간은 그대로 둔다. */
    function controlFallbackTime(): NonNullable<typeof fallbackClock> {
        assert.strictEqual(fallbackClock, undefined);
        assert.strictEqual(HEX_READY_FALLBACK_MS, 3000);
        const originalTimeout = global.setTimeout;
        const originalClear = global.clearTimeout;
        const timers = new Map<NodeJS.Timeout, { due: number; run(): void }>();
        let now = 0;
        global.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
            if (delay !== HEX_READY_FALLBACK_MS) { return originalTimeout(callback, delay, ...args); }
            // 실제 핸들을 써서 clearTimeout 계약을 유지하되 콜백은 시계가 실행한다.
            const handle = originalTimeout(() => {}, delay);
            handle.unref();
            timers.set(handle, { due: now + delay, run: () => callback(...args) });
            return handle;
        }) as typeof global.setTimeout;
        global.clearTimeout = (handle => {
            timers.delete(handle as NodeJS.Timeout);
            originalClear(handle);
        }) as typeof global.clearTimeout;
        fallbackClock = {
            advance(ms) {
                now += ms;
                for (const [handle, timer] of Array.from(timers)) {
                    if (timer.due > now) { continue; }
                    timers.delete(handle);
                    originalClear(handle);
                    timer.run();
                }
            },
            pending: () => timers.size,
            dispose() {
                global.setTimeout = originalTimeout;
                global.clearTimeout = originalClear;
                for (const handle of timers.keys()) { originalClear(handle); }
                timers.clear();
            },
        };
        return fallbackClock;
    }

    /** 호스트가 무엇을 언제 했는지 순서대로 기록하는 가짜 패널. */
    interface FakePanel {
        events: string[];
        posted: any[];
        revealPreserveFocus: Array<boolean | undefined>;
        panel: vscode.WebviewPanel;
        /** 웹뷰가 리스너를 건 뒤 보내는 신호를 흉내 낸다. */
        sendReady: () => void;
        /** 웹뷰가 임의 메시지를 보내는 동작을 흉내 낸다. */
        sendMessage: (message: any) => void;
        /** 비동기 호스트 작업까지 끝난 뒤 검사할 때 사용한다. */
        sendMessageAsync: (message: any) => Promise<void>;
        /** 다음 reveal 호출에서 던질 오류를 지정한다. */
        setRevealError: (error: Error | undefined) => void;
        /** 사용자가 탭을 닫는 동작을 흉내 낸다. */
        dispose: () => void;
    }

    function createFakePanel(): FakePanel {
        const events: string[] = [];
        const posted: any[] = [];
        const revealPreserveFocus: Array<boolean | undefined> = [];
        let html = '';
        const messageHandlers = new Set<(m: any) => unknown>();
        let disposeHandler: (() => void) | undefined;
        let disposed = false;
        let revealError: Error | undefined;
        const viewStateHandlers = new Set<() => void>();
        const sendMessage = (message: any) => {
            for (const handler of Array.from(messageHandlers)) {
                handler(message);
            }
        };
        const panel = {
            title: '',
            webview: {
                get html() { return html; },
                set html(value: string) {
                    html = value;
                    // 실제 VS Code 는 여기서 문서를 새로 띄운다 — 웹뷰의
                    // 스크립트가 아직 리스너를 걸기 전이라는 뜻이다.
                    events.push('set-html');
                },
                postMessage: (message: any) => {
                    events.push('post-message');
                    posted.push(message);
                    return Promise.resolve(true);
                },
                onDidReceiveMessage: (handler: (m: any) => unknown) => {
                    messageHandlers.add(handler);
                    events.push('handler-installed');
                    return {
                        dispose() {
                            messageHandlers.delete(handler);
                            events.push('handler-disposed');
                        }
                    };
                },
                asWebviewUri: (uri: vscode.Uri) => uri,
                cspSource: 'vscode-webview:',
            },
            reveal: (_viewColumn?: vscode.ViewColumn, preserveFocus?: boolean) => {
                events.push('reveal');
                revealPreserveFocus.push(preserveFocus);
                if (revealError) { throw revealError; }
            },
            onDidDispose: (handler: () => void) => {
                disposeHandler = handler;
                return {
                    dispose() {
                        if (disposeHandler === handler) { disposeHandler = undefined; }
                    }
                };
            },
            visible: true,
            onDidChangeViewState: (handler: () => void) => {
                viewStateHandlers.add(handler);
                return { dispose() { viewStateHandlers.delete(handler); } };
            },
            dispose: () => {
                if (disposed) { return; }
                disposed = true;
                events.push('dispose-panel');
                disposeHandler?.();
            },
        } as unknown as vscode.WebviewPanel;

        return {
            events,
            posted,
            revealPreserveFocus,
            panel,
            sendReady: () => sendMessage({ command: 'ready' }),
            sendMessage,
            async sendMessageAsync(message: any) {
                await Promise.all(Array.from(messageHandlers, handler => handler(message)));
            },
            setRevealError: error => { revealError = error; },
            dispose: () => panel.dispose(),
        };
    }

    function installFakePanel(): FakePanel {
        const fake = createFakePanel();
        (vscode.window as any).createWebviewPanel = (_viewType: string, title: string, _column: vscode.ViewColumn, options: vscode.WebviewOptions) => {
            fake.events.push('create-panel');
            fake.panel.title = title;
            fake.panel.webview.options = options;
            return fake.panel;
        };
        return fake;
    }

    function installFakePanelFactory(): FakePanel[] {
        const created: FakePanel[] = [];
        (vscode.window as any).createWebviewPanel = (_viewType: string, title: string, _column: vscode.ViewColumn, options: vscode.WebviewOptions) => {
            const fake = createFakePanel();
            fake.events.push('create-panel');
            fake.panel.title = title;
            fake.panel.webview.options = options;
            created.push(fake);
            return fake.panel;
        };
        return created;
    }

    function writeIntelHex(name: string): string {
        // 최소한의 유효한 Intel HEX — 0x0000 에 4바이트, 그리고 EOF 레코드.
        // 체크섬은 레코드 바이트 합의 2의 보수다 (04+00+00+00+DE+AD+BE+EF → C4).
        // 처음에 임의의 값을 넣었다가 파서가 조용히 거부해 패널이 만들어지지
        // 않았다 — 전제가 깨지면 테스트가 결함과 무관하게 실패한다.
        const filePath = path.join(tempDir, name);
        fs.writeFileSync(filePath, ':04000000DEADBEEFC4\n:00000001FF\n');
        return filePath;
    }

    function createContext(persisted = new Map<string, unknown>()): vscode.ExtensionContext {
        return {
            extensionPath: tempDir,
            subscriptions: [],
            globalState: {
                get(key: string, fallback: unknown) { return persisted.has(key) ? persisted.get(key) : fallback; },
                async update(key: string, value: unknown) { persisted.set(key, value); },
            },
        } as unknown as vscode.ExtensionContext;
    }

    setup(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskhub-hex-open-'));
        hexPanelRegistry.clear();
        resetHexClipboardMemoryForTest();
        originalCreateWebviewPanel = vscode.window.createWebviewPanel;
        originalShowError = vscode.window.showErrorMessage;
        shownErrors.length = 0;
        (vscode.window as any).showErrorMessage = (message: string) => {
            shownErrors.push(message);
            return Promise.resolve(undefined);
        };
    });

    teardown(() => {
        try { hexPanelRegistry.clear(); }
        finally {
            fallbackClock?.dispose();
            fallbackClock = undefined;
            (vscode.window as any).createWebviewPanel = originalCreateWebviewPanel;
            (vscode.window as any).showErrorMessage = originalShowError;
            try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
        }
    });

    function stubQuickPick(choose: () => 'written' | 'little' | undefined) {
        const original = vscode.window.showQuickPick;
        const picks: Array<{ items: any[]; options: any }> = [];
        (vscode.window as any).showQuickPick = async (items: any[], options: any) => {
            picks.push({ items, options });
            const order = choose();
            return items.find(item => item.order === order);
        };
        return { picks, restore: () => { (vscode.window as any).showQuickPick = original; } };
    }

    test('클립보드의 표시값·dump 텍스트를 형식에 맞게 새 탭에 열고, 여러 바이트 값은 바이트 순서를 고르게 한다', async () => {
        const created = installFakePanelFactory();
        let choice: 'written' | 'little' | undefined = 'little';
        const quickPick = stubQuickPick(() => choice);
        const context = createContext();
        try {
            // TaskHub 밖에서 온 4바이트 Little Endian 표시값: 두 해석을 미리보기와 함께 묻는다.
            await vscode.env.clipboard.writeText('20000008 08000101');
            await openHexFromClipboard(context);
            assert.strictEqual(quickPick.picks.length, 1);
            assert.deepStrictEqual(quickPick.picks[0].items.map(item => item.description),
                ['20 00 00 08 08 00 01 01', '08 00 00 20 01 01 00 08']);
            assert.strictEqual(created.length, 1);
            // 붙여넣은 글자와 같은 모양으로 보이게 4 Bytes Little Endian으로 연다.
            assert.match(created[0].panel.webview.html, /const INITIAL_PREFERENCES = \{"unitSize":4,"endian":"little",/);
            assert.match(created[0].panel.webview.html, /class="clipboard-note"/);
            created[0].sendReady();
            assert.deepStrictEqual(Array.from(created[0].posted[0].data), [0x08, 0, 0, 0x20, 1, 1, 0, 0x08]);

            // 적힌 순서를 고르면 4 Bytes Big Endian으로 열어 역시 같은 글자로 보인다.
            choice = 'written';
            await openHexFromClipboard(context);
            assert.match(created[1].panel.webview.html, /const INITIAL_PREFERENCES = \{"unitSize":4,"endian":"big",/);
            created[1].sendReady();
            assert.deepStrictEqual(Array.from(created[1].posted[0].data), [0x20, 0, 0, 0x08, 0x08, 0, 1, 1]);

            choice = undefined;
            await openHexFromClipboard(context);
            assert.strictEqual(created.length, 2, '순서 선택을 취소하면 열지 않는다');

            // xxd는 ASCII 열이 적힌 순서와 맞으면 묻지 않고, ASCII 열은 바이트로 읽지 않는다.
            await vscode.env.clipboard.writeText('00000000: 0800 0020 cafe  ... ..');
            await openHexFromClipboard(context);
            assert.strictEqual(quickPick.picks.length, 3);
            assert.match(created[2].panel.webview.html, /const INITIAL_PREFERENCES = \{"unitSize":1,/);
            created[2].sendReady();
            assert.deepStrictEqual(Array.from(created[2].posted[0].data), [0x08, 0, 0, 0x20, 0xCA, 0xFE]);

            await vscode.env.clipboard.writeText('08 00 G0');
            await openHexFromClipboard(context);
            assert.strictEqual(created.length, 3);
            assert.strictEqual(shownErrors.length, 1);
            assert.match(shownErrors[0], /7/, '오류 위치(글자)를 알려 준다');

            // 끝 주소 없이 *로 끝난 hexdump: 생략된 바이트 수를 알 수 없다고 * 줄 위치와 함께 알린다.
            await vscode.env.clipboard.writeText('00000000  41 41 41 41 41 41 41 41  41 41 41 41 41 41 41 41  |AAAAAAAAAAAAAAAA|\n*');
            await openHexFromClipboard(context);
            assert.strictEqual(created.length, 3);
            assert.strictEqual(shownErrors.length, 2);
            assert.match(shownErrors[1], /\*/);
            assert.match(shownErrors[1], /hexdump -Cv/);
            assert.match(shownErrors[1], /2번째 줄|line 2/);
        } finally {
            quickPick.restore();
            created.forEach(fake => fake.dispose());
        }
    });

    test('xxd -e 출력은 묻지 않고 파일 순서의 바이트를 Little Endian 표시로 열고, ASCII 열로 가릴 수 없는 xxd는 순서를 묻는다', async () => {
        const created = installFakePanelFactory();
        let choice: 'written' | 'little' = 'written';
        const quickPick = stubQuickPick(() => choice);
        const context = createContext();
        try {
            await vscode.env.clipboard.writeText('00000000: 20000008 08000101 6b736154 21627548  ... ....TaskHub!');
            await openHexFromClipboard(context);
            assert.strictEqual(quickPick.picks.length, 0);
            assert.match(created[0].panel.webview.html, /const INITIAL_PREFERENCES = \{"unitSize":4,"endian":"little",/);
            assert.match(created[0].panel.webview.html, /xxd -e/);
            created[0].sendReady();
            assert.deepStrictEqual(Array.from(created[0].posted[0].data),
                [0x08, 0, 0, 0x20, 0x01, 0x01, 0, 0x08, ...Buffer.from('TaskHub!')]);

            await vscode.env.clipboard.writeText('00000000: 0001 0203  ....');
            await openHexFromClipboard(context);
            assert.strictEqual(quickPick.picks.length, 1);
            // 가릴 수 없는 xxd는 바이트 순서가 아니라 출력한 방식(xxd 기본 / xxd -e)으로 묻는다.
            assert.match(quickPick.picks[0].options.placeHolder, /xxd -e/);
            assert.deepStrictEqual(quickPick.picks[0].items.map(item => /\(xxd -e\)$/.test(item.label)), [false, true]);
            assert.match(quickPick.picks[0].items[0].label, /xxd/);

            // 리뷰 재현: xxd -e의 01 02 03 04와 xxd -g4의 04 03 02 01은 같은 글자다. 고른 대로 연다.
            await vscode.env.clipboard.writeText('00000000: 04030201                             ....');
            choice = 'little';
            await openHexFromClipboard(context);
            assert.strictEqual(quickPick.picks.length, 2);
            assert.match(created[2].panel.webview.html, /const INITIAL_PREFERENCES = \{"unitSize":4,"endian":"little",/);
            created[2].sendReady();
            assert.deepStrictEqual(Array.from(created[2].posted[0].data), [1, 2, 3, 4]);
            choice = 'written';
            await openHexFromClipboard(context);
            assert.match(created[3].panel.webview.html, /const INITIAL_PREFERENCES = \{"unitSize":1,/);
            created[3].sendReady();
            assert.deepStrictEqual(Array.from(created[3].posted[0].data), [4, 3, 2, 1]);

            // 리뷰 재현: ASCII 열에 {ab}가 있는 dump는 C 배열이 아니라 4바이트로 연다.
            for (const dump of ['00000000: 7b61 627d                                {ab}',
                '00000000  7b 61 62 7d                                       |{ab}|\n00000004']) {
                await vscode.env.clipboard.writeText(dump);
                await openHexFromClipboard(context);
                const opened = created[created.length - 1];
                opened.sendReady();
                assert.deepStrictEqual(Array.from(opened.posted[0].data), [0x7b, 0x61, 0x62, 0x7d], dump);
            }
            assert.strictEqual(quickPick.picks.length, 3);
            created[1].sendReady();
            assert.deepStrictEqual(Array.from(created[1].posted[0].data), [0, 1, 2, 3]);
        } finally {
            quickPick.restore();
            created.forEach(fake => fake.dispose());
        }
    });

    test('TaskHub에서 복사한 텍스트는 원본 바이트와 표시 형식을 되살리되, 순서가 텍스트로 정해지지 않으면 다시 묻고, 새 탭은 바이너리로 저장한다', async () => {
        const created = installFakePanelFactory();
        let choice: 'written' | 'little' = 'little';
        const quickPick = stubQuickPick(() => choice);
        const sourcePath = path.join(tempDir, 'source.bin');
        const outputPath = path.join(tempDir, 'pasted.bin');
        await fs.promises.writeFile(sourcePath, Buffer.from([0x08, 0, 0, 0x20]));
        await fs.promises.writeFile(outputPath, Buffer.from('previous'));
        const originalShowSaveDialog = vscode.window.showSaveDialog;
        let saveUri = vscode.Uri.from({ scheme: 'untitled', path: outputPath });
        let saveDialogs = 0;
        (vscode.window as any).showSaveDialog = async () => {
            saveDialogs++;
            return saveUri;
        };
        const context = createContext();
        try {
            assert.strictEqual(await openHexViewerFile(context, sourcePath), true);
            const source = created[0];

            // Cmd/Ctrl+C: 웹뷰가 클립보드에 쓴 텍스트와 원본 바이트를 알려 준다.
            await vscode.env.clipboard.writeText('20000008');
            await source.sendMessageAsync({ command: 'rememberHexCopy', text: '20000008', hex: '08000020', unitSize: 4, endian: 'little' });
            await openHexFromClipboard(context);
            // 같은 글자를 다른 앱에서 다시 복사했을 수도 있어 여러 바이트 값의 순서는 다시 묻는다.
            // TaskHub에서 복사할 때의 순서를 맨 앞에 두고, 그 순서를 고르면 기억한 Unit·Endian으로 연다.
            assert.strictEqual(quickPick.picks.length, 1, '여러 바이트 값은 기억한 복사여도 순서를 묻는다');
            assert.deepStrictEqual(quickPick.picks[0].items.map(item => item.order), ['little', 'written']);
            assert.match(quickPick.picks[0].items[0].description, /^(TaskHub 복사 순서|TaskHub copy order) · 08 00 00 20$/);
            assert.strictEqual(quickPick.picks[0].items[1].description, '20 00 00 08');
            assert.match(created[1].panel.webview.html, /const INITIAL_PREFERENCES = \{"unitSize":4,"endian":"little",/);
            assert.match(created[1].panel.webview.html, /TaskHub에서 복사한 바이트|Bytes copied from TaskHub/);
            created[1].sendReady();
            assert.deepStrictEqual(Array.from(created[1].posted[0].data), [0x08, 0, 0, 0x20]);

            // 외부 앱에서 같은 글자를 적힌 순서로 복사한 경우: 고른 순서대로 열고 기억한 바이트를 쓰지 않는다.
            choice = 'written';
            await openHexFromClipboard(context);
            assert.strictEqual(quickPick.picks.length, 2);
            assert.match(created[2].panel.webview.html, /const INITIAL_PREFERENCES = \{"unitSize":4,"endian":"big",/);
            created[2].sendReady();
            assert.deepStrictEqual(Array.from(created[2].posted[0].data), [0x20, 0, 0, 0x08]);

            // 우클릭 메뉴의 원본 바이트 복사: 메뉴를 연 웹뷰에 요청하고, 파일 순서 텍스트를 쓴다.
            await source.sendMessageAsync({ command: 'hexContextMenu' });
            requestHexContextCopy('raw');
            assert.deepStrictEqual(source.posted.at(-1), { command: 'hexCopyRequest', mode: 'raw' });
            await source.sendMessageAsync({ command: 'copyHexBytes', hex: '08000020', unitSize: 4, endian: 'big' });
            assert.strictEqual(await vscode.env.clipboard.readText(), '08 00 00 20');
            assert.deepStrictEqual(source.posted.at(-1), { command: 'hexClipboardCopied', mode: 'raw' });
            await openHexFromClipboard(context);
            assert.strictEqual(quickPick.picks.length, 2, '바이트 목록은 순서가 정해져 있어 묻지 않고 기억한 Unit·Endian으로 연다');
            assert.match(created[3].panel.webview.html, /const INITIAL_PREFERENCES = \{"unitSize":4,"endian":"big",/);

            // 빈 주소가 섞여 원본 바이트로 되살릴 수 없는 표시값은 기억하지 않고 텍스트로 해석한다.
            await source.sendMessageAsync({ command: 'copyDisplayText', text: '20000008', unitSize: 4, endian: 'little' });
            assert.strictEqual(await vscode.env.clipboard.readText(), '20000008');
            await openHexFromClipboard(context);
            assert.strictEqual(quickPick.picks.length, 3);
            assert.deepStrictEqual(quickPick.picks[2].items.map(item => item.order), ['written', 'little'], '기억한 순서가 없으면 기본 순서로 묻는다');

            // 다른 곳에서 클립보드를 바꾸면 기억한 내용을 쓰지 않는다.
            await source.sendMessageAsync({ command: 'rememberHexCopy', text: '20000008', hex: '08000020', unitSize: 4, endian: 'little' });
            await vscode.env.clipboard.writeText('20000008 ');
            await openHexFromClipboard(context);
            assert.strictEqual(quickPick.picks.length, 4);
            assert.deepStrictEqual(quickPick.picks[3].items.map(item => item.order), ['little', 'written'], '앞뒤 공백만 다른 같은 텍스트는 같은 복사로 본다');
            await vscode.env.clipboard.writeText('20000009');
            await openHexFromClipboard(context);
            assert.strictEqual(quickPick.picks.length, 5);
            assert.deepStrictEqual(quickPick.picks[4].items.map(item => item.order), ['written', 'little']);
            assert.ok(quickPick.picks[4].items.every(item => !/TaskHub 복사 순서|TaskHub copy order/.test(item.description)));

            // Big Endian 표시에서 복사했으면 적힌 순서가 앞에 오고, 다른 항목은 TaskHub를 다시 가리키지 않는다.
            await source.sendMessageAsync({ command: 'rememberHexCopy', text: '08000020', hex: '08000020', unitSize: 4, endian: 'big' });
            await vscode.env.clipboard.writeText('08000020');
            choice = 'written';
            const beforeBig = created.length;
            await openHexFromClipboard(context);
            assert.strictEqual(quickPick.picks.length, 6);
            const bigItems = quickPick.picks[5].items;
            assert.deepStrictEqual(bigItems.map(item => item.order), ['written', 'little']);
            assert.match(bigItems[0].description, /TaskHub/);
            assert.doesNotMatch(bigItems[1].detail, /TaskHub/);
            assert.match(created[beforeBig].panel.webview.html, /const INITIAL_PREFERENCES = \{"unitSize":4,"endian":"big",/);
            assert.match(created[beforeBig].panel.webview.html, /TaskHub에서 복사한 바이트|Bytes copied from TaskHub/);

            // 두 순서의 결과가 같은 값은 고를 것이 없으므로 묻지 않는다.
            await vscode.env.clipboard.writeText('00000000 FFFFFFFF');
            await openHexFromClipboard(context);
            assert.strictEqual(quickPick.picks.length, 6);
            const same = created[created.length - 1];
            same.sendReady();
            assert.deepStrictEqual(Array.from(same.posted[0].data), [0, 0, 0, 0, 0xFF, 0xFF, 0xFF, 0xFF]);
            // TaskHub에서 복사한 그런 값은 묻지 않고 기억한 Unit·Endian으로 연다.
            await source.sendMessageAsync({ command: 'rememberHexCopy', text: '00000000', hex: '00000000', unitSize: 4, endian: 'little' });
            await vscode.env.clipboard.writeText('00000000');
            await openHexFromClipboard(context);
            assert.strictEqual(quickPick.picks.length, 6);
            assert.match(created[created.length - 1].panel.webview.html, /const INITIAL_PREFERENCES = \{"unitSize":4,"endian":"little",/);
            // Hex로 읽을 수 없는 표시값도 기억한 원본 바이트로 연다.
            await source.sendMessageAsync({ command: 'rememberHexCopy', text: 'ABC?', hex: '414243', unitSize: 1, endian: 'big' });
            await vscode.env.clipboard.writeText('ABC?');
            const errorsBefore = shownErrors.length;
            await openHexFromClipboard(context);
            assert.strictEqual(shownErrors.length, errorsBefore);
            const unreadable = created[created.length - 1];
            unreadable.sendReady();
            assert.deepStrictEqual(Array.from(unreadable.posted[0].data), [0x41, 0x42, 0x43]);

            // 원본 파일 탭에는 저장 기능이 없다.
            await source.sendMessageAsync({ command: 'saveClipboardBinary' });
            assert.strictEqual(saveDialogs, 0);
            const preview = created[1];
            await preview.sendMessageAsync({ command: 'saveClipboardBinary' });
            assert.deepStrictEqual(await fs.promises.readFile(outputPath), Buffer.from('previous'), '로컬 파일이 아니면 저장하지 않는다');
            assert.strictEqual(shownErrors.length, 1);
            // 저장 대화상자가 덮어쓰기를 확인했으므로 기존 파일을 바꾼다.
            saveUri = vscode.Uri.file(outputPath);
            await preview.sendMessageAsync({ command: 'saveClipboardBinary' });
            assert.deepStrictEqual(await fs.promises.readFile(outputPath), Buffer.from([0x08, 0, 0, 0x20]));
            assert.strictEqual(shownErrors.length, 1);
        } finally {
            (vscode.window as any).showSaveDialog = originalShowSaveDialog;
            quickPick.restore();
            created.forEach(fake => fake.dispose());
        }
    });

    test('파일명·파싱 오류의 명령 링크는 알림에서만 무력화하고 경로와 패널 원문을 유지한다', async () => {
        const injected = '[Inspect](command:taskhub.testProbe)';
        const name = process.platform === 'win32' ? '[Inspect].hex' : `${injected}.hex`;
        const filePath = writeIntelHex(name);
        const customUri = vscode.Uri.file(filePath);
        const customFilePath = customUri.fsPath;
        const context = createContext();
        const fake = installFakePanel();
        const mutableFs = require('fs') as typeof fs;
        const originalRead = mutableFs.promises.readFile;
        const attemptedPaths: string[] = [];
        (mutableFs.promises as any).readFile = async (target: fs.PathOrFileDescriptor, ...args: any[]) => {
            if (target === filePath || target === customFilePath) {
                attemptedPaths.push(target);
                throw new Error(`Read failed: ${injected}`);
            }
            return (originalRead as any)(target, ...args);
        };
        const custom = createFakePanel();
        try {
            assert.strictEqual(await openHexViewerFile(context, filePath), false);
            assert.ok(!fake.events.includes('create-panel'), '파싱 실패 시 standalone 패널을 만들면 안 된다');
            await new HexEditorProvider(context).resolveCustomEditor(
                { uri: customUri, dispose() {} }, custom.panel
            );
            assert.deepStrictEqual(attemptedPaths, [filePath, customFilePath], '파일 접근에 표시용 변환된 경로를 쓰면 안 된다');
            assert.strictEqual(shownErrors.length, 2);
            for (const message of shownErrors) {
                assert.ok(message.includes('［Inspect］(command：taskhub.testProbe)'), message);
                assert.ok(!/[\[\]]|command:/i.test(message));
            }
            assert.ok(custom.panel.webview.html.includes(injected), '패널의 escape된 원문 오류는 알림 문구와 분리한다');
            assert.ok(!custom.panel.webview.html.includes('［Inspect］'), '웹뷰 원문까지 표시용 변환하면 안 된다');
        } finally {
            (mutableFs.promises as any).readFile = originalRead;
            custom.dispose();
        }
    });

    suite('최근 표시 설정', () => {
        const preferencesKey = 'taskhub.hexViewer.preferences.v1';

        function initialPreferences(fake: FakePanel): unknown {
            const match = fake.panel.webview.html.match(/const INITIAL_PREFERENCES = (\{[^\n]+\});/);
            assert.ok(match, '호스트가 최근 설정을 웹뷰에 전달하지 않았다');
            return JSON.parse(match[1]);
        }

        test('처음 열기와 손상된 저장값에서는 허용된 기본 설정으로 시작한다', async () => {
            const created = installFakePanelFactory();
            const defaults = { unitSize: 1, endian: 'little', findMode: 'value' };
            const cases = [
                { stored: undefined, expected: defaults },
                { stored: null, expected: defaults },
                { stored: ['4', 'big', 'ascii'], expected: defaults },
                { stored: { unitSize: '4', endian: 'middle', findMode: '</script>' }, expected: defaults },
                { stored: { unitSize: 4, endian: 'invalid', findMode: 'ascii' }, expected: { unitSize: 4, endian: 'little', findMode: 'ascii' } },
            ];
            for (const [index, { stored, expected }] of cases.entries()) {
                const persisted = new Map<string, unknown>([[preferencesKey, stored]]);
                assert.ok(await openHexViewerFile(createContext(persisted), writeIntelHex(`defaults-${index}.hex`)));
                assert.deepStrictEqual(initialPreferences(created[index]), expected, `저장값: ${JSON.stringify(stored)}`);
                created[index].sendReady();
            }
            assert.deepStrictEqual(shownErrors, [], '손상된 UI 설정이 파일 열기를 막으면 안 된다');
        });

        test('마지막 설정을 다른 파일과 새 ExtensionContext에서 복원하며 열린 탭은 유지한다', async () => {
            const persisted = new Map<string, unknown>();
            const context = createContext(persisted);
            const created = installFakePanelFactory();
            const firstPath = writeIntelHex('preferences-first.hex');
            assert.ok(await openHexViewerFile(context, firstPath));
            assert.ok(await openHexViewerFile(context, writeIntelHex('preferences-open-tab.hex')));
            created[0].sendReady();
            created[1].sendReady();
            const otherHtml = created[1].panel.webview.html;
            const otherMessages = [...created[1].posted];

            const preferences = { unitSize: 4, endian: 'big', findMode: 'ascii' };
            await created[0].sendMessageAsync({
                command: 'updatePreferences', ...preferences,
                findText: 'confidential search', gotoAddress: '0x8000', selectedOffset: 7,
            });
            assert.deepStrictEqual(persisted.get(preferencesKey), preferences, '표시 설정 외에 검색어·위치를 저장하면 안 된다');
            assert.strictEqual(created[1].panel.webview.html, otherHtml, '다른 열린 탭의 HTML을 바꿨다');
            assert.deepStrictEqual(created[1].posted, otherMessages, '다른 열린 탭에 설정 동기화를 보냈다');

            assert.ok(await openHexViewerFile(context, writeIntelHex('preferences-next.hex')));
            assert.deepStrictEqual(initialPreferences(created[2]), preferences, '다른 파일의 새 패널에 마지막 설정이 빠졌다');
            created[2].sendReady();
            created[0].dispose();

            // 새 Memento 객체로 재생성해 모듈의 메모리 캐시가 아닌 영속 저장값을
            // 사용한다. 실제 확장 재활성화 뒤의 context와 같은 경계다.
            assert.ok(await openHexViewerFile(createContext(persisted), firstPath));
            assert.deepStrictEqual(initialPreferences(created[3]), preferences, '확장 재활성화 뒤 마지막 설정이 사라졌다');
            created[3].sendReady();

            // 다른 VS Code 창의 변경이 Memento에 반영되면, 진행 중인 로컬
            // 저장이 없는 다음 열기에서는 캐시 대신 갱신된 값을 읽어야 한다.
            const external = { unitSize: 2, endian: 'little', findMode: 'bytes' };
            persisted.set(preferencesKey, external);
            assert.ok(await openHexViewerFile(context, writeIntelHex('preferences-external.hex')));
            assert.deepStrictEqual(initialPreferences(created[4]), external, '이전 캐시가 다른 창의 최근 설정을 가렸다');
            created[4].sendReady();
        });

        test('Custom Editor도 저장 설정으로 열리고 변경값을 standalone 패널과 공유한다', async () => {
            const previous = { unitSize: 4, endian: 'big', findMode: 'ascii' };
            const persisted = new Map<string, unknown>([[preferencesKey, previous]]);
            const context = createContext(persisted);
            const custom = createFakePanel();
            try {
                await new HexEditorProvider(context).resolveCustomEditor(
                    { uri: vscode.Uri.file(writeIntelHex('preferences-custom.hex')), dispose() {} },
                    custom.panel
                );
                assert.deepStrictEqual(initialPreferences(custom), previous);
                custom.sendReady();
                const preferences = { unitSize: 8, endian: 'little', findMode: 'bytes' };
                await custom.sendMessageAsync({ command: 'updatePreferences', ...preferences });
                assert.deepStrictEqual(persisted.get(preferencesKey), preferences, 'Custom Editor가 설정을 저장하지 않았다');

                const standalone = installFakePanel();
                assert.ok(await openHexViewerFile(context, writeIntelHex('preferences-after-custom.hex')));
                assert.deepStrictEqual(initialPreferences(standalone), preferences);
                standalone.sendReady();
            } finally {
                custom.dispose();
            }
        });

        test('잘못되거나 일부가 빠진 웹뷰 설정 메시지는 최근 설정을 덮지 않는다', async () => {
            const preferences = { unitSize: 2, endian: 'big', findMode: 'bytes' };
            const persisted = new Map<string, unknown>([[preferencesKey, preferences]]);
            const context = createContext(persisted);
            const fake = installFakePanel();
            const writes: unknown[] = [];
            context.globalState.update = async (_key: string, value: unknown) => { writes.push(value); };
            assert.ok(await openHexViewerFile(context, writeIntelHex('preferences-invalid.hex')));
            fake.sendReady();

            for (const invalid of [
                { unitSize: 0 }, { unitSize: 3 }, { unitSize: 16 }, { unitSize: '4' },
                { unitSize: NaN }, { unitSize: Infinity }, { unitSize: undefined },
                { endian: 'middle' }, { endian: false }, { endian: undefined },
                { findMode: 'regex' }, { findMode: null }, { findMode: undefined },
            ]) {
                await fake.sendMessageAsync({ command: 'updatePreferences', ...preferences, ...invalid });
            }
            for (const invalid of [null, undefined, 'updatePreferences', 4, [], { command: 'updatePreferences' }]) {
                await fake.sendMessageAsync(invalid);
            }
            assert.deepStrictEqual(writes, [], '허용값이 아닌 메시지를 영속 저장했다');
            assert.deepStrictEqual(persisted.get(preferencesKey), preferences);
            assert.deepStrictEqual(shownErrors, [], '잘못된 내부 메시지가 사용자 오류로 새면 안 된다');
        });

        test('여러 패널의 저장을 순서대로 마치고 저장 중 다시 열어도 최신 선택을 사용한다', async () => {
            const persisted = new Map<string, unknown>();
            const context = createContext(persisted);
            const created = installFakePanelFactory();
            const firstPath = writeIntelHex('preferences-pending-first.hex');
            assert.ok(await openHexViewerFile(context, firstPath));
            assert.ok(await openHexViewerFile(context, writeIntelHex('preferences-pending-second.hex')));
            created[0].sendReady();
            created[1].sendReady();
            const writes: Array<{ value: unknown; finish: () => void }> = [];
            context.globalState.update = (key: string, value: unknown) => new Promise<void>(resolve => {
                writes.push({ value, finish() { persisted.set(key, value); resolve(); } });
            });
            const first = { unitSize: 2, endian: 'big', findMode: 'bytes' };
            const latest = { unitSize: 8, endian: 'little', findMode: 'ascii' };

            const firstSave = created[0].sendMessageAsync({ command: 'updatePreferences', ...first });
            await Promise.resolve();
            assert.strictEqual(writes.length, 1);
            const latestSave = created[1].sendMessageAsync({ command: 'updatePreferences', ...latest });
            await Promise.resolve();
            assert.strictEqual(writes.length, 1, '다른 패널의 저장을 병렬 실행하면 완료 순서에 따라 옛 값이 남는다');
            created[0].dispose();
            assert.ok(await openHexViewerFile(context, firstPath));
            assert.deepStrictEqual(initialPreferences(created[2]), latest, '저장 중 다시 열면 마지막 선택을 잃는다');
            created[2].sendReady();

            writes[0].finish();
            await firstSave;
            assert.strictEqual(writes.length, 2, '첫 저장 뒤 다음 패널의 변경을 저장하지 않았다');
            assert.deepStrictEqual(writes[1].value, latest);
            writes[1].finish();
            await latestSave;
            assert.deepStrictEqual(persisted.get(preferencesKey), latest);
        });

        test('저장 실패가 데이터 로딩과 후속 설정 저장을 막지 않는다', async () => {
            const persisted = new Map<string, unknown>();
            const context = createContext(persisted);
            const fake = installFakePanel();
            let writes = 0;
            context.globalState.update = async (key: string, value: unknown) => {
                if (++writes === 1) { throw new Error('storage unavailable'); }
                persisted.set(key, value);
            };
            assert.ok(await openHexViewerFile(context, writeIntelHex('preferences-save-failure.hex')));
            await fake.sendMessageAsync({ command: 'updatePreferences', unitSize: 4, endian: 'big', findMode: 'bytes' });
            fake.sendReady();
            assert.strictEqual(fake.posted[0]?.command, 'hexData', '설정 저장 실패가 파일 표시까지 막았다');
            const latest = { unitSize: 8, endian: 'little', findMode: 'value' };
            await fake.sendMessageAsync({ command: 'updatePreferences', ...latest });
            assert.strictEqual(writes, 2, '실패한 저장 Promise가 후속 변경을 막았다');
            assert.deepStrictEqual(persisted.get(preferencesKey), latest);
            assert.deepStrictEqual(shownErrors, [], '선택 설정의 저장 실패가 데이터 오류로 보고되었다');
        });
    });

    test('IT-309: 늦게 끝난 이전 파일 읽기는 새 열기의 데이터를 덮어쓰지 않는다', async () => {
        const fake = installFakePanel();
        const context = createContext();
        const file = path.join(tempDir, 'overlapping.bin');
        fs.writeFileSync(file, Buffer.from([0x11]));
        const mutableFs = require('fs') as typeof fs;
        const originalRead = mutableFs.promises.readFile;
        let release!: () => void;
        let started!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const reading = new Promise<void>(resolve => { started = resolve; });
        let first = true;
        let pending: Promise<boolean> | undefined;
        (mutableFs.promises as any).readFile = async (...args: Parameters<typeof originalRead>) => {
            const result = await originalRead(...args);
            if (args[0] === file && first) { first = false; started(); await gate; }
            return result;
        };
        try {
            pending = openHexViewerFile(context, file);
            await reading;
            fs.writeFileSync(file, Buffer.from([0x22]));
            assert.strictEqual(await openHexViewerFile(context, file), true);
            release();
            assert.strictEqual(await pending, false, 'The superseded analysis must not render');
            fake.sendReady();
            assert.deepStrictEqual([...fake.posted[0].data], [0x22]);
        } finally {
            release();
            await pending;
            mutableFs.promises.readFile = originalRead;
        }
    });

    test('파일을 열면 패널이 생기고 HTML 과 데이터가 모두 전달된다', async () => {
        const fake = installFakePanel();
        const filePath = writeIntelHex('sample.hex');

        const ok = await openHexViewerFile(createContext(), filePath);

        assert.strictEqual(ok, true, `열기에 실패했다: ${shownErrors.join(' / ')}`);
        assert.ok(fake.events.includes('create-panel'), '패널이 만들어지지 않았다');
        assert.deepStrictEqual(fake.panel.webview.options.localResourceRoots, []);
        assert.ok(hexPanelRegistry.has(filePath), '레지스트리가 패널을 잡고 있지 않다');
        assert.ok(
            hexPanelRegistry.has(vscode.Uri.file(filePath).fsPath),
            'VS Code URI가 정규화한 Windows drive-case에서도 같은 패널을 찾아야 한다'
        );
        assert.match(hexPanelRegistry.getTitle(filePath) ?? '', /sample\.hex/);
        assert.ok((hexPanelRegistry.getHtml(filePath) ?? '').length > 0, 'HTML 이 비어 있다');
        // 이제 데이터는 웹뷰가 `ready` 를 보낸 **뒤에** 간다.
        assert.strictEqual(fake.posted.length, 0, 'ready 전에 데이터를 보냈다 — 유실될 수 있는 순서다');
        fake.sendReady();
        assert.strictEqual(fake.posted.length, 1, 'ready 이후에도 데이터가 오지 않았다');
        assert.strictEqual(fake.posted[0].command, 'hexData');
        assert.ok(typeof fake.posted[0].deliveryId === 'string' && fake.posted[0].deliveryId.length > 0);
        const firstDeliveryId = fake.posted[0].deliveryId;
        assert.ok(
            (hexPanelRegistry.getHtml(filePath) ?? '').includes(`const EXPECTED_DELIVERY_ID = ${JSON.stringify(firstDeliveryId)}`),
            '웹뷰가 현재 렌더의 delivery ID를 고정하지 않았다'
        );

        // 다른 렌더의 ACK는 현재 payload를 해제하지 않아야 한다. 아직 수신되지
        // 않았다고 보고 ready가 다시 오면 복구용으로 재전송한다.
        fake.sendMessage({ command: 'dataReceived', deliveryId: 'stale-delivery' });
        fake.sendReady();
        assert.strictEqual(fake.posted.length, 2, '잘못된 ACK가 현재 payload를 해제했다');

        // 실제 ACK 뒤에는 큰 파싱 결과를 호스트에서 놓는다. 이후 ready는 단순
        // 중복이 아니라 웹뷰 문서 재로드로 보고 파일을 다시 읽어 새 HTML과 ID를
        // 만든다. 이전 렌더의 늦은 ACK가 새 payload를 지우면 안 된다.
        fake.sendMessage({ command: 'dataReceived', deliveryId: firstDeliveryId });
        fs.writeFileSync(filePath, ':01000000BB44\n:00000001FF\n');
        const htmlSetCount = fake.events.filter(event => event === 'set-html').length;
        await fake.sendMessageAsync({ command: 'ready' });
        assert.strictEqual(fake.posted.length, 2, '새 문서가 ready를 보내기 전에 payload를 보냈다');
        assert.strictEqual(
            fake.events.filter(event => event === 'set-html').length,
            htmlSetCount + 1,
            'ACK 뒤 웹뷰 재로드에 파일을 다시 렌더하지 않았다'
        );
        assert.deepStrictEqual(
            fake.revealPreserveFocus,
            [true],
            '웹뷰 재로드 복구가 다른 탭에서 포커스를 가져가면 안 된다'
        );
        fake.sendMessage({ command: 'dataReceived', deliveryId: firstDeliveryId });
        fake.sendReady();
        assert.strictEqual(fake.posted.length, 3, '재로드된 웹뷰에 데이터를 보내지 않았다');
        assert.notStrictEqual(fake.posted[2].deliveryId, firstDeliveryId, '재로드가 이전 delivery ID를 재사용했다');
        assert.deepStrictEqual(Array.from(fake.posted[2].data), [0xbb], '재로드가 파일의 최신 내용을 읽지 않았다');
    });

    test('웹뷰 재로드 중 파일이 사라지면 무한 loading 대신 복구 안내를 표시한다', async () => {
        const fake = installFakePanel();
        const ctx = createContext();
        const filePath = path.join(tempDir, 'deleted-during-reload.bin');
        fs.writeFileSync(filePath, Buffer.from([0x41, 0x42]));

        assert.ok(await openHexViewerFile(ctx, filePath, { forceBinary: true }));
        fake.sendReady();
        fake.sendMessage({ command: 'dataReceived', deliveryId: fake.posted[0].deliveryId });
        fs.unlinkSync(filePath);

        const htmlSetCount = fake.events.filter(event => event === 'set-html').length;
        await fake.sendMessageAsync({ command: 'ready' });

        const failureHtml = hexPanelRegistry.getHtml(filePath) ?? '';
        assert.strictEqual(
            fake.events.filter(event => event === 'set-html').length,
            htmlSetCount + 1,
            '실패한 재로드 문서를 안내 HTML로 교체하지 않았다'
        );
        assert.match(failureHtml, /reload|다시 불러오지/);
        assert.ok(failureHtml.includes(path.basename(filePath)));
        assert.ok(!failureHtml.includes('const EXPECTED_DELIVERY_ID'), '데이터를 기다리는 웹뷰를 그대로 남겼다');
        assert.deepStrictEqual(fake.revealPreserveFocus, [], '파일 검사 실패 전에 포커스를 옮기면 안 된다');
        assert.strictEqual(
            fake.events.filter(event => event === 'handler-disposed').length,
            1,
            '실패한 재로드의 메시지 핸들러를 해제하지 않았다'
        );
        const postedCount = fake.posted.length;
        fake.sendReady();
        assert.strictEqual(fake.posted.length, postedCount, '실패 안내 뒤에도 옛 payload를 전송했다');
    });

    test('ELF 원본을 binary로 열고 요청한 파일 offset 범위를 처음 선택한다', async () => {
        const fake = installFakePanel();
        const filePath = path.join(tempDir, 'firmware.elf');
        fs.writeFileSync(filePath, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0xaa, 0xbb, 0xcc, 0xdd]));

        const ok = await openHexViewerFile(
            createContext(),
            filePath,
            { forceBinary: true, initialSelection: { startOffset: 4, endOffset: 6 } }
        );

        assert.strictEqual(ok, true, `열기에 실패했다: ${shownErrors.join(' / ')}`);
        fake.sendReady();
        assert.strictEqual(fake.posted.length, 1);
        assert.deepStrictEqual(fake.posted[0].initialSelection, { startOffset: 4, endOffset: 6 });
        assert.deepStrictEqual(Array.from(fake.posted[0].data), [0x7f, 0x45, 0x4c, 0x46, 0xaa, 0xbb, 0xcc, 0xdd]);
        const html = hexPanelRegistry.getHtml(filePath) ?? '';
        assert.ok(html.includes('jumpToOffset(initial.startOffset, initial.endOffset, initial.endOffset)'),
            'Go-to 경로에 inclusive 시작·끝 범위를 함께 전달해야 한다');
    });

    suite('파일 범위만 읽기 (Memory Map 바이트 보기)', () => {
        let originalWarning: typeof vscode.window.showWarningMessage;
        const warnings: Array<{ message: string; items: string[] }> = [];
        let pickWarningItem: string | undefined;

        setup(() => {
            originalWarning = vscode.window.showWarningMessage;
            warnings.length = 0;
            pickWarningItem = undefined;
            (vscode.window as any).showWarningMessage = (message: string, ...items: string[]) => {
                warnings.push({ message, items });
                return Promise.resolve(pickWarningItem);
            };
        });
        teardown(() => {
            (vscode.window as any).showWarningMessage = originalWarning;
        });

        /** Hex Viewer 파일 한도보다 큰 희소 파일. 디스크를 거의 쓰지 않는다. */
        function writeLargeSparseElf(name: string, offset: number, bytes: number[]): string {
            const filePath = path.join(tempDir, name);
            const fd = fs.openSync(filePath, 'w');
            try {
                fs.ftruncateSync(fd, HEX_VIEWER_MAX_FILE_SIZE + 10 * 1024 * 1024);
                fs.writeSync(fd, Buffer.from(bytes), 0, bytes.length, offset);
            } finally {
                fs.closeSync(fd);
            }
            return filePath;
        }

        function fingerprint(filePath: string) {
            const stat = fs.statSync(filePath);
            return { size: stat.size, mtimeMs: stat.mtimeMs };
        }

        test('Hex Viewer 파일 한도보다 큰 ELF에서도 선택한 범위만 읽어 연다', async () => {
            const fake = installFakePanel();
            const offset = HEX_VIEWER_MAX_FILE_SIZE + 0x1234;
            const filePath = writeLargeSparseElf('large.elf', offset, [0xde, 0xad, 0xbe, 0xef]);

            const ok = await openHexViewerFile(createContext(), filePath, {
                forceBinary: true,
                fileRange: { offset, length: 4, label: 'big_symbol', expectedSource: fingerprint(filePath) },
            });

            assert.strictEqual(ok, true, `열기에 실패했다: ${shownErrors.join(' / ')}`);
            fake.sendReady();
            assert.strictEqual(fake.posted.length, 1);
            assert.deepStrictEqual(Array.from(fake.posted[0].data), [0xde, 0xad, 0xbe, 0xef],
                '파일 전체가 아니라 그 범위의 바이트만 보내야 한다');
            assert.deepStrictEqual(fake.posted[0].initialSelection, { startOffset: 0, endOffset: 3 });
            const html = hexPanelRegistry.getHtml(filePath) ?? '';
            const start = `0x${offset.toString(16).toUpperCase().padStart(8, '0')}`;
            const end = `0x${(offset + 3).toString(16).toUpperCase().padStart(8, '0')}`;
            assert.ok(html.includes(`id="hexRangeNote"`), '범위 안내가 없다');
            assert.ok(html.includes(start) && html.includes(end), '범위의 파일 오프셋을 표시해야 한다');
            assert.ok(html.includes('big_symbol'), '범위 이름을 표시해야 한다');
            assert.ok(hexPanelRegistry.isRangeView(filePath));
        });

        test('같은 파일을 전체로 열 때는 여전히 Hex Viewer 파일 한도를 적용한다', async () => {
            installFakePanel();
            const filePath = writeLargeSparseElf('large-full.elf', 16, [1]);
            const ok = await openHexViewerFile(createContext(), filePath, { forceBinary: true });
            assert.strictEqual(ok, false);
            assert.ok(shownErrors.some(message => /limit|한도/.test(message)));
        });

        test('범위 계산 뒤 ELF가 바뀌었으면 읽지 않고 새로 고침을 안내한다', async () => {
            const fake = installFakePanel();
            const filePath = path.join(tempDir, 'rebuilt.elf');
            fs.writeFileSync(filePath, Buffer.alloc(64, 0x11));
            const before = fingerprint(filePath);
            fs.writeFileSync(filePath, Buffer.alloc(80, 0x22));
            let refreshRequests = 0;
            pickWarningItem = undefined;

            const ok = await openHexViewerFile(createContext(), filePath, {
                forceBinary: true,
                fileRange: {
                    offset: 8, length: 4, expectedSource: before,
                    onRequestSourceRefresh: () => { refreshRequests++; },
                },
            });

            assert.strictEqual(ok, false, '낡은 offset으로 바이트를 읽으면 안 된다');
            assert.ok(!fake.events.includes('create-panel'), '열지 못한 범위로 빈 패널을 만들었다');
            assert.strictEqual(warnings.length, 1);
            assert.match(warnings[0].message, /Refresh|새로 고/);
            assert.strictEqual(warnings[0].items.length, 1, '새로 고침 버튼을 제공해야 한다');

            pickWarningItem = warnings[0].items[0];
            warnings.length = 0;
            await openHexViewerFile(createContext(), filePath, {
                forceBinary: true,
                fileRange: { offset: 8, length: 4, expectedSource: before, onRequestSourceRefresh: () => { refreshRequests++; } },
            });
            await new Promise(resolve => setTimeout(resolve, 0));
            assert.strictEqual(refreshRequests, 1, '새로 고침을 고르면 범위를 만든 쪽에 알려야 한다');
        });

        test('범위가 파일 끝을 넘거나 길이가 한도를 넘으면 열지 않는다', async () => {
            const fake = installFakePanel();
            const filePath = path.join(tempDir, 'short.elf');
            fs.writeFileSync(filePath, Buffer.alloc(16));

            assert.strictEqual(await openHexViewerFile(createContext(), filePath, {
                forceBinary: true, fileRange: { offset: 12, length: 8 },
            }), false);
            assert.ok(shownErrors.some(message => /outside|벗어/.test(message)));

            shownErrors.length = 0;
            assert.strictEqual(await openHexViewerFile(createContext(), filePath, {
                forceBinary: true, fileRange: { offset: 0, length: HEX_VIEWER_MAX_FILE_SIZE + 1 },
            }), false);
            assert.ok(shownErrors.some(message => /limit|한도/.test(message)));

            for (const fileRange of [{ offset: -1, length: 1 }, { offset: 0, length: 0 }, { offset: 0.5, length: 1 }]) {
                shownErrors.length = 0;
                assert.strictEqual(await openHexViewerFile(createContext(), filePath, { forceBinary: true, fileRange }), false);
                assert.ok(shownErrors.length > 0, `잘못된 범위를 조용히 넘겼다: ${JSON.stringify(fileRange)}`);
            }
            assert.strictEqual(await openHexViewerFile(createContext(), filePath, {
                fileRange: { offset: 0, length: 1 },
            } as any), false, 'raw binary 모드 없이 파일 범위를 쓸 수 없다');
            assert.ok(!fake.events.includes('create-panel'));
        });

        test('연 뒤 ELF가 바뀌면 웹뷰에 한 번 안내하고, 안내의 새로 고침을 호출자에게 전달한다', async () => {
            const fake = installFakePanel();
            const filePath = path.join(tempDir, 'watched.elf');
            fs.writeFileSync(filePath, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]));
            let refreshRequests = 0;

            assert.ok(await openHexViewerFile(createContext(), filePath, {
                forceBinary: true,
                fileRange: {
                    offset: 2, length: 3, expectedSource: fingerprint(filePath),
                    onRequestSourceRefresh: () => { refreshRequests++; },
                },
            }));
            fake.sendReady();
            const html = hexPanelRegistry.getHtml(filePath) ?? '';
            assert.ok(html.includes('id="hexRangeStale"') && html.includes('hidden'), '변경 안내는 처음에 숨겨져 있어야 한다');
            assert.ok(html.includes('id="hexRangeRefresh"'), '새로 고침 경로를 준 범위에는 버튼이 있어야 한다');
            assert.strictEqual(await hexPanelRegistry.checkRangeSource(filePath), false, '바뀌지 않은 파일을 변경으로 보았다');

            const later = new Date(Date.now() + 5000);
            fs.writeFileSync(filePath, Buffer.from([9, 9, 9, 9, 9, 9, 9, 9, 9]));
            fs.utimesSync(filePath, later, later);
            assert.strictEqual(await hexPanelRegistry.checkRangeSource(filePath), true);
            assert.strictEqual(await hexPanelRegistry.checkRangeSource(filePath), true);
            const notices = fake.posted.filter(message => message.command === 'hexSourceChanged');
            assert.strictEqual(notices.length, 1, '같은 변경을 반복해 알리면 안 된다');

            fake.sendMessage({ command: 'refreshRangeSource' });
            assert.strictEqual(refreshRequests, 1);

            // 같은 파일을 전체로 다시 열면 범위 감시를 끝낸다.
            assert.ok(await openHexViewerFile(createContext(), filePath, { forceBinary: true }));
            assert.strictEqual(hexPanelRegistry.isRangeView(filePath), false);
            assert.strictEqual(await hexPanelRegistry.checkRangeSource(filePath), false);
        });

        test('삭제된 원본도 변경으로 안내한다', async () => {
            const fake = installFakePanel();
            const filePath = path.join(tempDir, 'deleted.elf');
            fs.writeFileSync(filePath, Buffer.from([1, 2, 3, 4]));
            assert.ok(await openHexViewerFile(createContext(), filePath, {
                forceBinary: true, fileRange: { offset: 0, length: 2 },
            }));
            fs.rmSync(filePath);
            assert.strictEqual(await hexPanelRegistry.checkRangeSource(filePath), true);
            assert.ok(fake.posted.some(message => message.command === 'hexSourceChanged'));
        });
    });

    test('처음 선택 범위가 파일 밖이면 패널을 만들지 않는다', async () => {
        const fake = installFakePanel();
        const filePath = path.join(tempDir, 'short.bin');
        fs.writeFileSync(filePath, Buffer.from([1, 2, 3, 4]));

        const ok = await openHexViewerFile(
            createContext(),
            filePath,
            { forceBinary: true, initialSelection: { startOffset: 2, endOffset: 4 } }
        );

        assert.strictEqual(ok, false);
        assert.ok(shownErrors.some(message => /selection|선택/.test(message)));
        assert.ok(!fake.events.includes('create-panel'), '잘못된 선택으로 빈 패널을 만들면 안 된다');
    });

    test('처음 선택 범위는 raw binary 모드 없이 사용할 수 없다', async () => {
        const fake = installFakePanel();
        const filePath = writeIntelHex('selection-without-binary.hex');

        // JavaScript나 any가 판별 유니온을 우회해도 HEX 주소 공간을 원본 파일
        // offset으로 오인하지 않는다.
        const ok = await openHexViewerFile(
            createContext(),
            filePath,
            { initialSelection: { startOffset: 0, endOffset: 1 } } as any
        );

        assert.strictEqual(ok, false);
        assert.ok(shownErrors.some(message => /binary|바이너리/.test(message)));
        assert.ok(!fake.events.includes('create-panel'), '잘못된 옵션 조합으로 패널을 만들면 안 된다');
    });

    test('selection validator는 inclusive 정수 범위만 받는다', () => {
        assert.deepStrictEqual(validateHexViewerSelection({ startOffset: 1, endOffset: 3 }, 4), { startOffset: 1, endOffset: 3 });
        assert.strictEqual(validateHexViewerSelection({ startOffset: -1, endOffset: 1 }, 4), undefined);
        assert.strictEqual(validateHexViewerSelection({ startOffset: 2, endOffset: 1 }, 4), undefined);
        assert.strictEqual(validateHexViewerSelection({ startOffset: 1, endOffset: 4 }, 4), undefined);
        assert.strictEqual(validateHexViewerSelection({ startOffset: 1.5, endOffset: 2 }, 4), undefined);
    });

    /**
     * **이 순서가 결함이었다** (0.6.47 에서 고침).
     *
     * `webview.html` 을 설정하면 웹뷰 문서가 새로 로드된다. 예전에는 그
     * **직후에** 데이터를 보냈는데, 그 시점에 새 문서의 스크립트가 아직 리스너를
     * 걸지 않았을 수 있다. 그러면 데이터가 유실된 채 15초 뒤 "불러오지
     * 못했습니다" 만 남았다 — 재시도도 없었다. 코드 주석은 "VS Code 가
     * 큐잉하므로 유실되지 않는다" 고 단언했지만 API 문서는 그 보장을 하지 않는다.
     *
     * 이제 웹뷰가 리스너를 건 뒤 `ready` 를 보내고, 호스트는 그것을 받은 뒤에
     * 데이터를 보낸다. 핸들러는 HTML 보다 **먼저** 걸어야 한다 — 그렇지 않으면
     * `ready` 자체를 놓친다.
     */
    test('데이터는 웹뷰가 ready 를 보낸 뒤에 간다', async () => {
        const fake = installFakePanel();
        await openHexViewerFile(createContext(), writeIntelHex('order.hex'));

        const handlerAt = fake.events.indexOf('handler-installed');
        const htmlAt = fake.events.indexOf('set-html');
        assert.ok(handlerAt >= 0 && htmlAt >= 0, `두 단계가 모두 일어나야 한다: ${fake.events.join(' → ')}`);
        assert.ok(
            handlerAt < htmlAt,
            `핸들러를 HTML 뒤에 걸었다 — ready 를 놓친다: ${fake.events.join(' → ')}`
        );
        assert.strictEqual(fake.posted.length, 0, 'ready 를 기다리지 않고 보냈다');

        fake.sendReady();
        assert.strictEqual(fake.posted.length, 1, 'ready 를 받고도 보내지 않았다');
    });

    /**
     * 핸드셰이크가 어떤 이유로든 실패했을 때 **아무것도 안 보내는** 것이 가장
     * 나쁘다. `ready` 가 끝내 오지 않으면 시한 뒤에 그냥 보낸다.
     */
    test('ready 가 오지 않아도 시한 뒤에는 데이터를 보낸다', async () => {
        const clock = controlFallbackTime();
        const fake = installFakePanel();
        await openHexViewerFile(createContext(), writeIntelHex('fallback.hex'));

        assert.strictEqual(fake.posted.length, 0, '아직은 보내지 않아야 한다');
        assert.strictEqual(clock.pending(), 1);
        clock.advance(HEX_READY_FALLBACK_MS - 1);
        assert.strictEqual(fake.posted.length, 0, '시한 전에 폴백을 보내면 안 된다');
        clock.advance(1);
        assert.strictEqual(
            fake.posted.length,
            1,
            'ready 가 오지 않자 데이터가 영영 가지 않았다 — 화면이 "불러오는 중" 에 갇힌다'
        );
        const deliveryId = fake.posted[0].deliveryId;
        const htmlSetCount = fake.events.filter(event => event === 'set-html').length;
        // fallback 데이터가 먼저 도착하면 ACK가 원래 ready보다 앞설 수 있다.
        // 이 ACK만 보고 원본을 놓으면 늦은 ready를 새 문서로 오인해 HTML을
        // 갈아 버린다. ready까지 본 뒤 같은 payload를 한 번 더 보내야 한다.
        fake.sendMessage({ command: 'dataReceived', deliveryId });
        fake.sendReady();
        assert.strictEqual(fake.posted.length, 2, '폴백이 유실됐을 때 늦은 ready로 복구할 수 없다');
        assert.strictEqual(
            fake.events.filter(event => event === 'set-html').length,
            htmlSetCount,
            'fallback ACK 뒤의 늦은 ready를 웹뷰 재로드로 오인했다'
        );
        fake.sendMessage({ command: 'dataReceived', deliveryId });
        fake.sendReady();
        assert.strictEqual(fake.posted.length, 2, '재로드 문서의 ready 전에 폴백 payload를 다시 보냈다');
    });

    test('서로 다른 파일은 이름이 같아도 독립된 패널과 데이터 흐름을 갖는다', async () => {
        const created = installFakePanelFactory();
        const ctx = createContext();
        const firstPath = path.join(tempDir, 'first', 'same.bin');
        const secondPath = path.join(tempDir, 'second', 'same.bin');
        fs.mkdirSync(path.dirname(firstPath), { recursive: true });
        fs.mkdirSync(path.dirname(secondPath), { recursive: true });
        fs.writeFileSync(firstPath, Buffer.from([0x11]));
        fs.writeFileSync(secondPath, Buffer.from([0x22]));

        assert.ok(await openHexViewerFile(ctx, firstPath, { forceBinary: true }));
        assert.ok(await openHexViewerFile(ctx, secondPath, { forceBinary: true }));

        assert.strictEqual(created.length, 2, '서로 다른 경로가 하나의 패널을 공유했다');
        assert.strictEqual(hexPanelRegistry.size(), 2);
        assert.ok(hexPanelRegistry.has(firstPath));
        assert.ok(hexPanelRegistry.has(secondPath));

        // B를 연 뒤에도 A의 핸들러가 살아 있어야 한다. 전역 disposable을
        // 공유하면 두 번째 열기가 첫 번째 핸들러를 끊어 이 단언이 실패한다.
        created[0].sendReady();
        assert.deepStrictEqual(Array.from(created[0].posted[0].data), [0x11]);
        assert.strictEqual(created[1].posted.length, 0, 'A의 ready가 B 패널에 데이터를 보냈다');

        created[1].sendReady();
        assert.deepStrictEqual(Array.from(created[1].posted[0].data), [0x22]);
        assert.strictEqual(created[0].posted.length, 1, 'B의 ready가 A 패널을 다시 갱신했다');
    });

    test('같은 파일을 다시 열면 기존 패널을 reveal하고 최신 내용으로 교체한다', async () => {
        const created = installFakePanelFactory();
        const ctx = createContext();
        const filePath = path.join(tempDir, 'same-file.bin');
        fs.writeFileSync(filePath, Buffer.from([0x11, 0x12, 0x13]));

        assert.ok(await openHexViewerFile(ctx, filePath, {
            forceBinary: true,
            initialSelection: { startOffset: 0, endOffset: 0 },
        }));
        created[0].sendReady();
        fs.writeFileSync(filePath, Buffer.from([0x21, 0x22, 0x23]));
        assert.ok(await openHexViewerFile(ctx, filePath, {
            forceBinary: true,
            initialSelection: { startOffset: 1, endOffset: 2 },
        }));
        created[0].sendReady();

        assert.strictEqual(created.length, 1, '같은 파일에 새 패널을 만들었다');
        assert.ok(created[0].events.includes('reveal'), '기존 파일 패널을 다시 보여 주지 않았다');
        assert.deepStrictEqual(
            created[0].revealPreserveFocus,
            [false],
            '사용자가 직접 다시 연 탭은 기존대로 포커스를 받아야 한다'
        );
        assert.strictEqual(
            created[0].events.filter(event => event === 'handler-disposed').length,
            1,
            '같은 파일을 다시 열 때 이전 메시지 핸들러를 해제하지 않았다'
        );
        assert.strictEqual(hexPanelRegistry.size(), 1);
        assert.deepStrictEqual(Array.from(created[0].posted[1].data), [0x21, 0x22, 0x23]);
        assert.deepStrictEqual(
            created[0].posted[1].initialSelection,
            { startOffset: 1, endOffset: 2 },
            '같은 ELF에서 다른 심볼을 열 때 최신 선택 범위로 갱신해야 한다'
        );
    });

    test('기존 패널 reveal 실패를 처리하고 현재 패널 상태를 보존한다', async () => {
        const fake = installFakePanel();
        const ctx = createContext();
        const filePath = path.join(tempDir, 'reveal-failure.bin');
        fs.writeFileSync(filePath, Buffer.from([0x31, 0x32]));

        assert.ok(await openHexViewerFile(ctx, filePath, { forceBinary: true }));
        fake.sendReady();
        fake.sendMessage({ command: 'dataReceived', deliveryId: fake.posted[0].deliveryId });
        const previousHtml = hexPanelRegistry.getHtml(filePath);
        fake.setRevealError(new Error('panel is unavailable'));

        assert.strictEqual(await openHexViewerFile(ctx, filePath, { forceBinary: true }), false);
        assert.strictEqual(hexPanelRegistry.size(), 1, 'reveal 실패가 기존 패널 상태를 지웠다');
        assert.strictEqual(hexPanelRegistry.getHtml(filePath), previousHtml, 'reveal 실패가 기존 화면을 덮었다');
        assert.ok(shownErrors.some(message => /panel is unavailable/.test(message)), 'reveal 실패 이유를 알리지 않았다');
        assert.strictEqual(
            fake.events.filter(event => event === 'handler-disposed').length,
            0,
            '렌더를 시작하지 않았는데 기존 메시지 핸들러를 끊었다'
        );
    });

    test('재렌더 실패 뒤 패널 종료가 해제된 메시지 구독을 다시 해제하지 않는다', async () => {
        const fake = installFakePanel();
        const ctx = createContext();
        const filePath = path.join(tempDir, 'render-failure.hex');
        fs.writeFileSync(filePath, ':01000000AA55\n:00000001FF\n');

        assert.ok(await openHexViewerFile(ctx, filePath));
        fake.sendReady();
        fake.sendMessage({ command: 'dataReceived', deliveryId: fake.posted[0].deliveryId });

        // 주소 0과 0x10000000의 두 바이트만 선언해 메모리를 크게 할당하지 않고
        // 128MB 표시 span guard를 실행한다.
        fs.writeFileSync(filePath, ':01000000AA55\n:020000041000EA\n:01000000BB44\n:00000001FF\n');
        assert.strictEqual(await openHexViewerFile(ctx, filePath), false);
        assert.ok(shownErrors.some(message => /address span|표시/.test(message)));
        const disposedBeforeClose = fake.events.filter(event => event === 'handler-disposed').length;
        assert.strictEqual(disposedBeforeClose, 2, '이전 구독과 실패한 새 구독을 각각 한 번 해제해야 한다');

        fake.dispose();
        assert.strictEqual(
            fake.events.filter(event => event === 'handler-disposed').length,
            disposedBeforeClose,
            '패널 종료가 이미 해제된 구독을 다시 dispose했다'
        );
    });

    test('한 파일의 패널을 닫아도 다른 파일의 패널과 핸들러는 유지된다', async () => {
        const created = installFakePanelFactory();
        const ctx = createContext();
        const firstPath = path.join(tempDir, 'dispose-first.bin');
        const secondPath = path.join(tempDir, 'dispose-second.bin');
        fs.writeFileSync(firstPath, Buffer.from([0x11]));
        fs.writeFileSync(secondPath, Buffer.from([0x22]));

        assert.ok(await openHexViewerFile(ctx, firstPath, { forceBinary: true }));
        assert.ok(await openHexViewerFile(ctx, secondPath, { forceBinary: true }));
        created[0].dispose();

        assert.strictEqual(hexPanelRegistry.size(), 1);
        assert.ok(!hexPanelRegistry.has(firstPath), '닫은 패널이 레지스트리에 남았다');
        assert.ok(hexPanelRegistry.has(secondPath), '다른 파일의 패널까지 제거했다');
        created[0].sendReady();
        assert.strictEqual(created[0].posted.length, 0, '닫힌 패널의 ready 핸들러가 살아 있다');
        created[1].sendReady();
        assert.deepStrictEqual(Array.from(created[1].posted[0].data), [0x22]);
    });

    test('이전 패널의 지연 dispose가 같은 경로의 새 패널을 제거하지 않는다', async () => {
        const created = installFakePanelFactory();
        const ctx = createContext();
        const filePath = path.join(tempDir, 'recreated.bin');
        fs.writeFileSync(filePath, Buffer.from([0x33]));

        assert.ok(await openHexViewerFile(ctx, filePath, { forceBinary: true }));
        hexPanelRegistry.clear();
        assert.ok(await openHexViewerFile(ctx, filePath, { forceBinary: true }));
        assert.strictEqual(created.length, 2, '레지스트리 초기화 뒤 새 패널이 만들어지지 않았다');

        created[0].dispose();
        assert.strictEqual(hexPanelRegistry.size(), 1);
        assert.ok(hexPanelRegistry.has(filePath), '옛 dispose가 새 패널의 상태를 지웠다');
        created[1].sendReady();
        assert.deepStrictEqual(Array.from(created[1].posted[0].data), [0x33]);
    });

    test('한도를 넘는 파일은 패널을 만들지 않고 오류만 알린다', async () => {
        const fake = installFakePanel();
        const filePath = path.join(tempDir, 'huge.bin');
        // 한도(수십 MB)를 실제로 만들지 않고 sparse 파일로 크기만 키운다.
        const fd = fs.openSync(filePath, 'w');
        fs.ftruncateSync(fd, 512 * 1024 * 1024);
        fs.closeSync(fd);

        const ok = await openHexViewerFile(createContext(), filePath);

        assert.strictEqual(ok, false, '한도를 넘는 파일을 열었다');
        assert.ok(!fake.events.includes('create-panel'), '거부했는데 패널을 만들었다');
        assert.ok(shownErrors.length > 0, '사용자에게 아무것도 알리지 않았다');
    });

    test('읽을 수 없는 경로는 패널을 만들지 않는다', async () => {
        const fake = installFakePanel();

        const ok = await openHexViewerFile(
            createContext(),
            path.join(tempDir, 'does-not-exist.hex')
        );

        assert.strictEqual(ok, false);
        assert.ok(!fake.events.includes('create-panel'), '없는 파일에 패널을 만들었다');
        assert.ok(shownErrors.length > 0);
    });

    /**
     * Custom Editor(`.hex` 파일을 직접 열 때 뜨는 편집기)는 0.6.47 의
     * handshake 수정을 받지 못했다 — 여전히 `html` 을 넣은 **직후** 데이터를
     * 보내고 핸들러는 그 뒤에 걸었다. standalone 패널에서 고친 것과 정확히
     * 같은 데이터 유실이 남아 있었다.
     */
    test('주소 확장 손상으로 모든 데이터를 제외하면 두 진입점이 재생성 방법을 안내한다', async () => {
        const fake = installFakePanel();
        const filePath = path.join(tempDir, 'unknown-address.hex');
        fs.writeFileSync(filePath, ':00000004FC\n:01000000AA55');
        const context = createContext();
        const originalWarning = vscode.window.showWarningMessage;
        const warnings: string[] = [];
        (vscode.window as any).showWarningMessage = async (message: string) => { warnings.push(message); };
        try {
            assert.strictEqual(await openHexViewerFile(context, filePath), false);
            assert.ok(!fake.events.includes('create-panel'));
            await new HexEditorProvider(context).resolveCustomEditor(
                { uri: vscode.Uri.file(filePath), dispose() { /* no-op */ } } as vscode.CustomDocument, fake.panel
            );
            assert.strictEqual(warnings.length, 2);
            for (const warning of warnings) {
                assert.match(warning, /주소 확장|address extension/);
                assert.match(warning, /다시 생성|Regenerate/);
            }
            assert.ok(fake.panel.webview.html.includes(path.basename(filePath)));
            assert.strictEqual(fake.posted.length, 0);
        } finally {
            vscode.window.showWarningMessage = originalWarning;
        }
    });

    suite('Custom Editor 진입점 (resolveCustomEditor)', function () {
        this.timeout(20000);

        async function resolve(filePath: string, fake: FakePanel): Promise<void> {
            const provider = new HexEditorProvider(
                createContext()
            );
            await provider.resolveCustomEditor(
                { uri: vscode.Uri.file(filePath), dispose() { /* no-op */ } } as vscode.CustomDocument,
                fake.panel
            );
            assert.deepStrictEqual(fake.panel.webview.options.localResourceRoots, []);
        }

        test('IT-311: 비동기 읽기 중 닫힌 Custom Editor는 분석이 끝나도 렌더하지 않는다', async () => {
            const filePath = writeIntelHex('disposed-during-read.hex');
            const provider = new HexEditorProvider(createContext());
            const document = provider.openCustomDocument(vscode.Uri.file(filePath));
            const fake = createFakePanel();
            const mutableFs = require('fs') as typeof fs;
            const originalRead = mutableFs.promises.readFile;
            let release!: () => void;
            let started!: () => void;
            const gate = new Promise<void>(resolve => { release = resolve; });
            const reading = new Promise<void>(resolve => { started = resolve; });
            let pending: Thenable<void> | undefined;
            (mutableFs.promises as any).readFile = async (...args: Parameters<typeof originalRead>) => {
                const result = await originalRead(...args);
                if (args[0] === document.uri.fsPath) { started(); await gate; }
                return result;
            };
            try {
                pending = provider.resolveCustomEditor(document, fake.panel);
                await reading;
                fake.dispose(); document.dispose();
                release();
                await pending;
                assert.strictEqual(fake.events.includes('set-html'), false);
                assert.strictEqual(fake.events.includes('handler-installed'), false);
            } finally {
                release();
                await pending;
                mutableFs.promises.readFile = originalRead;
                fake.dispose(); document.dispose();
            }
        });

        test('IT-310: 읽기 실패한 CustomDocument도 파일 변경 없이 다시 열어 복구할 수 있다', async () => {
            const filePath = writeIntelHex('retry-shared-document.hex');
            const provider = new HexEditorProvider(createContext());
            const document = provider.openCustomDocument(vscode.Uri.file(filePath));
            const first = createFakePanel();
            const second = createFakePanel();
            const mutableFs = require('fs') as typeof fs;
            const originalRead = mutableFs.promises.readFile;
            let fail = true;
            (mutableFs.promises as any).readFile = async (...args: Parameters<typeof originalRead>) => {
                if (args[0] === document.uri.fsPath && fail) { throw new Error('temporary read failure'); }
                return originalRead(...args);
            };
            try {
                await provider.resolveCustomEditor(document, first.panel);
                assert.ok(first.panel.webview.html.includes('temporary read failure'));
                fail = false;
                await provider.resolveCustomEditor(document, second.panel);
                second.sendReady();
                assert.deepStrictEqual([...second.posted[0].data], [0xde, 0xad, 0xbe, 0xef]);
            } finally {
                mutableFs.promises.readFile = originalRead;
                first.dispose(); second.dispose(); document.dispose();
            }
        });

        test('같은 문서의 분할 패널은 한 번만 파싱하고 독립적으로 전송·재전송한다', async () => {
            const filePath = writeIntelHex('shared-document.hex');
            const provider = new HexEditorProvider(createContext());
            const document = provider.openCustomDocument(vscode.Uri.file(filePath));
            const first = createFakePanel();
            const second = createFakePanel();
            const third = createFakePanel();
            const mutableFs = require('fs') as typeof fs;
            const readFile = mutableFs.promises.readFile;
            let reads = 0;
            (mutableFs.promises as any).readFile = async (file: fs.PathOrFileDescriptor, ...args: any[]) => {
                // VS Code URI는 Windows 드라이브 문자의 대소문자를 정규화한다.
                if (file === document.uri.fsPath) { reads++; }
                return (readFile as any)(file, ...args);
            };
            try {
                await Promise.all([provider.resolveCustomEditor(document, first.panel), provider.resolveCustomEditor(document, second.panel)]);
                assert.strictEqual(reads, 1);
                first.sendReady();
                second.sendReady();
                assert.deepStrictEqual(Array.from(first.posted[0].data), [0xde, 0xad, 0xbe, 0xef]);
                assert.deepStrictEqual(second.posted[0].data, first.posted[0].data);
                first.dispose();
                second.sendReady();
                assert.strictEqual(second.posted.length, 2, '다른 분할을 닫아도 재전송할 수 있어야 한다');
                assert.deepStrictEqual(second.posted[1].data, second.posted[0].data);
                await provider.resolveCustomEditor(document, third.panel);
                third.sendReady();
                assert.strictEqual(reads, 1, '한 패널을 닫아도 문서의 공유 파싱 결과는 유지한다');
                assert.deepStrictEqual(third.posted[0].data, second.posted[0].data);
            } finally {
                (mutableFs.promises as any).readFile = readFile;
                first.dispose(); second.dispose(); third.dispose(); document.dispose();
            }
        });

        test('파일 변경과 문서 재열기는 다시 파싱하고 닫힌 문서는 지연 분석하지 않는다', async () => {
            const filePath = path.join(tempDir, 'changed-document.bin');
            fs.writeFileSync(filePath, Buffer.from([1]));
            const provider = new HexEditorProvider(createContext());
            const document = provider.openCustomDocument(vscode.Uri.file(filePath));
            const first = createFakePanel();
            const second = createFakePanel();
            const reopened = createFakePanel();
            const closed = createFakePanel();
            const freshDocument = provider.openCustomDocument(document.uri);
            try {
                await provider.resolveCustomEditor(document, first.panel);
                first.sendReady();
                fs.writeFileSync(filePath, Buffer.from([2, 3]));
                await provider.resolveCustomEditor(document, second.panel);
                second.sendReady();
                assert.deepStrictEqual(Array.from(second.posted[0].data), [2, 3]);
                first.dispose(); second.dispose(); document.dispose();
                await provider.resolveCustomEditor(document, closed.panel);
                assert.strictEqual(closed.events.includes('set-html'), false);
                await provider.resolveCustomEditor(freshDocument, reopened.panel);
                reopened.sendReady();
                assert.deepStrictEqual(Array.from(reopened.posted[0].data), [2, 3]);
            } finally {
                first.dispose(); second.dispose(); reopened.dispose(); closed.dispose();
                document.dispose(); freshDocument.dispose();
            }
        });

        test('핸들러를 HTML 보다 먼저 걸고, ready 를 받은 뒤에 보낸다', async () => {
            const fake = installFakePanel();
            const filePath = writeIntelHex('custom-editor.hex');

            await resolve(filePath, fake);

            // 이것이 결함의 핵심이다. 순서가 뒤집히면 웹뷰가 리스너를 걸기 전에
            // 데이터가 도착해 유실되고, 화면이 "불러오는 중" 에 갇힌다.
            assert.ok(
                fake.events.indexOf('handler-installed') < fake.events.indexOf('set-html'),
                `핸들러가 HTML 뒤에 걸렸다: ${fake.events.join(' → ')}`
            );
            assert.strictEqual(
                fake.posted.length, 0,
                'ready 를 받기 전에 데이터를 보냈다 — 그 메시지는 유실될 수 있다'
            );

            fake.sendReady();

            assert.strictEqual(fake.posted.length, 1, 'ready 를 받고도 데이터를 보내지 않았다');
            assert.strictEqual(fake.posted[0].command, 'hexData');
        });

        test('ready 가 오지 않아도 폴백으로 보낸다', async () => {
            const clock = controlFallbackTime();
            const fake = installFakePanel();
            await resolve(writeIntelHex('custom-editor-fallback.hex'), fake);

            assert.strictEqual(fake.posted.length, 0);
            assert.strictEqual(clock.pending(), 1);
            clock.advance(HEX_READY_FALLBACK_MS - 1);
            assert.strictEqual(fake.posted.length, 0, '시한 전에 폴백을 보내면 안 된다');
            clock.advance(1);

            assert.strictEqual(fake.posted.length, 1, '폴백 전송이 없다 — 화면이 영영 비어 있다');
            assert.strictEqual(fake.posted[0].command, 'hexData');
        });

        test('한 에디터의 ready 가 다른 에디터의 폴백을 잘라먹지 않는다', async () => {
            const clock = controlFallbackTime();
            // `readyReceived` 를 모듈 전역으로 두면 이렇게 새어 나간다. Custom
            // Editor 는 문서마다 인스턴스가 생기므로 상태도 인스턴스별이어야 한다.
            const first = installFakePanel();
            await resolve(writeIntelHex('leak-a.hex'), first);
            const second = installFakePanel();
            await resolve(writeIntelHex('leak-b.hex'), second);

            first.sendReady();
            assert.strictEqual(first.posted.length, 1, '첫 에디터가 ready 후에도 못 받았다');

            assert.strictEqual(clock.pending(), 2, '두 에디터가 독립된 타이머를 예약해야 한다');
            clock.advance(HEX_READY_FALLBACK_MS - 1);
            assert.strictEqual(second.posted.length, 0, '두 번째 에디터가 시한 전에 폴백을 받았다');
            clock.advance(1);

            assert.strictEqual(
                second.posted.length, 1,
                '다른 에디터의 ready 가 이 에디터의 폴백을 취소했다 — 이 화면은 영영 비어 있다'
            );
        });
    });

    /**
     * 폴백 타이머가 dispose 를 넘어 살아남던 문제 (0.6.50).
     *
     * `dispose()` 가 구독만 해제하고 `setTimeout` 을 남기면 두 가지가 일어난다.
     * 아래 두 케이스가 각각 그 하나씩을 본다.
     */
    suite('폴백 타이머는 dispose 와 함께 취소된다', function () {
        this.timeout(20000);

        test('ready 전에 같은 파일을 다시 열면 이전 데이터가 새 화면에 오지 않는다', async () => {
            const clock = controlFallbackTime();
            const fake = installFakePanel();
            const ctx = createContext();
            const filePath = path.join(tempDir, 'stale.bin');

            // 첫 내용을 열고 **ready 를 보내지 않는다** — 타이머가 살아 있는 상태.
            fs.writeFileSync(filePath, Buffer.from([0xaa]));
            await openHexViewerFile(ctx, filePath, { forceBinary: true });
            // 같은 파일을 새 내용으로 다시 연다. 패널 객체만 비교하면 첫 렌더의
            // 지연 fallback도 최신으로 오인할 수 있다.
            fs.writeFileSync(filePath, Buffer.from([0xbb]));
            await openHexViewerFile(ctx, filePath, { forceBinary: true });
            fake.sendReady();

            const afterReady = fake.posted.length;
            assert.strictEqual(afterReady, 1, '최신 데이터가 한 번 가야 한다');
            assert.deepStrictEqual(Array.from(fake.posted[0].data), [0xbb]);

            assert.strictEqual(clock.pending(), 1, '이전 렌더의 타이머는 취소해야 한다');
            clock.advance(HEX_READY_FALLBACK_MS);

            assert.strictEqual(
                fake.posted.length, afterReady,
                '이전 렌더의 폴백 타이머가 새 화면에 옛 바이트를 보냈다'
            );
        });

        test('Custom Editor 를 닫으면 폴백이 페이로드를 다시 만들지 않는다', async () => {
            const clock = controlFallbackTime();
            const fake = installFakePanel();
            let disposeHandler: (() => void) | undefined;
            (fake.panel as any).onDidDispose = (handler: () => void) => {
                disposeHandler = handler;
                return { dispose() { /* no-op */ } };
            };

            const resolving = new HexEditorProvider(createContext())
                .resolveCustomEditor(
                    { uri: vscode.Uri.file(writeIntelHex('closed.hex')), dispose() { /* no-op */ } } as vscode.CustomDocument,
                    fake.panel
                );

            assert.ok(disposeHandler, '비동기 분석 전에 onDidDispose를 걸어야 한다');
            disposeHandler!();   // progress가 첫 tick을 양보한 사이 사용자가 닫는다
            await resolving;

            assert.strictEqual(clock.pending(), 0, '닫힌 에디터에 폴백 타이머를 남기면 안 된다');
            clock.advance(HEX_READY_FALLBACK_MS);

            assert.strictEqual(
                fake.posted.length, 0,
                '닫힌 에디터의 폴백이 그대로 돌았다 — 최대 128MB 페이로드를 보낼 곳도 없이 다시 만든다'
            );
            assert.ok(!fake.events.includes('set-html'), '닫힌 Custom Editor를 뒤늦게 파싱·렌더했다');
        });
    });

    /**
     * 0.6.47 은 전송 순서를 보려고 호스트에 `postedMessages` 배열을 두고
     * `getPostedMessages()` 로 노출했다. 그런데 그 push 는 프로덕션 경로에서도
     * 실행돼, 파일당 최대 128MB 페이로드가 패널을 닫아도 남았다(0.6.48 에서 제거).
     *
     * 관찰은 **테스트가 주입한 가짜 패널의 `postMessage`** 가 한다 — 위 케이스들이
     * 그렇게 순서를 검사한다. 호스트에 관찰용 사본을 다시 만들면 같은 누수가
     * 조용히 돌아오므로, 레지스트리의 표면을 여기서 고정한다.
     */
    test('레지스트리는 상태를 읽기만 하고 보낸 데이터를 보관하지 않는다', () => {
        assert.deepStrictEqual(
            Object.keys(hexPanelRegistry).sort(),
            // checkRangeSource·isRangeView 는 범위 모드 패널의 원본 상태(크기·수정 시각)만 본다.
            ['checkRangeSource', 'clear', 'getHtml', 'getTitle', 'has', 'isRangeView', 'size'],
            '레지스트리에 새 표면이 생겼다 — 페이로드를 호스트에 쌓는 관찰자가 아닌지 확인하라'
        );
    });
});
