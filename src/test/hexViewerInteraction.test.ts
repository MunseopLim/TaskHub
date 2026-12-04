import * as assert from 'assert';
import * as vm from 'vm';
import { buildHexViewerHtml, buildHexViewerPayload, buildHexViewerStrings, HexFileRangeView, HexViewerPreferences, HexViewerSelection } from '../hexViewer';
import { HexParseResult, parseBinary, parseIntelHex, parseSrec } from '../hexParser';

/** 실제 생성된 스크립트 전체를 실행한다. DOM은 이벤트·포커스·표 조회 경계만 제공한다. */
function runViewer(bytes: number[], options: {
    preferences?: HexViewerPreferences;
    state?: unknown;
    result?: HexParseResult;
    maxDataReads?: number;
    maxHighlightAdds?: number;
    rangeView?: HexFileRangeView;
} = {}) {
    let focused: FakeElement | null = null;
    let selectedText = '';
    let state = options.state;
    const savedStates: unknown[] = [];
    const messages: Array<Record<string, unknown>> = [];
    const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
    class FakeElement {
        value = '';
        placeholder = '';
        textContent = '';
        className = '';
        isContentEditable = false;
        isConnected = true;
        clientHeight = 200;
        scrollTop = 0;
        style: Record<string, string> = {};
        dataset: Record<string, string> = {};
        children: FakeElement[] = [];
        private html = '';
        readonly listeners = new Map<string, Array<(event: any) => unknown>>();
        constructor(readonly tagName = 'DIV') {}
        get innerHTML(): string { return this.html; }
        set innerHTML(value: string) { this.html = value; this.children = []; }
        readonly classList = {
            add: (...names: string[]) => { this.className = [...new Set([...this.className.split(' '), ...names])].join(' '); },
            remove: (...names: string[]) => { this.className = this.className.split(' ').filter(x => !names.includes(x)).join(' '); },
            contains: (name: string) => this.className.split(' ').includes(name),
            toggle: (name: string) => {
                if (this.classList.contains(name)) { this.classList.remove(name); } else { this.classList.add(name); }
            },
        };
        addEventListener(name: string, listener: (event: any) => unknown): void {
            const list = this.listeners.get(name) ?? [];
            list.push(listener);
            this.listeners.set(name, list);
        }
        async dispatch(name: string, event: any = {}): Promise<void> {
            for (const listener of this.listeners.get(name) ?? []) { await listener({ target: this, ...event }); }
        }
        appendChild(child: FakeElement): FakeElement { this.children.push(child); return child; }
        setAttribute(): void {}
        removeAttribute(): void {}
        select(): void {}
        focus(): void { focused = this; }
        scrollIntoView(): void {}
        all(): FakeElement[] { return [this, ...this.children.flatMap(child => child.all())]; }
        contains(element: FakeElement | null): boolean { return this.all().includes(element!); }
        matches(selector: string): boolean {
            return selector.split(',').some(part => {
                const token = part.trim();
                if (/^[a-z]+$/i.test(token)) { return this.tagName.toLowerCase() === token.toLowerCase(); }
                const classes = [...token.matchAll(/\.([\w-]+)/g)].map(match => match[1]);
                if (!classes.every(name => this.classList.contains(name))) { return false; }
                const offset = token.match(/\[data-offset(?:="([^"]+)")?\]/);
                return !offset || (this.dataset.offset !== undefined && (offset[1] === undefined || this.dataset.offset === offset[1]));
            });
        }
        closest(selector: string): FakeElement | null { return this.matches(selector) ? this : null; }
        querySelectorAll(selector: string): FakeElement[] { return this.children.flatMap(child => child.all()).filter(child => child.matches(selector)); }
        querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null; }
    }
    const ids = [
        'hexContainer', 'hexHead', 'hexBody', 'statusBar', 'unitSize', 'endian', 'gotoInput',
        'gotoBtn', 'findBar', 'findMode', 'findHexInput', 'findInfo', 'findBtn', 'findClose',
        'findNext', 'findPrev', 'hexLoading', 'gotoError', 'hexAnnounce',
        'hexClipboardStatus', 'hexRangeStale', 'hexRangeRefresh',
    ];
    const elements = Object.fromEntries(ids.map(id => [id,
        new FakeElement(['gotoInput', 'findHexInput'].includes(id) ? 'INPUT' : 'DIV')
    ]));
    elements.unitSize.value = '1';
    elements.endian.value = 'little';
    elements.findMode.value = 'value';
    elements.hexContainer.appendChild(elements.hexBody);
    const documentEvents = new FakeElement();
    const windowEvents = new FakeElement();
    let nextTimer = 0;
    const delayed = new Map<number, { callback: () => unknown; delay: number }>();
    const result = options.result ?? parseBinary(Buffer.from(bytes));
    const html = buildHexViewerHtml('interaction.bin', result, undefined, undefined, options.preferences, undefined, options.rangeView);
    let dataReads = 0;
    let highlightAdds = 0;
    class BoundedSet extends Set<number> {
        override add(value: number): this {
            if (++highlightAdds > (options.maxHighlightAdds ?? Infinity)) {
                throw new Error('Visible highlights exceeded their bounded work budget.');
            }
            return super.add(value);
        }
    }
    // HTML 파서는 줄바꿈을 LF로 정규화하고 script data의 NUL을 U+FFFD로 바꾼다.
    // 원문을 곧바로 VM에 넣으면 브라우저에서만 발생하는 구문 오류를 놓친다.
    const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]
        .replace(/\r\n?/g, '\n').replace(/\0/g, '\uFFFD');
    vm.runInNewContext(script, {
        Element: FakeElement,
        HTMLElement: FakeElement,
        Uint8Array,
        Set: BoundedSet,
        acquireVsCodeApi: () => ({
            getState: () => state,
            setState: (value: unknown) => {
                state = clone(value);
                savedStates.push(state);
                return state;
            },
            postMessage: (message: Record<string, unknown>) => { messages.push(clone(message)); },
        }),
        document: {
            get activeElement() { return focused; },
            getElementById: (id: string) => elements[id],
            createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
            createDocumentFragment: () => new FakeElement(),
            querySelectorAll: (selector: string) => [...new Set(Object.values(elements).flatMap(element => element.all()))]
                .filter(element => element.matches(selector)),
            addEventListener: documentEvents.addEventListener.bind(documentEvents),
        },
        window: {
            addEventListener: windowEvents.addEventListener.bind(windowEvents),
            getSelection: () => ({ toString: () => selectedText }),
        },
        requestAnimationFrame: (callback: () => void) => { callback(); return 1; },
        setTimeout: (callback: () => unknown, delay: number) => {
            delayed.set(++nextTimer, { callback, delay });
            return nextTimer;
        },
        clearTimeout: (id: number) => { delayed.delete(id); },
    });
    return {
        elements,
        documentEvents,
        savedStates,
        messages,
        getState: () => state,
        async flushSearch(onYield?: (count: number) => Promise<void>) {
            const scheduled = [...delayed].find(([, timer]) => timer.delay === 250);
            if (!scheduled) { return 0; }
            delayed.delete(scheduled[0]);
            let done = false;
            let failure: unknown;
            const running = Promise.resolve(scheduled[1].callback()).catch(error => { failure = error; }).finally(() => { done = true; });
            let yields = 0;
            while (!done) {
                await Promise.resolve();
                const next = [...delayed].find(([, timer]) => timer.delay === 0);
                if (!next) { continue; }
                delayed.delete(next[0]);
                if (onYield) { await onYield(++yields); } else { yields++; }
                next[1].callback();
            }
            await running;
            if (failure) { throw failure; }
            return yields;
        },
        setSelectedText(text: string) { selectedText = text; },
        async postToViewer(data: Record<string, unknown>) { await windowEvents.dispatch('message', { data }); },
        /** 누른 셀에서 지나는 셀까지 끌고 놓는다. 브라우저처럼 mousedown·mousemove·mouseup·click 순서다. */
        async drag(...offsets: number[]) {
            const cellAt = (offset: number) => {
                const cell = elements.hexBody.querySelector(`.hex-cell[data-offset="${offset}"]`);
                assert.ok(cell, `offset ${offset} cell`);
                return cell;
            };
            await elements.hexBody.dispatch('mousedown', { target: cellAt(offsets[0]), button: 0, preventDefault() {} });
            for (const offset of offsets.slice(1)) {
                await elements.hexBody.dispatch('mousemove', { target: cellAt(offset), buttons: 1 });
            }
            await windowEvents.dispatch('mouseup');
            await elements.hexBody.dispatch('click', { target: cellAt(offsets[offsets.length - 1]) });
        },
        selectedCells() {
            return elements.hexBody.querySelectorAll('.hex-cell.selected').map(cell => cell.dataset.offset);
        },
        async load(initialSelection?: HexViewerSelection) {
            const payload = buildHexViewerPayload(result);
            const data = new Proxy(payload.data, {
                get(target, key) {
                    if (typeof key === 'string' && /^\d+$/.test(key)
                        && ++dataReads > (options.maxDataReads ?? Infinity)) {
                        throw new Error('Search exceeded its linear data-read budget.');
                    }
                    return Reflect.get(target, key, target);
                },
            });
            await windowEvents.dispatch('message', { data: { command: 'hexData', data, gap: payload.gap, initialSelection } });
        },
        async clickByte(offset: number, shiftKey = false) {
            const cell = elements.hexBody.querySelector(`.hex-cell[data-offset="${offset}"]`);
            assert.ok(cell, `offset ${offset} cell`);
            await elements.hexBody.dispatch('click', { target: cell, shiftKey });
        },
        async key(key: string, shiftKey = false) {
            await elements.hexContainer.dispatch('keydown', { key, shiftKey, preventDefault() {} });
        },
        async copy(target: FakeElement) {
            let copied: string | undefined;
            let prevented = false;
            await documentEvents.dispatch('copy', {
                target,
                clipboardData: { setData: (type: string, value: string) => { if (type === 'text/plain') { copied = value; } } },
                preventDefault: () => { prevented = true; },
            });
            return { copied, prevented };
        },
    };
}

suite('Hex Viewer 연속 조작', () => {
    test('드래그로 앞뒤 범위를 선택하고 Cmd/Ctrl+C는 보이는 값을 복사하며 무엇을 복사했는지 알린다', async () => {
        const viewer = runViewer(Array.from({ length: 32 }, (_, index) => index), {
            preferences: { unitSize: 4, endian: 'little', findMode: 'bytes' },
        });
        await viewer.load();
        await viewer.drag(8, 12, 16);
        assert.deepStrictEqual(viewer.selectedCells(), ['8', '12', '16']);
        viewer.elements.hexContainer.focus();
        assert.deepStrictEqual(await viewer.copy(viewer.elements.hexContainer), {
            copied: '0B0A0908 0F0E0D0C 13121110', prevented: true,
        });
        assert.deepStrictEqual(viewer.messages.filter(message => message.command === 'rememberHexCopy'), [{
            command: 'rememberHexCopy', text: '0B0A0908 0F0E0D0C 13121110',
            hex: '08090A0B0C0D0E0F10111213', unitSize: 4, endian: 'little',
        }]);

        // 뒤쪽 셀에서 앞쪽으로 끌어도 같은 범위 규칙을 따른다. 드래그 뒤의 click이 범위를 한 칸으로 되돌리지 않는다.
        await viewer.drag(16, 4);
        assert.deepStrictEqual(viewer.selectedCells(), ['4', '8', '12', '16']);
    });

    test('우클릭은 선택 밖의 바이트를 먼저 선택하고, 메뉴 복사 요청은 보이는 값과 원본 바이트를 나눠 보낸다', async () => {
        const viewer = runViewer([0x08, 0x00, 0x00, 0x20, 0x01, 0x01, 0x00, 0x08], {
            preferences: { unitSize: 4, endian: 'little', findMode: 'bytes' },
        });
        await viewer.load();
        await viewer.clickByte(0);
        const outside = viewer.elements.hexBody.querySelector('.hex-cell[data-offset="4"]')!;
        await viewer.elements.hexContainer.dispatch('contextmenu', { target: outside });
        assert.deepStrictEqual(viewer.selectedCells(), ['4']);
        await viewer.clickByte(0);
        await viewer.clickByte(4, true);
        const inside = viewer.elements.hexBody.querySelector('.hex-cell[data-offset="0"]')!;
        await viewer.elements.hexContainer.dispatch('contextmenu', { target: inside });
        assert.deepStrictEqual(viewer.selectedCells(), ['0', '4']);
        assert.ok(viewer.messages.some(message => message.command === 'hexContextMenu'));

        await viewer.postToViewer({ command: 'hexCopyRequest', mode: 'display' });
        await viewer.postToViewer({ command: 'hexCopyRequest', mode: 'raw' });
        assert.deepStrictEqual(viewer.messages.filter(message => message.command === 'copyDisplayText' || message.command === 'copyHexBytes'), [
            { command: 'copyDisplayText', text: '20000008 08000101', hex: '0800002001010008', unitSize: 4, endian: 'little' },
            { command: 'copyHexBytes', hex: '0800002001010008', unitSize: 4, endian: 'little' },
        ]);
        await viewer.postToViewer({ command: 'hexClipboardCopied', mode: 'raw' });
        assert.strictEqual(viewer.elements.hexClipboardStatus.textContent, buildHexViewerStrings().hexClipboardCopied);
    });

    test('초기 byte 범위는 표시 단위와 무관하게 지정한 바이트만 세고 복사한다', async () => {
        for (const [unitSize, startOffset, endOffset, copied, selectedCells] of [
            [1, 16, 23, '10 11 12 13 14 15 16 17', ['16', '17', '18', '19', '20', '21', '22', '23']],
            [2, 16, 23, '1110 1312 1514 1716', ['16', '18', '20', '22']],
            [4, 16, 23, '13121110 17161514', ['16', '20']],
            [8, 16, 23, '1716151413121110', ['16']],
            [4, 17, 18, '1211', ['16']],
            [4, 17, 21, '14131211 15', ['16', '20']],
            [8, 21, 21, '15', ['16']],
            [4, 30, 31, '1F1E', ['28']],
        ] as const) {
            const viewer = runViewer(Array.from({ length: 32 }, (_, index) => index), {
                preferences: { unitSize, endian: 'little', findMode: 'bytes' },
            });
            await viewer.load({ startOffset, endOffset });
            viewer.elements.hexContainer.focus();
            assert.deepStrictEqual(await viewer.copy(viewer.elements.hexContainer), { copied, prevented: true });
            assert.deepStrictEqual(viewer.elements.hexBody.querySelectorAll('.hex-cell.selected')
                .map(cell => cell.dataset.offset), selectedCells);
            if (endOffset > startOffset) {
                const label = buildHexViewerStrings().statusSelected.replace('{n}', String(endOffset - startOffset + 1));
                assert.ok(viewer.elements.statusBar.innerHTML.includes(label), viewer.elements.statusBar.innerHTML);
            }
            if (endOffset - startOffset < 3) {
                assert.ok(!viewer.elements.statusBar.innerHTML.includes('u32:'), '선택 밖의 바이트를 숫자 해석에 사용했다');
            }
        }
    });

    test('비정렬 초기 범위 이후 Shift 이동은 요청 시작점의 첫 unit을 기준으로 확장한다', async () => {
        const viewer = runViewer(Array.from({ length: 34 }, (_, index) => index), {
            preferences: { unitSize: 4, endian: 'big', findMode: 'bytes' },
        });
        await viewer.load({ startOffset: 17, endOffset: 21 });
        viewer.elements.hexContainer.focus();
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, '11121314 15');
        await viewer.key('ArrowLeft', true);
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, '10111213 14');
        assert.ok(viewer.elements.statusBar.innerHTML.includes(buildHexViewerStrings().statusSelected.replace('{n}', '5')));
        await viewer.key('End', true);
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, '11121314 15161718 191A1B1C 1D1E1F20 21');
        assert.ok(viewer.elements.statusBar.innerHTML.includes(buildHexViewerStrings().statusSelected.replace('{n}', '17')));
        await viewer.key('ArrowLeft');
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, '1C1D1E1F');
    });

    test('Shift 클릭과 키보드는 같은 unit 범위를 앞뒤로 확장하고 끝의 부분 unit만 포함한다', async () => {
        const viewer = runViewer(Array.from({ length: 18 }, (_, index) => index), {
            preferences: { unitSize: 4, endian: 'big', findMode: 'bytes' },
        });
        await viewer.load();
        await viewer.clickByte(8);
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, '08090A0B');
        await viewer.clickByte(0, true);
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, '00010203 04050607 08090A0B');
        await viewer.key('ArrowRight', true);
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, '04050607 08090A0B');
        await viewer.key('End', true);
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, '08090A0B 0C0D0E0F 1011');
        await viewer.key('ArrowRight');
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, '1011');
        assert.ok(viewer.elements.statusBar.innerHTML.includes(buildHexViewerStrings().statusSelected.replace('{n}', '2')));
        viewer.elements.unitSize.value = '8';
        await viewer.elements.unitSize.dispatch('change');
        assert.strictEqual(viewer.elements.statusBar.textContent, buildHexViewerStrings().statusHint);
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).prevented, false);
        await viewer.key('Home');
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, '0001020304050607');
    });

    test('비정렬 Go to와 Find는 실제 요청·일치 범위에서 복사를 끝낸다', async () => {
        const viewer = runViewer(Array.from({ length: 18 }, (_, index) => index), {
            preferences: { unitSize: 4, endian: 'big', findMode: 'bytes' },
        });
        await viewer.load();
        viewer.elements.gotoInput.value = '0x03';
        await viewer.elements.gotoBtn.dispatch('click');
        viewer.elements.hexContainer.focus();
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, '03040506');
        await viewer.key('ArrowRight');
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, '04050607');
        await viewer.elements.findBtn.dispatch('click');
        for (const [query, copied, selectedCells] of [
            ['05 06', '0506', ['4']],
            ['05 06 07 08 09', '05060708 09', ['4', '8']],
            ['10 11', '1011', ['16']],
        ] as const) {
            viewer.elements.findHexInput.value = query;
            await viewer.elements.findHexInput.dispatch('input');
            await viewer.flushSearch();
            viewer.elements.hexContainer.focus();
            assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, copied);
            assert.deepStrictEqual(viewer.elements.hexBody.querySelectorAll('.hex-cell.selected')
                .map(cell => cell.dataset.offset), selectedCells);
        }
        await viewer.elements.endian.dispatch('change');
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).copied, '1011');
    });

    test('긴 공통 접두사 검색은 선형 작업량 안에서 마지막 일치 위치를 찾는다', async () => {
        const bytes = Array<number>(65536).fill(0x41);
        bytes[bytes.length - 1] = 0x42;
        const viewer = runViewer(bytes, {
            preferences: { unitSize: 1, endian: 'big', findMode: 'ascii' },
            maxDataReads: bytes.length * 8,
            maxHighlightAdds: 20000,
        });
        await viewer.load();
        await viewer.elements.findBtn.dispatch('click');
        viewer.elements.findHexInput.value = 'A'.repeat(8192) + 'B';
        await viewer.elements.findHexInput.dispatch('input');
        assert.ok(await viewer.flushSearch() > 0, '검색이 이벤트 처리를 허용하지 않았다');
        assert.strictEqual(viewer.elements.findInfo.textContent, '1 / 1');
        assert.strictEqual(viewer.elements.hexBody.querySelector('.find-current')?.dataset.offset, String(bytes.length - 8193));
    });

    test('긴 중첩 매치는 가시 셀만 강조하고 다음·이전 결과를 이동한다', async () => {
        const viewer = runViewer(Array<number>(32768).fill(0x41), {
            preferences: { unitSize: 1, endian: 'big', findMode: 'ascii' },
            maxDataReads: 32768 * 8,
            maxHighlightAdds: 20000,
        });
        await viewer.load();
        await viewer.elements.findBtn.dispatch('click');
        viewer.elements.findHexInput.value = 'A'.repeat(16384);
        await viewer.elements.findHexInput.dispatch('input');
        await viewer.flushSearch();
        assert.strictEqual(viewer.elements.findInfo.textContent, `1 / ${(10000).toLocaleString()}+`);
        assert.strictEqual(viewer.elements.hexBody.querySelector('.find-current')?.dataset.offset, '0');
        await viewer.elements.findNext.dispatch('click');
        assert.strictEqual(viewer.elements.findInfo.textContent, `2 / ${(10000).toLocaleString()}+`);
        assert.strictEqual(viewer.elements.hexBody.querySelector('.find-current')?.dataset.offset, '1');
        await viewer.elements.findPrev.dispatch('click');
        assert.strictEqual(viewer.elements.hexBody.querySelector('.find-current')?.dataset.offset, '0');
    });

    test('sparse HEX의 gap 채움값과 gap을 가로지른 부분 패턴은 검색되지 않는다', async () => {
        const result: HexParseResult = {
            format: 'intel', minAddress: 0, maxAddress: 6, byteCount: 6,
            data: new Map([[0, 0xFF], [2, 0xFF], [3, 0xFF], [4, 0xAA], [5, 0xFF], [6, 0xFF]]),
        };
        const viewer = runViewer([], { result, preferences: { unitSize: 1, endian: 'big', findMode: 'bytes' } });
        await viewer.load();
        await viewer.elements.findBtn.dispatch('click');
        for (const [query, count, first] of [['FF', '1 / 5', '0'], ['FF FF', '1 / 2', '2'], ['FF FF AA', '1 / 1', '2']] as const) {
            viewer.elements.findHexInput.value = query;
            await viewer.elements.findHexInput.dispatch('input');
            await viewer.flushSearch();
            assert.strictEqual(viewer.elements.findInfo.textContent, count);
            assert.strictEqual(viewer.elements.hexBody.querySelector('.find-current')?.dataset.offset, first);
            assert.strictEqual(viewer.elements.hexBody.querySelector('.find-current[data-offset="1"]'), null);
            if (query === 'FF FF') {
                await viewer.elements.findNext.dispatch('click');
                assert.strictEqual(viewer.elements.findInfo.textContent, '2 / 2');
                assert.strictEqual(viewer.elements.hexBody.querySelector('.find-current')?.dataset.offset, '5');
            }
        }
        viewer.elements.findHexInput.value = 'FF FF FF';
        await viewer.elements.findHexInput.dispatch('input');
        await viewer.flushSearch();
        assert.strictEqual(viewer.elements.findInfo.textContent, buildHexViewerStrings().findNoMatches);
        assert.strictEqual(viewer.elements.hexBody.querySelector('.find-current, .find-highlight'), null);
    });

    test('긴 검색의 접두사 계산 중 닫기·새 입력은 이전 결과의 선택 이동을 취소한다', async () => {
        for (const close of [true, false]) {
            const bytes = Array<number>(65536).fill(0x41);
            bytes[bytes.length - 1] = 0x42;
            const viewer = runViewer(bytes, { preferences: { unitSize: 1, endian: 'big', findMode: 'ascii' } });
            await viewer.load();
            await viewer.clickByte(3);
            await viewer.elements.findBtn.dispatch('click');
            viewer.elements.findHexInput.value = 'A'.repeat(40000) + 'B';
            await viewer.elements.findHexInput.dispatch('input');
            const yields = await viewer.flushSearch(async count => {
                if (count !== 1) { return; }
                assert.strictEqual(viewer.elements.findInfo.textContent, buildHexViewerStrings().finding);
                if (close) {
                    await viewer.elements.findClose.dispatch('click');
                } else {
                    viewer.elements.findHexInput.value = 'B';
                    await viewer.elements.findHexInput.dispatch('input');
                }
            });
            assert.strictEqual(yields, 1, '취소된 검색이 계속 계산됐다');
            assert.strictEqual(viewer.elements.findInfo.textContent, '');
            assert.match(viewer.elements.statusBar.innerHTML, /0x00000003/);
            assert.strictEqual(viewer.elements.hexBody.querySelector('.find-current, .find-highlight'), null);
            if (!close) {
                await viewer.flushSearch();
                assert.strictEqual(viewer.elements.findInfo.textContent, '1 / 1');
                assert.strictEqual(viewer.elements.hexBody.querySelector('.find-current')?.dataset.offset, String(bytes.length - 1));
            }
        }
    });

    test('마지막 표시 단위·엔디안·검색 방식을 첫 렌더와 검색에 적용한다', async () => {
        for (const [findMode, input, offset, placeholder] of [
            ['value', '0102', '4', '20020000'],
            ['bytes', '01 02', '4', '00 00 02 20'],
            ['ascii', 'AB', '2', 'Hello'],
        ] as const) {
            const preferences: HexViewerPreferences = { unitSize: 2, endian: 'big', findMode };
            const viewer = runViewer([0x02, 0x01, 0x41, 0x42, 0x01, 0x02], { preferences });
            const { elements } = viewer;
            assert.strictEqual(elements.unitSize.value, '2');
            assert.strictEqual(elements.endian.value, 'big');
            assert.strictEqual(elements.findMode.value, findMode);
            assert.strictEqual(elements.findHexInput.placeholder, placeholder);
            assert.deepStrictEqual(viewer.savedStates, [preferences]);
            assert.deepStrictEqual(viewer.messages, [{ command: 'ready' }], '초기 복원은 전역 설정을 덮어쓰지 않는다');
            await viewer.load();
            assert.deepStrictEqual(elements.hexBody.querySelectorAll('.hex-cell[data-offset]')
                .map(cell => cell.textContent), ['0201', '4142', '0102']);
            await elements.findBtn.dispatch('click');
            elements.findHexInput.value = input;
            await elements.findHexInput.dispatch('input');
            await viewer.flushSearch();
            assert.strictEqual(elements.findInfo.textContent, '1 / 1');
            assert.strictEqual(elements.hexBody.querySelector('.find-current')?.dataset.offset, offset);
        }
    });

    test('설정 변경은 세 설정만 저장하고 탭 재생성 시 전역 기본값보다 우선 복원한다', async () => {
        const viewer = runViewer([0x01, 0x02, 0x41, 0x42]);
        const { elements } = viewer;
        await viewer.load();
        elements.unitSize.value = '2';
        await elements.unitSize.dispatch('change');
        elements.endian.value = 'big';
        await elements.endian.dispatch('change');
        elements.findMode.value = 'ascii';
        await elements.findMode.dispatch('change');
        const preferences: HexViewerPreferences = { unitSize: 2, endian: 'big', findMode: 'ascii' };
        const changes: HexViewerPreferences[] = [
            { unitSize: 2, endian: 'little', findMode: 'value' },
            { unitSize: 2, endian: 'big', findMode: 'value' },
            preferences,
        ];
        assert.deepStrictEqual(viewer.savedStates, [
            { unitSize: 1, endian: 'little', findMode: 'value' }, ...changes,
        ]);
        assert.deepStrictEqual(viewer.messages.filter(message => message.command === 'updatePreferences'),
            changes.map(change => ({ command: 'updatePreferences', ...change })));

        elements.gotoInput.value = '0x02';
        await elements.gotoBtn.dispatch('click');
        await elements.findBtn.dispatch('click');
        elements.findHexInput.value = 'AB';
        await elements.findHexInput.dispatch('input');
        await viewer.flushSearch();
        await viewer.clickByte(0);
        assert.deepStrictEqual(viewer.getState(), preferences, '주소·검색어·선택·바이트는 설정에 저장하지 않는다');

        const restored = runViewer([0x01, 0x02, 0x41, 0x42], {
            preferences: { unitSize: 8, endian: 'little', findMode: 'bytes' },
            state: viewer.getState(),
        });
        await restored.load();
        assert.strictEqual(restored.elements.unitSize.value, '2');
        assert.strictEqual(restored.elements.endian.value, 'big');
        assert.strictEqual(restored.elements.findMode.value, 'ascii');
        assert.strictEqual(restored.elements.hexBody.querySelector('.hex-cell[data-offset="0"]')?.textContent, '0102');
        assert.strictEqual(restored.elements.gotoInput.value, '');
        assert.strictEqual(restored.elements.findHexInput.value, '');
        assert.strictEqual(restored.elements.findBar.classList.contains('visible'), false);
        assert.strictEqual(restored.messages.some(message => message.command === 'updatePreferences'), false);
    });

    test('손상된 탭 설정은 필드별로 마지막 전역 설정에 폴백하여 렌더한다', async () => {
        const preferences: HexViewerPreferences = { unitSize: 4, endian: 'big', findMode: 'ascii' };
        for (const state of [null, false, 'invalid', [], { unitSize: 3, endian: 'invalid', findMode: 'invalid' }]) {
            const viewer = runViewer([1, 2, 3, 4], { preferences, state });
            await viewer.load();
            assert.deepStrictEqual(viewer.getState(), preferences);
            assert.strictEqual(viewer.elements.hexBody.querySelector('.hex-cell[data-offset="0"]')?.textContent, '01020304');
        }
        const viewer = runViewer([1, 2, 3, 4], {
            preferences,
            state: { unitSize: 2, endian: 'BIG', findMode: 'bytes', search: 'private text' },
        });
        await viewer.load();
        assert.deepStrictEqual(viewer.getState(), { unitSize: 2, endian: 'big', findMode: 'bytes' });
        assert.strictEqual(viewer.elements.hexBody.querySelector('.hex-cell[data-offset="0"]')?.textContent, '0102');
    });

    test('ASCII 검색은 일반 문자와 NUL·DEL 경계 바이트를 찾는다', async () => {
        const viewer = runViewer([0x80, 0x41, 0x00, 0x7F, 0xFF]);
        const { elements } = viewer;
        await viewer.load();
        await elements.findBtn.dispatch('click');
        elements.findMode.value = 'ascii';
        await elements.findMode.dispatch('change');
        for (const [input, offset] of [['A', 1], ['\x00', 2], ['\x7F', 3]] as const) {
            elements.findHexInput.value = input;
            await elements.findHexInput.dispatch('input');
            await viewer.flushSearch();
            assert.strictEqual(elements.findInfo.textContent, '1 / 1');
            assert.ok(elements.statusBar.innerHTML.includes(`0x${offset.toString(16).padStart(8, '0')}`));
            assert.strictEqual(elements.hexBody.querySelector('.find-current')?.dataset.offset, String(offset));
        }
    });

    test('Go to 오류는 알림 대신 입력칸 옆에 표시하고 입력을 고치면 지운다', async () => {
        const viewer = runViewer([0x01, 0x02, 0x03, 0x04]);
        const { elements } = viewer;
        await viewer.load();
        const strings = buildHexViewerStrings();
        elements.gotoInput.value = 'zz';
        await elements.gotoBtn.dispatch('click');
        assert.strictEqual(elements.gotoError.textContent, strings.gotoInvalidFormat);
        elements.gotoInput.value = '0x100';
        await elements.gotoInput.dispatch('input');
        assert.strictEqual(elements.gotoError.textContent, '', '입력을 고치면 이전 오류가 사라진다');
        await elements.gotoBtn.dispatch('click');
        assert.match(elements.gotoError.textContent, /0x3\b/, '마지막 오프셋을 알려 준다');
        elements.gotoInput.value = '0x02';
        await elements.gotoBtn.dispatch('click');
        assert.strictEqual(elements.gotoError.textContent, '');
        assert.match(elements.hexAnnounce.textContent, /0x03$/, '선택한 바이트를 짧게 알린다');
        assert.ok(!viewer.messages.some(message => message.command === 'gotoError'), '호스트 알림으로 보내지 않는다');
    });

    test('ASCII 검색에 비ASCII 문자를 넣으면 안내하고 이전 검색 강조를 지운다', async () => {
        const viewer = runViewer([0x41, 0x80, 0xFF]);
        const { elements } = viewer;
        await viewer.load();
        await elements.findBtn.dispatch('click');
        elements.findMode.value = 'ascii';
        await elements.findMode.dispatch('change');
        for (const input of ['\x80', '한', '😀']) {
            elements.findHexInput.value = 'A';
            await elements.findHexInput.dispatch('input');
            await viewer.flushSearch();
            assert.strictEqual(elements.findInfo.textContent, '1 / 1');
            assert.ok(elements.hexBody.querySelector('.find-current'));
            elements.findHexInput.value = input;
            await elements.findHexInput.dispatch('input');
            await viewer.flushSearch();
            assert.strictEqual(elements.findInfo.textContent, buildHexViewerStrings().findAsciiOnly);
            assert.strictEqual(elements.hexBody.querySelector('.find-current, .find-highlight'), null);
        }
    });

    test('Endian 변경은 Value 검색 위치와 선택 숫자 해석을 함께 갱신한다', async () => {
        const viewer = runViewer([1, 2, 0, 2, 1]);
        const { elements } = viewer;
        await viewer.load();
        await elements.findBtn.dispatch('click');
        elements.unitSize.value = '2';
        await elements.unitSize.dispatch('change');
        elements.findHexInput.value = '0102';
        await elements.findHexInput.dispatch('input');
        await viewer.flushSearch();
        assert.match(elements.statusBar.innerHTML, /0x00000003/);
        elements.endian.value = 'big';
        await elements.endian.dispatch('change');
        assert.match(elements.statusBar.innerHTML, /0x00000000/);
        assert.match(elements.statusBar.innerHTML, /u16: 0x0102 \(258\)/);
        await viewer.clickByte(0);
        elements.findHexInput.value = '';
        await elements.findHexInput.dispatch('input');
        await viewer.flushSearch();
        elements.endian.value = 'little';
        await elements.endian.dispatch('change');
        assert.match(elements.statusBar.innerHTML, /u16: 0x0201 \(513\)/);
        elements.unitSize.value = '1';
        await elements.unitSize.dispatch('change');
        assert.strictEqual(elements.statusBar.textContent, buildHexViewerStrings().statusHint);
    });

    test('검색 닫기는 예약 검색을 취소하고 Endian 변경으로 다시 열리지 않는다', async () => {
        const viewer = runViewer([1, 2, 0, 2, 1]);
        const { elements } = viewer;
        await viewer.load();
        await elements.findBtn.dispatch('click');
        elements.findHexInput.value = '0102';
        await elements.findHexInput.dispatch('input');
        await viewer.flushSearch();
        assert.match(elements.statusBar.innerHTML, /0x00000003/);
        await elements.findClose.dispatch('click');
        elements.endian.value = 'big';
        await elements.endian.dispatch('change');
        assert.strictEqual(elements.findInfo.textContent, '');
        assert.match(elements.statusBar.innerHTML, /0x00000003/, '닫은 검색이 선택을 첫 결과로 이동하면 안 된다');
        for (const closeId of ['findClose', 'findBtn']) {
            await elements.findBtn.dispatch('click');
            elements.findHexInput.value = '0102';
            await elements.findHexInput.dispatch('input');
            await elements[closeId].dispatch('click');
            await viewer.flushSearch();
            assert.strictEqual(elements.findInfo.textContent, '');
            assert.strictEqual(elements.findBar.classList.contains('visible'), false);
            assert.match(elements.statusBar.innerHTML, /0x00000003/);
        }
    });

    test('바이트 선택 후 입력 필드·일반 텍스트·그리드의 복사 대상이 섞이지 않는다', async () => {
        const viewer = runViewer([0xAA, 0xBB]);
        await viewer.load();
        await viewer.clickByte(0);
        assert.deepStrictEqual(await viewer.copy(viewer.elements.hexContainer), { copied: 'AA', prevented: true });
        for (const id of ['findHexInput', 'gotoInput']) {
            const input = viewer.elements[id];
            input.value = '1234';
            input.focus();
            assert.deepStrictEqual(await viewer.copy(input), { copied: undefined, prevented: false });
        }
        viewer.elements.statusBar.isContentEditable = true;
        viewer.elements.statusBar.focus();
        assert.strictEqual((await viewer.copy(viewer.elements.statusBar)).prevented, false);
        viewer.elements.hexContainer.focus();
        viewer.setSelectedText('selected ordinary text');
        assert.strictEqual((await viewer.copy(viewer.elements.hexContainer)).prevented, false);
        viewer.setSelectedText('');
        assert.deepStrictEqual(await viewer.copy(viewer.elements.hexContainer), { copied: 'AA', prevented: true });
    });
});

suite('HEX/SREC 손상 레코드', () => {
    const intelRecord = (type: number, bytes: number[], address = 0): string => {
        const payload = [bytes.length, address >>> 8, address & 0xFF, type, ...bytes];
        const checksum = -payload.reduce((sum, byte) => sum + byte, 0) & 0xFF;
        return ':' + [...payload, checksum].map(byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
    };

    test('16진수가 아닌 접미사는 바이트·주소·체크섬에 사용할 수 없다', () => {
        for (const text of [':010000000ZFF', ':010Z000000FF', ':01000000FFFZ']) {
            const result = parseIntelHex(text);
            assert.strictEqual(result.byteCount, 0, text);
            assert.strictEqual(result.invalidRecordCount, 1);
        }
        const result = parseSrec('S10400000ZFB');
        assert.strictEqual(result.byteCount, 0);
        assert.strictEqual(result.invalidRecordCount, 1);
    });

    test('손상 레코드를 제외하고 읽은 파일에는 불완전한 데이터임을 표시한다', () => {
        const result = parseIntelHex(':010000000ZFF\n:01000100AA54\n:00000001FF');
        assert.deepStrictEqual([...result.data], [[1, 0xAA]]);
        assert.strictEqual(result.invalidRecordCount, 1);
        const html = buildHexViewerHtml('damaged.hex', result);
        assert.ok(html.includes(buildHexViewerStrings().invalidRecords.replace('{n}', '1')));
    });

    test('잘못된 주소 확장 뒤의 데이터를 이전 기준 주소로 표시하지 않는다', () => {
        const result = parseIntelHex(':00000004FC\n:01000000AA55');
        assert.deepStrictEqual([...result.data], []);
        assert.strictEqual(result.invalidRecordCount, 1);
        assert.strictEqual(result.unaddressedRecordCount, 1);
    });

    test('주소 확장이 손상되면 정상 확장 레코드가 나올 때까지 데이터를 제외한다', () => {
        for (const type of [2, 4]) {
            for (const damaged of [
                intelRecord(type, [0, 1], 1), // 주소 필드는 0000이어야 한다.
                intelRecord(type, [0]),
                intelRecord(type, [0, 1]).slice(0, -2) + '00',
            ]) {
                const result = parseIntelHex([
                    intelRecord(2, [0, 1]), intelRecord(0, [0xAA]),
                    damaged, intelRecord(0, [0xBB], 1), intelRecord(0, [0xCC], 2),
                    intelRecord(type, [0, 2]), intelRecord(0, [0xDD]),
                ].join('\n'));
                assert.deepStrictEqual([...result.data], [[0x10, 0xAA], [type === 2 ? 0x20 : 0x20000, 0xDD]]);
                assert.strictEqual(result.invalidRecordCount, 1);
                assert.strictEqual(result.unaddressedRecordCount, 2);
                const html = buildHexViewerHtml('damaged-base.hex', result);
                assert.ok(html.includes(buildHexViewerStrings().unaddressedRecords.replace('{n}', '2')));
            }
        }
    });

    test('접두사가 깨진 입력 줄은 계수하고 빈 줄·명시적 주석은 제외한다', () => {
        for (const [parse, valid, damaged] of [
            [parseIntelHex, ':01000000AA55', '!01000000BB44'],
            [parseSrec, 'S1040000AA51', '!1040000BB40'],
        ] as const) {
            const result = parse(['', '; comment', '# comment', '// comment', valid, damaged, 'garbage'].join('\n'));
            assert.deepStrictEqual([...result.data], [[0, 0xAA]]);
            assert.strictEqual(result.invalidRecordCount, 2);
            const html = buildHexViewerHtml('damaged-prefix', result);
            assert.ok(html.includes(buildHexViewerStrings().invalidRecords.replace('{n}', '2')));
        }
    });
});

suite('Hex Viewer 파일 범위 보기', () => {
    test('원본 변경 알림을 받으면 안내를 보이고, 새로 고침 버튼은 호스트에 요청만 보낸다', async () => {
        const viewer = runViewer([1, 2, 3, 4], {
            result: parseBinary(Buffer.from([1, 2, 3, 4]), 0x1000),
            rangeView: { label: 'main', offset: 0x1000, length: 4, onRequestSourceRefresh: () => undefined },
        });
        const stale = viewer.elements.hexRangeStale as any;
        stale.hidden = true;
        await viewer.load({ startOffset: 0, endOffset: 3 });
        assert.deepStrictEqual(viewer.selectedCells(), ['0', '1', '2', '3'], '범위 전체를 처음 선택해야 한다');
        assert.strictEqual(stale.hidden, true);

        await viewer.postToViewer({ command: 'hexSourceChanged' });
        assert.strictEqual(stale.hidden, false, '원본 변경 안내가 보이지 않는다');

        await viewer.elements.hexRangeRefresh.dispatch('click');
        assert.ok(viewer.messages.some(message => message.command === 'refreshRangeSource'));
    });
});
