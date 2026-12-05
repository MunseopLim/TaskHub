import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as vm from 'vm';
import * as vscode from 'vscode';
import { buildSheetMap, getRowsByPath, SheetEntry, parseValue, coerceEditedCellValue, coerceEditedArrayItems, shouldOfferRecovery, shouldSuppressJsonEditorSelfWrite, RecoveryEntry, makeRecoveryStore, MinimalWorkspaceState, buildDraftSnapshot, DraftSnapshotInput, decideSaveResult, SaveResultInput, effectiveBaseline, resolveActiveDraftState, ActiveCellEdit } from '../jsonEditorUtils';
import {
    wrapIfArray, unwrapIfRootArray, ROOT_ARRAY_KEY, getWebviewContent,
    isSupportedJsonRoot, unsupportedJsonRootMessage,
    jsonPanelRegistry, openJsonEditorFile, openJsonEditorFromUri, RECOVERY_STATE_KEY,
} from '../jsonEditor';
import { assertSupportedJsonNumbers, parseJsonEditorText, serializeJsonEditorText, UnsupportedJsonNumberError } from '../jsonEditorUtils';

function readSourceForRegex(filePath: string): string {
    return fs.readFileSync(filePath, 'utf-8').replace(/\r\n/g, '\n');
}

// ── 배포되는 webview 스크립트를 통째로 부팅하는 하네스 ─────────────────────
//
// 예전에는 `src/jsonEditor.ts` 의 **소스 문자열**을 정규식으로 뜯어 "이 글자가
// 있는가" 를 봤다. 그 방식은 로직이 틀려도 통과하고, 주석·들여쓰기만 바뀌어도
// 깨진다. 여기서는 `getWebviewContent()` 가 만든 HTML 의 인라인 스크립트를
// **그대로** 실행한다 — 쓰는 전역은 `document` · `window` · `setTimeout` ·
// `acquireVsCodeApi` · 로직 번들뿐이라 작은 가짜 DOM 으로 충분하다.
//
// 표 DOM 은 실제 `renderTable()` 이 `innerHTML` 을 바꿀 때마다 **현재 데이터에서
// 새로 만든다** (예전 요소는 `isConnected = false` 가 된다). 셀 종류는
// `renderCellEdit` 의 규칙을 따른다. 테스트는 클릭·키 입력·메시지로만 스크립트를
// 움직이고, 상태는 스크립트 끝에 끼운 읽기 전용 probe 로 읽는다.

type FakeListener = (event: any) => unknown;

class FakeElement {
    readonly listeners = new Map<string, FakeListener[]>();
    readonly classes = new Set<string>();
    readonly attrs = new Map<string, string>();
    readonly children: FakeElement[] = [];
    readonly style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    value = '';
    textContent = '';
    disabled = false;
    hidden = false;
    tabIndex = -1;
    className = '';
    id = '';
    isConnected = true;
    onclick: (() => void) | null = null;
    /** 이 요소 안에서 `querySelector(All)` 이 돌려줄 것. */
    within: Record<string, FakeElement[]> = {};
    /** `closest(selector)` 가 돌려줄 조상. */
    ancestors: Record<string, () => FakeElement | null> = {};
    private markup = '';
    readonly classList = {
        add: (...names: string[]) => { names.forEach(name => this.classes.add(name)); },
        remove: (...names: string[]) => { names.forEach(name => this.classes.delete(name)); },
        contains: (name: string) => this.classes.has(name),
        toggle: (name: string, force?: boolean) => {
            const on = force ?? !this.classes.has(name);
            if (on) { this.classes.add(name); } else { this.classes.delete(name); }
            return on;
        },
    };
    constructor(private readonly dom: FakeDom, readonly tagName: string) {}
    get innerHTML(): string { return this.markup; }
    set innerHTML(value: string) {
        this.markup = value;
        this.children.length = 0;
        this.dom.rendered(this);
    }
    addEventListener(type: string, fn: FakeListener): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
    }
    removeEventListener(): void { /* 스크립트가 해제하지 않는다 */ }
    /** 이 요소에 이벤트를 보낸다. 핸들러가 기본 동작을 막았는지 돌려준다. */
    fire(type: string, init: Record<string, unknown> = {}): boolean {
        let prevented = false;
        const event = {
            target: this,
            preventDefault: () => { prevented = true; },
            stopPropagation: () => { /* 버블링을 흉내 내지 않는다 */ },
            ...init,
        };
        for (const fn of [...(this.listeners.get(type) ?? [])]) { fn(event); }
        return prevented;
    }
    click(): void {
        if (this.onclick) { this.onclick(); }
        this.fire('click');
    }
    focus(): void { this.dom.activeElement = this; }
    blur(): void { /* 포커스 이동은 테스트가 activeElement 로 정한다 */ }
    select(): void { /* 선택 영역은 보지 않는다 */ }
    setAttribute(name: string, value: string): void { this.attrs.set(name, String(value)); }
    getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
    removeAttribute(name: string): void { this.attrs.delete(name); }
    appendChild(child: FakeElement): FakeElement { this.children.push(child); return child; }
    querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null; }
    querySelectorAll(selector: string): FakeElement[] {
        const found = this.within[selector];
        if (!found) {
            this.dom.unknownSelectors.add(selector);
            return [];
        }
        return found;
    }
    closest(selector: string): FakeElement | null { return this.ancestors[selector]?.() ?? null; }
    contains(other: unknown): boolean {
        return other === this || (other instanceof FakeElement && other.ancestors.td?.() === this);
    }
    matches(): boolean { return false; }
    getBoundingClientRect(): { top: number; height: number } { return { top: 0, height: 20 }; }
    getClientRects(): unknown[] { return []; }
}

interface FakeCell {
    row: number;
    col: string;
    kind: 'input' | 'textarea' | 'json' | 'array';
    td: FakeElement;
    view: FakeElement;
    /** 편집 컨트롤. 배열 셀은 항목 input 들. */
    editors: FakeElement[];
    convert: Record<string, FakeElement>;
    removeButtons: FakeElement[];
    addButton?: FakeElement;
}

interface FakeTable {
    cells: FakeCell[];
    deleteButtons: FakeElement[];
    dragRows: FakeElement[];
    all: FakeElement[];
}

const EMPTY_TABLE: FakeTable = { cells: [], deleteButtons: [], dragRows: [], all: [] };

class FakeDom {
    activeElement: FakeElement | null;
    readonly body: FakeElement;
    readonly unknownSelectors = new Set<string>();
    readonly documentListeners = new Map<string, FakeListener[]>();
    private readonly byId = new Map<string, FakeElement>();
    table: FakeTable = EMPTY_TABLE;
    /** `renderTable()` 이 표를 다시 그린 횟수. */
    renders = 0;
    /** 현재 활성 시트의 행 배열을 읽는다. 부팅 뒤 probe 가 채운다. */
    activeRows: () => unknown = () => undefined;

    constructor() {
        this.body = new FakeElement(this, 'body');
        this.activeElement = this.body;
    }

    getElementById(id: string): FakeElement {
        let element = this.byId.get(id);
        if (!element) {
            element = new FakeElement(this, 'div');
            element.id = id;
            this.byId.set(id, element);
        }
        return element;
    }

    createElement(tag: string): FakeElement { return new FakeElement(this, tag); }

    addEventListener(type: string, fn: FakeListener): void {
        const list = this.documentListeners.get(type) ?? [];
        list.push(fn);
        this.documentListeners.set(type, list);
    }

    /** document 에 이벤트를 보낸다. 기본 동작을 막았는지 돌려준다. */
    fire(type: string, init: Record<string, unknown> = {}): boolean {
        let prevented = false;
        const event = {
            target: this.activeElement,
            preventDefault: () => { prevented = true; },
            stopPropagation: () => { /* 버블링을 흉내 내지 않는다 */ },
            ...init,
        };
        for (const fn of [...(this.documentListeners.get(type) ?? [])]) { fn(event); }
        return prevented;
    }

    rendered(element: FakeElement): void {
        if (element.id !== 'tableWrapper') { return; }
        for (const old of this.table.all) { old.isConnected = false; }
        this.table = buildFakeTable(this, this.activeRows());
        this.renders++;
    }

    querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null; }

    querySelectorAll(selector: string): FakeElement[] {
        const t = this.table;
        const editorsOf = (kinds: FakeCell['kind'][]) => t.cells.filter(c => kinds.includes(c.kind)).flatMap(c => c.editors);
        const removes = t.cells.flatMap(c => c.removeButtons);
        const adds = t.cells.flatMap(c => (c.addButton ? [c.addButton] : []));
        const byRow = /^td\[data-row="(\d+)"\]$/.exec(selector);
        if (byRow) { return t.cells.filter(c => c.row === Number(byRow[1])).map(c => c.td); }
        switch (selector) {
            case 'td[data-row]':
            case 'td[data-col]':
                return t.cells.map(c => c.td);
            case 'td.editing':
                return t.cells.map(c => c.td).filter(td => td.classes.has('editing'));
            case '.cell-edit input[type="text"]:not([data-arr-idx])':
                return editorsOf(['input']);
            case '.cell-edit textarea':
                return editorsOf(['textarea', 'json']);
            case '.cell-edit input[data-arr-idx]':
                return editorsOf(['array']);
            case '.cell-edit input, .cell-edit textarea':
                return editorsOf(['input', 'textarea', 'json', 'array']);
            case '.cell-edit [data-remove-arr], .cell-edit [data-add-arr]':
                return [...removes, ...adds];
            case '.cell-edit input[data-arr-idx], .cell-edit [data-remove-arr], .cell-edit [data-add-arr]':
                return [...editorsOf(['array']), ...removes, ...adds];
            case '[data-remove-arr]':
                return removes;
            case '[data-add-arr]':
                return adds;
            case '[data-convert]':
                return t.cells.flatMap(c => Object.values(c.convert));
            case '[data-delete-row]':
                return t.deleteButtons;
            case 'tr[data-drag-row]':
                return t.dragRows;
            case 'button[data-move-row]':
            case '#tableWrapper tbody tr':
            case '.drag-over-top, .drag-over-bottom':
                return [];
            default:
                this.unknownSelectors.add(selector);
                return [];
        }
    }
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 실제 `renderTable` / `renderCellEdit` 이 만드는 것과 같은 종류의 컨트롤을 만든다. */
function buildFakeTable(dom: FakeDom, rows: unknown): FakeTable {
    if (!Array.isArray(rows)) { return EMPTY_TABLE; }
    const columns: string[] = [];
    for (const row of rows) {
        if (!isPlainJsonObject(row)) { continue; }
        for (const key of Object.keys(row)) {
            if (!columns.includes(key)) { columns.push(key); }
        }
    }
    const table: FakeTable = { cells: [], deleteButtons: [], dragRows: [], all: [] };
    const make = (tag: string) => {
        const element = new FakeElement(dom, tag);
        table.all.push(element);
        return element;
    };
    rows.forEach((row, rowIdx) => {
        const tr = make('tr');
        tr.dataset = { dragRow: String(rowIdx) };
        table.dragRows.push(tr);
        const del = make('button');
        del.dataset = { deleteRow: String(rowIdx) };
        table.deleteButtons.push(del);
        if (!isPlainJsonObject(row)) { return; }
        for (const col of columns) {
            const val = Object.hasOwn(row, col) ? row[col] : undefined;
            const multiline = typeof val === 'string' && /[\r\n]/.test(val);
            let kind: FakeCell['kind'];
            if (isPlainJsonObject(val) || (typeof val === 'string' && val.includes('\r'))) {
                kind = 'json';
            } else if (Array.isArray(val)) {
                const primitives = val.every(item => !isPlainJsonObject(item) && !Array.isArray(item));
                kind = primitives && !val.some(item => typeof item === 'string' && /[\r\n]/.test(item)) ? 'array' : 'json';
            } else {
                kind = multiline ? 'textarea' : 'input';
            }
            const td = make('td');
            td.dataset = { row: String(rowIdx), col };
            const view = make('div');
            view.classes.add('cell-view');
            const editors: FakeElement[] = [];
            const removeButtons: FakeElement[] = [];
            let addButton: FakeElement | undefined;
            if (kind === 'array') {
                (val as unknown[]).forEach((_, i) => {
                    const input = make('input');
                    input.dataset = { arrIdx: String(i) };
                    editors.push(input);
                    const remove = make('button');
                    remove.dataset = { removeArr: String(i) };
                    removeButtons.push(remove);
                });
                addButton = make('button');
                addButton.dataset = { addArr: 'true' };
            } else {
                const editor = make(kind === 'input' ? 'input' : 'textarea');
                if (kind === 'json') { editor.classes.add('json-edit'); }
                editors.push(editor);
            }
            const convert: Record<string, FakeElement> = {};
            for (const mode of ['split', 'retype', 'join']) {
                const button = make('button');
                button.dataset = { convert: mode };
                button.classes.add('convert-btn');
                convert[mode] = button;
            }
            const inTd = () => td;
            const editingTd = () => (td.classes.has('editing') ? td : null);
            for (const element of [td, view, ...editors, ...removeButtons, ...(addButton ? [addButton] : []), ...Object.values(convert)]) {
                element.ancestors = { 'td': inTd, 'td[data-row]': inTd, 'td.editing': editingTd };
            }
            const textareas = kind === 'textarea' || kind === 'json' ? editors : [];
            td.within = {
                '.cell-view': [view],
                '.cell-edit input, .cell-edit textarea': editors,
                '.cell-edit input[data-arr-idx]': kind === 'array' ? editors : [],
                '.cell-edit textarea.json-edit': kind === 'json' ? editors : [],
                '.cell-edit textarea': textareas,
                '.cell-edit input': kind === 'input' || kind === 'array' ? editors : [],
                '.convert-btn': Object.values(convert),
                '[data-add-arr]': addButton ? [addButton] : [],
                '.cell-edit [data-remove-arr]': removeButtons,
            };
            table.cells.push({ row: rowIdx, col, kind, td, view, editors, convert, removeButtons, addButton });
        }
    });
    return table;
}

/** 배포되는 로직 번들 (`dist/jsonEditorWebview.js`). 같은 realm 에서 한 번만 읽는다. */
let cachedWebviewLogic: unknown;
function webviewLogicBundle(): unknown {
    if (cachedWebviewLogic === undefined) {
        const bundlePath = path.resolve(__dirname, '..', '..', 'dist', 'jsonEditorWebview.js');
        assert.ok(fs.existsSync(bundlePath), `번들이 없다: ${bundlePath} (node esbuild.js 를 먼저 돌린다)`);
        cachedWebviewLogic = new Function(`${fs.readFileSync(bundlePath, 'utf-8')}\n;return TaskHubJsonEditorLogic;`)();
        assert.ok(cachedWebviewLogic, '번들이 TaskHubJsonEditorLogic 을 내보내지 않았다');
    }
    return cachedWebviewLogic;
}

const HARNESS_WEBVIEW = { cspSource: 'https://test.invalid' } as unknown as vscode.Webview;
const HARNESS_SESSION = 7;
const HARNESS_LOGIC_URI = 'https://test.invalid/jsonEditorWebview.js';

interface WebviewProbeState {
    data: any;
    modified: boolean;
    lastSavedSnapshot: string | null;
    pending: [number, string][];
    lastRecoverableDraft: unknown;
    activeIdx: number;
    editRevision: number;
}

/** `getWebviewContent()` 가 만든 HTML 을 그대로 부팅한다. */
function bootJsonEditorWebview(html: string) {
    const inline = html.match(/<script nonce="[^"]+">\n([\s\S]*?)<\/script>/);
    assert.ok(inline, '인라인 script 본문을 찾지 못했다');
    const anchor = '    // Initial render & baseline history';
    assert.ok(inline![1].includes(anchor), 'probe 를 끼울 부팅 지점을 찾지 못했다');
    // 읽기 전용 probe. 스크립트의 지역 상태를 테스트가 볼 수 있게 할 뿐 아무것도
    // 바꾸지 않는다. 부팅 렌더 **앞**에 두어 첫 renderTable 부터 표를 만들 수 있다.
    const probeCall = '    __probe({\n'
        + '        rows: () => getActiveRows(),\n'
        + '        state: () => ({ data: data, modified: modified, lastSavedSnapshot: lastSavedSnapshot,'
        + ' pending: Array.from(pendingSaveSnapshots.entries()), lastRecoverableDraft: lastRecoverableDraft,'
        + ' activeIdx: activeIdx, editRevision: editRevision }),\n'
        + '    });\n';
    const script = inline![1].replace(anchor, probeCall + anchor);
    const sessionMatch = html.match(/const SESSION_ID = (\d+);/);
    assert.ok(sessionMatch, 'SESSION_ID 를 찾지 못했다');
    const session = Number(sessionMatch![1]);

    const dom = new FakeDom();
    const posted: any[] = [];
    const timers: (() => void)[] = [];
    const windowListeners = new Map<string, FakeListener[]>();
    const fakeWindow = {
        onerror: null as unknown,
        addEventListener(type: string, fn: FakeListener) {
            const list = windowListeners.get(type) ?? [];
            list.push(fn);
            windowListeners.set(type, list);
        },
    };
    const vscodeApi = {
        postMessage: (message: unknown) => { posted.push(structuredClone(message)); },
        getState: () => undefined,
        setState: () => { /* 쓰지 않는다 */ },
    };
    let probe: { rows: () => unknown; state: () => WebviewProbeState } | undefined;
    new Function('window', 'document', 'acquireVsCodeApi', 'TaskHubJsonEditorLogic', 'setTimeout', '__probe', script)(
        fakeWindow, dom, () => vscodeApi, webviewLogicBundle(),
        (fn: () => void) => { timers.push(fn); return timers.length; },
        (p: typeof probe) => {
            probe = p;
            dom.activeRows = () => p!.rows();
        },
    );
    assert.ok(probe, 'probe 가 실행되지 않았다');

    const cell = (row: number, col: string): FakeCell => {
        const found = dom.table.cells.find(c => c.row === row && c.col === col);
        assert.ok(found, `표에 ${row}행 ${col} 셀이 없다`);
        return found!;
    };
    const harness = {
        dom,
        posted,
        session,
        state: (): WebviewProbeState => {
            const s = probe!.state();
            return { ...s, data: JSON.parse(JSON.stringify(s.data)) };
        },
        /** 호스트가 보내는 메시지. 세션은 이 webview 의 것을 붙인다(덮어쓸 수 있다). */
        send(message: Record<string, unknown>) {
            for (const fn of windowListeners.get('message') ?? []) { fn({ data: { session, ...message } }); }
        },
        commands: (command: string) => posted.filter(m => m.command === command),
        /** webview 가 host 에 알린 dirty 전이들. */
        modifiedValues: () => posted.filter(m => m.command === 'modified').map(m => m.value as boolean),
        clearPosted() { posted.length = 0; },
        cell,
        /** 실제 클릭 경로(beginEdit)로 셀을 연다. 열린 셀의 첫 편집 컨트롤을 돌려준다. */
        open(row: number, col: string): FakeElement {
            cell(row, col).view.fire('click');
            const opened = cell(row, col);
            assert.ok(opened.td.classes.has('editing'), `${row}행 ${col} 셀이 편집 상태가 되지 않았다`);
            return opened.editors[0];
        },
        /** 키 입력 한 번 — document 캡처 리스너와 그 컨트롤의 input 리스너가 차례로 받는다. */
        type(editor: FakeElement, value: string) {
            editor.value = value;
            dom.fire('input', { target: editor });
            editor.fire('input');
        },
        /** 셀을 열고 값을 바꾼 뒤 Enter(textarea 는 Ctrl+Enter) 로 확정한다. */
        edit(row: number, col: string, value: string) {
            const editor = harness.open(row, col);
            harness.type(editor, value);
            const kind = cell(row, col).kind;
            editor.fire('keydown', kind === 'input' || kind === 'array' ? { key: 'Enter' } : { key: 'Enter', ctrlKey: true });
        },
        click(id: string) { dom.getElementById(id).click(); },
        /** document 수준 단축키. 기본 동작을 막았는지 돌려준다. */
        shortcut(key: string, init: Record<string, unknown> = {}) { return dom.fire('keydown', { key, ctrlKey: true, ...init }); },
        flushTimers() { while (timers.length > 0) { timers.shift()!(); } },
        pendingTimers: () => timers.length,
    };
    return harness;
}

function bootWebviewWith(data: Record<string, unknown>, options: { saved?: Record<string, unknown>; baselineUnknown?: boolean } = {}) {
    return bootJsonEditorWebview(getWebviewContent(
        data, options.saved, '/tmp/harness.json', HARNESS_WEBVIEW, options.baselineUnknown ?? false,
        HARNESS_SESSION, HARNESS_LOGIC_URI
    ));
}

suite('JsonEditorUtils Test Suite', () => {
    suite('원문 형식을 보존하는 JSON 저장', () => {
        test('한 값만 바꿔도 CRLF·BOM·정수 키 순서·숫자 표기·끝 줄바꿈을 유지한다', () => {
            const original = '\uFEFF{\r\n\t"10": 1e2,\r\n\t"2": { "value": "old" },\r\n\t"0": -0\r\n}';
            const data = parseJsonEditorText(original) as Record<string, any>;
            data['2'].value = 'new';
            assert.strictEqual(serializeJsonEditorText(original, data), original.replace('"old"', '"new"'));
        });
        test('minified 배열의 셀 편집은 한 토큰만 바꾼다', () => {
            const original = '[{"10":1,"2":2},{"text":"a\\r\\nb"}]\n';
            const data = JSON.parse(original);
            data[0]['2'] = 3;
            assert.strictEqual(serializeJsonEditorText(original, data), original.replace('"2":2', '"2":3'));
        });
        test('키·행 추가와 삭제도 원래 순서와 문서 형식을 따른다', () => {
            const original = '{"10":1,"2":2,"rows":[1,2]}';
            const data = { '10': 1, '2': 2, rows: [2], added: { text: '한글' } };
            const saved = serializeJsonEditorText(original, data);
            assert.strictEqual(saved, '{"10":1,"2":2,"rows":[2],"added":{"text":"한글"}}');
            assert.deepStrictEqual(JSON.parse(saved), data);
        });
        test('빈 값·이스케이프 키·중복 키와 배열을 JSON 의미대로 저장한다', () => {
            const original = '{ "a":1, "a":2, "\\u0062":[], "__proto__":null }';
            const data = JSON.parse(original);
            data.a = 3;
            data.b = [null, true, false, { k: '"\\\n' }];
            const saved = serializeJsonEditorText(original, data);
            assert.ok(saved.startsWith('{ "a":1, "a":3,'));
            assert.deepStrictEqual(JSON.parse(saved), data);
        });
    });
    suite('숫자 원문 손실 차단', () => {
        test('안전 정수 경계와 값이 같은 십진 표기·숫자 문자열을 보존한다', () => {
            const raw = '{"rows":[9007199254740991,-9007199254740991,1.2300e2,0.1,5e-324,"9007199254740993","1e400"]}';
            assert.deepStrictEqual(parseJsonEditorText(raw), JSON.parse(raw));
            assert.strictEqual(coerceEditedCellValue('9007199254740993', 'old string'), '9007199254740993');
        });

        test('큰 문자열과 이스케이프 안의 숫자는 스택 소진 없이 그대로 보존한다', () => {
            const initial = { rows: [{ text: 'a'.repeat(8 * 1024 * 1024), escaped: '\\"1e400\\\\9007199254740993' }] };
            assert.deepStrictEqual(parseJsonEditorText(JSON.stringify(initial)), initial);
            for (const raw of ['+.1234567890123456789', '.1234567890123456789', '+1e400']) {
                assert.throws(() => coerceEditedCellValue(raw, 1), UnsupportedJsonNumberError);
            }
        });

        test('큰 정수·소수 반올림·overflow·underflow를 파싱 전에 손실시키지 않는다', () => {
            for (const raw of ['9007199254740992', '9007199254740993', '-9007199254740993', '1e400', '1e-400', '0.1234567890123456789']) {
                assert.throws(() => parseJsonEditorText('{"rows":[{"id":' + raw + '}]}'), UnsupportedJsonNumberError, raw);
                assert.throws(() => coerceEditedCellValue(raw, 1), UnsupportedJsonNumberError, raw);
                assert.throws(() => coerceEditedArrayItems([raw], [1]), UnsupportedJsonNumberError, raw);
                assert.throws(() => coerceEditedArrayItems([raw], ['']), UnsupportedJsonNumberError, raw);
            }
        });

        test('이미 파싱된 복구·저장 메시지와 미커밋 draft도 검사한다', () => {
            for (const number of [NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
                assert.throws(() => assertSupportedJsonNumbers({ rows: [{ number }] }), UnsupportedJsonNumberError);
            }
            for (const edit of [
                { rawInputValue: '9007199254740993' },
                { rawInputValue: '{"id":1e400}', isJsonEdit: true },
                { rawInputValue: '', arrValues: ['9007199254740993'] },
            ]) {
                const data = { rows: [{ id: edit.arrValues ? [1] : 1 }] };
                assert.deepStrictEqual(buildDraftSnapshot({ data, sheetPath: ['rows'], rowIdx: 0, col: 'id', lastSavedSnapshot: null, ...edit }), { kind: 'skip' });
            }
        });
    });
    suite('buildSheetMap', () => {
        test('flat array sheets', () => {
            const data = {
                sheet1: [{ a: 1 }],
                sheet2: [{ b: 2 }]
            };
            const result = buildSheetMap(data);
            assert.deepStrictEqual(result, [
                { label: 'sheet1', path: ['sheet1'] },
                { label: 'sheet2', path: ['sheet2'] }
            ]);
        });

        test('nested object with sub-arrays', () => {
            const data = {
                sheet1: [{ a: 1 }],
                sheet2: {
                    info: [{ name: 'test' }],
                    test: [{ name: 'test2' }]
                }
            };
            const result = buildSheetMap(data);
            assert.deepStrictEqual(result, [
                { label: 'sheet1', path: ['sheet1'] },
                { label: 'sheet2 > info', path: ['sheet2', 'info'] },
                { label: 'sheet2 > test', path: ['sheet2', 'test'] }
            ]);
        });

        test('nested object with non-array values are skipped', () => {
            const data = {
                config: {
                    name: 'test',
                    items: [{ a: 1 }]
                }
            };
            const result = buildSheetMap(data);
            assert.deepStrictEqual(result, [
                { label: 'config > items', path: ['config', 'items'] }
            ]);
        });

        test('empty object returns empty map', () => {
            const result = buildSheetMap({});
            assert.deepStrictEqual(result, []);
        });

        test('mixed: arrays, objects, and primitives', () => {
            const data = {
                list: [{ x: 1 }],
                nested: {
                    sub: [{ y: 2 }]
                },
                count: 42,
                label: 'text'
            };
            const result = buildSheetMap(data as Record<string, unknown>);
            assert.deepStrictEqual(result, [
                { label: 'list', path: ['list'] },
                { label: 'nested > sub', path: ['nested', 'sub'] }
            ]);
        });

        test('empty arrays are included', () => {
            const data = {
                empty: [] as unknown[]
            };
            const result = buildSheetMap(data);
            assert.deepStrictEqual(result, [
                { label: 'empty', path: ['empty'] }
            ]);
        });
    });

    suite('getRowsByPath', () => {
        const data = {
            sheet1: [{ a: 1 }, { a: 2 }],
            sheet2: {
                info: [{ name: 'test' }],
                test: [{ name: 'test2' }]
            }
        };

        test('single-level path', () => {
            const rows = getRowsByPath(data, ['sheet1']);
            assert.deepStrictEqual(rows, [{ a: 1 }, { a: 2 }]);
        });

        test('two-level path', () => {
            const rows = getRowsByPath(data, ['sheet2', 'info']);
            assert.deepStrictEqual(rows, [{ name: 'test' }]);
        });

        test('returns reference to original array (mutations propagate)', () => {
            const testData = { items: [{ v: 1 }] };
            const rows = getRowsByPath(testData, ['items']);
            assert.ok(rows);
            rows!.push({ v: 2 });
            assert.strictEqual((testData.items as unknown[]).length, 2);
        });

        test('invalid path returns null', () => {
            const rows = getRowsByPath(data, ['nonexistent']);
            assert.strictEqual(rows, null);
        });

        test('path to non-array returns null', () => {
            const rows = getRowsByPath({ config: 'string' }, ['config']);
            assert.strictEqual(rows, null);
        });

        test('deep invalid path returns null', () => {
            const rows = getRowsByPath(data, ['sheet2', 'nonexistent']);
            assert.strictEqual(rows, null);
        });
    });

    suite('wrapIfArray', () => {
        test('should wrap top-level array', () => {
            const data = [{ id: 'a' }, { id: 'b' }];
            const result = wrapIfArray(data);
            assert.strictEqual(result.isRootArray, true);
            assert.ok(ROOT_ARRAY_KEY in result.wrapped);
            assert.deepStrictEqual(result.wrapped[ROOT_ARRAY_KEY], data);
        });

        test('should not wrap object', () => {
            const data = { items: [1, 2, 3] };
            const result = wrapIfArray(data);
            assert.strictEqual(result.isRootArray, false);
            assert.deepStrictEqual(result.wrapped, data);
        });

        test('should wrap empty array', () => {
            const result = wrapIfArray([]);
            assert.strictEqual(result.isRootArray, true);
            assert.deepStrictEqual(result.wrapped[ROOT_ARRAY_KEY], []);
        });

        test('wrapped array works with buildSheetMap', () => {
            const data = [{ id: 'action1', title: 'Test' }];
            const { wrapped } = wrapIfArray(data);
            const sheets = buildSheetMap(wrapped);
            assert.strictEqual(sheets.length, 1);
            assert.strictEqual(sheets[0].label, ROOT_ARRAY_KEY);
            assert.deepStrictEqual(sheets[0].path, [ROOT_ARRAY_KEY]);
        });

        test('wrapped array rows accessible via getRowsByPath', () => {
            const data = [{ id: 'a' }, { id: 'b' }];
            const { wrapped } = wrapIfArray(data);
            const rows = getRowsByPath(wrapped, [ROOT_ARRAY_KEY]);
            assert.deepStrictEqual(rows, data);
        });

        /**
         * 스칼라 루트도 유효한 JSON 이라 `JSON.parse` 를 통과한다. 걸러 내지
         * 않으면 그대로 webview 로 넘어가는데, `null` 은 거기서
         * `Object.keys(null)` 로 **TypeError** 를 낸다 — 확장 호스트가 아니라
         * webview 안이라 오류 알림도 없이 패널만 텅 빈 채 열린다.
         */
        test('스칼라 루트는 던져서 막는다', () => {
            for (const root of [null, 42, 'text', true]) {
                assert.throws(() => wrapIfArray(root), /object or array roots|객체나 배열/, String(root));
            }
        });

        test('`null` 은 webview 의 buildSheetMap 을 실제로 깨뜨린다 (막아야 하는 이유)', () => {
            assert.throws(() => buildSheetMap(null as any), TypeError);
        });

        test('원시값이 든 배열과 `[null]` 은 정상 루트다', () => {
            // 막을 것은 **루트**가 스칼라인 경우뿐이다. 원소는 무엇이든 좋다.
            for (const data of [[null], [1, 2, 3], ['a', 'b']]) {
                const result = wrapIfArray(data);
                assert.strictEqual(result.isRootArray, true);
                assert.deepStrictEqual(result.wrapped[ROOT_ARRAY_KEY], data);
                assert.doesNotThrow(() => buildSheetMap(result.wrapped));
            }
        });
    });

    suite('isSupportedJsonRoot', () => {
        test('객체와 배열만 통과한다', () => {
            for (const ok of [{}, { a: 1 }, [], [1, 2]]) {
                assert.strictEqual(isSupportedJsonRoot(ok), true, JSON.stringify(ok));
            }
            for (const bad of [null, 42, 'text', true, undefined]) {
                assert.strictEqual(isSupportedJsonRoot(bad), false, String(bad));
            }
        });

        test('거절 사유가 어떤 루트였는지 밝힌다', () => {
            // 무엇이 잘못됐는지 모르면 사용자가 파일을 고칠 수 없다.
            assert.match(unsupportedJsonRootMessage(null), /null/);
            assert.match(unsupportedJsonRootMessage(42), /number/);
            assert.match(unsupportedJsonRootMessage('x'), /string/);
        });
    });

    suite('unwrapIfRootArray', () => {
        test('should unwrap when isRootArray is true', () => {
            const original = [{ id: 'a' }];
            const wrapped = { [ROOT_ARRAY_KEY]: original };
            const result = unwrapIfRootArray(wrapped, true);
            assert.deepStrictEqual(result, original);
        });

        test('should return object as-is when isRootArray is false', () => {
            const data = { items: [1, 2] };
            const result = unwrapIfRootArray(data, false);
            assert.deepStrictEqual(result, data);
        });

        test('should return object as-is when key is missing and isRootArray is true', () => {
            const data = { other: 'value' };
            const result = unwrapIfRootArray(data as any, true);
            assert.deepStrictEqual(result, data);
        });

        test('round-trip: wrap then unwrap preserves original array', () => {
            const original = [{ id: '1', title: 'A' }, { id: '2', title: 'B' }];
            const { wrapped, isRootArray } = wrapIfArray(original);
            const restored = unwrapIfRootArray(wrapped, isRootArray);
            assert.deepStrictEqual(restored, original);
        });

        test('round-trip: wrap then unwrap preserves original object', () => {
            const original = { links: [{ title: 'x', link: 'y' }] };
            const { wrapped, isRootArray } = wrapIfArray(original);
            const restored = unwrapIfRootArray(wrapped, isRootArray);
            assert.deepStrictEqual(restored, original);
        });
    });

    suite('coerceEditedCellValue (string type preservation)', () => {
        test('keeps a leading-zero numeric string as a string when original was a string', () => {
            // Regression: before the fix, editing "00123" committed the value as
            // the number 123 and lost the leading zeros.
            assert.strictEqual(coerceEditedCellValue('00123', 'original'), '00123');
        });

        test('keeps the literal "true" / "false" / "null" as strings when original was a string', () => {
            assert.strictEqual(coerceEditedCellValue('true', ''), 'true');
            assert.strictEqual(coerceEditedCellValue('false', ''), 'false');
            assert.strictEqual(coerceEditedCellValue('null', ''), 'null');
        });

        test('still coerces values when the original cell was a number', () => {
            assert.strictEqual(coerceEditedCellValue('42', 7), 42);
        });

        test('still coerces values when the original cell was a boolean', () => {
            assert.strictEqual(coerceEditedCellValue('false', true), false);
        });

        test('parseValue behaves as the documented coercion', () => {
            assert.strictEqual(parseValue(''), '');
            assert.strictEqual(parseValue('null'), null);
            assert.strictEqual(parseValue('true'), true);
            assert.strictEqual(parseValue('false'), false);
            assert.strictEqual(parseValue('42'), 42);
            assert.strictEqual(parseValue('Infinity'), 'Infinity');
            assert.strictEqual(parseValue('-Infinity'), '-Infinity');
            assert.strictEqual(parseValue('hello'), 'hello');
        });
    });

    /**
     * 저장 응답을 기다리는 동안의 dirty 기준.
     *
     * 이 규칙이 없으면 A→B 저장 후 **응답 전에 A 로 undo** 했을 때 webview 가
     * 옛 baseline(A) 과 비교해 "변경 없음" 으로 판정한다. 그러면 dirty 도 안 켜지고
     * recovery 스냅샷도 보내지 않는데, host 는 저장과 함께 recovery 를 이미
     * 지웠다 — 패널을 닫는 순간 undo 결과를 되살릴 방법이 없다.
     */
    suite('effectiveBaseline', () => {
        test('pending 이 없으면 saved baseline 을 쓴다', () => {
            assert.strictEqual(effectiveBaseline(new Map(), '{"a":0}'), '{"a":0}');
        });

        test('pending 이 있으면 그 스냅샷이 기준이다', () => {
            const pending = new Map([[1, '{"a":1}']]);
            assert.strictEqual(effectiveBaseline(pending, '{"a":0}'), '{"a":1}');
        });

        test('저장 직후 옛 내용으로 undo 하면 dirty 로 판정된다', () => {
            // 디스크로 가는 것은 {"a":1}. 화면은 undo 로 {"a":0} 이 됐다.
            const pending = new Map([[1, '{"a":1}']]);
            const baseline = effectiveBaseline(pending, '{"a":0}');
            assert.notStrictEqual(
                '{"a":0}', baseline,
                'undo 결과가 clean 으로 판정되면 recovery 가 빈 채로 남는다'
            );
        });

        test('여러 저장이 겹치면 가장 최근 요청이 기준이다', () => {
            const pending = new Map([[1, '{"a":1}'], [2, '{"a":2}']]);
            assert.strictEqual(effectiveBaseline(pending, '{"a":0}'), '{"a":2}');
        });

        test('boot 직전(baseline null)도 그대로 돌려준다', () => {
            assert.strictEqual(effectiveBaseline(new Map(), null), null);
        });
    });

    /**
     * 저장 응답 처리의 두 경합.
     *
     * 1. host 는 파일을 바꿔 열 때 **패널을 재사용**한다(`currentPanel.reveal`
     *    + 새 html). 저장은 파일을 쓴 뒤 recovery 엔트리를 지우느라 `await` 로
     *    이벤트 루프를 놓아 주므로, 그 사이 다른 파일이 열리면 이전 파일의
     *    응답이 **새 webview** 로 배달된다. 그 응답으로 baseline 을 옮기면
     *    디스크에 쓰인 적 없는 새 파일의 편집이 clean 이 되어 닫는 순간 사라진다.
     * 2. seq 를 못 찾으면 무엇이 저장됐는지 모른다. 그때 현재 data 를 baseline
     *    으로 잡는 것은 1번과 똑같은 유실이다.
     */
    suite('decideSaveResult', () => {
        function input(over: Partial<SaveResultInput> = {}): SaveResultInput {
            return {
                sessionId: 3,
                message: { success: true, seq: 1, session: 3 },
                pendingSnapshots: new Map([[1, '{"a":1}']]),
                currentSnapshot: '{"a":1}',
                lastSavedSnapshot: '{"a":0}',
                ...over,
            };
        }

        test('보낸 스냅샷을 baseline 으로 옮기고 clean 이 된다', () => {
            const d = decideSaveResult(input());
            assert.deepStrictEqual(d, { kind: 'apply', lastSavedSnapshot: '{"a":1}', dirty: false });
        });

        test('응답을 기다리는 사이의 편집은 dirty 로 남는다', () => {
            // 디스크에 들어간 것은 {"a":1} 인데 화면은 이미 {"a":2} 다.
            const d = decideSaveResult(input({ currentSnapshot: '{"a":2}' }));
            assert.strictEqual(d.kind, 'apply');
            assert.strictEqual((d as any).lastSavedSnapshot, '{"a":1}', 'baseline 은 보낸 것이어야 한다');
            assert.strictEqual((d as any).dirty, true, '응답 후에도 미저장 편집이 남아 있다');
        });

        test('다른 세션의 응답은 무시한다 (패널 재사용 경합)', () => {
            const d = decideSaveResult(input({
                message: { success: true, seq: 1, session: 2 },   // 이전 파일의 세션
                currentSnapshot: '{"new":"unsaved"}',
                lastSavedSnapshot: '{"new":"disk"}',
            }));
            assert.deepStrictEqual(d, { kind: 'ignore' });
        });

        test('세션이 없는(옛 형식) 응답도 무시한다', () => {
            const d = decideSaveResult(input({ message: { success: true, seq: 1 } }));
            assert.deepStrictEqual(d, { kind: 'ignore' });
        });

        test('알 수 없는 seq 는 baseline 을 옮기지 않는다', () => {
            const d = decideSaveResult(input({
                message: { success: true, seq: 99, session: 3 },
                currentSnapshot: '{"a":2}',
                lastSavedSnapshot: '{"a":0}',
            }));
            assert.deepStrictEqual(d, { kind: 'keep', dirty: true });
        });

        test('알 수 없는 seq 는 현재 값이 옛 baseline 과 같아도 clean 이 아니다', () => {
            // 사용자가 옛 baseline 으로 undo 해 두었더라도, 디스크에는 그 사이의
            // **다른** pending 스냅샷이 들어가 있을 수 있다. 화면과 옛 baseline 이
            // 같다는 사실은 디스크와 화면이 같다는 근거가 못 된다.
            const d = decideSaveResult(input({
                message: { success: true, seq: 99, session: 3 },
                currentSnapshot: '{"a":0}',
                lastSavedSnapshot: '{"a":0}',
            }));
            assert.deepStrictEqual(d, { kind: 'keep', dirty: true });
        });

        test('겹친 저장에서는 남아 있는 최신 저장이 dirty 기준이다', () => {
            // seq1=B, seq2=C 가 pending 인 상태에서 화면을 B 로 되돌리고
            // seq1 의 응답을 처리한다. B 와만 비교하면 clean 이 나오지만,
            // 디스크에 최종적으로 남는 것은 C 다.
            const d = decideSaveResult(input({
                message: { success: true, seq: 1, session: 3 },
                pendingSnapshots: new Map([[1, '{"a":"B"}'], [2, '{"a":"C"}']]),
                currentSnapshot: '{"a":"B"}',
                lastSavedSnapshot: '{"a":"A"}',
            }));
            assert.strictEqual(d.kind, 'apply');
            assert.strictEqual((d as any).lastSavedSnapshot, '{"a":"B"}', 'baseline 은 응답한 저장의 것이다');
            assert.strictEqual((d as any).dirty, true, '아직 C 가 남았으므로 clean 이 아니다');
        });

        test('마지막 저장의 응답이면 그 스냅샷과 비교한다', () => {
            const d = decideSaveResult(input({
                message: { success: true, seq: 2, session: 3 },
                pendingSnapshots: new Map([[2, '{"a":"C"}']]),
                currentSnapshot: '{"a":"C"}',
                lastSavedSnapshot: '{"a":"A"}',
            }));
            assert.deepStrictEqual(d, { kind: 'apply', lastSavedSnapshot: '{"a":"C"}', dirty: false });
        });

        test('저장 실패는 baseline 을 옮기지 않고 현재 dirty 를 다시 알린다', () => {
            const d = decideSaveResult(input({
                message: { success: false, seq: 1, session: 3 },
                currentSnapshot: '{"a":9}',
                lastSavedSnapshot: '{"a":0}',
            }));
            assert.deepStrictEqual(d, { kind: 'keep', dirty: true });
        });

        test('저장 실패 시 내용이 baseline 과 같으면 clean 으로 알린다', () => {
            const d = decideSaveResult(input({
                message: { success: false, seq: 1, session: 3 },
                currentSnapshot: '{"a":0}',
                lastSavedSnapshot: '{"a":0}',
            }));
            assert.deepStrictEqual(d, { kind: 'keep', dirty: false });
        });

        test('실패해도 아직 날아가고 있는 저장이 dirty 기준이다', () => {
            // seq1=B, seq2=C 가 pending 인 상태에서 seq1 이 **실패**하고 화면은
            // 옛 baseline A 로 undo 돼 있다. 실패한 저장은 디스크에 닿지 않았지만
            // seq2 는 곧 C 를 남기므로, A 와만 비교해 clean 이라고 답하면 host 가
            // (saveAck 의 dirty 를 무조건 적용하므로) 복구 항목까지 지운다.
            const d = decideSaveResult(input({
                message: { success: false, seq: 1, session: 3 },
                pendingSnapshots: new Map([[1, '{"a":"B"}'], [2, '{"a":"C"}']]),
                currentSnapshot: '{"a":"A"}',
                lastSavedSnapshot: '{"a":"A"}',
            }));
            assert.deepStrictEqual(d, { kind: 'keep', dirty: true });
        });

        test('실패 + 남은 저장이 화면과 같으면 clean 이다 (가드가 과하지 않다)', () => {
            // 위와 같은 상황에서 화면이 C 라면 곧 디스크도 C 가 된다 — 불필요한
            // dirty 로 남기지 않는다.
            const d = decideSaveResult(input({
                message: { success: false, seq: 1, session: 3 },
                pendingSnapshots: new Map([[1, '{"a":"B"}'], [2, '{"a":"C"}']]),
                currentSnapshot: '{"a":"C"}',
                lastSavedSnapshot: '{"a":"A"}',
            }));
            assert.deepStrictEqual(d, { kind: 'keep', dirty: false });
        });

        test('boot 직전(baseline null)에도 알 수 없는 seq 는 dirty 로 남는다', () => {
            const d = decideSaveResult(input({
                message: { success: true, seq: 99, session: 3 },
                lastSavedSnapshot: null,
            }));
            assert.deepStrictEqual(d, { kind: 'keep', dirty: true });
        });
    });

    /**
     * 배열 셀 편집의 round-trip 손실 회귀.
     *
     * 배열 편집기는 항목마다 text input 을 그리므로 값이 전부 string 으로
     * 돌아온다. 그것을 그대로 모으던 시절에는 `[1, true, null]` 이 담긴 셀을
     * **열었다 나가기만 해도** `["1","true","null"]` 이 되어 디스크에 기록됐다.
     * scalar 셀은 이미 타입을 보존하고 있었으므로 배열만 뚫려 있었다.
     */
    suite('coerceEditedArrayItems', () => {
        test('편집 없이 commit 해도 primitive 배열의 타입이 유지된다', () => {
            const old = [1, true, null];
            const raws = old.map(v => String(v));   // 렌더가 넣는 값 그대로
            assert.deepStrictEqual(coerceEditedArrayItems(raws, old), [1, true, null]);
        });

        test('항목별로 옛 값의 타입을 본다 (혼합 배열)', () => {
            const old = [1, 'abc', false];
            assert.deepStrictEqual(
                coerceEditedArrayItems(['2', '00123', 'true'], old),
                [2, '00123', true]
            );
        });

        test('문자열 항목은 숫자로 재해석되지 않는다', () => {
            assert.deepStrictEqual(coerceEditedArrayItems(['007'], ['a']), ['007']);
        });

        test('옛 배열보다 길어진 항목은 parseValue 로 해석한다', () => {
            // 대응하는 옛 값이 없으면 보존할 타입도 없다.
            assert.deepStrictEqual(coerceEditedArrayItems(['1', '2'], [0]), [1, 2]);
        });

        test('항목이 줄어들면 남은 것만 돌려준다', () => {
            assert.deepStrictEqual(coerceEditedArrayItems(['1'], [0, 0, 0]), [1]);
        });

        test('빈 배열은 빈 배열이다', () => {
            assert.deepStrictEqual(coerceEditedArrayItems([], []), []);
        });

        test('"+" 로 갓 추가된 빈 항목은 배열의 타입을 따른다', () => {
            // "+" 버튼은 새 항목을 `''` 로 **데이터에 먼저** 밀어 넣고 다시 그린다.
            // 그 자리를 "문자열 항목" 으로 보면 숫자 배열에 항목 하나를 더한 것만
            // 으로 [1, 2, "3"] 같은 혼합 배열이 디스크에 기록된다.
            assert.deepStrictEqual(coerceEditedArrayItems(['1', '2', '3'], [1, 2, '']), [1, 2, 3]);
        });

        test('빈 항목을 그대로 두면 빈 문자열로 남는다', () => {
            // 사용자가 "+" 만 누르고 아무것도 입력하지 않은 경우. 자리를 없애지는
            // 않는다 — 명시적으로 만든 항목이다.
            assert.deepStrictEqual(coerceEditedArrayItems(['1', ''], [1, '']), [1, '']);
        });

        test('빈 문자열 항목은 문자열 배열에서도 타입 정보로 치지 않는다', () => {
            // scalar 셀(`''` 에 입력하면 문자열 유지)과 규칙이 갈리는 유일한 자리.
            // 의도적이다 — 배열의 빈 항목은 거의 언제나 방금 만든 자리 표시자이고,
            // 배열은 항목끼리 같은 타입인 것이 정상이다.
            assert.deepStrictEqual(coerceEditedArrayItems(['123', 'a'], ['', 'a']), [123, 'a']);
        });
    });

    /**
     * Regression coverage for three draft-recovery bugs that the source-regex
     * mirror guards could not catch:
     *
     *   1) Primitive draft snapshots used to coerce number/boolean/null cells
     *      to string by always assigning `input.value`. After commit-aligned
     *      coercion, the draft preserves the original cell type.
     *   2) JSON-edit textareas were skipped wholesale; valid JSON drafts now
     *      flow into the recovery snapshot, while invalid input is dropped.
     *   3) Drafts that revert the cell to its saved value used to leave a
     *      stale recovery entry behind, producing a phantom recovery prompt
     *      on reopen. The helper now reports `clean` so the caller can clear
     *      the entry via `modified=false`.
     */
    suite('buildDraftSnapshot (draft recovery semantics)', () => {
        function input(partial: Partial<DraftSnapshotInput> & Pick<DraftSnapshotInput, 'data' | 'sheetPath' | 'rowIdx' | 'col' | 'rawInputValue'>): DraftSnapshotInput {
            return {
                lastSavedSnapshot: null,
                ...partial
            };
        }

        test('preserves number type for primitive cell drafts', () => {
            const data = { items: [{ qty: 2 }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'qty',
                rawInputValue: '3'
            }));
            assert.strictEqual(result.kind, 'snapshot');
            const snap = (result as { kind: 'snapshot'; data: any }).data;
            assert.strictEqual(snap.items[0].qty, 3);
            assert.strictEqual(typeof snap.items[0].qty, 'number');
            // Source data must not be mutated — same invariant as the original
            // sendDraftSnapshot; otherwise commitCell's string-vs-non-string
            // branch in jsonEditor.ts would observe corrupted oldVal types.
            assert.strictEqual(data.items[0].qty, 2);
        });

        test('preserves boolean type for primitive cell drafts', () => {
            const data = { items: [{ enabled: true }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'enabled',
                rawInputValue: 'false'
            }));
            assert.strictEqual(result.kind, 'snapshot');
            const snap = (result as { kind: 'snapshot'; data: any }).data;
            assert.strictEqual(snap.items[0].enabled, false);
            assert.strictEqual(typeof snap.items[0].enabled, 'boolean');
        });

        test('preserves null type for primitive cell drafts', () => {
            const data: any = { items: [{ ref: null }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'ref',
                rawInputValue: 'null'
            }));
            assert.strictEqual(result.kind, 'snapshot');
            const snap = (result as { kind: 'snapshot'; data: any }).data;
            assert.strictEqual(snap.items[0].ref, null);
        });

        test('keeps string type when original is string (matches commitCell)', () => {
            // Regression invariant from coerceEditedCellValue: when the cell
            // was a string, raw input is preserved as-is even if it parses
            // as a number — otherwise "00123" silently becomes 123.
            const data = { items: [{ code: 'abc' }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'code',
                rawInputValue: '00123'
            }));
            assert.strictEqual(result.kind, 'snapshot');
            const snap = (result as { kind: 'snapshot'; data: any }).data;
            assert.strictEqual(snap.items[0].code, '00123');
        });

        test('valid JSON in json-edit textarea is captured for recovery', () => {
            const data = { items: [{ tags: ['a', 'b'] }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'tags',
                rawInputValue: '["x","y","z"]',
                isJsonEdit: true
            }));
            assert.strictEqual(result.kind, 'snapshot');
            const snap = (result as { kind: 'snapshot'; data: any }).data;
            assert.deepStrictEqual(snap.items[0].tags, ['x', 'y', 'z']);
        });

        test('valid JSON object in json-edit textarea is captured', () => {
            const data = { items: [{ meta: { a: 1 } }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'meta',
                rawInputValue: '{"a":2,"b":3}',
                isJsonEdit: true
            }));
            assert.strictEqual(result.kind, 'snapshot');
            const snap = (result as { kind: 'snapshot'; data: any }).data;
            assert.deepStrictEqual(snap.items[0].meta, { a: 2, b: 3 });
        });

        test('invalid JSON in json-edit textarea returns skip', () => {
            // Policy: if raw text is not parseable, do not overwrite the prior
            // valid draft (caller should leave the recovery entry intact).
            const data = { items: [{ tags: ['a'] }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'tags',
                rawInputValue: '[1, 2,',  // unterminated
                isJsonEdit: true
            }));
            assert.strictEqual(result.kind, 'skip');
        });

        test('reverting input back to saved value returns clean (Finding 3)', () => {
            const data = { items: [{ name: 'foo' }] };
            const lastSavedSnapshot = JSON.stringify(data);
            // 사용자가 'foo' → 'bar' 후 다시 'foo' 로 되돌린 마지막 keystroke.
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'name',
                rawInputValue: 'foo',
                lastSavedSnapshot
            }));
            assert.strictEqual(result.kind, 'clean');
        });

        test('non-clean primitive draft still emits snapshot when baseline differs', () => {
            const data = { items: [{ name: 'foo' }] };
            const lastSavedSnapshot = JSON.stringify(data);
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'name',
                rawInputValue: 'bar',
                lastSavedSnapshot
            }));
            assert.strictEqual(result.kind, 'snapshot');
        });

        test('array draft applies every input in the cell', () => {
            const data = { items: [{ tags: ['a', 'b', 'c'] }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'tags',
                rawInputValue: 'B!',
                arrValues: ['a', 'B!', 'c']
            }));
            assert.strictEqual(result.kind, 'snapshot');
            const snap = (result as { kind: 'snapshot'; data: any }).data;
            assert.deepStrictEqual(snap.items[0].tags, ['a', 'B!', 'c']);
        });

        /**
         * 같은 배열 셀에 **미커밋 입력이 둘 이상**일 때의 회귀.
         *
         * 예전에는 이벤트가 난 항목 하나만 draft 에 반영해서, 첫 항목을 고친 뒤
         * 둘째를 건드리면 첫 입력이 draft 에서 사라졌다. 게다가 둘째를 원래
         * 값으로 되돌리면 draft 가 baseline 과 같아져 `clean` 이 나오고 dirty 와
         * recovery 가 함께 풀렸다 — 첫 입력을 되살릴 방법이 없어진다.
         */
        test('배열 셀의 여러 미커밋 입력이 한 draft 에 함께 담긴다', () => {
            const data = { items: [{ ports: [1, 2] }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'ports',
                rawInputValue: '2',
                arrValues: ['10', '2'],   // 첫 항목은 10 으로 고친 상태
                lastSavedSnapshot: JSON.stringify(data),
            }));
            assert.strictEqual(
                result.kind, 'snapshot',
                '둘째 항목을 원래 값으로 되돌렸다고 clean 이 되면 첫 입력이 사라진다'
            );
            const snap = (result as { kind: 'snapshot'; data: any }).data;
            assert.deepStrictEqual(snap.items[0].ports, [10, 2]);
        });

        test('array draft preserves item types (number stays number)', () => {
            const data = { items: [{ ports: [1, 2, 3] }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'ports',
                rawInputValue: '42',
                arrValues: ['1', '42', '3']
            }));
            assert.strictEqual(result.kind, 'snapshot');
            const snap = (result as { kind: 'snapshot'; data: any }).data;
            assert.deepStrictEqual(snap.items[0].ports, [1, 42, 3]);
            assert.strictEqual(typeof snap.items[0].ports[1], 'number');
        });

        test('array draft keeps a string item a string', () => {
            // 문자열 배열에서는 "00123" 이 숫자로 재해석되면 안 된다 — scalar
            // 셀의 string 보존 규칙과 같다.
            const data = { items: [{ codes: ['a', 'b'] }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'codes',
                rawInputValue: '00123',
                arrValues: ['00123', 'b']
            }));
            assert.strictEqual(result.kind, 'snapshot');
            const snap = (result as { kind: 'snapshot'; data: any }).data;
            assert.deepStrictEqual(snap.items[0].codes, ['00123', 'b']);
        });

        test('항목이 추가된 배열 draft 도 그대로 반영한다', () => {
            // "+" 로 항목을 늘린 직후의 미커밋 상태.
            const data = { items: [{ tags: ['a'] }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'tags',
                rawInputValue: 'b',
                arrValues: ['a', 'b']
            }));
            assert.strictEqual(result.kind, 'snapshot');
            const snap = (result as { kind: 'snapshot'; data: any }).data;
            assert.deepStrictEqual(snap.items[0].tags, ['a', 'b']);
        });

        test('빈 arrValues 는 skip', () => {
            const data = { items: [{ tags: ['a'] }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'tags',
                rawInputValue: 'X',
                arrValues: []
            }));
            assert.strictEqual(result.kind, 'skip');
        });

        test('arrValues pointing at a non-array column returns skip', () => {
            const data = { items: [{ name: 'foo' }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'name',
                rawInputValue: 'X',
                arrValues: ['X']
            }));
            assert.strictEqual(result.kind, 'skip');
        });

        test('out-of-range rowIdx returns skip', () => {
            const data = { items: [{ name: 'foo' }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 7,
                col: 'name',
                rawInputValue: 'X'
            }));
            assert.strictEqual(result.kind, 'skip');
        });

        test('bad sheet path returns skip', () => {
            const data = { items: [{ name: 'foo' }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['nope'],
                rowIdx: 0,
                col: 'name',
                rawInputValue: 'X'
            }));
            assert.strictEqual(result.kind, 'skip');
        });

        test('does not mutate input data on snapshot', () => {
            const data = { items: [{ qty: 2 }] };
            const before = JSON.stringify(data);
            buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'qty',
                rawInputValue: '99'
            }));
            assert.strictEqual(JSON.stringify(data), before);
        });

        test('does not mutate input data on json-edit snapshot', () => {
            const data = { items: [{ tags: ['a'] }] };
            const before = JSON.stringify(data);
            buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: 'tags',
                rawInputValue: '["b","c"]',
                isJsonEdit: true
            }));
            assert.strictEqual(JSON.stringify(data), before);
        });

        test('empty-string column key is a valid JSON key (not skipped)', () => {
            // 회귀 가드: JSON 은 {"": "value"} 처럼 빈 문자열 key 도 허용한다.
            // 이전 코드는 `!col` 로 검사해 빈 문자열을 skip 시켰는데, 그러면
            // 해당 셀을 commit 전 패널을 닫으면 dirty 표시만 켜지고 draft
            // recovery 가 남지 않아 사용자가 미커밋 입력을 잃는다.
            const data = { items: [{ '': 'value' }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: '',
                rawInputValue: 'updated'
            }));
            assert.strictEqual(result.kind, 'snapshot');
            const snap = (result as { kind: 'snapshot'; data: any }).data;
            assert.strictEqual(snap.items[0][''], 'updated');
        });

        test('non-string col returns skip (defensive against missing dataset.col)', () => {
            const data = { items: [{ a: 1 }] };
            const result = buildDraftSnapshot(input({
                data,
                sheetPath: ['items'],
                rowIdx: 0,
                col: undefined as unknown as string,
                rawInputValue: 'x'
            }));
            assert.strictEqual(result.kind, 'skip');
        });
    });

    /**
     * draft 규칙과 commit 규칙은 **같아야 한다**.
     *
     * 둘이 갈라지면 값을 건드리지 않은 셀에서도 draft ≠ 커밋 데이터가 되어
     * (1) 저장 뒤 dirty 가 풀리지 않고 — 이후 blur 의 commitCell 은 "변경 없음"
     * 으로 보아 dirty 를 다시 계산하지 않는다 — (2) 그 차이가 recovery 스냅샷에
     * 굳어, 복구를 받아 저장하면 디스크에 기록된다. 실제로 `null` 셀에서
     * commitCell 의 empty 가드가 draft 쪽에만 빠져 있었다.
     *
     * commitCell 의 규칙(jsonEditor.ts)을 여기 한 벌로 옮겨 적고, 조합마다
     * buildDraftSnapshot 의 결과 셀과 대조한다.
     */
    suite('draft 규칙 ≡ commit 규칙 (scalar 셀)', () => {
        /** commitCell 의 scalar 분기와 같은 계산. 값이 바뀌지 않으면 undefined. */
        function commitCellValue(oldVal: unknown, raw: string): { value: unknown } | undefined {
            const newVal = coerceEditedCellValue(raw, oldVal);
            const oldEmpty = oldVal === undefined || oldVal === null || oldVal === '';
            const newEmpty = newVal === undefined || newVal === null || newVal === '';
            if (oldEmpty && newEmpty) { return undefined; }
            if (oldVal === newVal) { return undefined; }
            return { value: newVal };
        }

        const oldValues: unknown[] = [null, undefined, '', 'x', 0, false, 7];
        const raws = ['', 'x', 'null', '0', 'false', '007'];

        for (const oldVal of oldValues) {
            for (const raw of raws) {
                test(`old=${JSON.stringify(oldVal)} raw=${JSON.stringify(raw)}`, () => {
                    const row: Record<string, unknown> = oldVal === undefined ? {} : { c: oldVal };
                    const data = { items: [row] };
                    const result = buildDraftSnapshot({
                        data,
                        sheetPath: ['items'],
                        rowIdx: 0,
                        col: 'c',
                        rawInputValue: raw,
                        lastSavedSnapshot: null
                    });
                    assert.strictEqual(result.kind, 'snapshot');
                    const draftRow = (result as { kind: 'snapshot'; data: any }).data.items[0];

                    const committed = commitCellValue(oldVal, raw);
                    if (committed === undefined) {
                        assert.deepStrictEqual(
                            draftRow, row,
                            'commit 이 "변경 없음" 으로 보는 입력인데 draft 는 셀을 바꿨다 — ' +
                            'dirty 가 풀리지 않고 그 차이가 복구본에 굳는다'
                        );
                    } else {
                        assert.deepStrictEqual(
                            draftRow.c, committed.value,
                            'draft 가 commit 과 다른 값을 만들었다 — 복구 후 저장에서 디스크가 달라진다'
                        );
                    }
                });
            }
        }
    });

    /**
     * 저장 응답 / baseline 교체 시점의 판정 기준.
     *
     * 편집 중인 셀의 입력은 아직 `data` 에 없다. 그래서 커밋된 `data` 로
     * 판정하면 두 가지가 동시에 깨졌다 — clean 으로 확정되어 host 가 recovery
     * 를 비우거나(입력 유실), dirty 로 남기더라도 recovery 에 **옛 커밋
     * 데이터**를 써서 keystroke 마다 보낸 draft 를 덮었다. 반대로 "활성 셀이
     * 있으면 무조건 dirty" 는 값을 바꾸지 않고 클릭만 해도 영원히 dirty 로
     * 남는 문제가 있었다.
     */
    suite('resolveActiveDraftState', () => {
        const data = { items: [{ qty: 2, tags: [1, 'a'], obj: { k: 1 } }] };
        const base: ActiveCellEdit = {
            sheetPath: ['items'],
            rowIdx: 0,
            col: 'qty',
            rawInputValue: '9',
            isJsonEdit: false
        };

        test('활성 셀이 없으면 커밋된 데이터를 그대로 쓴다', () => {
            const state = resolveActiveDraftState(data, null);
            assert.strictEqual(state.valid, true);
            assert.strictEqual(state.data, data);
            assert.strictEqual(state.snapshot, JSON.stringify(data));
        });

        test('활성 셀의 입력을 반영한 스냅샷과 데이터를 함께 돌려준다', () => {
            const state = resolveActiveDraftState(data, base);
            assert.strictEqual(state.valid, true);
            assert.deepStrictEqual((state.data as any).items[0].qty, 9, '숫자 셀은 숫자로 남아야 한다');
            assert.strictEqual(state.snapshot, JSON.stringify(state.data), '판정과 저장이 같은 것을 봐야 한다');
            assert.strictEqual((data as any).items[0].qty, 2, '원본 data 를 건드리면 안 된다');
        });

        test('배열 셀은 모든 항목 input 을 함께 반영한다', () => {
            const state = resolveActiveDraftState(data, {
                ...base, col: 'tags', rawInputValue: '10', arrValues: ['10', 'x']
            });
            assert.deepStrictEqual((state.data as any).items[0].tags, [10, 'x']);
        });

        test('값을 바꾸지 않은 활성 셀은 커밋 스냅샷과 같아 clean 판정이 가능하다', () => {
            // 이 등식이 깨지면 셀을 클릭만 해도 저장 후 dirty 가 남는다.
            const state = resolveActiveDraftState(data, { ...base, rawInputValue: '2' });
            assert.strictEqual(state.snapshot, JSON.stringify(data));
        });

        test('draft 로 표현할 수 없으면 valid=false 이고 커밋 데이터를 돌려준다', () => {
            // mid-edit invalid JSON: 비교로는 알 수 없으니 호출부가 무조건
            // dirty 로 둬야 한다. 그래도 recovery 에는 (유일하게 유효한)
            // 커밋 데이터를 남긴다.
            const state = resolveActiveDraftState(data, {
                ...base, col: 'obj', rawInputValue: '{ "k": ', isJsonEdit: true
            });
            assert.strictEqual(state.valid, false);
            assert.strictEqual(state.data, data);
            assert.strictEqual(state.snapshot, JSON.stringify(data));
        });

        test('json-edit 의 valid 입력은 draft 로 살린다', () => {
            const state = resolveActiveDraftState(data, {
                ...base, col: 'obj', rawInputValue: '{"k":2}', isJsonEdit: true
            });
            assert.strictEqual(state.valid, true);
            assert.deepStrictEqual((state.data as any).items[0].obj, { k: 2 });
        });

        test('구조가 어긋난 활성 셀(삭제된 행 등)은 valid=false 로 떨어진다', () => {
            const state = resolveActiveDraftState(data, { ...base, rowIdx: 5 });
            assert.strictEqual(state.valid, false, '없는 행에 쓰지 말고 커밋 데이터로 물러나야 한다');
            assert.strictEqual(state.data, data);
        });

        test('배열이 아닌 셀에 arrValues 가 오면 valid=false', () => {
            // 렌더와 데이터가 어긋난 상태(변환 직후 등). 억지로 쓰면 배열이
            // 아니었던 셀이 배열로 바뀐 채 복구본에 남는다.
            const state = resolveActiveDraftState(data, { ...base, col: 'qty', arrValues: ['1'] });
            assert.strictEqual(state.valid, false);
            assert.strictEqual(state.data, data);
        });

        test('빈 arrValues 는 valid=false (수집 실패로 본다)', () => {
            const state = resolveActiveDraftState(data, { ...base, col: 'tags', arrValues: [] });
            assert.strictEqual(state.valid, false);
        });

        test('값이 비어 있는 셀을 열어 두기만 하면 커밋 스냅샷과 같다', () => {
            const nullData = { items: [{ qty: null }] };
            const state = resolveActiveDraftState(nullData, { ...base, rawInputValue: '' });
            assert.strictEqual(state.snapshot, JSON.stringify(nullData));
            assert.deepStrictEqual(state.data, { items: [{ qty: null }] });
        });

        /**
         * `recoveryData` 는 **host 에 실제로 보낼 것**이라 `data` 와 다르다.
         *
         * draft 를 만들 수 없을 때 `data`(=커밋된 것)를 보내면, 직전 keystroke 가
         * 남긴 valid draft 가 host 의 recovery 에서 옛 내용으로 덮인다.
         */
        suite('recoveryData', () => {
            test('활성 셀이 없으면 커밋된 data 를 그대로 쓴다', () => {
                assert.strictEqual(resolveActiveDraftState(data, null).recoveryData, data);
            });

            test('valid draft 는 그 draft 자신이다', () => {
                const state = resolveActiveDraftState(data, base);
                assert.strictEqual(state.recoveryData, state.data);
            });

            test('표현할 수 없으면 마지막 valid draft 를 쓴다', () => {
                const lastValid = { items: [{ qty: 2, tags: [1, 'a'], obj: { k: 99 } }] };
                const state = resolveActiveDraftState(
                    data,
                    { ...base, col: 'obj', rawInputValue: '{ "k": ', isJsonEdit: true },
                    lastValid
                );
                assert.strictEqual(state.valid, false);
                assert.strictEqual(
                    state.recoveryData, lastValid,
                    '커밋된 data 를 보내면 직전 valid draft 가 덮인다'
                );
                assert.strictEqual(state.data, data, 'data 는 판정에 쓴 커밋 상태 그대로다');
            });

            test('마지막 valid draft 도 없으면 undefined — 호출부는 아무것도 보내지 않는다', () => {
                const state = resolveActiveDraftState(
                    data,
                    { ...base, col: 'obj', rawInputValue: '{ "k": ', isJsonEdit: true }
                );
                assert.strictEqual(state.valid, false);
                assert.strictEqual(state.recoveryData, undefined);
            });
        });
    });

    suite('shouldOfferRecovery', () => {
        const baseEntry: RecoveryEntry = {
            data: { foo: 'bar' },
            isRootArray: false,
            fileMtimeMs: 1_700_000_000_000,
            capturedAt: 1_700_000_000_500
        };

        test('offers recovery when file mtime is unchanged', () => {
            assert.strictEqual(shouldOfferRecovery(baseEntry, 1_700_000_000_000), true);
        });

        test('skips recovery when file was modified externally after the snapshot', () => {
            // 외부에서 파일이 더 새로 쓰여졌으면 스냅샷은 stale이므로 폐기.
            assert.strictEqual(shouldOfferRecovery(baseEntry, 1_700_000_005_000), false);
        });

        test('tolerates 1ms filesystem time rounding', () => {
            // HFS+/FAT 등 1초 미만 해상도가 없는 파일시스템에서 들쭉날쭉한 mtime을
            // 외부 변경으로 오해하지 않도록 한다.
            assert.strictEqual(shouldOfferRecovery(baseEntry, 1_700_000_000_001), true);
        });

        test('still offers recovery when current mtime is earlier (clock skew etc.)', () => {
            // 현재 mtime이 캡처 mtime보다 더 이전인 경우는 캡처 이후 외부 변경이
            // 발생하지 않은 것이므로 제안한다.
            assert.strictEqual(shouldOfferRecovery(baseEntry, 1_699_999_999_000), true);
        });

        test('rejects entries without a numeric fileMtimeMs', () => {
            const broken = { ...baseEntry, fileMtimeMs: undefined as unknown as number };
            assert.strictEqual(shouldOfferRecovery(broken, 1_700_000_000_000), false);
        });

        test('rejects when mtime matches but file size differs (mtime-preserving external change)', () => {
            // 회귀 가드: 외부 도구가 mtime 을 보존하거나 (touch -r, rsync --times)
            // 파일시스템 해상도 때문에 같은 mtime 이지만 내용이 다르면, mtime-only
            // 검사는 stale 스냅샷을 복구 대상으로 잘못 제안한다. size fingerprint
            // 로 한 단계 더 거른다.
            const sized: RecoveryEntry = { ...baseEntry, fileSize: 128 };
            assert.strictEqual(shouldOfferRecovery(sized, 1_700_000_000_000, 256), false);
        });

        test('still offers recovery when mtime and size both match', () => {
            const sized: RecoveryEntry = { ...baseEntry, fileSize: 128 };
            assert.strictEqual(shouldOfferRecovery(sized, 1_700_000_000_000, 128), true);
        });

        test('falls back to mtime-only when entry lacks fileSize (legacy entry)', () => {
            // 옛 세션이 남긴 entry 에는 fileSize 가 없다. 그 경우엔 mtime-only 로
            // 폴백해 호환성을 유지한다.
            assert.strictEqual(shouldOfferRecovery(baseEntry, 1_700_000_000_000, 999), true);
        });

        test('falls back to mtime-only when current size unknown (file vanished etc.)', () => {
            const sized: RecoveryEntry = { ...baseEntry, fileSize: 128 };
            assert.strictEqual(shouldOfferRecovery(sized, 1_700_000_000_000, undefined), true);
        });
    });

    suite('shouldSuppressJsonEditorSelfWrite', () => {
        test('suppresses the editor write only when mtime and known size both match', () => {
            assert.strictEqual(shouldSuppressJsonEditorSelfWrite(1000, 128, 1000, 128), true);
            assert.strictEqual(shouldSuppressJsonEditorSelfWrite(1000, 128, 1000.5, 128), true);
        });

        test('does not suppress an mtime-preserving external change with a different size', () => {
            assert.strictEqual(shouldSuppressJsonEditorSelfWrite(1000, 128, 1000, 256), false);
        });

        test('does not suppress when the mtime differs or no prior write exists', () => {
            assert.strictEqual(shouldSuppressJsonEditorSelfWrite(1000, 128, 1001, 128), false);
            assert.strictEqual(shouldSuppressJsonEditorSelfWrite(undefined, undefined, 1000, 128), false);
        });

        test('keeps legacy mtime-only behavior when the prior size is unknown', () => {
            assert.strictEqual(shouldSuppressJsonEditorSelfWrite(1000, undefined, 1000, 256), true);
        });
    });

    /**
     * webview 스크립트는 `getWebviewContent()` 안의 템플릿 리터럴로 배포되고,
     * 순수 로직은 `dist/jsonEditorWebview.js` 번들로 따로 실린다.
     *
     * 여기서 보는 것은 **배달되는 산출물**이다 — 번들을 실제로 실행해 인라인
     * 스크립트가 꺼내는 이름이 거기 있는지, 생성된 HTML 이 문법적으로 성립하고
     * 올바른 순서·nonce 로 번들을 싣는지. 소스 문자열이 아니라
     * `getWebviewContent()` 의 결과를 본다.
     */
    suite('webview ↔ 로직 번들 배달', () => {
        const html = getWebviewContent(
            { rows: [{ a: 1 }] }, undefined, '/tmp/t.json', HARNESS_WEBVIEW, false, HARNESS_SESSION, HARNESS_LOGIC_URI
        );
        const inlineScript = (): string => {
            // src 를 가진 번들 태그는 본문이 없으므로 이 정규식에 걸리지 않는다.
            const inline = html.match(/<script nonce="[^"]+">\n([\s\S]*?)<\/script>/);
            assert.ok(inline, '인라인 script 본문을 찾지 못했다');
            assert.ok(inline![1].includes('TaskHubJsonEditorLogic'), '엉뚱한 script 를 잡았다');
            return inline![1];
        };
        const destructuredNames = (): string[] => {
            const destructured = inlineScript().match(/const \{([^}]+)\} = TaskHubJsonEditorLogic;/);
            assert.ok(destructured, '인라인 스크립트가 번들에서 무엇을 꺼내는지 찾지 못했다');
            const names = destructured![1].split(',').map(s => s.trim()).filter(Boolean);
            assert.ok(names.length > 0, '구조분해 목록이 비어 있다');
            return names;
        };

        /**
         * **머리말만** 본다. 이것만은 소스 파일을 읽는다 — 검사 대상이 실행되는
         * 코드가 아니라 `jsonEditorUtils.ts` 머리말 **문서**이기 때문이다. 파일
         * 전체를 보면 export 이름이나 다른 jsdoc 문구에 걸려 거의 모든 이름이 그냥
         * 통과한다 — 동기화 목록을 통째로 지워도 초록이었다.
         */
        test('jsonEditorUtils 머리말이 webview 의 DOM 어댑터를 이름으로 밝힌다', () => {
            const mirrorSource = readSourceForRegex(path.resolve(__dirname, '..', '..', 'src', 'jsonEditorUtils.ts'));
            const header = mirrorSource.slice(0, mirrorSource.indexOf('export'));
            assert.ok(header.length > 0, '머리말을 찾지 못했다');
            for (const name of ['commitCell', 'sendDraftSnapshot', 'syncEditingArrayCellToData', 'buildDraftSnapshot', 'readActiveCellEdit', 'activeDraftState']) {
                assert.ok(header.includes(name), `mirror header must mention "${name}" so drift is visible`);
            }
        });

        test('webview 로직 번들이 인라인 스크립트가 꺼내는 것을 그대로 내보낸다', () => {
            const bundlePath = path.resolve(__dirname, '..', '..', 'dist', 'jsonEditorWebview.js');
            assert.ok(fs.existsSync(bundlePath), `번들이 없다: ${bundlePath}`);
            const sandbox: Record<string, unknown> = {};
            vm.runInNewContext(fs.readFileSync(bundlePath, 'utf-8'), sandbox);
            const logic = sandbox.TaskHubJsonEditorLogic as Record<string, unknown> | undefined;
            assert.ok(logic, '번들이 TaskHubJsonEditorLogic 전역을 올리지 않았다');
            // 생성된 HTML 이 실제로 구조분해하는 이름들 — 한쪽만 바뀌면 여기서 드러난다.
            for (const name of destructuredNames()) {
                assert.strictEqual(typeof logic![name], 'function', `번들에 ${name} 이 없다`);
            }
            // 번들이 옛 산출물이면 여기서 드러난다.
            const fixtures: string[] = [
                '', 'null', 'true', 'false', '0', '42', '-3.14', '00123',
                ' ', '   ', 'hello', 'NaN', 'Infinity', '-Infinity', '1e10', '0xFF', '  42  '
            ];
            const bundled = logic!.parseValue as (s: string) => unknown;
            for (const input of fixtures) {
                assert.deepStrictEqual(bundled(input), parseValue(input), `번들의 parseValue 가 모듈과 다르다: ${JSON.stringify(input)}`);
            }
        });

        test('번들로 옮긴 이름의 인라인 사본이 생성된 스크립트에 남아 있지 않다', () => {
            // 사본이 되살아나면 번들 쪽과 다시 두 벌이 되고, 그 순간부터 둘은
            // 어긋나기 시작한다. 같은 스코프의 사본은 아래 문법 검사가 SyntaxError
            // 로 잡지만, 안쪽 함수 스코프의 사본은 문법상 멀쩡해서 여기서만 잡힌다.
            const withoutDestructure = inlineScript().replace(/const \{[^}]*\} = TaskHubJsonEditorLogic;/g, '');
            for (const name of destructuredNames()) {
                assert.ok(
                    !new RegExp(`\\bfunction\\s+${name}\\s*\\(|\\b(?:const|let|var)\\s+${name}\\s*=`).test(withoutDestructure),
                    `인라인 ${name} 사본이 다시 생겼다`
                );
            }
        });

        /**
         * 번들로 옮긴 이름을 구조분해해 놓고 인라인 사본을 지우지 않으면 `const x`
         * 와 `function x` 가 같은 스코프에서 겹쳐 SyntaxError 다. 템플릿 리터럴
         * 안이라 tsc 도 eslint 도 보지 못한다. `new Function` 은 컴파일만 한다.
         */
        test('인라인 webview 스크립트가 문법적으로 성립한다', () => {
            assert.doesNotThrow(
                () => new Function(inlineScript()),
                '인라인 webview 스크립트에 문법 오류가 있다 (번들로 옮긴 이름의 사본이 남았는지 확인)'
            );
        });

        test('로직 번들이 인라인 스크립트보다 먼저 로드된다', () => {
            // 순서가 뒤집히면 인라인 스크립트가 전역을 못 찾고 첫 줄에서 죽는다.
            const bundleTag = html.indexOf(`src="${HARNESS_LOGIC_URI}"`);
            const inlineUse = html.indexOf('= TaskHubJsonEditorLogic;');
            assert.ok(bundleTag > -1, '번들 script 태그가 없다');
            assert.ok(inlineUse > -1, '인라인 스크립트가 번들을 쓰지 않는다');
            assert.ok(bundleTag < inlineUse, '번들이 인라인 스크립트보다 뒤에 있다');
            // nonce 는 **CSP 에 적힌 그 값**이어야 한다. 값이 다르면 브라우저가
            // 조용히 차단해 화면만 빈다 — 태그의 존재로는 못 잡는다.
            const cspNonce = html.match(/script-src 'nonce-([^']+)'/);
            assert.ok(cspNonce, 'CSP 에서 script-src nonce 를 찾지 못했다');
            const tagNonce = html.match(/<script nonce="([^"]+)" src="https:\/\/test\.invalid/);
            assert.ok(tagNonce, '번들 script 태그에 nonce 가 없다 — CSP 가 막는다');
            assert.strictEqual(tagNonce![1], cspNonce![1], '번들 script 의 nonce 가 CSP 와 다르다');
        });

        test('하네스가 실제 스크립트를 오류 없이 부팅한다', () => {
            // 아래 실행 테스트들의 전제. 부팅에서 던지면 다른 실패가 전부 가려진다.
            const h = bootWebviewWith({ rows: [{ a: 1, tags: [1, 2], note: 'x\ny', obj: { k: 1 } }] });
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 1, tags: [1, 2], note: 'x\ny', obj: { k: 1 } }] });
            assert.strictEqual(h.state().modified, false);
            assert.deepStrictEqual(h.dom.table.cells.map(c => c.kind), ['input', 'array', 'textarea', 'json']);
            // attachCellEvents 가 모델 값을 컨트롤에 넣었다 — 표 DOM 배선이 성립했다는 뜻.
            assert.strictEqual(h.cell(0, 'a').editors[0].value, '1');
            assert.deepStrictEqual(h.cell(0, 'tags').editors.map(e => e.value), ['1', '2']);
        });
    });

    /**
     * 저장 요청과 응답 (실제 webview 스크립트).
     *
     * `saveResult` 가 **응답 시점의** data 를 saved baseline 으로 잡으면, host 가
     * 파일을 쓰는 사이의 편집이 "저장됨"으로 표시된다 (디스크=A, 화면=B, dirty=false
     * → 닫으면 B 소실). baseline 은 save 를 보낸 시점의 스냅샷이어야 하고, 그것을
     * seq 로 짝지어 둔다. 판정 규칙 자체는 위 `decideSaveResult` 스위트가 덮고,
     * 여기서는 webview 가 그 판정에 무엇을 넘기고 결과를 어떻게 쓰는지 본다.
     */
    suite('webview 저장 흐름 (실행)', () => {
        test('Save 는 보낸 시점의 스냅샷을 seq 로 기억하고 응답이 그것을 baseline 으로 삼는다', () => {
            const h = bootWebviewWith({ rows: [{ a: 'x' }] });
            h.edit(0, 'a', 'y');
            h.click('btnSave');
            const sent = { rows: [{ a: 'y' }] };
            assert.deepStrictEqual(h.commands('save'), [{ command: 'save', data: sent, seq: 1, session: h.session, revision: h.state().editRevision }]);
            assert.deepStrictEqual(h.state().pending, [[1, JSON.stringify(sent)]]);

            // 응답을 기다리는 사이의 편집.
            h.edit(0, 'a', 'z');
            h.clearPosted();
            h.send({ command: 'saveResult', success: true, seq: 1 });

            assert.strictEqual(h.state().lastSavedSnapshot, JSON.stringify(sent), '응답 시점이 아니라 보낸 시점의 스냅샷이 baseline 이어야 한다');
            assert.deepStrictEqual(h.state().pending, []);
            assert.strictEqual(h.state().modified, true);
            assert.deepStrictEqual(h.commands('saveAck').map(m => [m.seq, m.dirty]), [[1, true]], 'saveAck 가 최종 dirty 를 함께 실어야 한다');
            assert.deepStrictEqual(h.commands('snapshot').map(m => m.data), [{ rows: [{ a: 'z' }] }],
                'host 가 저장하며 비운 recovery 를 아직 저장되지 않은 편집으로 다시 채워야 한다');
            assert.deepStrictEqual(h.modifiedValues(), [], 'dirty 는 saveAck 하나로만 알린다');
        });

        test('응답 전 옛 내용으로 undo 하면 dirty 다 (진행 중 저장이 기준이다)', () => {
            const h = bootWebviewWith({ rows: [{ a: 'x' }] });
            h.edit(0, 'a', 'y');
            h.click('btnSave');
            h.clearPosted();
            h.click('btnUndo');
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 'x' }] });
            // lastSavedSnapshot(=x) 과 비교하면 clean 이 되어 recovery 를 보내지 않는다.
            assert.strictEqual(h.state().modified, true, '디스크에 들어가는 것은 y 다');
            assert.deepStrictEqual(h.commands('snapshot').map(m => m.data), [{ rows: [{ a: 'x' }] }]);
        });

        test('값을 바꾸지 않고 셀만 열어 둔 채 응답을 받으면 clean 이다', () => {
            const h = bootWebviewWith({ rows: [{ a: 'x' }] });
            h.edit(0, 'a', 'y');
            h.click('btnSave');
            h.open(0, 'a');
            h.clearPosted();
            h.send({ command: 'saveResult', success: true, seq: 1 });
            assert.deepStrictEqual(h.commands('saveAck').map(m => m.dirty), [false]);
            assert.strictEqual(h.state().modified, false);
        });

        test('응답을 기다리는 동안 친 미커밋 입력은 dirty 로 남고 recovery 로 간다', () => {
            const h = bootWebviewWith({ rows: [{ a: 'x' }] });
            h.click('btnSave');
            h.type(h.open(0, 'a'), 'typed');
            h.clearPosted();
            h.send({ command: 'saveResult', success: true, seq: 1 });
            assert.deepStrictEqual(h.commands('saveAck').map(m => m.dirty), [true]);
            assert.deepStrictEqual(h.commands('snapshot').map(m => m.data), [{ rows: [{ a: 'typed' }] }]);
        });

        test('표현할 수 없는 미커밋 입력(mid-edit invalid JSON)은 무조건 dirty 다', () => {
            const h = bootWebviewWith({ rows: [{ obj: { k: 1 } }] });
            h.click('btnSave');
            h.type(h.open(0, 'obj'), '{"k":');
            h.clearPosted();
            h.send({ command: 'saveResult', success: true, seq: 1 });
            assert.deepStrictEqual(h.commands('saveAck').map(m => m.dirty), [true]);
        });

        test('모르는 seq 의 응답은 화면이 baseline 과 같아도 dirty 로 남긴다', () => {
            const h = bootWebviewWith({ rows: [{ a: 'x' }] });
            h.send({ command: 'saveResult', success: true, seq: 99 });
            assert.deepStrictEqual(h.commands('saveAck').map(m => [m.seq, m.dirty]), [[99, true]]);
        });

        test('다른 세션의 응답은 pending 을 건드리지 않고 ack 도 보내지 않는다', () => {
            const h = bootWebviewWith({ rows: [{ a: 'x' }] });
            h.click('btnSave');
            h.clearPosted();
            h.send({ command: 'saveResult', success: true, seq: 1, session: h.session + 1 });
            assert.strictEqual(h.state().pending.length, 1);
            assert.deepStrictEqual(h.posted, []);
        });

        test('webview 는 다른 세션의 loadData 로 화면을 바꾸지 않는다', () => {
            // host 가 파일을 바꿔 열면 이전 파일의 지연된 loadData 가 이 webview 로
            // 올 수 있다 — 화면이 남의 데이터로 바뀐 뒤 저장하면 이 파일에 쓰인다.
            const h = bootWebviewWith({ rows: [{ a: 'x' }] });
            const revision = h.state().editRevision;
            h.send({ command: 'loadData', data: { rows: [{ a: 'other' }] }, revision, loadId: 1, session: h.session + 1 });
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 'x' }] });
            assert.deepStrictEqual(h.posted, []);
            // 양성 대조: 같은 세션이면 적용하고 확인을 보낸다.
            h.send({ command: 'loadData', data: { rows: [{ a: 'mine' }] }, revision, loadId: 2 });
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 'mine' }] });
            assert.deepStrictEqual(h.commands('loadAck').map(m => [m.loadId, m.accepted]), [[2, true]]);
        });

        for (const command of ['setSavedBaseline', 'markBaselineUnknown']) {
            test(`${command} 는 진행 중이던 저장 기록을 무효화한다`, () => {
                // 디스크가 우리가 저장한 것이 아니게 됐다. pending 을 남겨 두면 뒤늦게
                // 도착한 saveResult 가 baseline 을 그 저장 내용으로 되돌려, 화면과
                // 디스크가 다른데도 clean 이 된다.
                const h = bootWebviewWith({ rows: [{ a: 'x' }] });
                h.edit(0, 'a', 'y');
                h.click('btnSave');
                h.send(command === 'setSavedBaseline' ? { command, data: { rows: [{ a: 'external' }] } } : { command });
                assert.deepStrictEqual(h.state().pending, []);
                h.clearPosted();
                h.send({ command: 'saveResult', success: true, seq: 1 });
                assert.notStrictEqual(h.state().lastSavedSnapshot, JSON.stringify({ rows: [{ a: 'y' }] }));
                assert.deepStrictEqual(h.commands('saveAck').map(m => m.dirty), [true]);
            });
        }

        test('편집 중인 셀이 invalid 면 Save 와 Ctrl+S 가 저장 요청을 보내지 않는다', () => {
            // commitCell 의 false 반환이 Save 를 막는 유일한 근거다. 이게 사라지면
            // invalid 입력이 남은 채 stale data 가 디스크에 기록된다.
            for (const [label, value] of [['scalar json-edit', '{"k":'], ['array json-edit', '[1,']] as const) {
                const data = label === 'scalar json-edit' ? { rows: [{ obj: { k: 1 } }] } : { rows: [{ list: [{ k: 1 }] }] };
                const col = label === 'scalar json-edit' ? 'obj' : 'list';
                const h = bootWebviewWith(data);
                h.type(h.open(0, col), value);
                h.click('btnSave');
                assert.ok(h.shortcut('s'), 'Ctrl+S 는 브라우저 기본 저장을 막아야 한다');
                assert.deepStrictEqual(h.commands('save'), [], `${label}: invalid 셀이 있는데 저장 요청이 나갔다`);
                assert.ok(h.cell(0, col).td.classes.has('editing'), `${label}: 거부된 셀은 편집 상태로 남아야 한다`);
                // 양성 대조: 고치면 같은 경로로 저장된다.
                h.type(h.cell(0, col).editors[0], label === 'scalar json-edit' ? '{"k":2}' : '[{"k":2}]');
                h.click('btnSave');
                assert.strictEqual(h.commands('save').length, 1, `${label}: 고친 뒤에는 저장돼야 한다`);
                assert.deepStrictEqual(h.commands('save')[0].data, label === 'scalar json-edit' ? { rows: [{ obj: { k: 2 } }] } : { rows: [{ list: [{ k: 2 }] }] });
            }
        });

        test('표현할 수 없는 숫자를 친 단일 셀도 commit 을 거부하고 저장을 막는다', () => {
            const h = bootWebviewWith({ rows: [{ n: 1 }] });
            h.type(h.open(0, 'n'), '1e400');
            h.click('btnSave');
            assert.deepStrictEqual(h.commands('save'), []);
            assert.ok(h.cell(0, 'n').td.classes.has('editing'));
            assert.deepStrictEqual(h.state().data, { rows: [{ n: 1 }] });
        });
    });

    /** baseline 이 무엇인지 (부팅·baseline unknown). */
    suite('webview saved baseline (실행)', () => {
        test('baseline 을 모르는 채 부팅하면 빈 객체 데이터도 dirty 로 시작한다', () => {
            // sentinel 은 JSON.stringify 결과와 절대 같을 수 없는 값이어야 한다.
            // '{}' 나 'null' 이면 사용자가 실제로 그 값을 편집할 때 clean 이 되어
            // host 가 recovery 를 비운다.
            for (const data of [{}, { rows: [] }]) {
                const h = bootWebviewWith(data, { baselineUnknown: true });
                assert.strictEqual(h.state().modified, true, `${JSON.stringify(data)} 가 baseline-unknown 과 충돌했다`);
                assert.deepStrictEqual(h.commands('snapshot').map(m => m.data), [data]);
            }
        });

        test('markBaselineUnknown 뒤에는 원래 내용으로 되돌아가도 clean 이 되지 않는다', () => {
            const h = bootWebviewWith({ rows: [{ a: 'x' }] });
            h.send({ command: 'markBaselineUnknown' });
            assert.deepStrictEqual(h.modifiedValues(), [true]);
            h.edit(0, 'a', 'y');
            h.click('btnUndo');
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 'x' }] });
            assert.strictEqual(h.state().modified, true, 'baseline 을 모르는데 옛 디스크 내용에 닿았다고 clean 이 됐다');
        });

        test('복구 데이터로 부팅하면 디스크 데이터가 saved baseline 이다', () => {
            const recovered = bootWebviewWith({ rows: [{ a: 'unsaved' }] }, { saved: { rows: [{ a: 'disk' }] } });
            assert.strictEqual(recovered.state().modified, true);
            assert.strictEqual(recovered.state().lastSavedSnapshot, JSON.stringify({ rows: [{ a: 'disk' }] }));
            assert.deepStrictEqual(recovered.commands('snapshot').map(m => m.data), [{ rows: [{ a: 'unsaved' }] }],
                '복구 부팅은 host recovery 를 최신화하려고 한 번 보낸다');
            // 디스크 내용으로 고치면 clean 이 된다 — baseline 이 savedSnapshot 이라는 증거.
            recovered.edit(0, 'a', 'disk');
            assert.strictEqual(recovered.state().modified, false);

            const plain = bootWebviewWith({ rows: [{ a: 'x' }] });
            assert.strictEqual(plain.state().modified, false);
            assert.deepStrictEqual(plain.commands('snapshot'), []);
        });
    });

    /** undo/redo 와 dirty 송신 정책 (실행). */
    suite('webview 히스토리와 dirty (실행)', () => {
        test('수동 revert(값 → 다른 값 → 원래 값)는 dirty 를 내리고 snapshot 을 보내지 않는다', () => {
            // 셀 입력은 keystroke draft 가 먼저 dirty 를 바꾸므로, dirty 판정이
            // pushHistory 한 곳에만 걸리는 변환 버튼으로 왕복한다 ("5" → 5 → "5").
            const h = bootWebviewWith({ rows: [{ a: '5' }] });
            h.cell(0, 'a').convert.retype.click();
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 5 }] });
            assert.deepStrictEqual(h.modifiedValues(), [true]);
            assert.deepStrictEqual(h.commands('snapshot').map(m => m.data), [{ rows: [{ a: 5 }] }]);
            h.clearPosted();
            h.cell(0, 'a').convert.retype.click();
            assert.deepStrictEqual(h.state().data, { rows: [{ a: '5' }] });
            assert.deepStrictEqual(h.modifiedValues(), [false]);
            assert.deepStrictEqual(h.commands('snapshot'), [], 'clean 으로 돌아왔는데 recovery 를 다시 채웠다');
        });

        test('undo 로 저장 상태에 닿으면 snapshot 을 보내지 않고, redo 는 한 번 보낸다', () => {
            const h = bootWebviewWith({ rows: [{ a: 'x' }] });
            h.edit(0, 'a', 'y');
            h.clearPosted();
            h.click('btnUndo');
            assert.deepStrictEqual(h.modifiedValues(), [false]);
            assert.deepStrictEqual(h.commands('snapshot'), []);
            h.clearPosted();
            h.click('btnRedo');
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 'y' }] });
            assert.deepStrictEqual(h.modifiedValues(), [true]);
            assert.deepStrictEqual(h.commands('snapshot').map(m => m.data), [{ rows: [{ a: 'y' }] }]);
        });

        test('Escape 취소는 dirty 와 recovery 를 커밋된 상태에 맞춘다', () => {
            const h = bootWebviewWith({ rows: [{ a: 'x', b: 'p' }] });
            // 다른 변경 없이 입력만 하다 취소 → clean 으로 돌아간다.
            const editor = h.open(0, 'a');
            h.type(editor, 'typed');
            assert.strictEqual(h.state().modified, true);
            h.clearPosted();
            editor.fire('keydown', { key: 'Escape' });
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 'x', b: 'p' }] });
            assert.deepStrictEqual(h.modifiedValues(), [false]);
            assert.deepStrictEqual(h.commands('snapshot'), [], '취소한 입력이 recovery 로 되살아나면 안 된다');

            // 커밋된 다른 변경이 남아 있으면 dirty 를 유지하고 recovery 를 커밋 데이터로 덮는다.
            h.edit(0, 'b', 'q');
            const other = h.open(0, 'a');
            h.type(other, 'typed again');
            h.clearPosted();
            other.fire('keydown', { key: 'Escape' });
            assert.strictEqual(h.state().modified, true);
            assert.deepStrictEqual(h.commands('snapshot').map(m => m.data), [{ rows: [{ a: 'x', b: 'q' }] }]);
        });

        test('Ctrl+Z 는 편집 중인 셀에서 브라우저 기본 undo 에 양보한다', () => {
            const h = bootWebviewWith({ rows: [{ a: 'x' }] });
            h.edit(0, 'a', 'y');
            h.type(h.open(0, 'a'), 'yz');
            assert.strictEqual(h.shortcut('z'), false, '편집 중인 input 의 기본 undo 를 막으면 안 된다');
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 'y' }] }, '한 글자 지우려다 직전 편집이 되돌려졌다');
            assert.ok(h.cell(0, 'a').td.classes.has('editing'));
            // 양성 대조: 편집 중이 아니면 Ctrl+Z 가 히스토리를 되돌린다.
            h.cell(0, 'a').editors[0].fire('keydown', { key: 'Escape' });
            assert.strictEqual(h.shortcut('z'), true);
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 'x' }] });
        });

        test('툴바 ↶ / ↷ 는 편집 중인 셀을 commit 하고 진행하며, invalid 면 아무것도 하지 않는다', () => {
            const h = bootWebviewWith({ rows: [{ a: 'x', obj: { k: 1 } }] });
            h.edit(0, 'a', 'y');
            h.type(h.open(0, 'a'), 'w');
            h.click('btnUndo');
            // w 를 commit 한 뒤(y→w) 그 commit 을 되돌린다. 그냥 return 하면 데이터는
            // 우연히 같아 보여도 셀이 편집 상태로 남고 ↶ 는 아무것도 하지 않은 것이다.
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 'y', obj: { k: 1 } }] });
            assert.strictEqual(h.cell(0, 'a').td.classes.has('editing'), false, '↶ 가 편집 중인 셀을 commit 하지 않았다');
            h.click('btnUndo');
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 'x', obj: { k: 1 } }] });
            h.click('btnRedo');
            h.click('btnRedo');
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 'w', obj: { k: 1 } }] });

            h.type(h.open(0, 'obj'), '{"k":');
            for (const id of ['btnUndo', 'btnRedo']) {
                h.click(id);
                assert.deepStrictEqual(h.state().data, { rows: [{ a: 'w', obj: { k: 1 } }] }, `${id} 가 invalid 셀을 두고 진행했다`);
            }
        });
    });

    /**
     * 표의 행·셀을 바꾸는 경로 (실행).
     *
     * 데이터를 바꾸는 경로는 모두 히스토리에 쌓여야 Undo 로 되돌릴 수 있고,
     * 행 인덱스를 바꾸거나 표를 다시 그리는 경로는 **먼저** 활성 셀을 commit
     * 해야 한다 — blur 의 100ms 지연 commit 은 detach 된 td 의 isConnected 가드에
     * 막히므로, 가드가 없으면 미커밋 입력이 사라지거나 stale 인덱스로 엉뚱한 행에
     * 쓴다. 배열 태그 ✕ / + 의 같은 계약은 jsonEditorWebviewDraft.test.ts 가 덮는다.
     */
    suite('webview 표 변경 경로 (실행)', () => {
        type Action = { name: string; data: Record<string, unknown>; run: (h: ReturnType<typeof bootWebviewWith>) => unknown; changed: unknown };
        const actions: Action[] = [
            {
                name: '행 삭제 ✕',
                data: { rows: [{ a: 'x', obj: { k: 1 } }, { a: 'second', obj: { k: 2 } }] },
                run: h => h.dom.table.deleteButtons[1].click(),
                changed: { rows: [{ a: 'x', obj: { k: 1 } }] },
            },
            {
                name: '타입 변환 (retype)',
                data: { rows: [{ a: 'x', obj: { k: 1 }, n: '5' }] },
                run: h => h.cell(0, 'n').convert.retype.click(),
                changed: { rows: [{ a: 'x', obj: { k: 1 }, n: 5 }] },
            },
            {
                name: '행 추가',
                data: { rows: [{ a: 'x', obj: { k: 1 } }] },
                run: h => h.click('btnAddRow'),
                changed: { rows: [{ a: 'x', obj: { k: 1 } }, { a: '', obj: '' }] },
            },
            {
                name: '드래그 정렬',
                data: { rows: [{ a: 'x', obj: { k: 1 } }, { a: 'second', obj: { k: 2 } }] },
                run: h => {
                    const prevented = h.dom.table.dragRows[0].fire('dragstart', { dataTransfer: {} });
                    if (!prevented) { h.dom.table.dragRows[1].fire('drop', { clientY: 100 }); }
                    return prevented;
                },
                changed: { rows: [{ a: 'second', obj: { k: 2 } }, { a: 'x', obj: { k: 1 } }] },
            },
        ];

        for (const action of actions) {
            test(`${action.name}: 히스토리에 쌓여 Undo 로 되돌아간다`, () => {
                const h = bootWebviewWith(action.data);
                action.run(h);
                assert.deepStrictEqual(h.state().data, action.changed);
                assert.strictEqual(h.state().modified, true);
                h.click('btnUndo');
                assert.deepStrictEqual(h.state().data, action.data, `${action.name} 를 Undo 로 되돌릴 수 없다`);
            });

            test(`${action.name}: 활성 셀이 invalid 면 진행하지 않는다`, () => {
                const h = bootWebviewWith(action.data);
                h.type(h.open(0, 'obj'), '{"k":');
                const result = action.run(h);
                assert.deepStrictEqual(h.state().data, action.data, `${action.name} 가 invalid 셀을 두고 진행했다`);
                if (action.name === '드래그 정렬') { assert.strictEqual(result, true, 'dragstart 를 취소해야 한다'); }
            });

            test(`${action.name}: 활성 셀의 미커밋 입력을 먼저 commit 한다`, () => {
                const h = bootWebviewWith(action.data);
                h.type(h.open(0, 'a'), 'typed');
                action.run(h);
                const rows = h.state().data.rows as Record<string, unknown>[];
                assert.ok(rows.some(row => row.a === 'typed'), `${action.name} 가 활성 셀의 입력을 버렸다: ${JSON.stringify(rows)}`);
                if (action.name === '드래그 정렬') {
                    // commit 의 재렌더가 끌던 행을 갈아치우면 drop 이 무시되어 입력만 남고 행은 그대로다.
                    assert.deepStrictEqual(rows.map(row => row.a), ['second', 'typed'], '편집 중 드래그가 행을 옮기지 않았다');
                }
            });
        }

        test('결과가 같은 데이터인 변경은 dirty 를 켰다 끄지 않는다', () => {
            // 핸들러가 setModified(true) 를 직접 부르면 같은 데이터로 끝나는 변경에서
            // modified=true → false 가 연달아 나간다. dirty 판정은 pushHistory 한
            // 곳에서만 한다.
            const same = bootWebviewWith({ rows: [{ a: 'x' }, { a: 'x' }] });
            same.dom.table.dragRows[0].fire('dragstart', { dataTransfer: {} });
            same.dom.table.dragRows[1].fire('drop', { clientY: 100 });
            assert.deepStrictEqual(same.modifiedValues(), []);

            const join = bootWebviewWith({ rows: [{ a: 'abc' }] });
            join.cell(0, 'a').convert.join.click();
            assert.deepStrictEqual(join.state().data, { rows: [{ a: 'abc' }] });
            assert.deepStrictEqual(join.modifiedValues(), []);
        });

        test('탭 전환은 활성 셀을 commit 한 뒤 시트를 바꾸고, invalid 면 머문다', () => {
            const h = bootWebviewWith({ first: [{ a: 'x', obj: { k: 1 } }], second: [{ b: 'y' }] });
            const tabs = () => h.dom.getElementById('tabs').children;
            assert.strictEqual(tabs().length, 2);
            h.type(h.open(0, 'obj'), '{"k":');
            tabs()[1].click();
            assert.strictEqual(h.state().activeIdx, 0, 'invalid 셀을 두고 시트를 바꾸면 입력이 사라진다');

            h.type(h.cell(0, 'obj').editors[0], '{"k":1}');
            h.type(h.open(0, 'a'), 'typed');
            tabs()[1].click();
            assert.strictEqual(h.state().activeIdx, 1);
            assert.deepStrictEqual(h.state().data.first, [{ a: 'typed', obj: { k: 1 } }]);
        });

        test('다시 불러오기는 활성 셀을 commit 한 뒤 요청하고, invalid 면 요청하지 않는다', () => {
            const h = bootWebviewWith({ rows: [{ a: 'x', obj: { k: 1 } }] });
            h.type(h.open(0, 'obj'), '{"k":');
            h.click('btnReload');
            assert.deepStrictEqual(h.commands('reload'), []);

            h.type(h.cell(0, 'obj').editors[0], '{"k":1}');
            h.type(h.open(0, 'a'), 'typed');
            h.clearPosted();
            h.click('btnReload');
            assert.deepStrictEqual(h.state().data, { rows: [{ a: 'typed', obj: { k: 1 } }] });
            // commit 한 데이터가 reload 요청보다 먼저 host 로 가야 폐기 확인이 이 입력을 본다.
            assert.deepStrictEqual(h.posted.map(m => m.command), ['snapshot', 'reload']);
            assert.deepStrictEqual(h.commands('snapshot')[0].data, { rows: [{ a: 'typed', obj: { k: 1 } }] });
        });

        for (const kind of ['input', 'textarea'] as const) {
            test(`${kind} blur 의 지연 commit 은 떨어져 나간 셀에 쓰지 않는다`, () => {
                const col = kind === 'input' ? 'a' : 'note';
                const h = bootWebviewWith({ rows: [{ a: 'x', note: 'l1\nl2' }] });
                const editor = h.open(0, col);
                h.type(editor, 'typed');
                editor.fire('blur');
                assert.strictEqual(h.pendingTimers(), 1, 'blur 가 지연 commit 을 걸지 않았다');
                h.cell(0, col).td.isConnected = false;
                h.flushTimers();
                assert.deepStrictEqual(h.state().data, { rows: [{ a: 'x', note: 'l1\nl2' }] });

                // 양성 대조: 붙어 있으면 같은 blur 가 commit 한다.
                h.cell(0, col).td.isConnected = true;
                editor.fire('blur');
                h.flushTimers();
                assert.strictEqual((h.state().data.rows as Record<string, unknown>[])[0][col], 'typed');
            });
        }

        test('배열 태그 ✕ / + 는 고치던 항목 값을 먼저 데이터에 반영한다', () => {
            const add = bootWebviewWith({ rows: [{ tags: [1, 2] }] });
            add.type(add.open(0, 'tags'), '10');
            add.cell(0, 'tags').addButton!.click();
            assert.deepStrictEqual(add.state().data, { rows: [{ tags: [10, 2, ''] }] });

            const remove = bootWebviewWith({ rows: [{ tags: [1, 2] }] });
            remove.type(remove.open(0, 'tags'), '10');
            remove.cell(0, 'tags').removeButtons[1].click();
            assert.deepStrictEqual(remove.state().data, { rows: [{ tags: [10] }] });
        });
    });

    /** 미커밋 입력의 draft 송신 (실행). */
    suite('webview 미커밋 입력 draft (실행)', () => {
        test('셀 입력은 keystroke 마다 draft 를 보내고, 되돌리면 dirty 를 내린다', () => {
            for (const [col, value] of [['a', 'typed'], ['note', 'm1\nm2']] as const) {
                const h = bootWebviewWith({ rows: [{ a: 'x', note: 'l1\nl2' }] });
                const editor = h.open(0, col);
                h.type(editor, value);
                assert.deepStrictEqual(h.modifiedValues(), [true], `${col}: snapshot 앞에 dirty 를 먼저 알려야 한다`);
                const expected = { rows: [{ a: 'x', note: 'l1\nl2', [col]: value }] };
                assert.deepStrictEqual(h.commands('snapshot').map(m => m.data), [expected]);
                assert.deepStrictEqual(h.state().lastRecoverableDraft, expected);
                h.clearPosted();
                h.type(editor, col === 'a' ? 'x' : 'l1\nl2');
                assert.deepStrictEqual(h.modifiedValues(), [false], `${col}: baseline 으로 돌아오면 host 가 recovery 를 비우게 해야 한다`);
                assert.strictEqual(h.state().lastRecoverableDraft, undefined, '되돌린 값이 복구로 부활하면 안 된다');
            }
        });

        test('표현할 수 없는 입력은 dirty 를 켜고 직전 valid draft 를 지킨다', () => {
            const h = bootWebviewWith({ rows: [{ obj: { k: 1 } }] });
            const editor = h.open(0, 'obj');
            h.type(editor, '{"k":2}');
            h.type(editor, '{"k":2');
            assert.strictEqual(h.state().modified, true);
            assert.deepStrictEqual(h.state().lastRecoverableDraft, { rows: [{ obj: { k: 2 } }] });

            // 처음부터 invalid 여도 dirty 는 켠다 — 외부 변경 자동 재로드가 입력을 버리지 않도록.
            const fresh = bootWebviewWith({ rows: [{ obj: { k: 1 } }] });
            fresh.type(fresh.open(0, 'obj'), '{');
            assert.deepStrictEqual(fresh.modifiedValues(), [true]);
            assert.deepStrictEqual(fresh.commands('snapshot'), []);
        });

        test('표를 다시 그리면 마지막 valid draft 캐시가 풀린다 (빈 시트로 바뀌는 경우 포함)', () => {
            // 캐시를 남겨 두면 다른 셀의 invalid 입력에 옛 draft 가 recovery 로 나간다.
            const cancel = bootWebviewWith({ rows: [{ obj: { k: 1 } }] });
            const editor = cancel.open(0, 'obj');
            cancel.type(editor, '{"k":2}');
            assert.notStrictEqual(cancel.state().lastRecoverableDraft, undefined);
            editor.fire('keydown', { key: 'Escape' });
            assert.strictEqual(cancel.state().lastRecoverableDraft, undefined);

            // 행이 하나도 없는 시트는 renderTable 이 일찍 빠진다. 그 경로에서도 풀려야 한다.
            const emptied = bootWebviewWith({ rows: [{ obj: { k: 1 } }] });
            emptied.type(emptied.open(0, 'obj'), '{"k":2}');
            const rendersBefore = emptied.dom.renders;
            emptied.send({ command: 'loadData', data: { rows: [] }, revision: emptied.state().editRevision, loadId: 1 });
            assert.ok(emptied.dom.renders > rendersBefore, '재로드가 표를 다시 그리지 않았다');
            assert.strictEqual(emptied.state().lastRecoverableDraft, undefined, '빈 시트로 바뀐 뒤에도 옛 draft 가 남았다');
        });
    });

    /**
     * makeRecoveryStore는 jsonEditor.ts host가 사용하는 실제 직렬화 store와
     * 같은 코드를 단위테스트가 in-memory state로 직접 검증할 수 있게 한다.
     * 통합 시나리오(debounce, dispose flush, external Keep, blur timeout 등)는
     * 아래 'host: recovery & watcher contract (실행)' 과 webview 실행 스위트가 덮는다.
     */
    suite('makeRecoveryStore', () => {
        function makeMemState(): { state: MinimalWorkspaceState; updates: Array<{ key: string; valueJson: string }>; gateUpdate?: (resolve: () => void) => void } {
            const map = new Map<string, unknown>();
            const updates: Array<{ key: string; valueJson: string }> = [];
            const captured: { gateUpdate?: (resolve: () => void) => void } = {};
            const state: MinimalWorkspaceState = {
                get<T>(key: string, def: T): T {
                    return (map.has(key) ? map.get(key) : def) as T;
                },
                update(key: string, value: unknown): PromiseLike<void> {
                    return new Promise<void>((resolve) => {
                        const apply = () => {
                            if (value === undefined) {
                                map.delete(key);
                            } else {
                                map.set(key, JSON.parse(JSON.stringify(value)));
                            }
                            updates.push({ key, valueJson: JSON.stringify(value ?? null) });
                            resolve();
                        };
                        if (captured.gateUpdate) {
                            captured.gateUpdate(apply);
                        } else {
                            apply();
                        }
                    });
                }
            };
            return { state, updates, get gateUpdate() { return captured.gateUpdate; }, set gateUpdate(g) { captured.gateUpdate = g; } } as any;
        }

        const KEY = 'taskhub.jsonEditor.recovery';

        test('round-trip: set entry, get it back, clear it', async () => {
            const env = makeMemState();
            const store = makeRecoveryStore(env.state, KEY);
            const entry: RecoveryEntry = {
                data: { items: [{ id: 'a' }] },
                isRootArray: false,
                fileMtimeMs: 1_700_000_000_000,
                capturedAt: 1_700_000_000_500
            };
            await store.set('/abs/foo.json', entry);
            assert.deepStrictEqual(store.get('/abs/foo.json'), entry);

            await store.set('/abs/foo.json', null);
            assert.strictEqual(store.get('/abs/foo.json'), undefined);
        });

        test('multiple files coexist in the recovery map', async () => {
            const env = makeMemState();
            const store = makeRecoveryStore(env.state, KEY);
            const a: RecoveryEntry = { data: { kind: 'a' }, isRootArray: false, fileMtimeMs: 1, capturedAt: 1 };
            const b: RecoveryEntry = { data: { kind: 'b' }, isRootArray: true, fileMtimeMs: 2, capturedAt: 2 };
            await store.set('/abs/a.json', a);
            await store.set('/abs/b.json', b);
            assert.deepStrictEqual(store.get('/abs/a.json'), a);
            assert.deepStrictEqual(store.get('/abs/b.json'), b);
        });

        test('serializes interleaved updates to avoid lost-clear race (save vs in-flight snapshot)', async () => {
            // 회귀 가드: 디바운스 timer가 fire된 직후 save가 들어와도 마지막
            // 호출(save's clear)이 최종 상태가 되어야 한다. 첫 update의
            // workspaceState.update가 await로 미해결 상태일 때 두 번째 호출이
            // 이루어지면, 직렬화 없이는 둘 다 같은 baseline map을 읽고
            // last-write-wins 가 되어 의도와 반대 결과(clear가 entry 부활에
            // 덮인다)가 나올 수 있다.
            const env: any = makeMemState();
            const store = makeRecoveryStore(env.state, KEY);
            const filePath = '/abs/foo.json';
            const snapshotEntry: RecoveryEntry = { data: { v: 'in-flight' }, isRootArray: false, fileMtimeMs: 100, capturedAt: 1 };

            // 첫 update를 인위적으로 지연시켜, 그 사이에 두 번째 호출(set null)이
            // 이루어지도록 한다. 직렬화가 없다면 두 호출이 같은 빈 map 을 읽고
            // 둘 다 update를 보내 race가 발생.
            const pendingResolvers: Array<() => void> = [];
            env.gateUpdate = (apply: () => void) => { pendingResolvers.push(apply); };

            // store.set 두 번 호출은 모두 chain.then(...) 으로 microtask 큐에 들어
            // 가므로, 동기 라인에서는 아직 state.update 가 호출되지 않은 상태이다.
            const setSnapshot = store.set(filePath, snapshotEntry);
            const setClear = store.set(filePath, null);

            // microtask 한 turn — 첫 chain handler 가 실행되어 state.update 가
            // 호출되며 apply 가 pendingResolvers 로 들어가야 한다. 두 번째 update
            // 는 아직 chain 에서 대기.
            await Promise.resolve();
            assert.strictEqual(pendingResolvers.length, 1, 'first update should be gated by now');
            assert.strictEqual(env.updates.length, 0, 'no update should have been applied yet');

            // 첫 번째 gate release → setSnapshot 이 resolve.
            pendingResolvers[0]();
            await setSnapshot;
            assert.strictEqual(env.updates.length, 1, 'first set should land first');

            // 두 번째 update 가 chain 에서 풀려나 state.update 를 호출하기까지
            // 한 microtask turn 더 필요. 직렬화가 없다면 setClear 의 read 가
            // 첫 update 와 같은 baseline map(빈 map)을 봐 race 가 발생했을 것.
            await Promise.resolve();
            assert.strictEqual(pendingResolvers.length, 2, 'second update should now be pending');

            pendingResolvers[1]();
            await setClear;
            assert.strictEqual(env.updates.length, 2, 'second set should land after the first');
            assert.strictEqual(store.get(filePath), undefined, 'final state must be the LAST queued operation (clear)');
        });

        test('chain survives an individual update rejection so subsequent calls still proceed', async () => {
            // 한 update가 실패해도 chain은 catch로 swallow해 다음 update는
            // 진행되어야 한다. 호출자에게는 원래 promise가 그대로 reject 된다.
            const map = new Map<string, unknown>();
            let failNext = true;
            const state: MinimalWorkspaceState = {
                get<T>(key: string, def: T): T {
                    return (map.has(key) ? map.get(key) : def) as T;
                },
                update(key: string, value: unknown): PromiseLike<void> {
                    if (failNext) {
                        failNext = false;
                        return Promise.reject(new Error('boom'));
                    }
                    map.set(key, value);
                    return Promise.resolve();
                }
            };
            const store = makeRecoveryStore(state, KEY);
            const entry: RecoveryEntry = { data: { ok: 1 }, isRootArray: false, fileMtimeMs: 1, capturedAt: 1 };

            await assert.rejects(() => store.set('/a.json', entry), /boom/);
            // 다음 호출은 chain swallow 덕에 정상 진행.
            await store.set('/b.json', entry);
            assert.deepStrictEqual(store.get('/b.json'), entry);
        });

        test('get reads synchronous shadow immediately after set, before persist resolves', async () => {
            // 회귀 가드: P2 (round 3). dispose 핸들러가 비동기 flush 를
            // fire-and-forget 으로 트리거한 직후 사용자가 같은 파일을 즉시
            // reopen 하면, naive 한 state.get() 은 아직 persist 되지 않은
            // in-flight write 를 보지 못해 recovery prompt 를 놓친다.
            // 이 store 는 set 호출 시점에 shadow 가 동기 갱신되어 그 race 를 닫는다.
            //
            // 시나리오: state.update 를 인위적으로 보류시킨 채 set 을 호출하고,
            // update 가 resolve 되기 *전에* get 이 새 값을 반환해야 한다.
            const store = makeRecoveryStore({
                get<T>(_k: string, def: T): T { return def; },
                update(_k: string, _v: unknown): PromiseLike<void> {
                    // 영원히 resolve 하지 않는 약속: persist 가 아직 끝나지 않은 상태.
                    return new Promise<void>(() => undefined);
                }
            }, KEY);
            const entry: RecoveryEntry = { data: { v: 1 }, isRootArray: false, fileMtimeMs: 1, capturedAt: 1 };
            const fp = '/abs/dirty.json';

            // set 의 promise 는 await 하지 않는다 — persist 는 미해결 상태로 둔다.
            void store.set(fp, entry);

            // 핵심 단언: persist 가 끝나기 전에도 shadow 는 새 entry 를 반환해야 한다.
            assert.deepStrictEqual(store.get(fp), entry, 'shadow must surface in-flight set immediately');
        });

        test('set passes a cloned map to update so update mutation does not leak into the shadow', async () => {
            // 회귀 가드: P2 (round 3). update 호출자가 받은 map 을 보관/mutate
            // 해도 store 의 shadow 는 영향을 받지 않아야 한다. Memento 가
            // get() 에서 내부 reference 를 그대로 돌려주는 구현일 때, naive 한
            // map[k] = v 직접 mutation 은 update 실패 전에도 in-memory 상태를
            // 새게 한다. 이 store 는 항상 clone 을 update 로 넘긴다.
            let receivedByUpdate: Record<string, RecoveryEntry> | undefined;
            const store = makeRecoveryStore({
                get<T>(_k: string, def: T): T { return def; },
                update(_k: string, value: unknown): PromiseLike<void> {
                    receivedByUpdate = value as Record<string, RecoveryEntry>;
                    return Promise.resolve();
                }
            }, KEY);
            const entry: RecoveryEntry = { data: { v: 1 }, isRootArray: false, fileMtimeMs: 1, capturedAt: 1 };
            await store.set('/abs/foo.json', entry);

            assert.ok(receivedByUpdate, 'update must have been called');
            // update 가 받은 map 을 외부에서 mutate.
            (receivedByUpdate as Record<string, RecoveryEntry>)['/abs/foo.json'] = { ...entry, data: { tampered: true } };
            delete (receivedByUpdate as Record<string, RecoveryEntry>)['/abs/foo.json']; // 외부에서 통째로 지우는 시나리오

            // shadow 는 영향 없어야 한다.
            assert.deepStrictEqual(store.get('/abs/foo.json'), entry, 'shadow must not be affected by external mutation of the value passed to update()');
        });

        test('shadow survives an update failure (per-session resilience)', async () => {
            // 회귀 가드: 일반 Memento 호환. update 가 실패해도 shadow 는 그
            // 세션 동안 in-memory recovery state 로 동작해야 한다.
            // (재구동 시 workspaceState 로 부터 새로 읽기 때문에 disk-failure 는
            // 다음 세션부터 자연스럽게 잊힌다.)
            const store = makeRecoveryStore({
                get<T>(_k: string, def: T): T { return def; },
                update(_k: string, _v: unknown): PromiseLike<void> {
                    return Promise.reject(new Error('disk full'));
                }
            }, KEY);
            const entry: RecoveryEntry = { data: { v: 1 }, isRootArray: false, fileMtimeMs: 1, capturedAt: 1 };

            await assert.rejects(() => store.set('/a.json', entry), /disk full/);
            // shadow 는 그 세션 동안 entry 를 보존.
            assert.deepStrictEqual(store.get('/a.json'), entry);
        });
    });

    /**
     * 호스트의 복구·외부 변경 계약 — **실제 진입점(`openJsonEditorFile`)을 실행한다.**
     *
     * 예전에는 `openJsonEditorWithPath` 의 소스를 정규식으로 잘라 "이 대입문이
     * 있는가" 를 봤다. 여기서는 가짜 패널·감시기·workspaceState 를 꽂고 webview
     * 메시지·파일 변경 이벤트를 보내, 디스크와 복구 저장소에 남는 결과를 본다.
     */
    suite('host: recovery & watcher contract (실행)', function () {
        this.timeout(20000);

        let tempDir: string;
        const originals: Record<string, unknown> = {};
        const warnings: string[] = [];
        const errors: string[] = [];
        const infoPrompts: string[] = [];
        /** 경고 알림에 누를 버튼을 고른다. 버튼 목록을 받는다. */
        let answerWarning: (message: string, buttons: string[]) => string | undefined | Promise<string | undefined>;
        let answerInfo: (buttons: string[]) => string | undefined;
        let watcher: {
            args: unknown[];
            change?: (uri: vscode.Uri) => Promise<void>;
            create?: (uri: vscode.Uri) => Promise<void>;
            remove?: () => void;
        };

        const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
        const buttonsOf = (rest: unknown[]) => rest.filter((r): r is string => typeof r === 'string');

        setup(() => {
            tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskhub-json-contract-'));
            jsonPanelRegistry.clear();
            warnings.length = 0;
            errors.length = 0;
            infoPrompts.length = 0;
            answerWarning = () => undefined;
            answerInfo = () => undefined;
            watcher = { args: [] };
            const win = vscode.window as any;
            const ws = vscode.workspace as any;
            originals.createWebviewPanel = win.createWebviewPanel;
            originals.showWarningMessage = win.showWarningMessage;
            originals.showErrorMessage = win.showErrorMessage;
            originals.showInformationMessage = win.showInformationMessage;
            originals.createFileSystemWatcher = ws.createFileSystemWatcher;
            win.showWarningMessage = async (message: string, ...rest: unknown[]) => {
                warnings.push(message);
                return answerWarning(message, buttonsOf(rest));
            };
            win.showErrorMessage = async (message: string) => { errors.push(message); return undefined; };
            win.showInformationMessage = async (message: string, ...rest: unknown[]) => {
                const buttons = buttonsOf(rest);
                if (buttons.length > 0) { infoPrompts.push(message); }
                return answerInfo(buttons);
            };
            ws.createFileSystemWatcher = (...args: unknown[]) => {
                watcher.args = args;
                return {
                    onDidChange(cb: (uri: vscode.Uri) => Promise<void>) { watcher.change = cb; return { dispose() {} }; },
                    onDidCreate(cb: (uri: vscode.Uri) => Promise<void>) { watcher.create = cb; return { dispose() {} }; },
                    onDidDelete(cb: () => void) { watcher.remove = cb; return { dispose() {} }; },
                    dispose() {},
                };
            };
        });

        teardown(() => {
            jsonPanelRegistry.clear();
            const win = vscode.window as any;
            win.createWebviewPanel = originals.createWebviewPanel;
            win.showWarningMessage = originals.showWarningMessage;
            win.showErrorMessage = originals.showErrorMessage;
            win.showInformationMessage = originals.showInformationMessage;
            (vscode.workspace as any).createFileSystemWatcher = originals.createFileSystemWatcher;
            try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
        });

        function installPanel() {
            const posted: any[] = [];
            let handler: ((message: unknown) => unknown) | undefined;
            let disposeHandler: (() => unknown) | undefined;
            let html = '';
            const panel = {
                title: '',
                webview: {
                    get html() { return html; },
                    set html(value: string) { html = value; },
                    postMessage: (message: unknown) => { posted.push(message); return Promise.resolve(true); },
                    onDidReceiveMessage: (cb: (message: unknown) => unknown) => { handler = cb; return { dispose() { handler = undefined; } }; },
                    asWebviewUri: (uri: vscode.Uri) => uri,
                    cspSource: 'vscode-webview:',
                },
                reveal: () => { /* no-op */ },
                onDidDispose: (cb: () => unknown) => { disposeHandler = cb; return { dispose() {} }; },
                onDidChangeViewState: () => ({ dispose() {} }),
                dispose: () => { /* no-op */ },
            };
            (vscode.window as any).createWebviewPanel = () => panel;
            const session = () => Number(html.match(/const SESSION_ID = (\d+);/)![1]);
            return {
                posted,
                html: () => html,
                commands: (command: string) => posted.filter(m => m.command === command),
                async send(message: Record<string, unknown>) {
                    assert.ok(handler, '호스트가 onDidReceiveMessage 를 등록하지 않았다');
                    await handler!({ session: session(), ...message });
                },
                dispose() {
                    assert.ok(disposeHandler, '호스트가 onDidDispose 를 등록하지 않았다');
                    disposeHandler!();
                },
            };
        }

        function makeContext(seed?: Record<string, unknown>, beforeUpdate?: () => Promise<void>): vscode.ExtensionContext {
            const store = new Map<string, unknown>(Object.entries(seed ?? {}));
            const memento = {
                get: (k: string, d?: unknown) => (store.has(k) ? store.get(k) : d),
                update: async (k: string, v: unknown) => {
                    if (beforeUpdate) { await beforeUpdate(); }
                    store.set(k, v);
                },
                keys: () => Array.from(store.keys()),
                setKeysForSync: () => { /* no-op */ },
            };
            return {
                extensionPath: tempDir,
                extensionUri: vscode.Uri.file(tempDir),
                subscriptions: [],
                workspaceState: memento,
                globalState: memento,
                extensionMode: vscode.ExtensionMode.Test,
                extension: { packageJSON: { version: '0.0.0-json-contract-test' } },
            } as unknown as vscode.ExtensionContext;
        }

        const recoveryOf = (ctx: vscode.ExtensionContext, filePath: string): any =>
            ctx.workspaceState.get<Record<string, unknown>>(RECOVERY_STATE_KEY, {})?.[filePath];

        function writeJsonFile(name: string, data: unknown): string {
            const filePath = path.join(tempDir, name);
            fs.writeFileSync(filePath, JSON.stringify(data));
            return filePath;
        }

        /** 열고, webview 가 편집을 알린 상태(dirty + 마지막 snapshot)를 만든다. */
        async function openDirty(name: string, initial: unknown, snapshot: unknown, ctx = makeContext()) {
            const panel = installPanel();
            const filePath = writeJsonFile(name, initial);
            await openJsonEditorFile(ctx, filePath);
            await panel.send({ command: 'modified', value: true });
            await panel.send({ command: 'snapshot', data: snapshot });
            return { panel, filePath, ctx };
        }

        const keepAnswer = (message: string, buttons: string[]) => (buttons.length === 2 ? buttons[1] : undefined);

        test('패널을 닫으면 디바운스 중인 snapshot 을 크기·mtime 과 함께 복구본으로 남긴다', async () => {
            const { panel, filePath, ctx } = await openDirty('dispose.json', { rows: [{ a: 1 }] }, { rows: [{ a: 2 }] });
            const stat = fs.statSync(filePath);
            panel.dispose(); // 300ms 디바운스 창 안
            await tick(20);
            const entry = recoveryOf(ctx, filePath);
            assert.ok(entry, '닫는 순간의 미저장 편집이 사라졌다');
            assert.deepStrictEqual(entry.data, { rows: [{ a: 2 }] });
            assert.strictEqual(entry.fileMtimeMs, stat.mtimeMs);
            assert.strictEqual(entry.fileSize, stat.size, 'mtime 보존형 외부 변경을 잡으려면 크기도 함께 남겨야 한다');
        });

        test('외부 변경에 "현재 편집 유지"를 고르면 안내 뒤의 디스크 기준으로 baseline 과 복구본을 바로 갱신한다', async () => {
            const { panel, filePath, ctx } = await openDirty('keep.json', { rows: [{ a: 1 }] }, { rows: [{ a: 2 }] });
            const final = { rows: [{ a: 'changed again while the prompt was open' }] };
            answerWarning = (message, buttons) => {
                // 안내가 떠 있는 동안 파일이 한 번 더 바뀐다.
                fs.writeFileSync(filePath, JSON.stringify(final));
                return keepAnswer(message, buttons);
            };
            fs.writeFileSync(filePath, JSON.stringify({ rows: [{ a: 10 }] }));
            await watcher.change!(vscode.Uri.file(filePath));

            assert.deepStrictEqual(panel.commands('setSavedBaseline').map(m => m.data), [final],
                'webview 의 baseline 을 안내 뒤의 디스크 내용으로 바꿔야 한다');
            const stat = fs.statSync(filePath);
            const entry = recoveryOf(ctx, filePath);
            assert.ok(entry, '"유지" 직후 닫아도 편집이 남도록 복구본을 즉시 써야 한다');
            assert.deepStrictEqual(entry.data, { rows: [{ a: 2 }] });
            assert.strictEqual(entry.fileMtimeMs, stat.mtimeMs, '안내 전 stat 으로 찍으면 다시 열 때 stale 로 버려진다');
            assert.strictEqual(entry.fileSize, stat.size);
        });

        test('"현재 편집 유지"는 편집본의 루트 배열 형태를 디스크 모양으로 덮지 않는다', async () => {
            const { panel, filePath } = await openDirty('root.json', [{ a: 1 }], { _rootArray: [{ a: 2 }] });
            answerWarning = keepAnswer;
            fs.writeFileSync(filePath, JSON.stringify({ rows: [] }));
            await watcher.change!(vscode.Uri.file(filePath));
            // 외부 변경을 덮어쓰겠느냐는 확인에 동의한다.
            answerWarning = (_message, buttons) => buttons[0];
            await panel.send({ command: 'save', data: { _rootArray: [{ a: 3 }] }, seq: 1 });
            assert.deepStrictEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), [{ a: 3 }],
                '편집본은 배열인데 객체({"_rootArray": …})로 저장됐다');
        });

        test('"현재 편집 유지" 뒤 새 디스크를 읽지 못하면 baseline 을 unknown 으로 돌린다', async () => {
            const { panel, filePath } = await openDirty('keep-broken.json', { rows: [{ a: 1 }] }, { rows: [{ a: 2 }] });
            answerWarning = keepAnswer;
            fs.writeFileSync(filePath, '{ "rows": [');
            await watcher.change!(vscode.Uri.file(filePath));
            assert.strictEqual(panel.commands('markBaselineUnknown').length, 1);
            assert.deepStrictEqual(panel.commands('setSavedBaseline'), [], '빈 객체 sentinel 은 실제 {} 편집과 충돌한다');
        });

        test('clean 상태의 자동 다시 읽기가 실패하면 dirty·baseline unknown 으로 돌리고 새 mtime 으로 복구본을 찍는다', async () => {
            const panel = installPanel();
            const ctx = makeContext();
            const filePath = writeJsonFile('auto-broken.json', { rows: [{ a: 1 }] });
            await openJsonEditorFile(ctx, filePath);
            fs.writeFileSync(filePath, '{ "rows": [ { "a": ');
            await watcher.change!(vscode.Uri.file(filePath));
            assert.strictEqual(panel.commands('markBaselineUnknown').length, 1);
            assert.strictEqual(jsonPanelRegistry.isDirty(), true);

            await panel.send({ command: 'snapshot', data: { rows: [{ a: 2 }] } });
            panel.dispose();
            await tick(20);
            const stat = fs.statSync(filePath);
            assert.strictEqual(recoveryOf(ctx, filePath)?.fileMtimeMs, stat.mtimeMs);
            assert.strictEqual(recoveryOf(ctx, filePath)?.fileSize, stat.size);
        });

        test('다시 읽기 요청이 실패하면 dirty·baseline unknown 으로 돌리고 새 mtime 으로 복구본을 찍는다', async () => {
            const panel = installPanel();
            const ctx = makeContext();
            const filePath = writeJsonFile('reload-broken.json', { rows: [{ a: 1 }] });
            await openJsonEditorFile(ctx, filePath);
            fs.writeFileSync(filePath, '{ "rows": [ { "a": ');
            await panel.send({ command: 'reload' });
            assert.strictEqual(panel.commands('markBaselineUnknown').length, 1);
            assert.deepStrictEqual(panel.commands('loadData'), []);
            assert.strictEqual(jsonPanelRegistry.isDirty(), true);
            assert.strictEqual(errors.length, 1);

            await panel.send({ command: 'snapshot', data: { rows: [{ a: 2 }] } });
            panel.dispose();
            await tick(20);
            const stat = fs.statSync(filePath);
            assert.strictEqual(recoveryOf(ctx, filePath)?.fileMtimeMs, stat.mtimeMs);
            assert.strictEqual(recoveryOf(ctx, filePath)?.fileSize, stat.size);
        });

        test('다시 읽기와 자동 다시 읽기는 10MB 를 넘는 파일을 읽지 않는다', async () => {
            const big = '{"rows":[{"a":"' + 'x'.repeat(10 * 1024 * 1024 + 16) + '"}]}';
            for (const trigger of ['reload', 'watcher'] as const) {
                const panel = installPanel();
                const filePath = writeJsonFile(`big-${trigger}.json`, { rows: [{ a: 1 }] });
                await openJsonEditorFile(makeContext(), filePath);
                fs.writeFileSync(filePath, big);
                if (trigger === 'reload') {
                    await panel.send({ command: 'reload' });
                } else {
                    await watcher.change!(vscode.Uri.file(filePath));
                }
                assert.deepStrictEqual(panel.commands('loadData'), [], `${trigger}: 한도를 넘는 파일을 읽어 제안했다`);
                assert.strictEqual(panel.commands('markBaselineUnknown').length, 1, trigger);
                assert.strictEqual(jsonPanelRegistry.isDirty(), true, trigger);
                jsonPanelRegistry.clear();
            }
        });

        test('감시기는 디렉터리 전체(*)를 보고 경로로 대상만 고르며 create 도 같은 처리로 보낸다', async () => {
            // basename 을 glob 으로 넘기면 `{` `}` 가 든 파일명에서 brace 확장 때문에
            // 어떤 escape 로도 안전하게 매치되지 않는다.
            const panel = installPanel();
            const filePath = writeJsonFile('a{b,c}.json', { rows: [{ a: 1 }] });
            await openJsonEditorFile(makeContext(), filePath);
            const [pattern, ignoreCreate, ignoreChange, ignoreDelete] = watcher.args as [vscode.RelativePattern, boolean, boolean, boolean];
            assert.strictEqual(pattern.pattern, '*');
            assert.strictEqual(path.normalize(pattern.baseUri.fsPath), path.normalize(vscode.Uri.file(tempDir).fsPath));
            assert.deepStrictEqual([ignoreCreate, ignoreChange, ignoreDelete], [false, false, false],
                'atomic replace(삭제 + 생성)는 create 로만 보인다');

            const sibling = writeJsonFile('ab.json', { rows: [] });
            for (const [index, notify] of [watcher.change!, watcher.create!].entries()) {
                await notify(vscode.Uri.file(sibling));
                assert.deepStrictEqual(panel.commands('loadData').length, index, '같은 디렉터리의 다른 파일은 무시해야 한다');
                // 크기가 다른 내용으로 바꾼다 — 같은 ms 안의 같은 크기 쓰기는 직접 쓴 것으로 본다.
                const external = { rows: [{ a: index === 0 ? 100 : 'second change' }] };
                fs.writeFileSync(filePath, JSON.stringify(external));
                await notify(vscode.Uri.file(filePath));
                assert.deepStrictEqual(panel.commands('loadData').at(-1)?.data, external);
                await panel.send({ command: 'loadAck', loadId: panel.commands('loadData').at(-1).loadId, accepted: true });
            }
        });

        test('삭제 이벤트는 잠시 기다려 파일이 정말 없을 때만 알린다', async () => {
            installPanel();
            const filePath = writeJsonFile('deleted.json', { rows: [] });
            await openJsonEditorFile(makeContext(), filePath);
            const deletedNotice = () => warnings.filter(w => /삭제|deleted/.test(w));
            watcher.remove!(); // atomic replace: 곧바로 다시 생긴다
            await tick(350);
            assert.deepStrictEqual(deletedNotice(), []);
            fs.unlinkSync(filePath);
            watcher.remove!();
            assert.deepStrictEqual(deletedNotice(), [], '바로 알리면 atomic replace 에서 모달이 두 번 뜬다');
            await tick(350);
            assert.strictEqual(deletedNotice().length, 1);
        });

        /**
         * 복구본을 비우는 호스트 경로는 마지막으로 받은 snapshot 캐시도 비워야 한다.
         * 남겨 두면 이후 invalid 입력처럼 snapshot 없이 dirty 만 다시 켜진 상태에서
         * 외부 변경 "현재 편집 유지" 가 그 옛 snapshot 을 새 mtime 으로 되살린다.
         */
        const clearingSites: { name: string; clear: (panel: ReturnType<typeof installPanel>) => Promise<void> }[] = [
            { name: 'modified=false', clear: async panel => { await panel.send({ command: 'modified', value: false }); } },
            {
                name: 'save 성공',
                clear: async panel => {
                    await panel.send({ command: 'save', data: { rows: [{ a: 2 }] }, seq: 1 });
                    // ack 는 dirty 로 돌려준다 — ack 쪽의 정리와 섞이지 않게.
                    await panel.send({ command: 'saveAck', seq: 1, dirty: true });
                },
            },
            {
                name: '다시 읽기 적용(loadAck)',
                clear: async panel => {
                    answerWarning = (_message, buttons) => buttons[0]; // 변경사항 버리기
                    await panel.send({ command: 'reload' });
                    const load = panel.commands('loadData').at(-1);
                    assert.ok(load, '다시 읽기가 데이터를 제안하지 않았다');
                    await panel.send({ command: 'loadAck', loadId: load.loadId, accepted: true });
                },
            },
        ];
        for (const site of clearingSites) {
            test(`${site.name} 뒤에는 외부 변경 "유지" 가 옛 snapshot 을 되살리지 않는다`, async () => {
                const { panel, filePath, ctx } = await openDirty(`cache-${clearingSites.indexOf(site)}.json`, { rows: [{ a: 1 }] }, { rows: [{ a: 2 }] });
                await site.clear(panel);
                assert.strictEqual(recoveryOf(ctx, filePath), undefined, `${site.name} 가 복구본을 비우지 않았다`);
                await panel.send({ command: 'modified', value: true }); // snapshot 없는 dirty (mid-edit invalid)
                answerWarning = keepAnswer;
                fs.writeFileSync(filePath, JSON.stringify({ rows: [{ a: 'external' }] }));
                await watcher.change!(vscode.Uri.file(filePath));
                assert.strictEqual(recoveryOf(ctx, filePath), undefined, `${site.name} 뒤 캐시에 남은 옛 snapshot 이 복구본으로 되살아났다`);
            });
        }

        test('다른 파일·같은 파일을 다시 열며 변경사항을 버리면 이전 복구본과 대기 중 snapshot 도 버린다', async () => {
            for (const target of ['other', 'same'] as const) {
                const ctx = makeContext();
                const { panel, filePath } = await openDirty(`discard-${target}.json`, { rows: [{ a: 1 }] }, { rows: [{ a: 2 }] }, ctx);
                await tick(350); // 디바운스가 지나 복구본이 기록됐다
                assert.ok(recoveryOf(ctx, filePath), '전제: 복구본이 있어야 한다');
                await panel.send({ command: 'snapshot', data: { rows: [{ a: 3 }] } }); // 디바운스 대기 중
                answerWarning = (_message, buttons) => buttons[0]; // 변경사항 버리기
                const next = target === 'other' ? writeJsonFile('discard-next.json', { rows: [] }) : filePath;
                await openJsonEditorFile(ctx, next);
                await tick(350);
                assert.strictEqual(recoveryOf(ctx, filePath), undefined, `${target}: 버린 변경이 다음 열기의 복구 제안으로 되살아난다`);
                assert.deepStrictEqual(infoPrompts, [], `${target}: 방금 버린 변경을 복구하겠느냐고 물었다`);
                jsonPanelRegistry.clear();
            }
        });

        test('복구본 쓰기는 직렬화된다 — 저장의 정리가 먼저 시작된 snapshot 쓰기에 덮이지 않는다', async () => {
            let releaseFirst!: () => void;
            let gated = false;
            const ctx = makeContext(undefined, async () => {
                if (gated) { return; }
                gated = true;
                await new Promise<void>(resolve => { releaseFirst = resolve; });
            });
            const { panel, filePath } = await openDirty('serial.json', { rows: [{ a: 1 }] }, { rows: [{ a: 2 }] }, ctx);
            await tick(350); // 디바운스 타이머의 쓰기가 workspaceState.update 안에서 멈춘다
            assert.ok(gated, '전제: snapshot 쓰기가 시작돼야 한다');
            const saving = panel.send({ command: 'save', data: { rows: [{ a: 2 }] }, seq: 1 });
            await tick(50);
            releaseFirst();
            await saving;
            await tick(20);
            assert.strictEqual(recoveryOf(ctx, filePath), undefined, '저장이 비운 복구본을 늦게 끝난 snapshot 쓰기가 되살렸다');
        });

        test('직접 쓴 변경만 무시한다 — mtime 이 같아도 크기가 다르면 외부 변경이다', async () => {
            const panel = installPanel();
            const filePath = writeJsonFile('self-write.json', { rows: [{ a: 1 }] });
            await openJsonEditorFile(makeContext(), filePath);
            for (const step of ['open', 'save'] as const) {
                if (step === 'save') {
                    await panel.send({ command: 'save', data: { rows: [{ a: 22 }] }, seq: 1 });
                    await panel.send({ command: 'saveAck', seq: 1, dirty: false });
                }
                const before = fs.statSync(filePath);
                // 우리가 쓴 그대로면 무시한다.
                await watcher.change!(vscode.Uri.file(filePath));
                assert.deepStrictEqual(panel.commands('loadData'), [], `${step}: 직접 쓴 파일을 외부 변경으로 봤다`);
                // mtime 을 보존한 채 내용(크기)만 바꾼다 (`touch -r` 같은 도구).
                fs.writeFileSync(filePath, JSON.stringify({ rows: [{ a: 'mtime preserved' }] }));
                fs.utimesSync(filePath, before.atime, before.mtime);
                await watcher.change!(vscode.Uri.file(filePath));
                const load = panel.commands('loadData').at(-1);
                assert.deepStrictEqual(load?.data, { rows: [{ a: 'mtime preserved' }] }, `${step}: mtime 보존형 외부 변경을 놓쳤다`);
                await panel.send({ command: 'loadAck', loadId: load.loadId, accepted: true });
                panel.posted.length = 0;
                if (step === 'open') {
                    // 다음 단계는 새로 연 상태에서 시작한다.
                    jsonPanelRegistry.clear();
                    fs.writeFileSync(filePath, JSON.stringify({ rows: [{ a: 1 }] }));
                    await openJsonEditorFile(makeContext(), filePath);
                }
            }
        });

        test('메뉴 인자가 Uri 가 아니어도(SCM resourceState·배열) 그 파일을 연다', async () => {
            const filePath = writeJsonFile('menu.json', { rows: [] });
            for (const arg of [{ resourceUri: vscode.Uri.file(filePath) }, [vscode.Uri.file(filePath)]]) {
                installPanel();
                await openJsonEditorFromUri(makeContext(), arg);
                // Uri 로 받은 경로는 Uri.fsPath 형태(Windows 드라이브 소문자)로 열린다.
                assert.strictEqual(jsonPanelRegistry.getFilePath(), vscode.Uri.file(filePath).fsPath);
                jsonPanelRegistry.clear();
            }
        });

        test('디스크를 읽지 못해 복구본으로 열면 webview 가 빈 객체여도 dirty 로 시작한다', async () => {
            // 예전에는 "디스크 데이터 = {}" sentinel 을 썼다. 사용자가 실제로 빈 객체를
            // 편집 중이면 clean 이 되어 host 가 유일한 복구본을 비웠다.
            const panel = installPanel();
            const filePath = writeJsonFile('broken-recovery.json', { rows: [] });
            const stat = fs.statSync(filePath);
            const ctx = makeContext({
                [RECOVERY_STATE_KEY]: {
                    [filePath]: { data: {}, isRootArray: false, fileMtimeMs: stat.mtimeMs, fileSize: stat.size, capturedAt: Date.now() },
                },
            });
            fs.writeFileSync(filePath, '{ "rows": [');
            answerInfo = buttons => buttons[0]; // 복구
            await openJsonEditorFile(ctx, filePath);
            assert.strictEqual(jsonPanelRegistry.getFilePath(), filePath, '복구본으로 열지 않았다');
            const webview = bootJsonEditorWebview(panel.html());
            assert.deepStrictEqual(webview.state().data, {});
            assert.strictEqual(webview.state().modified, true, 'baseline 을 모르는데 빈 객체 편집이 clean 으로 시작했다');
        });
    });

    suite('getWebviewContent unicode round-trip (C1 회귀 가드)', () => {
        // 회귀 가드: 이전의 base64 + atob() 디코딩은 atob()가 latin1이라 멀티바이트
        // 문자(한글, "—", "≥")가 mojibake 된 채 JSON.parse 가 "성공"해 조용히
        // 손상됐고, Save 시 깨진 데이터가 디스크에 영구 기록됐다. 데이터는
        // JSON 문자열을 안전하게 전달한 뒤 JSON.parse로 복원해야 한다.
        const fakeWebview = { cspSource: 'https://test.invalid' } as unknown as import('vscode').Webview;
        // 이 스위트는 세션과 무관하지만 인자는 필수다 — 0 을 넘기면 오가는
        // 메시지를 전부 버리는 webview 가 만들어진다 (NO_SESSION 과 같은 값).
        const SESSION = 7;
        const unicodeData: Record<string, unknown> = {
            '한글키': '한글-—≥',
            nested: { value: 'em dash — and ≥ and 𐍈' },
            arr: ['α', 'β', '🎯'],
        };

        // 실제 주입된 초기화 표현식을 실행해 JSON.parse 경계까지 검사한다.
        function extractJsLiteral(html: string, pattern: RegExp): unknown {
            const m = html.match(pattern);
            assert.ok(m, 'could not locate injected literal: ' + pattern);
            return new Function(`return (${m![1]});`)();
        }

        test('data literal preserves multi-byte characters losslessly', () => {
            const html = getWebviewContent(unicodeData, undefined, '/tmp/t.json', fakeWebview, false, SESSION, 'https://test.invalid/jsonEditorWebview.js');
            const roundTripped = extractJsLiteral(html, /let data = (.*);/);
            assert.deepStrictEqual(roundTripped, unicodeData);
            // savedData 미지정 시 baseline 신호는 undefined 유지
            assert.ok(/const savedInit = undefined;/.test(html), 'savedInit must stay undefined without savedData');
        });

        test('savedData literal preserves multi-byte characters losslessly', () => {
            const saved: Record<string, unknown> = { '키': '값—≥한글' };
            const html = getWebviewContent(unicodeData, saved, '/tmp/t.json', fakeWebview, false, SESSION, 'https://test.invalid/jsonEditorWebview.js');
            const roundTripped = extractJsLiteral(html, /const savedInit = (.*);/);
            assert.deepStrictEqual(roundTripped, saved);
        });

        test('__proto__ 키는 초기 데이터와 saved baseline 모두 own property로 복원한다', () => {
            const original = JSON.parse('{"__proto__":{"rows":[{"__proto__":{"role":"admin"}}]}}');
            const html = getWebviewContent(original, original, '/t.json', fakeWebview, false, SESSION, 'https://test.invalid/jsonEditorWebview.js');
            for (const expression of [/let data = (.*);/, /const savedInit = (.*);/]) {
                const restored: any = extractJsLiteral(html, expression);
                assert.deepStrictEqual(restored, original);
                assert.strictEqual(Object.getPrototypeOf(restored), Object.prototype);
                assert.ok(Object.hasOwn(restored, '__proto__'));
                assert.ok(Object.hasOwn(restored.__proto__.rows[0], '__proto__'));
            }
        });

        test('살아 있는 세션이 아닌 값은 거부한다', () => {
            // 인자를 필수로 만든 것은 생략만 막는다. 세션이 없는 상태에서 화면을
            // 다시 그리는 호출부가 생기면 이 값들이 그대로 넘어오고, 그 webview 는
            // 오가는 메시지를 전부 버린다 — 화면은 멀쩡해 보인다.
            for (const bad of [0, -1, NaN, 1.5]) {
                assert.throws(
                    () => getWebviewContent(unicodeData, undefined, '/tmp/t.json', fakeWebview, false, bad, 'https://test.invalid/jsonEditorWebview.js'),
                    /must be a live session id/,
                    `세션 ${bad} 을 통과시켰다`
                );
            }
        });

        test('injected literals cannot terminate the script block early', () => {
            const payload = { k: '</scr' + 'ipt><img src=x>' };
            const html = getWebviewContent(payload, undefined, '/t.json', fakeWebview, false, SESSION, 'https://test.invalid/jsonEditorWebview.js');
            const m = html.match(/let data = (.*);/);
            assert.ok(m, 'could not locate injected data literal');
            assert.ok(!m![1].includes('</scr' + 'ipt>'), 'literal must escape "<" so the HTML parser cannot see a closing script tag');
            assert.deepStrictEqual(new Function(`return (${m![1]});`)(), payload);
        });

    });
});
