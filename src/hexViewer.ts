/**
 * Hex Viewer WebView panel for TaskHub.
 * Supports Intel HEX, Motorola SREC, and raw binary files.
 * Uses virtual scrolling for large files.
 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import { analyzeHexBuffer } from './fileAnalysis';
import * as path from 'path';
import * as crypto from 'crypto';
import { parseBinary, toFlatArray, HexParseResult } from './hexParser';
import { formatHexConverterBytes } from './hexConverterUtils';
import { HexClipboardFormat, parseHexClipboardText, toLittleEndianTokens, uniformTokenUnit } from './hexClipboardText';
import { t } from './i18n';
import { plainNotificationText } from './notificationText';
import { HexByteStore } from './hexByteStore';
import { DIALOG_SCOPE, showOpenDialogWithMemory } from './dialogMemory';
import { filePathIdentityKey } from './pathIdentity';

interface HexPanelState {
    panel: vscode.WebviewPanel;
    messageDisposable: vscode.Disposable | undefined;
    renderGeneration: number;
    /** 파일 범위만 읽어 연 패널이면 원본 변경을 감시한다. 전체 파일을 다시 열면 비운다. */
    rangeSource?: HexRangeSourceWatch;
    /** 범위 모드에서 처음 쓸 때 한 번만 건다(패널 수명과 같다). */
    viewStateDisposable?: vscode.Disposable;
}

/** 범위를 읽은 순간의 원본 파일 상태와 변경 감시. */
interface HexRangeSourceWatch {
    filePath: string;
    fingerprint: HexViewerSourceFingerprint;
    /** 같은 변경을 두 번 알리지 않는다. */
    notified: boolean;
    watcher?: vscode.Disposable;
}

/** standalone Hex Viewer 패널은 파일별로 하나씩 유지한다. */
const hexPanels = new Map<string, HexPanelState>();
const openRequests = new Map<string, symbol>();

const HEX_VIEWER_PREFERENCES_KEY = 'taskhub.hexViewer.preferences.v1';

export interface HexViewerPreferences {
    unitSize: 1 | 2 | 4 | 8;
    endian: 'little' | 'big';
    findMode: 'bytes' | 'value' | 'ascii';
}

export function normalizeHexViewerPreferences(stored: unknown): HexViewerPreferences {
    const value = stored && typeof stored === 'object' ? stored as Partial<HexViewerPreferences> : {};
    return {
        unitSize: value.unitSize === 2 || value.unitSize === 4 || value.unitSize === 8 ? value.unitSize : 1,
        endian: value.endian === 'big' ? 'big' : 'little',
        findMode: value.findMode === 'bytes' || value.findMode === 'ascii' ? value.findMode : 'value',
    };
}

interface HexViewerPreferenceStore {
    value: HexViewerPreferences;
    pending: Promise<void>;
    pendingWrites: number;
}

// 파일별 패널과 Custom Editor가 같은 저장소를 쓴다. 저장 완료 전 새 파일을
// 열어도 최신 선택을 쓰며, 패널을 닫은 뒤 이전 저장이 최신 값을 덮지 않게 한다.
const preferenceStores = new WeakMap<vscode.Memento, HexViewerPreferenceStore>();

function getPreferenceStore(context: vscode.ExtensionContext): HexViewerPreferenceStore {
    let store = preferenceStores.get(context.globalState);
    if (!store) {
        store = {
            value: normalizeHexViewerPreferences(context.globalState.get<unknown>(HEX_VIEWER_PREFERENCES_KEY)),
            pending: Promise.resolve(),
            pendingWrites: 0,
        };
        preferenceStores.set(context.globalState, store);
    } else if (store.pendingWrites === 0) {
        // 다른 VS Code 창에서 바꾼 값도 다음 파일을 열 때 반영한다.
        store.value = normalizeHexViewerPreferences(context.globalState.get<unknown>(HEX_VIEWER_PREFERENCES_KEY));
    }
    return store;
}

function savePreferences(context: vscode.ExtensionContext, value: HexViewerPreferences): Promise<void> {
    const store = getPreferenceStore(context);
    store.value = value;
    store.pendingWrites++;
    store.pending = store.pending.then(() => context.globalState.update(HEX_VIEWER_PREFERENCES_KEY, value))
        .catch(() => { /* 설정 저장 실패는 현재 파일 표시를 막지 않는다. 다음 변경에서 다시 저장한다. */ })
        .finally(() => { store.pendingWrites--; });
    return store.pending;
}

function hexPanelKey(filePath: string): string {
    return filePathIdentityKey(filePath);
}

function disposeHexPanelMessage(state: HexPanelState): void {
    const disposable = state.messageDisposable;
    state.messageDisposable = undefined;
    disposable?.dispose();
}

function disposeHexRangeSource(state: HexPanelState): void {
    const watcher = state.rangeSource?.watcher;
    state.rangeSource = undefined;
    try { watcher?.dispose(); } catch { /* 감시 해제는 best effort 다. */ }
}

function sameSourceFingerprint(stat: fs.Stats, fingerprint: HexViewerSourceFingerprint): boolean {
    return stat.size === fingerprint.size && stat.mtimeMs === fingerprint.mtimeMs;
}

/**
 * 범위 모드 패널의 원본이 읽은 뒤 바뀌었는지 확인하고, 바뀌었으면 웹뷰에 새로 고침 안내를 띄운다.
 * 반환값은 변경 여부다(테스트가 감시 이벤트를 기다리지 않고 직접 확인한다).
 */
async function checkHexRangeSource(state: HexPanelState): Promise<boolean> {
    const watch = state.rangeSource;
    if (!watch) { return false; }
    let changed: boolean;
    try {
        changed = !sameSourceFingerprint(await fs.promises.stat(watch.filePath), watch.fingerprint);
    } catch {
        // 삭제·이동도 변경이다. 화면의 바이트가 더는 현재 파일이 아니다.
        changed = true;
    }
    if (!changed || state.rangeSource !== watch) { return changed; }
    if (!watch.notified) {
        watch.notified = true;
        try {
            void state.panel.webview.postMessage({ command: 'hexSourceChanged' });
        } catch { /* 이미 닫힌 패널이면 알릴 곳이 없다. */ }
    }
    return true;
}

/** 원본 파일 경로를 glob 리터럴로 쓴다. 파일 이름의 `[`·`*` 등이 패턴으로 해석되지 않게 한다. */
function escapeGlobLiteral(value: string): string {
    return value.replace(/[[\]{}*?!]/g, '[$&]');
}

function watchHexRangeSource(state: HexPanelState, watch: HexRangeSourceWatch): void {
    try {
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(
            vscode.Uri.file(path.dirname(watch.filePath)),
            escapeGlobLiteral(path.basename(watch.filePath))
        ));
        const check = () => { void checkHexRangeSource(state); };
        watcher.onDidChange(check);
        watcher.onDidCreate(check);
        watcher.onDidDelete(check);
        watch.watcher = watcher;
    } catch {
        // 감시를 못 걸어도 탭을 다시 볼 때 확인한다.
    }
}

/**
 * 파일별 패널 레지스트리 — **테스트용으로 노출한다** (Memory Map 의
 * `panelRegistry` 와 같은 형태).
 *
 * 이게 없어서 Hex Viewer 테스트는 순수 함수(`buildHexViewerHtml`)만 부를 수
 * 있었고, 실제 진입점인 `openHexViewerFile` 은 **어느 테스트도 실행하지
 * 않았다**. 패널 생성과 데이터 전송이 그 안에 있어서, 그 구간의 결함은
 * 재현할 하네스 자체가 없었다.
 */
export const hexPanelRegistry = {
    has(filePath: string): boolean { return hexPanels.has(hexPanelKey(filePath)); },
    size(): number { return hexPanels.size; },
    getTitle(filePath: string): string | undefined {
        return hexPanels.get(hexPanelKey(filePath))?.panel.title;
    },
    getHtml(filePath: string): string | undefined {
        return hexPanels.get(hexPanelKey(filePath))?.panel.webview.html;
    },
    /** 파일 범위 모드 패널이면 그 원본의 변경 여부를 지금 확인한다(감시 이벤트를 기다리지 않는 테스트용). */
    checkRangeSource(filePath: string): Promise<boolean> {
        const state = hexPanels.get(hexPanelKey(filePath));
        return state ? checkHexRangeSource(state) : Promise.resolve(false);
    },
    isRangeView(filePath: string): boolean {
        return hexPanels.get(hexPanelKey(filePath))?.rangeSource !== undefined;
    },
    clear(): void {
        for (const state of hexPanels.values()) {
            disposeHexPanelMessage(state);
            disposeHexRangeSource(state);
            state.viewStateDisposable?.dispose();
        }
        hexPanels.clear();
    },
};

/** Hex Viewer에서 처리 가능한 최대 파일 크기 (50 MB) */
/**
 * Hex Viewer 가 여는 파일 크기 상한. 넘으면 오류를 띄우고 열지 않는다.
 *
 * 파서의 `HEX_MAX_BYTE_ENTRIES` 와 짝이다 — 이 값이 커지면 HEX/SREC 가 만들 수
 * 있는 entry 수도 함께 커지므로, 둘의 관계를 `hexParserLimits.test.ts` 가
 * 고정한다. export 하는 이유도 그 테스트 때문이다.
 */
export const HEX_VIEWER_MAX_FILE_SIZE = 50 * 1024 * 1024;
export const HEX_CLIPBOARD_MAX_BYTES = 1024 * 1024;

interface HexClipboardPreview {
    bytes: Uint8Array;
    preferences?: Partial<Pick<HexViewerPreferences, 'unitSize' | 'endian'>>;
    /** 새 탭에 표시할 출처 설명 (형식·바이트 수·바이트 순서). */
    note?: string;
}

function compactClipboardBytes(hex: unknown): Uint8Array | undefined {
    if (typeof hex !== 'string' || hex.length === 0 || hex.length > HEX_CLIPBOARD_MAX_BYTES * 2
        || hex.length % 2 !== 0 || /[^\da-f]/i.test(hex)) { return undefined; }
    return Buffer.from(hex, 'hex');
}

function isUnitSize(value: unknown): value is 1 | 2 | 4 | 8 {
    return value === 1 || value === 2 || value === 4 || value === 8;
}

/**
 * TaskHub가 마지막으로 클립보드에 쓴 내용. 클립보드 텍스트가 이것과 같으면 텍스트를 다시
 * 해석하지 않고 원본 바이트와 표시 단위·엔디안을 그대로 복원한다. 텍스트만으로는
 * `20000008`이 적힌 순서인지 Little Endian 값인지 알 수 없기 때문이다. 웹뷰의 전용 클립보드
 * 형식은 VS Code 웹뷰를 거치며 남는지 보장되지 않아 쓰지 않는다.
 */
let lastHexCopy: { text: string; bytes: Uint8Array; unitSize: 1 | 2 | 4 | 8; endian: 'little' | 'big' } | undefined;

function normalizeClipboardText(text: string): string {
    return text.replace(/\r\n?/g, '\n').trim();
}

function rememberHexCopy(text: string, bytes: Uint8Array, unitSize: unknown, endian: unknown): void {
    lastHexCopy = isUnitSize(unitSize) && (endian === 'little' || endian === 'big')
        ? { text: normalizeClipboardText(text), bytes, unitSize, endian }
        : undefined;
}

/** 테스트 전용: 기억한 복사 내용을 지운다. */
export function resetHexClipboardMemoryForTest(): void {
    lastHexCopy = undefined;
    hexContextTarget = undefined;
}

/** 우클릭 메뉴가 열린 Hex 웹뷰. 메뉴 명령은 어느 웹뷰에서 열렸는지 알려 주지 않는다. */
let hexContextTarget: { webview: vscode.Webview; isCurrent: () => boolean } | undefined;

/** 우클릭 메뉴의 복사 명령을 메뉴를 연 Hex 웹뷰에 전달한다. */
export function requestHexContextCopy(mode: 'display' | 'raw'): void {
    const target = hexContextTarget;
    if (!target || !target.isCurrent()) { return; }
    void target.webview.postMessage({ command: 'hexCopyRequest', mode });
}

function describeClipboardFormat(format: HexClipboardFormat): string {
    switch (format) {
        case 'xxd': return 'xxd';
        case 'xxdLittleEndian': return 'xxd -e';
        case 'hexdump': return 'hexdump -C';
        case 'memory': return t('메모리 창', 'Memory window');
        case 'cArray': return t('C 배열', 'C array');
        default: return t('Hex 텍스트', 'Hex text');
    }
}

function describeClipboardError(result: { reason: string; line?: number; column?: number }): string {
    const where = result.line !== undefined
        ? t(` (${result.line}번째 줄 ${result.column}번째 글자)`, ` (line ${result.line}, column ${result.column})`)
        : '';
    switch (result.reason) {
        case 'empty':
            return t('클립보드에 바이트로 읽을 Hex 값이 없습니다.', 'The clipboard has no hex values to read as bytes.');
        case 'too-large':
            return t('클립보드에서는 한 번에 최대 1 MiB까지 열 수 있습니다.', 'You can open up to 1 MiB from the clipboard at a time.');
        case 'odd-digits':
            return t(`자릿수가 홀수인 Hex 값이 있습니다${where}. 바이트마다 두 자리로 적거나 0x를 붙이세요.`,
                `A hex value has an odd number of digits${where}. Write two digits per byte or add 0x.`);
        case 'missing-byte':
            return t(`0x 뒤에 Hex 숫자가 없습니다${where}.`, `0x is not followed by hex digits${where}.`);
        case 'bad-repeat':
            return t(`* 줄이 생략한 바이트 수를 알 수 없습니다${where}. * 바로 앞과 뒤의 주소 줄까지 함께 복사하거나, 생략 없이 출력하는 hexdump -Cv 또는 xxd(-a 없이)를 사용하세요.`,
                `Can't tell how many bytes the repeat line (*) skips${where}. Include the address lines right before and after it, or use output without skipping: hexdump -Cv, or xxd without -a.`);
        default:
            return t(`Hex로 읽을 수 없는 글자가 있습니다${where}.`, `Found a character that is not hex${where}.`);
    }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

function previewBytes(bytes: Uint8Array): string {
    const shown = Array.from(bytes.subarray(0, 8), b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
    return bytes.length > 8 ? `${shown} …` : shown;
}

/**
 * 클립보드 텍스트를 바이트로 읽어 새 Hex 탭에 연다. 여러 바이트로 묶인 값은 바이트 순서를
 * 사용자에게 묻고, 새 탭은 붙여넣은 글자와 같은 모양으로 보이는 단위·엔디안으로 연다.
 */
export async function openHexFromClipboard(context: vscode.ExtensionContext): Promise<void> {
    const text = await vscode.env.clipboard.readText();
    const remembered = lastHexCopy && normalizeClipboardText(text) === lastHexCopy.text ? lastHexCopy : undefined;
    const openRemembered = (copy: NonNullable<typeof lastHexCopy>) => openHexClipboardPreview(context, {
        bytes: copy.bytes,
        preferences: { unitSize: copy.unitSize, endian: copy.endian },
        note: t(
            `TaskHub에서 복사한 바이트 · ${copy.bytes.length}바이트`,
            `Bytes copied from TaskHub · ${copy.bytes.length} bytes`
        ),
    });

    const parsed = parseHexClipboardText(text, HEX_CLIPBOARD_MAX_BYTES);
    // 같은 글자를 다른 앱에서 다시 복사했을 수도 있으므로, 텍스트만으로 바이트 순서가 정해지지
    // 않으면 기억한 복사본이 있어도 아래에서 순서를 묻는다. 순서가 정해지거나(`00000000`처럼 두
    // 순서의 결과가 같은 경우 포함) Hex로 읽을 수 없는 표시값이면 기억한 원본 바이트와 Unit·Endian을
    // 그대로 되살린다.
    const little = parsed.ok && !parsed.orderFixed ? toLittleEndianTokens(parsed.bytes, parsed.tokenSizes) : undefined;
    const ambiguous = parsed.ok && little !== undefined && !sameBytes(little, parsed.bytes);
    if (remembered && !ambiguous) {
        openRemembered(remembered);
        return;
    }
    if (!parsed.ok) {
        void vscode.window.showErrorMessage(describeClipboardError(parsed));
        return;
    }
    const formatLabel = describeClipboardFormat(parsed.format);
    let order: 'written' | 'little' = 'written';
    if (ambiguous && little) {
        const unit = uniformTokenUnit(parsed.tokenSizes);
        // xxd는 ASCII 열로 xxd와 xxd -e를 가리지 못했을 때만 여기에 온다. 그때는 출력한 방식으로 묻는다.
        const xxd = parsed.format === 'xxd';
        const writtenLabel = xxd ? t('적힌 순서 그대로 (xxd 기본)', 'As written (plain xxd)') : t('적힌 순서 그대로', 'As written');
        const littleLabel = unit > 1
            ? (xxd ? t(`${unit}바이트 Little Endian 값 (xxd -e)`, `${unit}-byte little-endian values (xxd -e)`)
                : t(`${unit}바이트 Little Endian 값`, `${unit}-byte little-endian values`))
            : xxd ? t('값마다 Little Endian (xxd -e)', 'Little-endian per value (xxd -e)') : t('값마다 Little Endian', 'Little-endian per value');
        // TaskHub에서 마지막으로 복사한 것과 같은 바이트가 되는 순서를 맨 앞에 두고, 잘리지 않는
        // description에 표시한다. 그때는 다른 항목이 TaskHub를 다시 가리키지 않게 한다.
        const rememberedOrder = !remembered ? undefined
            : sameBytes(parsed.bytes, remembered.bytes) ? 'written' as const
                : sameBytes(little, remembered.bytes) ? 'little' as const : undefined;
        const marker = (itemOrder: 'written' | 'little', bytes: Uint8Array) => itemOrder === rememberedOrder
            ? t(`TaskHub 복사 순서 · ${previewBytes(bytes)}`, `TaskHub copy order · ${previewBytes(bytes)}`)
            : previewBytes(bytes);
        const items = [
            {
                label: writtenLabel, order: 'written' as const,
                description: marker('written', parsed.bytes),
                detail: xxd
                    ? t('xxd를 -e 없이 출력했다면 이것을 고르세요. 적힌 순서대로 바이트를 둡니다.',
                        'Choose this for xxd output without -e. Keeps bytes in the order they are written.')
                    : t('파일에 적힌 순서대로 바이트를 둡니다 (Big Endian 값과 같습니다).',
                        'Keeps bytes in the order they are written (same as big-endian values).'),
            },
            {
                label: littleLabel, order: 'little' as const,
                description: marker('little', little),
                detail: xxd
                    ? t('xxd -e로 출력했다면 이것을 고르세요. 묶음마다 파일 순서로 되돌립니다.',
                        'Choose this for xxd -e output. Restores file order within each group.')
                    : rememberedOrder === 'written'
                    ? t('값마다 바이트 순서를 뒤집습니다. 디버거 등의 Little Endian 표시값을 복사했다면 이것을 고르세요.',
                        'Reverses the bytes of each value. Choose this for little-endian values copied from a debugger or similar tool.')
                    : t('값마다 바이트 순서를 뒤집습니다. TaskHub나 디버거의 Little Endian 표시값을 복사했다면 이것을 고르세요.',
                        'Reverses the bytes of each value. Choose this for little-endian values copied from TaskHub or a debugger.'),
            },
        ];
        if (rememberedOrder === 'little') { items.reverse(); }
        const picked = await vscode.window.showQuickPick(items, {
            placeHolder: xxd
                ? t(`xxd · ${parsed.bytes.length}바이트 · ASCII 열로 xxd와 xxd -e를 가릴 수 없습니다. 출력한 방식을 고르세요`,
                    `xxd · ${parsed.bytes.length} bytes · The ASCII column can't tell plain xxd from xxd -e. Choose how it was dumped`)
                : t(
                    `${formatLabel} · ${parsed.bytes.length}바이트 · 여러 바이트로 묶인 값의 바이트 순서를 고르세요`,
                    `${formatLabel} · ${parsed.bytes.length} bytes · Choose the byte order of multi-byte values`
                ),
        });
        if (!picked) { return; }
        if (remembered && picked.order === rememberedOrder) {
            openRemembered(remembered);
            return;
        }
        order = picked.order;
    }

    // `xxd -e`는 파서가 ASCII 열로 Little Endian 묶음임을 확인하고 파일 순서로 바꿔 둔다.
    // 붙여넣은 글자와 같은 모양이 되도록 그 묶음 크기의 Little Endian으로 연다.
    const xxdLittle = parsed.format === 'xxdLittleEndian';
    if (xxdLittle) { order = 'little'; }
    // 일반 xxd의 묶음은 값이 아니라 보기 위한 묶음이므로, 적힌 순서로 열면 1바이트 단위로 연다.
    const plainXxd = parsed.format === 'xxd' && order === 'written';
    const unit = (parsed.orderFixed && !xxdLittle) || plainXxd ? 1 : uniformTokenUnit(parsed.tokenSizes);
    const bytes = order === 'little' && !xxdLittle ? toLittleEndianTokens(parsed.bytes, parsed.tokenSizes) : parsed.bytes;
    const orderLabel = order === 'little' ? t('Little Endian 값', 'little-endian values') : t('적힌 순서', 'as written');
    openHexClipboardPreview(context, {
        bytes,
        // 화면이 붙여넣은 글자와 같은 모양이 되도록 연다. 적힌 순서의 4바이트 값은
        // 4 Bytes Big Endian으로 보여야 `08000020`이 그대로 `08000020`으로 보인다.
        preferences: { unitSize: unit, endian: order === 'little' ? 'little' : 'big' },
        note: t(
            `클립보드에서 연 바이트 · ${formatLabel} · ${bytes.length}바이트 · ${orderLabel}`,
            `Opened from clipboard · ${formatLabel} · ${bytes.length} bytes · ${orderLabel}`
        ),
    });
}

function openHexClipboardPreview(context: vscode.ExtensionContext, preview: HexClipboardPreview): void {
    const fileName = t('붙여넣은 바이트', 'Pasted Bytes');
    const panel = vscode.window.createWebviewPanel(
        'taskhub.hexViewer', `Hex: ${fileName}`, vscode.ViewColumn.Active,
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] }
    );
    let disposed = false;
    let handshake: HexWebviewHandshake | undefined;
    panel.onDidDispose(() => {
        disposed = true;
        handshake?.dispose();
    });
    try {
        const { buffer, byteOffset, byteLength } = preview.bytes;
        const result = parseBinary(Buffer.from(buffer, byteOffset, byteLength));
        handshake = renderWithReadyHandshake(context, panel.webview, fileName, result, () => !disposed,
            undefined, undefined, preview);
        if (disposed) { handshake.dispose(); }
    } catch (error) {
        panel.dispose();
        throw error;
    }
}

async function saveHexClipboardPreview(bytes: Uint8Array, isCurrent: () => boolean): Promise<void> {
    try {
        const uri = await vscode.window.showSaveDialog({
            saveLabel: t('바이너리 저장', 'Save Binary'),
            filters: { [t('바이너리 파일', 'Binary Files')]: ['bin'] },
        });
        if (!uri || !isCurrent()) { return; }
        if (uri.scheme !== 'file') {
            void vscode.window.showErrorMessage(t('바이너리를 저장할 로컬 파일을 선택하세요.', 'Select a local file to save the binary.'));
            return;
        }
        // 기존 파일 덮어쓰기는 저장 대화상자가 이미 확인했으므로 다시 막지 않는다.
        await fs.promises.writeFile(uri.fsPath, bytes);
    } catch {
        if (!isCurrent()) { return; }
        void vscode.window.showErrorMessage(t('바이너리 파일을 저장하지 못했습니다.', 'Could not save the binary file.'));
    }
}

export interface HexViewerOpenHistory {
    filePath: string;
    fileName: string;
}

export type HexViewerHistoryRecorder = (entry: HexViewerOpenHistory) => void;

/** Hex Viewer를 열 때 처음 선택할 inclusive 파일 offset 범위. */
export interface HexViewerSelection {
    startOffset: number;
    endOffset: number;
}

/** 원본 파일의 크기·수정 시각. 범위 offset 을 계산한 시점의 파일인지 확인한다. */
export interface HexViewerSourceFingerprint {
    size: number;
    mtimeMs: number;
}

/**
 * 원본 파일에서 이 범위만 읽어 연다. Memory Map 의 **바이트 보기**가 쓴다.
 *
 * 파일 전체를 읽지 않으므로 Hex Viewer 의 파일 크기 한도(`HEX_VIEWER_MAX_FILE_SIZE`)보다 큰
 * ELF 에서도 열 수 있다. 한도는 범위 길이에만 적용한다. 화면의 주소 열은 원본 파일 offset 이다.
 */
export interface HexViewerFileRange {
    /** 원본 파일 offset(바이트). */
    offset: number;
    /** 읽을 바이트 수. 1 이상. */
    length: number;
    /** 범위 이름(심볼·섹션). 안내 문구에만 쓴다. */
    label?: string;
    /** 범위를 계산할 때의 원본 상태. 다르면 offset 이 낡았으므로 읽지 않는다. */
    expectedSource?: HexViewerSourceFingerprint;
    /** 원본이 바뀐 것을 안내한 뒤 사용자가 새로 고침을 고르면 부른다(예: Memory Map 새로 고침). */
    onRequestSourceRefresh?: () => void;
}

export type HexViewerOpenOptions =
    | {
        /** Memory Map처럼 원본 컨테이너 파일의 byte offset을 볼 때 사용한다. */
        forceBinary: true;
        initialSelection?: HexViewerSelection;
        fileRange?: never;
    }
    | {
        forceBinary: true;
        /** 파일 전체 대신 이 범위만 읽는다. 범위 전체를 처음 선택한다. */
        fileRange: HexViewerFileRange;
        initialSelection?: never;
    }
    | {
        forceBinary?: false;
        /** 파싱된 HEX/SREC 주소를 파일 offset으로 오인하지 않도록 binary 모드에서만 허용한다. */
        initialSelection?: never;
        fileRange?: never;
    };

/** 범위 읽기 중 원본이 계산 시점과 달라졌다. */
class HexRangeSourceChangedError extends Error {
    constructor() { super('Hex Viewer range source changed'); }
}

/** 요청한 범위가 현재 파일 끝을 넘는다. */
class HexRangeOutsideFileError extends Error {
    constructor(readonly fileSize: number) { super('Hex Viewer range is outside the file'); }
}

/** 범위가 정수·양수·길이 한도를 지키는지 확인한다. 조용히 자르지 않는다. */
export function validateHexViewerFileRange(range: HexViewerFileRange | undefined): boolean {
    if (!range || typeof range !== 'object') { return false; }
    const { offset, length } = range;
    return Number.isSafeInteger(offset) && Number.isSafeInteger(length)
        && offset >= 0 && length > 0 && length <= HEX_VIEWER_MAX_FILE_SIZE
        && Number.isSafeInteger(offset + length);
}

/**
 * 원본 파일에서 범위만 읽는다. 같은 파일 핸들로 상태 확인과 읽기를 해, 확인한 뒤 파일이
 * 바뀌어 다른 파일의 바이트를 읽는 경쟁을 막는다.
 */
export async function readHexViewerFileRange(
    filePath: string,
    range: Pick<HexViewerFileRange, 'offset' | 'length' | 'expectedSource'>
): Promise<{ bytes: Buffer; fingerprint: HexViewerSourceFingerprint }> {
    const handle = await fs.promises.open(filePath, 'r');
    try {
        const stat = await handle.stat();
        if (range.expectedSource && !sameSourceFingerprint(stat, range.expectedSource)) {
            throw new HexRangeSourceChangedError();
        }
        if (range.offset + range.length > stat.size) {
            throw new HexRangeOutsideFileError(stat.size);
        }
        const bytes = Buffer.alloc(range.length);
        let filled = 0;
        while (filled < range.length) {
            const { bytesRead } = await handle.read(bytes, filled, range.length - filled, range.offset + filled);
            if (bytesRead === 0) { break; }
            filled += bytesRead;
        }
        if (filled !== range.length) {
            throw new HexRangeOutsideFileError(range.offset + filled);
        }
        return { bytes, fingerprint: { size: stat.size, mtimeMs: stat.mtimeMs } };
    } finally {
        await handle.close();
    }
}

/** 웹뷰에 표시할 범위 정보. 문구는 웹뷰 번들(`buildHexViewerStrings`)의 템플릿으로 만든다. */
export interface HexFileRangeView {
    label: string;
    offset: number;
    length: number;
    onRequestSourceRefresh?: () => void;
}

function compactRangeLabel(label: string): string {
    return label.length > 120 ? `${label.slice(0, 120)}…` : label;
}

/** 웹뷰로 넘기기 전 선택 범위를 검증한다. 조용한 clamp는 잘못된 ELF 매핑을 숨기므로 하지 않는다. */
export function validateHexViewerSelection(
    selection: HexViewerSelection | undefined,
    totalSize: number
): HexViewerSelection | undefined {
    if (selection === undefined) { return undefined; }
    const { startOffset, endOffset } = selection;
    if (
        !Number.isSafeInteger(startOffset) || !Number.isSafeInteger(endOffset)
        || startOffset < 0 || endOffset < startOffset || endOffset >= totalSize
    ) {
        return undefined;
    }
    return { startOffset, endOffset };
}

function formatFileSize(bytes: number): string {
    if (bytes < 1024) { return `${bytes} B`; }
    if (bytes < 1024 * 1024) { return `${(bytes / 1024).toFixed(1)} KB`; }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 동기 파일 검사·파싱 전에 VS Code가 진행 표시를 그릴 기회를 준다. */
export function withHexViewerAnalysisProgress<T>(
    filePath: string,
    analyze: () => T | Thenable<T>
): Thenable<T> {
    const fileName = path.basename(filePath) || 'Hex Viewer';
    return vscode.window.withProgress({
        location: vscode.ProgressLocation.Window,
        title: t(`Hex Viewer 분석 중: ${fileName}`, `Analyzing Hex Viewer: ${fileName}`),
        cancellable: false,
    }, async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        return analyze();
    });
}

export async function showHexViewer(context: vscode.ExtensionContext, recordHistory?: HexViewerHistoryRecorder) {
    const supportedFiles = t('지원 파일', 'Supported Files');
    const hexFiles = t('HEX 파일', 'Hex Files');
    const srecFiles = t('SREC 파일', 'SREC Files');
    const binaryFiles = t('바이너리 파일', 'Binary Files');
    const allFiles = t('모든 파일', 'All Files');
    const fileUri = await showOpenDialogWithMemory(DIALOG_SCOPE.hexViewer, {
        canSelectMany: false,
        filters: {
            [supportedFiles]: ['hex', 'ihex', 'srec', 's19', 's28', 's37', 'bin', 'dat'],
            [hexFiles]: ['hex', 'ihex'],
            [srecFiles]: ['srec', 's19', 's28', 's37'],
            [binaryFiles]: ['bin', 'dat'],
            [allFiles]: ['*']
        }
    });
    if (!fileUri || fileUri.length === 0) { return; }

    const filePath = fileUri[0].fsPath;
    if (await withHexViewerAnalysisProgress(filePath, () => openHexViewerFile(context, filePath))) {
        recordHistory?.({ filePath, fileName: path.basename(filePath) });
    }
}

export async function openHexViewerFile(
    context: vscode.ExtensionContext,
    filePath: string,
    options?: HexViewerOpenOptions
): Promise<boolean> {
    const key = filePathIdentityKey(filePath);
    const request = Symbol();
    openRequests.set(key, request);
    try {
        return await openHexViewerFileInternal(context, filePath, options, false, () => openRequests.get(key) === request);
    } finally {
        if (openRequests.get(key) === request) { openRequests.delete(key); }
    }
}

function describeEmptyHexData(result: HexParseResult, fileName: string): string {
    if ((result.unaddressedRecordCount ?? 0) > 0) {
        return t(
            `손상된 주소 확장 때문에 데이터 주소를 확인할 수 없습니다: ${fileName}. 원본 파일을 다시 생성하세요.`,
            `Data addresses are unknown because an address extension is damaged: ${fileName}. Regenerate the source file.`
        );
    }
    return t(
        `선택한 파일에 유효한 데이터가 없습니다: ${fileName}`,
        `No valid data found in the selected file: ${fileName}`
    );
}

async function openHexViewerFileInternal(
    context: vscode.ExtensionContext,
    filePath: string,
    options: HexViewerOpenOptions | undefined,
    preserveFocus: boolean,
    isCurrent: () => boolean = () => true
): Promise<boolean> {
    const fileName = path.basename(filePath);

    // 타입 검사를 우회한 JS/any 호출도 같은 계약을 지켜야 한다. HEX/SREC의
    // dense 주소 범위는 원본 파일 offset이 아니므로 그 상태에서 선택하면
    // 엉뚱한 바이트를 가리킨다.
    if ((options?.initialSelection !== undefined || options?.fileRange !== undefined) && options.forceBinary !== true) {
        vscode.window.showErrorMessage(plainNotificationText(t(
            `Hex Viewer의 처음 선택 범위는 원본 바이너리 모드에서만 사용할 수 있습니다: ${fileName}`,
            `The initial Hex Viewer selection can only be used in raw binary mode: ${fileName}`
        )));
        return false;
    }

    if (options?.fileRange !== undefined) {
        return openHexViewerFileRange(context, filePath, options.fileRange, preserveFocus, isCurrent,
            (options as { initialSelection?: unknown }).initialSelection !== undefined);
    }

    let stat: fs.Stats;
    try {
        stat = await fs.promises.stat(filePath);
    } catch (e: any) {
        vscode.window.showErrorMessage(plainNotificationText(t(
            `파일을 읽을 수 없습니다: ${filePath}\n${e.message}`,
            `Cannot read file: ${filePath}\n${e.message}`
        )));
        return false;
    }

    if (stat.size > HEX_VIEWER_MAX_FILE_SIZE) {
        vscode.window.showErrorMessage(plainNotificationText(t(
            `파일 크기(${formatFileSize(stat.size)})가 Hex Viewer 처리 한도(${formatFileSize(HEX_VIEWER_MAX_FILE_SIZE)})를 초과합니다. 대용량 파일은 외부 Hex Editor를 사용해 주세요.`,
            `File size (${formatFileSize(stat.size)}) exceeds the Hex Viewer limit (${formatFileSize(HEX_VIEWER_MAX_FILE_SIZE)}). Please use an external hex editor for large files.`
        )));
        return false;
    }

    let result: HexParseResult;
    try {
        result = await parseFile(filePath, options?.forceBinary === true);
    } catch (e: any) {
        const detail = localizeHexParseError(String(e?.message ?? e));
        vscode.window.showErrorMessage(plainNotificationText(t(
            `파일 파싱 실패 (${fileName}): ${detail}`,
            `Failed to parse file (${fileName}): ${detail}`
        )));
        return false;
    }

    if (!isCurrent()) { return false; }
    if (result.byteCount === 0) {
        vscode.window.showWarningMessage(plainNotificationText(describeEmptyHexData(result, fileName)));
        return false;
    }

    const totalSize = result.maxAddress - result.minAddress + 1;
    const initialSelection = validateHexViewerSelection(options?.initialSelection, totalSize);
    if (options?.initialSelection !== undefined && initialSelection === undefined) {
        vscode.window.showErrorMessage(plainNotificationText(t(
            `Hex Viewer 선택 범위가 파일을 벗어납니다: ${fileName}`,
            `Hex Viewer selection is outside the file: ${fileName}`
        )));
        return false;
    }

    const reloadOptions: HexViewerOpenOptions | undefined = options?.forceBinary === true
        ? { forceBinary: true, initialSelection }
        : undefined;
    return openPanel(
        context,
        filePath,
        fileName,
        result,
        initialSelection,
        reloadOptions,
        preserveFocus
    );
}

/** 범위가 낡았다고 알리고, 호출자가 새로 고침 경로를 줬으면 버튼으로 연결한다. */
function showHexRangeSourceChanged(fileName: string, range: HexViewerFileRange): void {
    const message = plainNotificationText(t(
        `${fileName}이(가) 바이트 범위를 계산한 뒤 바뀌었습니다. Memory Map을 새로 고친 뒤 바이트 보기를 다시 여세요.`,
        `${fileName} changed after the byte range was computed. Refresh the Memory Map, then open the bytes again.`
    ));
    if (!range.onRequestSourceRefresh) {
        void vscode.window.showWarningMessage(message);
        return;
    }
    const refreshLabel = t('새로 고침', 'Refresh');
    void vscode.window.showWarningMessage(message, refreshLabel).then(selected => {
        if (selected === refreshLabel) { range.onRequestSourceRefresh?.(); }
    });
}

async function openHexViewerFileRange(
    context: vscode.ExtensionContext,
    filePath: string,
    range: HexViewerFileRange,
    preserveFocus: boolean,
    isCurrent: () => boolean,
    hasInitialSelection: boolean
): Promise<boolean> {
    const fileName = path.basename(filePath);
    if (hasInitialSelection || !validateHexViewerFileRange(range)) {
        const tooLong = Number.isSafeInteger(range?.length) && range.length > HEX_VIEWER_MAX_FILE_SIZE;
        vscode.window.showErrorMessage(plainNotificationText(tooLong
            ? t(
                `선택한 범위(${formatFileSize(range.length)})가 Hex Viewer 처리 한도(${formatFileSize(HEX_VIEWER_MAX_FILE_SIZE)})를 초과합니다: ${fileName}. 더 작은 심볼이나 섹션을 선택하세요.`,
                `The selected range (${formatFileSize(range.length)}) exceeds the Hex Viewer limit (${formatFileSize(HEX_VIEWER_MAX_FILE_SIZE)}): ${fileName}. Select a smaller symbol or section.`
            )
            : t(
                `Hex Viewer로 열 파일 범위가 올바르지 않습니다: ${fileName}`,
                `The file range to open in Hex Viewer is invalid: ${fileName}`
            )));
        return false;
    }

    let read: { bytes: Buffer; fingerprint: HexViewerSourceFingerprint };
    try {
        read = await readHexViewerFileRange(filePath, range);
    } catch (e: unknown) {
        if (!isCurrent()) { return false; }
        if (e instanceof HexRangeSourceChangedError) {
            showHexRangeSourceChanged(fileName, range);
        } else if (e instanceof HexRangeOutsideFileError) {
            vscode.window.showErrorMessage(plainNotificationText(t(
                `Hex Viewer 선택 범위가 파일을 벗어납니다: ${fileName}`,
                `Hex Viewer selection is outside the file: ${fileName}`
            )));
        } else {
            const reason = e instanceof Error ? e.message : String(e);
            vscode.window.showErrorMessage(plainNotificationText(t(
                `파일을 읽을 수 없습니다: ${filePath}\n${reason}`,
                `Cannot read file: ${filePath}\n${reason}`
            )));
        }
        return false;
    }
    if (!isCurrent()) { return false; }

    // 주소 열이 원본 파일 offset 을 그대로 보이도록 범위 시작을 기준 주소로 둔다.
    const result = parseBinary(read.bytes, range.offset);
    const view: HexFileRangeView = {
        label: range.label ?? '',
        offset: range.offset,
        length: range.length,
        onRequestSourceRefresh: range.onRequestSourceRefresh,
    };
    // 다시 읽을 때(웹뷰 재로드)는 처음 읽은 파일과 같은지 확인한다. 그 사이 바뀌었으면 낡은 offset 이다.
    const reloadOptions: HexViewerOpenOptions = {
        forceBinary: true,
        fileRange: { ...range, expectedSource: read.fingerprint },
    };
    return openPanel(
        context,
        filePath,
        fileName,
        result,
        { startOffset: 0, endOffset: range.length - 1 },
        reloadOptions,
        preserveFocus,
        { view, fingerprint: read.fingerprint }
    );
}

function generateHexNonce(): string {
    // CSP nonces are a security control; use a CSPRNG, not Math.random().
    return crypto.randomBytes(16).toString('base64');
}

function buildErrorHtml(webview: vscode.Webview, message: string, tone: 'error' | 'info' = 'error'): string {
    const nonce = generateHexNonce();
    const csp = `default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    const style = tone === 'error'
        ? 'color:var(--vscode-errorForeground,#f44);padding:16px;'
        : 'padding:16px;opacity:0.7;';
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}"></head><body><p style="${style}">${esc(message)}</p></body></html>`;
}

/**
 * Maximum address span (inclusive) the Hex Viewer is willing to render.
 * A sparse file with two bytes far apart — e.g. 0x00000000 and 0xFFFFFFFF — passes
 * the per-entry cap in `hexParser` because data.size is small, but would otherwise
 * force a multi-gigabyte flat array + gap bitmap here. Cap at 128 MB of display span.
 */
export const HEX_VIEWER_MAX_SPAN = 128 * 1024 * 1024;

/**
 * Pure guard that throws when the requested address span would exceed
 * `HEX_VIEWER_MAX_SPAN`. Pulled out of `buildHexViewerHtml` so the boundary
 * (`totalSize > HEX_VIEWER_MAX_SPAN`) can be covered by unit tests without
 * allocating the 128 MB flat buffer + bitmap the renderer would otherwise
 * build for a successful span of that size.
 */
export function assertWithinHexViewerSpan(totalSize: number): void {
    if (!Number.isFinite(totalSize) || totalSize < 0 || totalSize > HEX_VIEWER_MAX_SPAN) {
        throw new Error(
            `Hex Viewer address span (${totalSize} bytes) exceeds the display limit (${HEX_VIEWER_MAX_SPAN}).`
            + ` This usually means the file declares a very small number of bytes at widely separated addresses.`
        );
    }
}

/**
 * 가상 스크롤 컨테이너의 단일 element 높이 cap (Chromium ~33,554,400 px).
 * 50MB 파일은 row*ROW_HEIGHT = ~65M px 가 필요해 cap 에 걸려 후반부 row 로 점프가 막힌다.
 * 30M px 는 안전 마진을 두고 cap 미만으로 잡은 값.
 */
export const HEX_VIEWER_SAFE_MAX_HEIGHT = 30_000_000;

/**
 * 전체 가상 컨텐츠 높이 (rowCount * ROW_HEIGHT) 가 `safeMaxHeight` 를 넘으면 1 미만의 비율을
 * 돌려준다. webview 는 이 비율로 spacer height 와 scrollTop ↔ row 매핑을 모두 축소해
 * 브라우저 cap 안에 들어오게 한다. 작은 파일은 1 그대로.
 */
export function computeHexViewerScrollScale(totalContentHeight: number, safeMaxHeight: number): number {
    if (!Number.isFinite(totalContentHeight) || totalContentHeight <= 0) {
        return 1;
    }
    if (!Number.isFinite(safeMaxHeight) || safeMaxHeight <= 0) {
        return 1;
    }
    if (totalContentHeight <= safeMaxHeight) {
        return 1;
    }
    return safeMaxHeight / totalContentHeight;
}

/**
 * 4-byte/8-byte unit 모드에서 hex-cell 의 `data-offset` 은 unit-aligned (0, 4, 8, …) 만
 * 가지므로, 사용자가 unaligned offset (예: Goto 0x123) 으로 selection 한 경우 단순한
 * `cellOffset === selectedOffset` 비교로는 셀이 매칭되지 않는다. 셀의 byte range
 * `[cellOffset, cellOffset + unitSize - 1]` 와 selection range `[selMin, selMax]` 가
 * 겹치는지 판정한다.
 */
export function hexCellOverlapsSelection(
    cellOffset: number,
    unitSize: number,
    selMin: number,
    selMax: number
): boolean {
    const cellEnd = cellOffset + unitSize - 1;
    return cellEnd >= selMin && cellOffset <= selMax;
}

/**
 * Hex Viewer "Go to" 입력 파싱 결과.
 *
 * - `ok`: 입력이 유효하고 표시 범위 안에 들어옴.
 * - `invalid-format`: 10진수 / 16진수 (`0x...`, `...h`) 어느 쪽으로도 해석 못 함, 또는
 *   `Number.MAX_SAFE_INTEGER` 를 넘어 정밀도 손실 가능. 비어있는 입력도 여기로 분류된다.
 * - `out-of-range`: 형식은 맞지만 파일의 마지막 offset (= `totalSize - 1`) 을 벗어남.
 *   `maxOffset` 은 마지막 byte offset, `maxAddress` 는 그 절대주소.
 */
export type HexViewerGoToParseResult =
    | { kind: 'ok'; offset: number }
    | { kind: 'invalid-format' }
    | { kind: 'out-of-range'; maxOffset: number; maxAddress: number };

/**
 * Parse a Hex Viewer "Go to" input.
 *
 * - `0x...` / `...h` are treated as absolute hexadecimal addresses.
 * - bare digits are decimal. They are first accepted as an absolute address
 *   when that falls inside the rendered range, otherwise as a file offset.
 */
export function parseHexViewerGoToOffset(input: string, baseAddress: number, totalSize: number): HexViewerGoToParseResult {
    const value = input.trim().replace(/_/g, '');
    if (!Number.isFinite(baseAddress) || !Number.isFinite(totalSize) || totalSize <= 0) {
        return { kind: 'invalid-format' };
    }
    if (!value) {
        return { kind: 'invalid-format' };
    }

    let parsed: number;
    let allowOffsetFallback = false;
    if (/^0x[0-9a-f]+$/i.test(value)) {
        parsed = Number.parseInt(value.slice(2), 16);
    } else if (/^[0-9a-f]+h$/i.test(value)) {
        parsed = Number.parseInt(value.slice(0, -1), 16);
    } else if (/^[0-9]+$/.test(value)) {
        parsed = Number.parseInt(value, 10);
        allowOffsetFallback = true;
    } else {
        return { kind: 'invalid-format' };
    }

    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return { kind: 'invalid-format' };
    }

    const absoluteOffset = parsed - baseAddress;
    if (absoluteOffset >= 0 && absoluteOffset < totalSize) {
        return { kind: 'ok', offset: absoluteOffset };
    }
    if (allowOffsetFallback && parsed < totalSize) {
        return { kind: 'ok', offset: parsed };
    }
    return { kind: 'out-of-range', maxOffset: totalSize - 1, maxAddress: baseAddress + totalSize - 1 };
}

/**
 * 웹뷰로 보낼 바이트 payload. Base64 를 거치지 않는다.
 *
 * 예전에는 이 데이터를 Base64 로 만들어 **HTML 문자열 안에 인라인**했다.
 * 그 경로는 같은 내용을 네 번 복제한다:
 *
 *   1. dense `Uint8Array` (원본)
 *   2. Base64 문자열 (원본의 1.33배)
 *   3. 그 문자열이 박힌 HTML (또 한 벌)
 *   4. 웹뷰의 `atob()` 결과 문자열 → 다시 `Uint8Array`
 *
 * 50MB 파일이면 peak 가 수백 MB 다. `postMessage` 는 구조화 복제로
 * `Uint8Array` 를 그대로 보내므로 2~4가 전부 사라지고, Base64 인코딩과
 * `atob` 디코딩 비용도 함께 없어진다 — 메모리뿐 아니라 속도에서도 이득이다.
 */
export interface HexViewerPayload {
    /** 주소 순서대로 채운 dense 바이트 배열. */
    data: Uint8Array;
    /**
     * 비트당 1바이트: 해당 offset 에 실제 데이터가 있는지.
     * binary 포맷은 전 구간이 채워져 있어 `undefined` 다.
     */
    gap?: Uint8Array;
}

export function buildHexViewerPayload(result: HexParseResult): HexViewerPayload {
    const totalSize = result.maxAddress - result.minAddress + 1;
    assertWithinHexViewerSpan(totalSize);

    if (result.rawBuffer) {
        // Binary format: all bytes have data, no gap bitmap needed
        return { data: toFlatArray(result, result.minAddress, totalSize) };
    }
    // 바이트 배열과 gap 비트맵을 실제 데이터 항목 한 번 순회로 함께 채운다.
    // 주소 범위 전체를 두 번 돌며 `Map.get`/`has` 하던 비용이 항목 수에 비례한다.
    const data = new Uint8Array(totalSize);
    data.fill(0xFF);
    const gap = new Uint8Array(Math.ceil(totalSize / 8));
    if (result.data instanceof HexByteStore) {
        result.data.copyTo(data, result.minAddress, gap);
        return { data, gap };
    }
    for (const [address, value] of result.data) {
        const offset = address - result.minAddress;
        if (offset < 0 || offset >= totalSize) { continue; }
        data[offset] = value;
        gap[offset >>> 3] |= 1 << (offset & 7);
    }
    return { data, gap };
}

/**
 * 데이터를 웹뷰로 보낸다. 웹뷰가 `ready`를 보낸 뒤 호출해야 한다.
 *
 * 웹뷰 스크립트는 이 메시지를 받을 때까지 "불러오는 중"을 표시하고, 받은 뒤에
 * 첫 렌더를 한다. HTML 에 데이터가 박혀 있던 예전과 달리 한 프레임 늦지만,
 * Base64 인코딩·`atob`·거대한 HTML 파싱이 사라져 전체 시간은 오히려 줄어든다.
 */
export function postHexViewerData(
    webview: vscode.Webview,
    result: HexParseResult,
    initialSelection?: HexViewerSelection,
    deliveryId?: string
): void {
    const payload = buildHexViewerPayload(result);
    // 보낸 메시지를 호스트가 **기록하지 않는다**. 0.6.47 이 테스트용으로 모듈
    // 전역 배열에 push 했는데, 그 경로는 프로덕션에서도 무조건 실행됐다 —
    // 파일 하나당 최대 `HEX_VIEWER_MAX_SPAN`(128MB) flat 배열과 gap 비트맵이
    // 패널을 닫아도 남아, 여러 파일을 열면 extension host 가 OOM 으로 간다.
    // 전송 순서를 봐야 하는 테스트는 주입한 가짜 패널의 `postMessage` 에서
    // 직접 기록한다(hexViewerOpenFlow.test.ts) — 관찰은 테스트 쪽 책임이다.
    void webview.postMessage({
        command: 'hexData',
        data: payload.data,
        gap: payload.gap,
        initialSelection,
        deliveryId,
    });
}

export function buildHexViewerHtml(
    fileName: string,
    result: HexParseResult,
    webview?: vscode.Webview,
    expectedDeliveryId?: string,
    preferences?: HexViewerPreferences,
    /** 클립보드에서 연 탭이면 출처 설명. 있으면 바이너리 저장 버튼을 보여 준다. */
    clipboardNote?: string,
    /** 파일 범위만 읽어 연 탭이면 그 범위. 안내와 원본 변경 배너를 보여 준다. */
    rangeView?: HexFileRangeView
): string {
    const totalSize = result.maxAddress - result.minAddress + 1;
    assertWithinHexViewerSpan(totalSize);

    return getWebviewContent(
        fileName, result.format, result.minAddress, result.maxAddress,
        result.byteCount, result.entryPoint, !!result.rawBuffer, webview, expectedDeliveryId,
        result.invalidRecordCount ?? 0, result.unaddressedRecordCount ?? 0,
        normalizeHexViewerPreferences(preferences), clipboardNote, rangeView
    );
}

/**
 * 확장자만으로 포맷이 확정되는 것들 (docs/features.md 의 지원 포맷 표 그대로).
 *
 * **양쪽 모두 확장자를 믿는다.**
 *
 * - Raw Binary: 내용이 우연히 `:`(0x3A) 이나 `S0`(0x53 0x30) 으로 시작하는
 *   바이너리가 있고, 그것을 텍스트 포맷으로 넘기면 레코드를 하나도 못 읽어
 *   **빈 뷰어**가 뜬다. 사용자가 `.bin` 을 열었다면 Raw Binary 라고 이미 말한 것이다.
 * - Intel HEX · SREC: 반대 방향도 같다. 내용 탐지는 앞부분만 보므로, 앞쪽 레코드가
 *   여러 개 상한 `.hex` 는 탐지 창을 벗어나 Raw Binary 로 열린다 — 파서는 깨진
 *   줄을 건너뛰고 읽을 수 있는데도 그렇다. 확장자가 말해 주는 것을 내용 추측으로
 *   뒤집을 이유가 없다.
 *
 * 내용 탐지(`detectFormat`)는 **확장자로 알 수 없는 파일**만 맡는다.
 */
export async function parseFile(filePath: string, forceBinary = false): Promise<HexParseResult> {
    const content = await fs.promises.readFile(filePath);
    if (content.length > HEX_VIEWER_MAX_FILE_SIZE) {
        throw new Error(t('파일 읽기 한도를 초과했습니다.', 'File exceeds the read limit.'));
    }
    return analyzeHexBuffer(path.extname(filePath), content, forceBinary);
}

/**
 * 호스트 측 메시지 핸들러를 구독하고 disposable을 돌려준다. 호출자가
 * webview/panel 단위로 수명을 관리한다 (standalone은 파일별 Map state,
 * custom editor는 resolveCustomEditor 지역 + onDidDispose).
 */
/** `ready` 가 오지 않을 때 그냥 보내 버리는 시한. 테스트가 이 값을 기다린다. */
export const HEX_READY_FALLBACK_MS = 3000;

/**
 * 한 웹뷰의 핸드셰이크 상태 + 구독. **인스턴스마다 하나씩** 만든다.
 *
 * 처음에는 `readyReceived` 를 모듈 전역으로 뒀는데, Custom Editor 는 문서마다
 * 인스턴스가 생기므로 어느 한 에디터의 `ready` 가 다른 인스턴스의 플래그까지
 * 세워 그쪽 폴백 전송을 잘라먹을 수 있었다 — 메시지 disposable 을 인스턴스별로
 * 나눈 것(M7)과 같은 이유다. 상태도 같이 나눠야 한다.
 */
interface HexWebviewHandshake extends vscode.Disposable {
    readonly readyReceived: boolean;
}

function setupWebviewMessageHandler(
    context: vscode.ExtensionContext,
    webview: vscode.Webview,
    isCurrent: () => boolean,
    onReady?: () => void | Promise<void>,
    onDataReceived?: (deliveryId: string) => void,
    clipboardPreview?: HexClipboardPreview,
    onRequestSourceRefresh?: () => void
): HexWebviewHandshake {
    let readyReceived = false;
    let savingClipboard = false;
    const writeHexClipboard = async (
        mode: 'display' | 'raw', text: string, bytes: Uint8Array | undefined, unitSize: unknown, endian: unknown
    ) => {
        try {
            await vscode.env.clipboard.writeText(text);
            if (bytes) { rememberHexCopy(text, bytes, unitSize, endian); } else { lastHexCopy = undefined; }
            if (isCurrent()) { void webview.postMessage({ command: 'hexClipboardCopied', mode }); }
        } catch {
            if (isCurrent()) {
                void vscode.window.showErrorMessage(t('바이트를 복사하지 못했습니다.', 'Could not copy the bytes.'));
            }
        }
    };
    const subscription = webview.onDidReceiveMessage(async message => {
        if (!isCurrent() || !message || typeof message !== 'object') { return; }
        if (message.command === 'updatePreferences') {
            if (
                (message.unitSize !== 1 && message.unitSize !== 2 && message.unitSize !== 4 && message.unitSize !== 8)
                || (message.endian !== 'little' && message.endian !== 'big')
                || (message.findMode !== 'bytes' && message.findMode !== 'value' && message.findMode !== 'ascii')
            ) { return; }
            await savePreferences(context, {
                unitSize: message.unitSize,
                endian: message.endian,
                findMode: message.findMode,
            });
            return;
        }
        if (message.command === 'ready') {
            readyReceived = true;
            await onReady?.();
            return;
        }
        if (message.command === 'dataReceived') {
            if (typeof message.deliveryId === 'string' && message.deliveryId.length <= 128) {
                onDataReceived?.(message.deliveryId);
            }
            return;
        }
        if (message.command === 'copyHexBytes') {
            // 원본 바이트 복사: 파일 순서 Hex 텍스트로 쓴다.
            const bytes = compactClipboardBytes(message.hex);
            if (!bytes) { return; }
            await writeHexClipboard('raw', formatHexConverterBytes(bytes), bytes, message.unitSize, message.endian);
            return;
        }
        if (message.command === 'copyDisplayText') {
            // 우클릭 메뉴의 복사: 웹뷰가 만든 표시값 텍스트를 쓴다.
            if (typeof message.text !== 'string' || message.text.length === 0) { return; }
            await writeHexClipboard('display', message.text, compactClipboardBytes(message.hex), message.unitSize, message.endian);
            return;
        }
        if (message.command === 'rememberHexCopy') {
            // Cmd/Ctrl+C는 웹뷰가 클립보드에 직접 쓰고, 무엇을 썼는지만 알려 준다.
            if (typeof message.text !== 'string') { return; }
            const bytes = compactClipboardBytes(message.hex);
            if (bytes) { rememberHexCopy(message.text, bytes, message.unitSize, message.endian); }
            else { lastHexCopy = undefined; }
            return;
        }
        if (message.command === 'hexContextMenu') {
            hexContextTarget = { webview, isCurrent };
            return;
        }
        if (message.command === 'refreshRangeSource') {
            // 범위 모드의 "원본이 바뀜" 안내에서 고른 새로 고침. 범위를 만든 쪽(Memory Map)이 다시 분석한다.
            onRequestSourceRefresh?.();
            return;
        }
        if (message.command === 'saveClipboardBinary' && clipboardPreview && !savingClipboard) {
            savingClipboard = true;
            try {
                await saveHexClipboardPreview(clipboardPreview.bytes, isCurrent);
            } finally {
                savingClipboard = false;
            }
        }
    });
    return {
        get readyReceived() { return readyReceived; },
        dispose() { subscription.dispose(); },
    };
}

/**
 * HTML 을 넣고, `ready` 를 받은 뒤 데이터를 보낸다. **핸들러를 HTML 보다 먼저
 * 걸어야 한다** — 웹뷰 스크립트가 리스너를 등록한 뒤 보내는 `ready` 가 우리
 * 핸들러보다 먼저 도착하면 그 신호를 놓치고 화면이 "불러오는 중" 에 갇힌다.
 *
 * `ready` 가 시한 안에 오지 않으면 그냥 보낸다. 핸드셰이크가 어떤 이유로든
 * 깨졌을 때 **아무것도 안 보내는** 것이 가장 나쁘다 — 웹뷰는 같은 데이터를 두
 * 번 받아도 다시 렌더할 뿐이다.
 *
 * standalone 패널과 Custom Editor 가 **같은 함수를 쓴다**. 0.6.47 은 이 순서를
 * standalone 에만 적용해, Custom Editor 로 열면 같은 데이터 유실이 그대로
 * 남아 있었다.
 */
function renderWithReadyHandshake(
    context: vscode.ExtensionContext,
    webview: vscode.Webview,
    fileName: string,
    result: HexParseResult,
    isCurrent: () => boolean,
    initialSelection?: HexViewerSelection,
    onReloadReady?: () => void | Promise<void>,
    clipboardPreview?: HexClipboardPreview,
    rangeView?: HexFileRangeView
): HexWebviewHandshake {
    const deliveryId = generateHexNonce();
    // ready/fallback 콜백이 큰 HexParseResult를 패널 수명 내내 붙잡지 않게 한다.
    // fallback 전송은 웹뷰 리스너보다 먼저 도착해 유실될 수 있으므로, 실제 수신
    // ACK가 같은 deliveryId로 돌아온 뒤에만 참조를 놓는다.
    let pendingResult: HexParseResult | undefined = result;
    let pendingSelection = initialSelection;
    let readyObserved = false;
    const deliverPendingData = () => {
        if (pendingResult && isCurrent()) {
            postHexViewerData(webview, pendingResult, pendingSelection, deliveryId);
        }
    };
    const handshake = setupWebviewMessageHandler(
        context,
        webview,
        isCurrent,
        () => {
            readyObserved = true;
            if (pendingResult) {
                deliverPendingData();
            } else {
                // ACK 뒤의 ready는 같은 문서의 정상 흐름에서는 나오지 않는다.
                // Developer: Reload Webviews 등으로 새 문서가 생긴 경우이므로,
                // 원본을 계속 보관하는 대신 소유자가 파일을 다시 읽어 렌더한다.
                return onReloadReady?.();
            }
        },
        receivedDeliveryId => {
            if (receivedDeliveryId !== deliveryId) { return; }
            // 재로드 복구 경로가 있는 standalone 패널만 원본을 놓는다. Custom
            // Editor는 VS Code가 resolver를 다시 부르는지 보장할 수 없으므로
            // 기존 재전송 동작을 유지한다.
            // fallback이 먼저 도착한 문서에서는 ACK 뒤에 원래 ready가 늦게 올 수
            // 있다. 그 신호를 새 문서로 오인하지 않도록 ready까지 본 뒤 해제한다.
            if (onReloadReady && readyObserved) {
                pendingResult = undefined;
                pendingSelection = undefined;
            }
        },
        clipboardPreview,
        rangeView?.onRequestSourceRefresh
    );
    // 핸들러를 **먼저** 걸었으므로, 이후 단계가 던지면 그 구독이 주인 없이
    // 남는다 (`buildHexViewerHtml` 은 span 한도로 throw 할 수 있다). 호출부의
    // catch 는 오류 HTML 만 세팅하고 이 disposable 은 받지 못한다.
    try {
        const preferences = { ...getPreferenceStore(context).value, ...clipboardPreview?.preferences };
        const html = buildHexViewerHtml(fileName, result, webview, deliveryId, preferences, clipboardPreview?.note ?? (clipboardPreview ? '' : undefined), rangeView);
        webview.html = html;
    } catch (e) {
        pendingResult = undefined;
        pendingSelection = undefined;
        handshake.dispose();
        throw e;
    }
    const fallback = setTimeout(() => {
        if (isCurrent() && !handshake.readyReceived) {
            deliverPendingData();
        }
    }, HEX_READY_FALLBACK_MS);
    // **타이머도 함께 취소한다.** 예전에는 구독만 해제해서, 이 타이머가
    // 살아남아 두 가지를 일으켰다:
    //   - standalone 패널은 같은 파일을 다시 열 때 **같은 객체를 재사용**하므로
    //     이전 렌더의 타이머가 남으면 새 화면에 오래된 바이트를 보낼 수 있다.
    //   - Custom Editor 를 곧바로 닫아도 타이머가 최대 `HEX_VIEWER_MAX_SPAN`
    //     크기의 페이로드를 **다시 만들었다**. 보낼 곳도 없는 할당이다.
    return {
        get readyReceived() { return handshake.readyReceived; },
        dispose() {
            pendingResult = undefined;
            pendingSelection = undefined;
            clearTimeout(fallback);
            handshake.dispose();
        },
    };
}

function openPanel(
    context: vscode.ExtensionContext,
    filePath: string,
    fileName: string,
    result: HexParseResult,
    initialSelection?: HexViewerSelection,
    reloadOptions?: HexViewerOpenOptions,
    preserveFocus = false,
    rangeOpen?: { view: HexFileRangeView; fingerprint: HexViewerSourceFingerprint }
): boolean {
    const key = hexPanelKey(filePath);
    let state = hexPanels.get(key);
    if (state) {
        try {
            state.panel.reveal(vscode.ViewColumn.One, preserveFocus);
        } catch (e: unknown) {
            const reason = e instanceof Error ? e.message : String(e);
            vscode.window.showErrorMessage(plainNotificationText(t(
                `Hex Viewer 패널을 표시할 수 없습니다 (${fileName}): ${reason}`,
                `Cannot reveal Hex Viewer panel (${fileName}): ${reason}`
            )));
            return false;
        }
    } else {
        const panel = vscode.window.createWebviewPanel(
            'taskhub.hexViewer',
            `Hex: ${fileName}`,
            vscode.ViewColumn.One,
            { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] }
        );
        const newState: HexPanelState = { panel, messageDisposable: undefined, renderGeneration: 0 };
        state = newState;
        hexPanels.set(key, newState);
        panel.onDidDispose(() => {
            if (hexPanels.get(key) !== newState) { return; }
            disposeHexPanelMessage(newState);
            disposeHexRangeSource(newState);
            newState.viewStateDisposable?.dispose();
            hexPanels.delete(key);
        });
    }

    const panel = state.panel;
    const panelState = state;
    try {
        disposeHexPanelMessage(state);
        // 전체 파일을 다시 열면 범위 감시를 끝낸다. 새 범위를 열면 그 범위를 읽은 시점부터 다시 감시한다.
        disposeHexRangeSource(state);
        if (rangeOpen) {
            const watch: HexRangeSourceWatch = { filePath, fingerprint: rangeOpen.fingerprint, notified: false };
            state.rangeSource = watch;
            watchHexRangeSource(state, watch);
            if (!state.viewStateDisposable) {
                // 빌드 뒤 탭으로 돌아왔을 때도 확인한다. 파일 감시는 워크스페이스 밖 경로에서 빠질 수 있다.
                state.viewStateDisposable = panel.onDidChangeViewState(() => {
                    if (panel.visible && hexPanels.get(key) === panelState) { void checkHexRangeSource(panelState); }
                });
            }
        }
        // 같은 파일의 패널은 재사용되므로 열기마다 올라가는 세대 번호로 이전
        // ready/fallback 응답이 최신 렌더를 덮지 못하게 한다.
        const generation = ++state.renderGeneration;
        const messageDisposable = renderWithReadyHandshake(
            context, panel.webview, fileName, result,
            () => hexPanels.get(key) === state && state.renderGeneration === generation,
            initialSelection,
            async () => {
                if (hexPanels.get(key) === state && state.renderGeneration === generation) {
                    const reloaded = await openHexViewerFileInternal(
                        context,
                        filePath,
                        reloadOptions,
                        true,
                        () => hexPanels.get(key) === state && state.renderGeneration === generation
                    );
                    if (!reloaded
                        && hexPanels.get(key) === state
                        && state.renderGeneration === generation) {
                        // 파일 삭제·크기 초과·선택 범위 무효처럼 새 렌더를 시작하기
                        // 전에 실패하면, 재로드된 문서는 payload를 영원히 기다린다.
                        // 옛 handshake를 끊고 정적 안내로 바꿔 무한 loading을 막는다.
                        disposeHexPanelMessage(state);
                        state.renderGeneration++;
                        try {
                            panel.webview.html = buildErrorHtml(panel.webview, t(
                                `파일을 다시 불러오지 못했습니다: ${fileName}. 파일을 확인한 뒤 Hex Viewer에서 다시 여세요.`,
                                `Could not reload ${fileName}. Check the file, then reopen it in Hex Viewer.`
                            ), 'info');
                        } catch {
                            // 이미 닫힌 패널이면 추가 처리가 필요 없다.
                        }
                    }
                }
            },
            undefined,
            rangeOpen?.view
        );
        if (hexPanels.get(key) !== state) {
            messageDisposable.dispose();
            return false;
        }
        state.messageDisposable = messageDisposable;
    } catch (e: any) {
        const msg = t(
            `Hex Viewer 렌더링 실패 (${fileName}): ${e.message}`,
            `Failed to render Hex Viewer (${fileName}): ${e.message}`
        );
        try {
            panel.webview.html = buildErrorHtml(panel.webview, msg, 'error');
        } catch {
            // 이미 닫힌 패널에는 오류 HTML을 쓸 수 없다. 토스트는 계속 표시한다.
        }
        vscode.window.showErrorMessage(plainNotificationText(msg));
        return false;
    }
    return true;
}

function esc(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** `hexParser`·`hexByteStore`(vscode 비의존 모듈)의 한도 초과 오류를 사용자 언어로 옮긴다. */
export function localizeHexParseError(message: string): string {
    const payload = message.match(/^(Intel HEX|SREC) payload exceeds (\d+) byte entries; refusing to load\.$/);
    if (payload) {
        return t(`${payload[1]} 데이터가 ${payload[2]}바이트 한도를 넘어 열지 않았습니다.`, message);
    }
    const storage = message.match(/^HEX\/SREC sparse storage exceeds (\d+) bytes; refusing to load\.$/);
    if (storage) {
        return t(`HEX/SREC 주소 범위가 저장 한도(${storage[1]}바이트)를 넘어 열지 않았습니다.`, message);
    }
    return message;
}

/**
 * Every user-facing string the Hex Viewer webview renders, resolved once in
 * the extension host. Same contract as the JSON Editor bundle: the webview
 * script never holds an English literal, and `{placeholder}` tokens let word
 * order differ per language. Exported for the completeness test.
 *
 * Deliberately absent: example inputs (`20020000`, `Hello`) and short
 * technical identifiers (`u8`, `ASCII`, `Little-Endian`) — per the project's
 * i18n rules those stay as-is in both locales.
 */
export function buildHexViewerStrings(): Record<string, string> {
    return {
        formatLabel: t('형식', 'Format'),
        sizeLabel: t('크기', 'Size'),
        bytesUnit: t('바이트', 'bytes'),
        rangeLabel: t('범위', 'Range'),
        entryLabel: t('진입점', 'Entry'),
        unitLabel: t('단위', 'Unit'),
        unit1: t('1 바이트', '1 Byte'),
        unit2: t('2 바이트 (16비트)', '2 Bytes (16-bit)'),
        unit4: t('4 바이트 (32비트)', '4 Bytes (32-bit)'),
        unit8: t('8 바이트 (64비트)', '8 Bytes (64-bit)'),
        endianLabel: t('엔디안', 'Endian'),
        gotoLabel: t('이동', 'Go to'),
        gotoTitle: t(
            '0x... 또는 ...h: 16진 주소. 숫자만 입력하면 10진수 — 범위 안이면 절대 주소, 아니면 파일 오프셋입니다.',
            '0x... or ...h: hex address. Bare digits: decimal (absolute address inside range, otherwise file offset).'
        ),
        gotoButton: t('이동', 'Go'),
        gotoInvalidFormat: t(
            '형식이 올바르지 않습니다. 10진수(1024) 또는 16진수(0x400, 400h)를 입력하세요.',
            'Invalid format. Enter decimal (1024) or hex (0x400, 400h).'
        ),
        gotoOutOfRange: t(
            '범위를 벗어났습니다. 마지막 오프셋 {offset}, 마지막 주소 {address}',
            'Out of range. Last offset {offset}, last address {address}'
        ),
        findButton: t('찾기 (Ctrl+F)', 'Find (Ctrl+F)'),
        findModeLabel: t('찾기 방식', 'Search mode'),
        findModeBytes: t('바이트열', 'Bytes'),
        findModeValue: t('값', 'Value'),
        findInputLabel: t('찾을 내용', 'Search term'),
        findPrev: t('이전 결과', 'Previous match'),
        findNext: t('다음 결과', 'Next match'),
        findClose: t('찾기 닫기', 'Close find'),
        finding: t('검색 중…', 'Searching…'),
        findNoMatches: t('결과 없음', 'No matches'),
        findAsciiOnly: t('ASCII 검색은 영문자와 ASCII 기호만 지원합니다.', 'ASCII search supports ASCII characters only.'),
        findInvalidHex: t(
            '16진수로 읽을 수 없습니다. 예: 바이트열 DE AD 또는 0xDE 0xAD, 값 0xDEADBEEF',
            'Not valid hex. Examples: bytes DE AD or 0xDE 0xAD, value 0xDEADBEEF'
        ),
        saveClipboardBinary: t('바이너리로 저장…', 'Save as binary…'),
        hexClipboardCopied: t('파일 순서의 바이트를 복사했습니다.', 'Copied bytes in file order.'),
        hexClipboardDisplayCopied: t('화면에 보이는 값을 복사했습니다.', 'Copied the values as shown.'),
        hexClipboardGap: t('선택 범위에 데이터가 없는 주소가 포함되어 있습니다.', 'The selection contains addresses with no data.'),
        hexClipboardTooLarge: t('원본 바이트 복사는 한 번에 최대 1 MiB까지 지원합니다.', 'Raw-byte copy supports up to 1 MiB at a time.'),
        addressHeader: t('주소', 'Address'),
        statusHint: t(
            '바이트를 클릭·드래그하거나 화살표 키로 이동하세요 · Shift+화살표 범위 선택 · Ctrl/Cmd+C 복사 · 우클릭으로 원본 바이트 복사',
            'Click or drag bytes, or use the arrow keys · Shift+arrows to select · Ctrl/Cmd+C to copy · Right-click to copy raw bytes'
        ),
        loading: t('불러오는 중…', 'Loading…'),
        loadFailed: t('데이터를 불러오지 못했습니다. 파일을 다시 열어 주세요.', 'Failed to load data. Please reopen the file.'),
        gridRoleDescription: t('16진수 바이트 표', 'hex byte grid'),
        gridLabel: t('16진수 바이트 표 — 화살표 키로 이동, Shift와 함께 누르면 범위 선택', 'Hex byte grid — arrow keys to move, hold Shift to extend the selection'),
        // 상태 표시줄의 첫 항목. 바로 옆 `statusAddress`는 번들에 있는데 이것만
        // 하드코딩돼 있었다 — 정적 마크업이 아니라 innerHTML로 조립되는 자리라
        // 0.6.26 탐지기의 검사 범위 밖이었다.
        statusOffset: t('오프셋', 'Offset'),
        statusAddress: t('주소', 'Address'),
        statusValue: t('값', 'Value'),
        statusNoData: t('데이터 없음', 'no data'),
        statusSelected: t('선택 {n} 바이트', 'Selected: {n} bytes'),
        invalidRecords: t(
            '잘못된 레코드·입력 줄 {n}개를 제외했습니다. 표시된 데이터는 불완전할 수 있으니 원본 파일을 확인하세요.',
            'Skipped {n} invalid records or input lines. Displayed data may be incomplete; check the source file.'
        ),
        fileRangeNote: t(
            '{label} · ELF 파일 오프셋 {start}–{end} ({length}바이트)만 읽었습니다. 주소 열은 파일 오프셋입니다.',
            '{label} · Read only ELF file offsets {start}–{end} ({length} bytes). The address column shows file offsets.'
        ),
        fileRangeNoteNoLabel: t(
            'ELF 파일 오프셋 {start}–{end} ({length}바이트)만 읽었습니다. 주소 열은 파일 오프셋입니다.',
            'Read only ELF file offsets {start}–{end} ({length} bytes). The address column shows file offsets.'
        ),
        fileRangeStale: t(
            '이 범위를 읽은 뒤 ELF 파일이 바뀌었습니다. 표시된 바이트는 현재 파일과 다를 수 있습니다. Memory Map을 새로 고친 뒤 바이트 보기를 다시 여세요.',
            'The ELF file changed after this range was read. The bytes shown may differ from the current file. Refresh the Memory Map, then open the bytes again.'
        ),
        fileRangeRefresh: t('Memory Map 새로 고침', 'Refresh Memory Map'),
        unaddressedRecords: t(
            '손상된 주소 확장 뒤의 데이터 레코드 {n}개는 주소를 확인할 수 없어 제외했습니다. 원본 파일을 다시 생성하세요.',
            'Skipped {n} data records after a damaged address extension because their addresses are unknown. Regenerate the source file.'
        ),
    };
}

function getWebviewContent(
    fileName: string,
    format: string,
    minAddress: number,
    maxAddress: number,
    byteCount: number,
    entryPoint: number | undefined,
    isBinaryFormat: boolean,
    webview?: vscode.Webview,
    expectedDeliveryId?: string,
    invalidRecordCount = 0,
    unaddressedRecordCount = 0,
    preferences: HexViewerPreferences = normalizeHexViewerPreferences(undefined),
    clipboardNote?: string,
    rangeView?: HexFileRangeView
): string {
    const formatLabel = format === 'intel' ? 'Intel HEX' : format === 'srec' ? 'Motorola SREC' : 'Binary';
    const entryStr = entryPoint !== undefined ? `0x${entryPoint.toString(16).toUpperCase().padStart(8, '0')}` : 'N/A';
    const S = buildHexViewerStrings();
    const stringsLiteral = JSON.stringify(S).replace(/</g, '\\u003c');
    const hex8 = (value: number) => `0x${value.toString(16).toUpperCase().padStart(8, '0')}`;
    const rangeNote = rangeView
        ? (rangeView.label ? S.fileRangeNote : S.fileRangeNoteNoLabel)
            .replace('{label}', () => compactRangeLabel(rangeView.label))
            .replace('{start}', hex8(rangeView.offset))
            .replace('{end}', hex8(rangeView.offset + rangeView.length - 1))
            .replace('{length}', rangeView.length.toLocaleString())
        : '';
    const rangeHtml = rangeView
        ? `<div class="range-note" id="hexRangeNote">${esc(rangeNote)}</div>
    <div class="range-stale" id="hexRangeStale" role="alert" hidden>
        <span>${esc(S.fileRangeStale)}</span>
        ${rangeView.onRequestSourceRefresh ? `<button id="hexRangeRefresh" type="button">${esc(S.fileRangeRefresh)}</button>` : ''}
    </div>`
        : '';
    const expectedDeliveryLiteral = expectedDeliveryId === undefined
        ? 'null'
        : JSON.stringify(expectedDeliveryId);
    const htmlLang = vscode.env.language.startsWith('ko') ? 'ko' : 'en';
    const nonce = generateHexNonce();
    const cspSource = webview?.cspSource ?? 'vscode-webview:';
    const csp = `default-src 'none'; img-src ${cspSource} data:; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${cspSource};`;

    return /*html*/`<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Hex Viewer</title>
<style>
    :root {
        --bg: var(--vscode-editor-background);
        --fg: var(--vscode-editor-foreground);
        --border: var(--vscode-panel-border, #444);
        --header-bg: var(--vscode-sideBar-background, #252526);
        --hover: var(--vscode-list-hoverBackground, #2a2d2e);
        --select: var(--vscode-editor-selectionBackground, #264f78);
        --addr-color: var(--vscode-editorLineNumber-foreground, #858585);
        --gap-color: var(--vscode-editorWhitespace-foreground, #3b3b3b);
        --ascii-color: var(--vscode-terminal-ansiGreen, #6a9955);
        --col-header: var(--vscode-editorLineNumber-foreground, #858585);
        --find-bg: var(--vscode-input-background, #3c3c3c);
        --find-border: var(--vscode-input-border, #555);
        --focus-border: var(--vscode-focusBorder, #007fd4);
        --button-bg: var(--vscode-button-background, #0e639c);
        --button-fg: var(--vscode-button-foreground, #fff);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
        background: var(--bg); color: var(--fg);
        font-family: var(--vscode-editor-font-family, 'Consolas, Courier New, monospace');
        font-size: var(--vscode-editor-font-size, 13px);
        line-height: 1.4;
        overflow: hidden; height: 100vh; display: flex; flex-direction: column;
    }

    /* Header */
    .header {
        padding: 8px 12px; background: var(--header-bg);
        border-bottom: 1px solid var(--border);
        display: flex; align-items: center; gap: 16px; flex-wrap: wrap;
    }
    .header .file-info { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
    .header .file-info span { white-space: nowrap; }
    .header .file-name { font-weight: bold; }
    .header .meta { color: var(--addr-color); font-size: 0.9em; }

    /* Toolbar */
    .toolbar {
        padding: 4px 12px; background: var(--header-bg);
        border-bottom: 1px solid var(--border);
        display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
    }
    .toolbar label { color: var(--addr-color); font-size: 0.85em; white-space: nowrap; }
    .toolbar select, .toolbar input {
        background: var(--find-bg); color: var(--fg);
        border: 1px solid var(--find-border); border-radius: 3px;
        padding: 2px 6px; font-family: inherit; font-size: inherit;
    }
    .toolbar select:focus, .toolbar input:focus { outline: none; border-color: var(--focus-border); }
    .toolbar input.goto-input { width: 100px; }
    .toolbar input.goto-input[aria-invalid="true"] { outline: 1px solid var(--vscode-inputValidation-errorBorder, #be1100); }
    .goto-error { color: var(--vscode-errorForeground, #f48771); font-size: 0.85em; margin-left: 8px; }
    .goto-error:empty { display: none; }
    .sr-only {
        position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
        overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
    }
    .toolbar button {
        background: var(--button-bg); color: var(--button-fg);
        border: none; border-radius: 3px; padding: 3px 10px; cursor: pointer;
        font-family: inherit; font-size: 0.85em;
    }
    .toolbar button:hover { opacity: 0.85; }
    .toolbar .sep { width: 1px; height: 18px; background: var(--border); }
    .clipboard-note { color: var(--addr-color); font-size: 0.85em; padding: 4px 12px; }
    .range-note { color: var(--addr-color); font-size: 0.85em; padding: 4px 12px; }
    .range-stale {
        display: flex; align-items: center; gap: 8px; padding: 6px 12px;
        color: var(--vscode-editorWarning-foreground, #cca700);
        border-bottom: 1px solid var(--border);
    }
    .range-stale[hidden] { display: none; }
    .range-stale button {
        background: var(--button-bg); color: var(--button-fg);
        border: none; border-radius: 3px; padding: 3px 10px; cursor: pointer;
        font-family: inherit; font-size: 0.85em;
    }
    .clipboard-status { color: var(--fg); font-size: 0.85em; padding: 4px 12px; }
    .clipboard-status:empty { padding: 0; }

    /* Find bar */
    .find-bar {
        padding: 4px 12px; background: var(--header-bg);
        border-bottom: 1px solid var(--border);
        display: none; align-items: center; gap: 8px;
    }
    .find-bar.visible { display: flex; }
    .find-bar input { width: 200px; }
    .find-bar .find-info { color: var(--addr-color); font-size: 0.85em; min-width: 100px; }

    /* Hex content - virtual scrolling */
    .hex-container {
        flex: 1; overflow-y: auto; overflow-x: auto;
        padding: 0;
    }
    .hex-table {
        border-collapse: collapse; width: max-content;
    }
    .hex-table thead th {
        position: sticky; top: 0; z-index: 2;
        background: var(--header-bg);
        padding: 4px 0; text-align: center;
        color: var(--col-header); font-weight: normal;
        border-bottom: 1px solid var(--border);
        font-size: 0.85em;
    }
    .hex-table thead th.addr-header { text-align: right; padding-right: 12px; }
    .hex-table thead th.ascii-header { text-align: left; padding-left: 12px; }
    .hex-table thead th.group-sep { width: 6px; }

    .hex-row { cursor: default; }
    .hex-row:hover .hex-cell, .hex-row:hover .ascii-cell, .hex-row:hover .addr-cell {
        background: var(--hover);
    }
    .addr-cell {
        color: var(--addr-color); text-align: right;
        padding: 1px 12px 1px 8px; user-select: none; white-space: nowrap;
    }
    /* 표 안의 드래그는 바이트 범위 선택이다. 브라우저 텍스트 선택이 끼면 Hex·ASCII 열이
       섞인 텍스트가 복사된다. */
    .hex-table { user-select: none; }
    .hex-cell {
        text-align: center; padding: 1px 2px;
        cursor: pointer; white-space: nowrap;
        min-width: 22px;
    }
    .hex-cell.gap { color: var(--gap-color); }
    /* 파일 끝에서 unit 을 다 채우지 못한 셀. 값은 정확하되 자리수가 짧으므로
       흐리게 표시해 "여기가 끝" 임을 알린다. */
    .hex-cell.partial-unit { opacity: 0.75; font-style: italic; }
    .hex-cell.selected { background: var(--select); border-radius: 2px; }
    .hex-cell.find-highlight { background: var(--vscode-editor-findMatchHighlightBackground, #ea5c0055); border-radius: 2px; }
    .hex-cell.find-current { background: var(--vscode-editor-findMatchBackground, #515c6a); border-radius: 2px; }
    /* 고대비 테마는 배경색 구분이 약하므로 테마의 대비 경계선을 함께 그린다.
       일반 테마에서는 변수가 없어 투명하다. */
    .hex-cell.selected, .ascii-cell.selected, .hex-cell.find-current {
        outline: 1px solid var(--vscode-contrastActiveBorder, transparent); outline-offset: -1px;
    }
    .hex-cell.find-highlight { outline: 1px dashed var(--vscode-contrastBorder, transparent); outline-offset: -1px; }

    .group-sep-cell { width: 6px; }

    .ascii-cell {
        padding: 1px 2px; cursor: pointer; white-space: pre;
        color: var(--ascii-color);
    }
    .ascii-cell.gap { color: var(--gap-color); }
    .ascii-cell.selected { background: var(--select); border-radius: 2px; }
    .ascii-sep { width: 12px; border-left: 1px solid var(--border); }

    /* Status bar */
    .status-bar {
        padding: 4px 12px; background: var(--header-bg);
        border-top: 1px solid var(--border);
        display: flex; gap: 16px; font-size: 0.85em; color: var(--addr-color);
        flex-wrap: wrap;
    }
    .status-bar span { white-space: nowrap; }
    .parse-warning { padding: 8px 12px; color: var(--vscode-editorWarning-foreground); border-bottom: 1px solid var(--border); }
</style>
</head>
<body>
    ${invalidRecordCount > 0 ? `<div class="parse-warning" role="status">${esc(S.invalidRecords.replace('{n}', String(invalidRecordCount)))}</div>` : ''}
    ${unaddressedRecordCount > 0 ? `<div class="parse-warning" role="status">${esc(S.unaddressedRecords.replace('{n}', String(unaddressedRecordCount)))}</div>` : ''}
    <div class="header">
        <div class="file-info">
            <span class="file-name">${esc(fileName)}</span>
            <span class="meta">${esc(S.formatLabel)}: ${formatLabel}</span>
            <span class="meta">${esc(S.sizeLabel)}: ${byteCount.toLocaleString()} ${esc(S.bytesUnit)}</span>
            <span class="meta">${esc(S.rangeLabel)}: 0x${minAddress.toString(16).toUpperCase().padStart(8, '0')} – 0x${maxAddress.toString(16).toUpperCase().padStart(8, '0')}</span>
            <span class="meta">${esc(S.entryLabel)}: ${entryStr}</span>
        </div>
    </div>
    <div class="toolbar">
        <label for="unitSize">${esc(S.unitLabel)}:</label>
        <select id="unitSize">
            <option value="1" selected>${esc(S.unit1)}</option>
            <option value="2">${esc(S.unit2)}</option>
            <option value="4">${esc(S.unit4)}</option>
            <option value="8">${esc(S.unit8)}</option>
        </select>
        <label for="endian">${esc(S.endianLabel)}:</label>
        <select id="endian">
            <option value="little" selected>Little-Endian</option>
            <option value="big">Big-Endian</option>
        </select>
        <div class="sep"></div>
        <label for="gotoInput">${esc(S.gotoLabel)}:</label>
        <input type="text" id="gotoInput" class="goto-input" placeholder="0x08000000 / 1024" title="${esc(S.gotoTitle)}">
        <button id="gotoBtn">${esc(S.gotoButton)}</button>
        <div class="sep"></div>
        <button id="findBtn" aria-expanded="false" aria-controls="findBar">${esc(S.findButton)}</button>
        ${clipboardNote !== undefined ? `<button id="saveClipboardBinary" type="button">${esc(S.saveClipboardBinary)}</button>` : ''}
        <!-- 툴바 끝에 둬 오류 문구가 나타나도 찾기 버튼을 밀어내지 않는다. -->
        <span id="gotoError" class="goto-error" role="alert"></span>
    </div>
    ${clipboardNote ? `<div class="clipboard-note">${esc(clipboardNote)}</div>` : ''}
    ${rangeHtml}
    <div class="clipboard-status" id="hexClipboardStatus" role="status" aria-live="polite"></div>
    <div class="find-bar" id="findBar">
        <select id="findMode" aria-label="${esc(S.findModeLabel)}">
            <option value="bytes">${esc(S.findModeBytes)}</option>
            <option value="value" selected>${esc(S.findModeValue)}</option>
            <option value="ascii">ASCII</option>
        </select>
        <input type="text" id="findHexInput" placeholder="20020000" aria-label="${esc(S.findInputLabel)}">
        <button id="findPrev" aria-label="${esc(S.findPrev)}" title="${esc(S.findPrev)}">◀</button>
        <button id="findNext" aria-label="${esc(S.findNext)}" title="${esc(S.findNext)}">▶</button>
        <span class="find-info" id="findInfo" role="status" aria-live="polite"></span>
        <button id="findClose" aria-label="${esc(S.findClose)}" title="${esc(S.findClose)}">✕</button>
    </div>
    <!-- 단일 tab stop + 화살표 이동. 행이 가상 스크롤로 만들어졌다 사라지므로
         셀마다 tabindex를 주면 Tab stop이 수천 개 생기고, 스크롤 밖으로 나간
         셀에 포커스가 남아 사라지는 문제도 생긴다. 격자에는 "Tab으로 진입,
         화살표로 내부 이동"이 표준 패턴이다. -->
    <!-- 데이터가 postMessage 로 도착하기 전까지 표시. 빈 표를 그대로 두면
         사용자가 "파일이 비었나"로 읽는다. role=status 라 스크린리더에도 전달된다. -->
    <div id="hexLoading" role="status" aria-live="polite"
         style="padding:16px;opacity:0.7">${esc(S.loading)}</div>
    <!-- role="grid"는 gridcell·aria-activedescendant 없이 쓰면 "grid"라고만 읽히고
         셀 이동을 알리지 못한다. group은 스크린리더 탐색 모드에서 화살표 키가 가상
         커서로 가 버린다. 직접 키를 처리하는 영역이므로 application으로 두어 포커스
         모드로 바뀌게 하고, 선택 결과는 아래 hexAnnounce가 짧게 읽어 준다. -->
    <div class="hex-container" id="hexContainer" tabindex="0" role="application"
         data-vscode-context='{"webviewSection":"hexGrid","preventDefaultContextMenuItems":true}'
         aria-roledescription="${esc(S.gridRoleDescription)}" aria-label="${esc(S.gridLabel)}">
        <table class="hex-table" id="hexTable">
            <thead id="hexHead"></thead>
            <tbody id="hexBody"></tbody>
        </table>
    </div>
    <!-- 상태 표시줄은 키를 누를 때마다 통째로 다시 그려져 live region이면 매번 전체가
         반복해 읽혔다. 화면 표시는 그대로 두고 낭독은 짧은 전용 문구로 한다. -->
    <div class="status-bar" id="statusBar">
        <span>${esc(S.statusHint)}</span>
    </div>
    <div id="hexAnnounce" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>

<script nonce="${nonce}">
(function() {
    const vscode = acquireVsCodeApi();
    // Locale-resolved labels from the host (buildHexViewerStrings).
    const S = ${stringsLiteral};
    function fmt(template, values) {
        return String(template).replace(/\\{(\\w+)\\}/g, (match, key) =>
            Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match);
    }
    const BASE_ADDR = ${minAddress};
    const TOTAL_SIZE = ${maxAddress - minAddress + 1};
    const IS_BINARY = ${isBinaryFormat};
    const CLIPBOARD_MAX_BYTES = ${HEX_CLIPBOARD_MAX_BYTES};
    const EXPECTED_DELIVERY_ID = ${expectedDeliveryLiteral};
    const INITIAL_PREFERENCES = ${JSON.stringify(preferences)};
    const restored = vscode.getState();
    const saved = restored && typeof restored === 'object' ? restored : {};

    // 데이터는 HTML 에 박혀 오지 않고 postMessage 로 도착한다 —
    // Base64 인코딩 / atob / 거대한 HTML 파싱을 모두 없애기 위해서다
    // (buildHexViewerPayload 주석 참조). 도착 전까지는 빈 배열이라
    // 어떤 렌더 함수가 먼저 불려도 예외 없이 빈 화면을 그린다.
    let DATA = new Uint8Array(0);
    let GAP_BITMAP = null;

    function hasData(offset) {
        if (IS_BINARY) { return offset >= 0 && offset < TOTAL_SIZE; }
        if (!GAP_BITMAP) { return false; }
        return (GAP_BITMAP[Math.floor(offset / 8)] & (1 << (offset % 8))) !== 0;
    }

    function hasDataRange(offset, size) {
        if (offset < 0 || offset + size > DATA.length) { return false; }
        if (IS_BINARY) { return true; }
        for (let i = 0; i < size; i++) {
            if (!hasData(offset + i)) { return false; }
        }
        return true;
    }

    let unitSize = [1, 2, 4, 8].includes(saved.unitSize) ? saved.unitSize : INITIAL_PREFERENCES.unitSize;
    let endian = saved.endian === 'little' || saved.endian === 'big' ? saved.endian : INITIAL_PREFERENCES.endian;
    const initialFindMode = ['bytes', 'value', 'ascii'].includes(saved.findMode) ? saved.findMode : INITIAL_PREFERENCES.findMode;
    let selectedOffset = -1;
    let selectedEndOffset = -1;
    // 선택은 항상 정확한 inclusive byte 범위다. Shift 이동의 기준 unit과
    // 현재 커서는 별도로 두어 byte 끝점을 unit 시작점으로 다시 해석하지 않는다.
    let selectionAnchorStart = -1;
    let selectionAnchorEnd = -1;
    let selectionFocusOffset = -1;
    let findMatches = [];
    let findCurrentIdx = -1;

    const BYTES_PER_ROW = 16;
    const ROW_HEIGHT = 20; // px, approximate height of one row
    const BUFFER_ROWS = 20; // extra rows to render above/below viewport
    // 브라우저 single-element max height (~33M px) 를 안전하게 피하기 위한 cap.
    // 큰 파일에서는 spacer height 와 scrollTop↔row 매핑을 이 비율로 축소한다.
    const SAFE_MAX_HEIGHT = ${HEX_VIEWER_SAFE_MAX_HEIGHT};

    const hexContainer = document.getElementById('hexContainer');
    const hexHead = document.getElementById('hexHead');
    const hexBody = document.getElementById('hexBody');
    const statusBar = document.getElementById('statusBar');
    const unitSelect = document.getElementById('unitSize');
    const endianSelect = document.getElementById('endian');
    const gotoInput = document.getElementById('gotoInput');
    const gotoError = document.getElementById('gotoError');
    const hexAnnounce = document.getElementById('hexAnnounce');
    const findBtn = document.getElementById('findBtn');
    const findBar = document.getElementById('findBar');
    const findHexInput = document.getElementById('findHexInput');
    const findInfo = document.getElementById('findInfo');
    const findModeSelect = document.getElementById('findMode');
    const hexClipboardStatus = document.getElementById('hexClipboardStatus');

    unitSelect.value = String(unitSize);
    endianSelect.value = endian;
    findModeSelect.value = initialFindMode;
    updateFindPlaceholder();

    function currentPreferences() {
        return { unitSize, endian, findMode: findModeSelect.value };
    }

    function persistPreferences() {
        const preferences = currentPreferences();
        vscode.setState(preferences);
        vscode.postMessage({ command: 'updatePreferences', ...preferences });
    }

    function updateFindPlaceholder() {
        const mode = findModeSelect.value;
        findHexInput.placeholder = mode === 'ascii' ? 'Hello' : mode === 'value' ? '20020000' : '00 00 02 20';
    }

    // 같은 탭을 다시 로드하면 그 탭에서 선택한 설정을 우선한다.
    // 새 탭의 초기값도 보관하되 사용자 변경 전에는 전역 설정을 다시 쓰지 않는다.
    vscode.setState(currentPreferences());

    const totalRowCount = Math.ceil(TOTAL_SIZE / BYTES_PER_ROW);

    // 가상 스크롤 좌표계 — 큰 파일에서는 scaled space, 작은 파일에서는 1:1 (real space).
    const totalContentHeight = totalRowCount * ROW_HEIGHT;
    const scrollScale = totalContentHeight > SAFE_MAX_HEIGHT && SAFE_MAX_HEIGHT > 0
        ? SAFE_MAX_HEIGHT / totalContentHeight
        : 1;
    const scaledRowHeight = ROW_HEIGHT * scrollScale;
    function rowToScrollTop(rowIndex) { return rowIndex * scaledRowHeight; }
    function scrollTopToRow(scrollTop) {
        if (scaledRowHeight <= 0) { return 0; }
        return Math.floor(scrollTop / scaledRowHeight);
    }

    // Virtual scrolling state
    let visibleStartRow = 0;
    let visibleEndRow = 0;
    let renderedStartRow = -1;
    let renderedEndRow = -1;

    function readUnit(offset, size, le) {
        if (offset + size > TOTAL_SIZE) { return null; }
        let val = 0n;
        for (let i = 0; i < size; i++) {
            const b = BigInt(DATA[offset + (le ? i : size - 1 - i)]);
            val = val | (b << BigInt(i * 8));
        }
        return val;
    }

    /** 이 offset 에서 파일 끝까지 남은 바이트 수 (unit 보다 작을 수 있다). */
    function unitBytesAt(offset) {
        return Math.max(0, Math.min(unitSize, TOTAL_SIZE - offset));
    }

    function formatHex(val, digits) {
        return val.toString(16).toUpperCase().padStart(digits, '0');
    }

    function formatAddr(addr) {
        return '0x' + formatHex(addr, 8);
    }

    function unitHexDigits() { return unitSize * 2; }

    function unitsPerRow() { return BYTES_PER_ROW / unitSize; }

    function groupEvery() {
        if (unitSize === 1) { return 4; }
        if (unitSize === 2) { return 2; }
        return 1;
    }

    function buildHeader() {
        const upr = unitsPerRow();
        const ge = groupEvery();
        let html = '<tr><th class="addr-header" scope="col">' + S.addressHeader + '</th>';
        for (let i = 0; i < upr; i++) {
            if (i > 0 && i % ge === 0) {
                html += '<th class="group-sep" aria-hidden="true"></th>';
            }
            const offsetLabel = formatHex(i * unitSize, 2);
            html += '<th scope="col">' + offsetLabel + '</th>';
        }
        html += '<th class="ascii-sep" aria-hidden="true"></th>';
        html += '<th class="ascii-header" scope="col">ASCII</th></tr>';
        hexHead.innerHTML = html;
    }

    function buildRow(row) {
        const upr = unitsPerRow();
        const ge = groupEvery();
        const digits = unitHexDigits();
        const le = endian === 'little';
        const rowOffset = row * BYTES_PER_ROW;
        const rowAddr = BASE_ADDR + rowOffset;

        const tr = document.createElement('tr');
        tr.className = 'hex-row';
        tr.dataset.row = String(row);

        // Address cell
        const addrTd = document.createElement('td');
        addrTd.className = 'addr-cell';
        addrTd.textContent = formatAddr(rowAddr);
        tr.appendChild(addrTd);

        // Hex cells
        for (let i = 0; i < upr; i++) {
            if (i > 0 && i % ge === 0) {
                const sepTd = document.createElement('td');
                sepTd.className = 'group-sep-cell';
                tr.appendChild(sepTd);
            }

            const byteOffset = rowOffset + i * unitSize;
            const td = document.createElement('td');
            td.className = 'hex-cell';

            // 파일 끝의 **불완전한 unit 도 렌더**한다. 예전에는 완전한 unit
            // 에만 셀을 만들어, 18바이트 파일의 4-byte 모드에서 offset 16 이
            // 화면에 없었다. 그 결과 Go to / Find / 키보드가 존재하지 않는
            // 셀을 가리켰고, 이를 clamp 로 막으면 이번엔 요청한 주소를 조용히
            // 다른 주소로 바꾸게 된다. 표현할 수 있는 것을 표현하는 편이
            // 어느 쪽보다 정직하다.
            const availableBytes = unitBytesAt(byteOffset);
            if (availableBytes > 0) {
                // 남은 바이트만으로 읽는다. 완전한 unit 이면 종전과 동일.
                const val = readUnit(byteOffset, availableBytes, le);
                const shownDigits = availableBytes * 2;
                // BigInt 그대로 포맷 — Number() 변환은 8-byte unit에서 2^53
                // 초과 값의 정밀도를 깨뜨린다(M5). toString(16)은 BigInt에서도 동작.
                const text = val !== null
                    ? formatHex(val & BigInt('0x' + 'F'.repeat(shownDigits)), shownDigits)
                    : '';
                // 자리수를 unit 폭에 맞춰 앞을 비운다 — 열 정렬이 흐트러지지
                // 않으면서 "여기는 unit 이 덜 찼다"가 눈에 보인다.
                td.textContent = text.padStart(digits, ' ');
                td.dataset.offset = String(byteOffset);
                if (availableBytes < unitSize) { td.classList.add('partial-unit'); }

                let isGap = true;
                for (let b = 0; b < availableBytes; b++) {
                    if (hasData(byteOffset + b)) { isGap = false; break; }
                }
                if (isGap) { td.classList.add('gap'); }
            } else {
                td.textContent = ' '.repeat(digits);
            }
            tr.appendChild(td);
        }

        // ASCII separator
        const sepTd = document.createElement('td');
        sepTd.className = 'ascii-sep';
        tr.appendChild(sepTd);

        // ASCII cell
        const asciiTd = document.createElement('td');
        asciiTd.className = 'ascii-cell';
        let asciiText = '';
        for (let b = 0; b < BYTES_PER_ROW; b++) {
            const off = rowOffset + b;
            if (off < TOTAL_SIZE) {
                const byte = DATA[off];
                if (!hasData(off)) {
                    asciiText += '·';
                } else if (byte >= 0x20 && byte <= 0x7e) {
                    asciiText += String.fromCharCode(byte);
                } else {
                    asciiText += '.';
                }
            }
        }
        asciiTd.textContent = asciiText;
        asciiTd.dataset.rowOffset = String(rowOffset);
        tr.appendChild(asciiTd);

        return tr;
    }

    function calcVisibleRange() {
        const scrollTop = hexContainer.scrollTop;
        const clientHeight = hexContainer.clientHeight;
        // scaled space → real row 변환. visible row 갯수는 viewport 의 실제 픽셀
        // (clientHeight) 에 맞춰 ROW_HEIGHT 단위로 잡는다 — scaled 일 때 viewport 가
        // scaled space 에서 cover 하는 row 갯수가 늘어나도, DOM 에 그릴 rows 는
        // 실제 화면에 들어오는 만큼만으로 충분.
        const topRow = scrollTopToRow(scrollTop);
        const visibleRowsInViewport = Math.ceil(clientHeight / ROW_HEIGHT);
        const startRow = Math.max(0, topRow - BUFFER_ROWS);
        const endRow = Math.min(totalRowCount, topRow + visibleRowsInViewport + BUFFER_ROWS);
        return { startRow, endRow };
    }

    function renderVisibleRows() {
        const { startRow, endRow } = calcVisibleRange();

        if (startRow === renderedStartRow && endRow === renderedEndRow) { return; }

        visibleStartRow = startRow;
        visibleEndRow = endRow;

        const frag = document.createDocumentFragment();

        // Top spacer row — scaled space (scrollScale=1 인 작은 파일에서는 real space 와 동일).
        if (startRow > 0) {
            const topSpacer = document.createElement('tr');
            const topTd = document.createElement('td');
            topTd.style.height = (startRow * scaledRowHeight) + 'px';
            topTd.style.padding = '0';
            topTd.style.border = 'none';
            topSpacer.appendChild(topTd);
            frag.appendChild(topSpacer);
        }

        // Visible rows
        for (let row = startRow; row < endRow; row++) {
            frag.appendChild(buildRow(row));
        }

        // Bottom spacer row — scaled space.
        const bottomRows = totalRowCount - endRow;
        if (bottomRows > 0) {
            const bottomSpacer = document.createElement('tr');
            const bottomTd = document.createElement('td');
            bottomTd.style.height = (bottomRows * scaledRowHeight) + 'px';
            bottomTd.style.padding = '0';
            bottomTd.style.border = 'none';
            bottomSpacer.appendChild(bottomTd);
            frag.appendChild(bottomSpacer);
        }

        hexBody.innerHTML = '';
        hexBody.appendChild(frag);

        renderedStartRow = startRow;
        renderedEndRow = endRow;

        applySelectionToVisible();
        applyFindHighlightsToVisible();
    }

    function render() {
        buildHeader();
        renderedStartRow = -1;
        renderedEndRow = -1;
        renderVisibleRows();
    }

    let scrollRaf = 0;
    hexContainer.addEventListener('scroll', () => {
        if (scrollRaf) { return; }
        scrollRaf = requestAnimationFrame(() => {
            scrollRaf = 0;
            renderVisibleRows();
        });
    });

    function applySelectionToVisible() {
        if (selectedOffset < 0) { return; }
        const endOff = selectedEndOffset >= 0 ? selectedEndOffset : selectedOffset;
        const minOff = Math.min(selectedOffset, endOff);
        const maxOff = Math.max(selectedOffset, endOff);

        // unit > 1 일 때 셀의 data-offset 은 unit-aligned 이고 셀 하나가 unitSize bytes 를
        // 표현하므로, [cellOffset, cellOffset+unitSize-1] vs [minOff, maxOff] overlap 판정.
        // hexCellOverlapsSelection (TS export) 와 동일 로직 — 단위 테스트로 보증됨.
        hexBody.querySelectorAll('.hex-cell[data-offset]').forEach(el => {
            const off = parseInt(el.dataset.offset, 10);
            const cellEnd = off + unitSize - 1;
            if (cellEnd >= minOff && off <= maxOff) {
                el.classList.add('selected');
            }
        });
    }

    function updateSelection() {
        document.querySelectorAll('.hex-cell.selected, .ascii-cell.selected').forEach(el => el.classList.remove('selected'));
        hexClipboardStatus.textContent = '';
        if (selectedOffset < 0) {
            statusBar.textContent = S.statusHint;
            hexAnnounce.textContent = '';
            return;
        }
        applySelectionToVisible();
        const endOff = selectedEndOffset >= 0 ? selectedEndOffset : selectedOffset;
        updateStatusBar(Math.min(selectedOffset, endOff), Math.max(selectedOffset, endOff));
    }

    function updateStatusBar(minOff, maxOff) {
        const le = endian === 'little';
        const addr = BASE_ADDR + minOff;
        const selSize = maxOff - minOff + 1;
        const dataSpan = selSize;
        const selectionHasData = dataSpan > 0 && hasDataRange(minOff, dataSpan);
        let html = '<span>' + S.statusOffset + ': 0x' + formatHex(minOff, 8) + '</span>';
        html += '<span>' + S.statusAddress + ': ' + formatAddr(addr) + '</span>';
        // 스크린리더에는 주소와 첫 값만 짧게 알린다(상태 표시줄 전체를 매번 읽히지 않는다).
        let announce = formatAddr(addr) + ': ';

        if (!selectionHasData) {
            html += '<span>' + S.statusValue + ': ' + S.statusNoData + '</span>';
            announce += S.statusNoData;
        } else {
            announce += '0x' + formatHex(DATA[minOff], 2);
            if (selSize === 1) {
                const b = DATA[minOff];
                html += '<span>' + S.statusValue + ': 0x' + formatHex(b, 2) + ' (' + b + ')</span>';
            }
            if (selSize >= 1 && hasDataRange(minOff, 1)) {
                const u8 = DATA[minOff];
                html += '<span>u8: ' + u8 + '</span>';
            }
            if (selSize >= 2 && minOff + 2 <= TOTAL_SIZE && hasDataRange(minOff, 2)) {
                const v = Number(readUnit(minOff, 2, le));
                html += '<span>u16: 0x' + formatHex(v, 4) + ' (' + v + ')</span>';
            }
            if (selSize >= 4 && minOff + 4 <= TOTAL_SIZE && hasDataRange(minOff, 4)) {
                const v = Number(readUnit(minOff, 4, le));
                html += '<span>u32: 0x' + formatHex(v, 8) + ' (' + v + ')</span>';
            }
        }
        if (selSize > 1) {
            html += '<span>' + fmt(S.statusSelected, { n: selSize }) + '</span>';
            announce += ', ' + fmt(S.statusSelected, { n: selSize });
        }
        statusBar.innerHTML = html;
        hexAnnounce.textContent = announce;
    }

    function selectByteRange(start, end, focus = start) {
        selectedOffset = start;
        selectedEndOffset = end;
        selectionAnchorStart = start;
        selectionAnchorEnd = Math.min(end, start + unitSize - 1);
        selectionFocusOffset = focus;
    }

    function selectUnit(offset, extend) {
        const end = Math.min(offset + unitSize - 1, TOTAL_SIZE - 1);
        if (extend && selectionAnchorStart >= 0) {
            selectedOffset = Math.min(selectionAnchorStart, offset);
            selectedEndOffset = Math.max(selectionAnchorEnd, end);
            selectionFocusOffset = offset;
        } else {
            selectByteRange(offset, end);
        }
    }

    // 마우스 드래그로 범위를 선택한다. 누른 셀이 기준점이고, 끄는 동안 지나는 셀까지 넓힌다.
    // 누를 때 이미 선택을 처리하므로 뒤따르는 click은 건너뛴다(드래그 범위를 한 칸으로 되돌리지 않게).
    let dragSelecting = false;
    let skipNextClick = false;
    let dragLastOffset = -1;
    hexBody.addEventListener('mousedown', (e) => {
        if (e.button !== 0) { return; }
        const cell = e.target.closest('.hex-cell[data-offset]');
        if (!cell) { return; }
        e.preventDefault();
        const off = parseInt(cell.dataset.offset, 10);
        hexContainer.focus({ preventScroll: true });
        selectUnit(off, e.shiftKey);
        updateSelection();
        dragSelecting = true;
        skipNextClick = true;
        dragLastOffset = off;
    });
    hexBody.addEventListener('mousemove', (e) => {
        if (!dragSelecting) { return; }
        if ((e.buttons & 1) === 0) {
            dragSelecting = false;
            return;
        }
        const cell = e.target.closest('.hex-cell[data-offset]');
        if (!cell) { return; }
        const off = parseInt(cell.dataset.offset, 10);
        if (off === dragLastOffset) { return; }
        dragLastOffset = off;
        selectUnit(off, true);
        updateSelection();
    });
    window.addEventListener('mouseup', () => {
        dragSelecting = false;
        // 표 밖에서 버튼을 놓으면 click이 오지 않는다. 뒤따르는 click은 mouseup 직후 같은
        // 작업 안에 오므로, 그다음 차례에 건너뛰기 표시를 지운다.
        setTimeout(() => { skipNextClick = false; }, 0);
    });

    // Click handler on hex cells (마우스 없이 click만 오는 보조 기술 경로)
    hexBody.addEventListener('click', (e) => {
        if (skipNextClick) {
            skipNextClick = false;
            return;
        }
        const cell = e.target.closest('.hex-cell[data-offset]');
        if (!cell) { return; }
        const off = parseInt(cell.dataset.offset, 10);
        hexContainer.focus({ preventScroll: true });
        selectUnit(off, e.shiftKey);
        updateSelection();
    });

    // 키보드 선택. 클릭 전용이라 마우스 없이는 어떤 바이트도 검사할 수 없었다
    // — 표를 읽을 수는 있으나 뷰어의 본래 용도인 "값 확인"이 불가능했다.
    hexContainer.addEventListener('keydown', (e) => {
        // Go to 입력 등 컨테이너 안의 폼 요소에서 누른 키는 그쪽 것이다.
        const tag = e.target && e.target.tagName;
        if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') { return; }

        const perRow = BYTES_PER_ROW;
        let delta = 0;
        switch (e.key) {
            case 'ArrowLeft':  delta = -unitSize; break;
            case 'ArrowRight': delta = unitSize; break;
            case 'ArrowUp':    delta = -perRow; break;
            case 'ArrowDown':  delta = perRow; break;
            case 'PageUp':     delta = -perRow * 16; break;
            case 'PageDown':   delta = perRow * 16; break;
            case 'Home':
            case 'End':
                break;
            default:
                return;
        }
        e.preventDefault();

        // 파일 끝의 부분 unit도 선택할 수 있고, 빈 파일에는 선택할 셀이 없다.
        const lastUnitStart = lastSelectableOffset();
        if (lastUnitStart < 0) { return; }

        // 아직 아무것도 고르지 않았으면 첫 바이트에서 시작한다.
        const current = selectionFocusOffset >= 0 ? selectionFocusOffset : 0;
        let next;
        if (e.key === 'Home') {
            next = 0;
        } else if (e.key === 'End') {
            next = lastUnitStart;
        } else {
            next = current + delta;
        }
        next = Math.max(0, Math.min(next, lastUnitStart));
        next = Math.floor(next / unitSize) * unitSize;

        if (e.shiftKey && selectedOffset >= 0) {
            // 시작점을 고정한 채 끝점만 옮긴다 — Shift+클릭과 같은 의미.
            selectUnit(next, true);
            updateSelection();
            const cell = hexBody.querySelector('.hex-cell[data-offset="' + next + '"]');
            if (cell && typeof cell.scrollIntoView === 'function') {
                cell.scrollIntoView({ block: 'nearest' });
            } else {
                scrollToRow(Math.floor(next / perRow));
            }
        } else {
            // jumpToOffset이 선택 갱신 · 스크롤 · 재렌더를 모두 처리한다.
            jumpToOffset(next);
        }
    });

    // Unit size change
    unitSelect.addEventListener('change', () => {
        unitSize = parseInt(unitSelect.value, 10);
        persistPreferences();
        selectedOffset = -1;
        selectedEndOffset = -1;
        selectionAnchorStart = -1;
        selectionAnchorEnd = -1;
        selectionFocusOffset = -1;
        render();
        updateSelection();
    });

    // Endian change
    endianSelect.addEventListener('change', () => {
        endian = endianSelect.value;
        persistPreferences();
        render();
        updateSelection();
        if (findBar.classList.contains('visible') && document.getElementById('findMode').value === 'value') {
            void doFind();
        }
    });

    // Go to address
    function scrollToRow(rowIndex) {
        // scaled space 의 좌표로 환산해 scrollTop 을 잡는다 (작은 파일은 scale=1 이라 그대로).
        const targetTop = rowToScrollTop(rowIndex);
        const containerHeight = hexContainer.clientHeight;
        hexContainer.scrollTop = Math.max(0, targetTop - containerHeight / 2);
        renderVisibleRows();
    }

    /**
     * 선택 가능한 마지막 offset — 마지막 unit 셀의 시작.
     *
     * 이제 불완전한 unit 도 렌더하므로(unitBytesAt 참조) 파일 안의 모든
     * unit 경계에 셀이 존재한다. 따라서 이 값은 "화면에 없는 곳"을 걸러내는
     * 용도가 아니라, 키보드 이동이 파일 끝을 넘지 않게 하는 상한일 뿐이다.
     *
     * 0.6.36 초안에서는 여기서 **마지막 완전한 unit** 을 돌려주고
     * jumpToOffset 이 입력을 그 값으로 clamp 했는데, 그러면 "Go to 17" 이
     * 조용히 12 로 바뀌고 Find 도 같은 함수를 타므로 끝부분 검색 결과가 엉뚱한
     * 위치를 가리켰다 — 존재하지 않는 셀을 고르는 것보다 나쁜 동작이었다.
     */
    function lastSelectableOffset() {
        if (TOTAL_SIZE <= 0) { return -1; }
        return Math.floor((TOTAL_SIZE - 1) / unitSize) * unitSize;
    }

    function jumpToOffset(offset, endOffset = Math.min(offset + unitSize - 1, TOTAL_SIZE - 1), focus = offset) {
        if (typeof offset !== 'number' || offset < 0 || offset >= TOTAL_SIZE) { return; }
        // 요청한 주소를 바꾸지 않는다. 파일 안의 주소면 그 주소를 담은 unit
        // 셀이 반드시 존재하므로(불완전한 unit 도 렌더된다) 정렬만 하면 된다.
        const rowIndex = Math.floor(offset / BYTES_PER_ROW);
        selectByteRange(offset, endOffset, focus);
        // 좁은 창에서는 선택 정보가 줄바꿈되어 표시 영역이 줄어든다.
        // 최종 상태바 높이를 반영한 뒤 스크롤해야 선택 셀이 가려지지 않는다.
        updateSelection();
        // scrollToRow 가 scrollTop 을 중앙으로 맞추고 renderVisibleRows() 까지 호출한다.
        scrollToRow(rowIndex);
        // 다음 frame: scrollIntoView 로 미세 보정(block: 'nearest' 라 이미 중앙인 row 는 안 움직임) →
        // 그 결과 scroll 위치 변화를 반영해 마지막에 render/select/highlight 를 한 번 더 실행.
        requestAnimationFrame(() => {
            // unit-aligned 좌표만 cell 의 data-offset 으로 존재 — Goto 0x123 + 4-byte unit 처럼
            // unaligned 입력일 때 그 byte 를 포함하는 셀(0x120) 을 찾도록 정렬해서 조회한다.
            const alignedOffset = Math.floor(offset / unitSize) * unitSize;
            const cell = hexBody.querySelector('.hex-cell[data-offset="' + alignedOffset + '"]');
            if (cell && typeof cell.scrollIntoView === 'function') {
                cell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }
            renderVisibleRows();
            updateSelection();
            applyFindHighlightsToVisible();
        });
    }

    // src/hexViewer.ts 의 parseHexViewerGoToOffset 를 그대로 주입해 단일 출처를 유지한다.
    // (TS 함수가 외부 식별자에 의존하지 않는 self-contained pure 함수라는 전제를 깨면 webview 가 깨진다.)
    const parseGoToOffset = (${parseHexViewerGoToOffset.toString()});

    function goToAddress() {
        const rawInput = gotoInput.value;
        // 빈 입력은 사용자가 의도하지 않은 키누름일 수 있어 silent 무시 — 오류는 띄우지 않는다.
        if (!rawInput.trim()) { return; }
        const result = parseGoToOffset(rawInput, BASE_ADDR, TOTAL_SIZE);
        if (result.kind === 'ok') {
            clearGotoError();
            jumpToOffset(result.offset);
            return;
        }
        if (result.kind === 'invalid-format') {
            showGotoError(S.gotoInvalidFormat);
        } else if (result.kind === 'out-of-range') {
            showGotoError(fmt(S.gotoOutOfRange, {
                offset: result.maxOffset + ' (0x' + result.maxOffset.toString(16).toUpperCase() + ')',
                address: '0x' + result.maxAddress.toString(16).toUpperCase(),
            }));
        }
    }

    function showGotoError(message) {
        gotoError.textContent = message;
        gotoInput.setAttribute('aria-invalid', 'true');
        gotoInput.setAttribute('aria-describedby', 'gotoError');
    }

    function clearGotoError() {
        if (!gotoError.textContent) { return; }
        gotoError.textContent = '';
        gotoInput.removeAttribute('aria-invalid');
        gotoInput.removeAttribute('aria-describedby');
    }
    gotoInput.addEventListener('input', clearGotoError);

    document.getElementById('gotoBtn').addEventListener('click', goToAddress);
    gotoInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            goToAddress();
        }
    });

    // Find
    let findReturnFocus = null;
    function openFind() {
        // 이미 열려 있으면 VS Code 찾기처럼 입력칸으로 돌아가 내용을 선택한다(닫지 않는다).
        if (!findBar.classList.contains('visible')) {
            const active = document.activeElement;
            findReturnFocus = active instanceof HTMLElement && active !== document.body && !findBar.contains(active)
                ? active : hexContainer;
            findBar.classList.add('visible');
            findBtn.setAttribute('aria-expanded', 'true');
        }
        findHexInput.focus();
        findHexInput.select();
    }

    function toggleFind() {
        if (findBar.classList.contains('visible')) {
            closeFind();
        } else {
            openFind();
        }
    }

    function hexDigitsToBytes(digits) {
        const bytes = [];
        for (let i = 0; i < digits.length; i += 2) {
            bytes.push(parseInt(digits.substring(i, i + 2), 16));
        }
        return bytes;
    }

    // 바이트열: 공백·쉼표·콜론·하이픈으로 나눈 토큰마다 0x 접두사를 뗀다. 예전에는 16진수가
    // 아닌 문자만 지워 '0x20 0x00'이 '02 00 00'이 됐다. 한 자리 토큰과 0x 토큰은 앞에 0을 채운다.
    // 잘못된 입력은 undefined(안내 표시), 빈 입력은 null이다.
    function parseFindBytes(input) {
        const tokens = input.trim().split(/[\\s,:;-]+/).filter(token => token.length > 0);
        if (tokens.length === 0) { return null; }
        let digits = '';
        for (const token of tokens) {
            const prefixed = /^0[xX]/.test(token);
            const body = prefixed ? token.slice(2) : token;
            if (!/^[0-9a-fA-F]+$/.test(body)) { return undefined; }
            if (body.length % 2 !== 0) {
                if (!prefixed && body.length !== 1) { return undefined; }
                digits += '0' + body;
            } else {
                digits += body;
            }
        }
        return hexDigitsToBytes(digits);
    }

    // 값: 하나의 16진 값(0x 접두사, 자릿수 구분자 ' _ 공백 허용 — '2002 0000' 붙여넣기). 홀수 자리는 앞에 0을 채운다.
    function parseFindValue(input) {
        const body = input.trim().replace(/^0[xX]/, '').replace(/['_\\s]/g, '');
        if (body.length === 0) { return null; }
        if (!/^[0-9a-fA-F]+$/.test(body)) { return undefined; }
        const bytes = hexDigitsToBytes(body.length % 2 === 0 ? body : '0' + body);
        if (endian === 'little') {
            bytes.reverse();
        }
        return bytes;
    }

    function parseFindAscii(input) {
        if (input.length === 0) { return null; }
        const bytes = [];
        for (let i = 0; i < input.length; i++) {
            const code = input.charCodeAt(i);
            if (code > 0x7F) { return null; }
            bytes.push(code);
        }
        return bytes;
    }

    function getFindBytes() {
        const mode = document.getElementById('findMode').value;
        if (mode === 'value') {
            return parseFindValue(findHexInput.value);
        }
        if (mode === 'ascii') {
            return parseFindAscii(findHexInput.value);
        }
        return parseFindBytes(findHexInput.value);
    }

    // 매치 수 상한 — 무제한 수집은 한 바이트 패턴 검색 등에서 수백만 개의
    // 매치를 만들고 하이라이트 루프까지 함께 무너뜨린다(M11).
    const FIND_MAX_MATCHES = 10000;
    let findGeneration = 0;

    function findCountLabel() {
        return findMatches.length >= FIND_MAX_MATCHES
            ? FIND_MAX_MATCHES.toLocaleString() + '+'
            : String(findMatches.length);
    }

    async function doFind(direction = 1) {
        const generation = ++findGeneration;
        findMatches = [];
        findCurrentIdx = -1;
        // HTML 템플릿에는 역슬래시를 보존한다. 실제 NUL은 HTML 파서가
        // U+FFFD로 바꿔 정규식 범위가 뒤집히고 웹뷰 초기화 전체를 중단시킨다.
        if (document.getElementById('findMode').value === 'ascii'
            && /[^\\x00-\\x7F]/.test(findHexInput.value)) {
            findInfo.textContent = S.findAsciiOnly;
            applyFindHighlightsToVisible();
            return;
        }
        const bytes = getFindBytes();
        if (bytes === undefined) {
            findInfo.textContent = S.findInvalidHex;
            applyFindHighlightsToVisible();
            return;
        }
        if (!bytes || bytes.length === 0) {
            findInfo.textContent = '';
            applyFindHighlightsToVisible();
            return;
        }
        findInfo.textContent = S.finding;
        // KMP는 긴 공통 접두사를 다시 비교하지 않아 파일+검색어 길이에
        // 비례한다. 접두사 표를 만드는 동안에도 취소와 새 검색을 처리한다.
        const matches = [];
        if (bytes.length <= TOTAL_SIZE) {
            const prefix = new Uint32Array(bytes.length);
            let work = 0;
            for (let i = 1, matched = 0; i < bytes.length; i++) {
                while (matched > 0 && bytes[i] !== bytes[matched]) {
                    matched = prefix[matched - 1];
                    if ((++work & 0x3FFF) === 0) {
                        await new Promise(resolve => setTimeout(resolve, 0));
                        if (generation !== findGeneration) { return; }
                    }
                }
                if (bytes[i] === bytes[matched]) { matched++; }
                prefix[i] = matched;
                if ((++work & 0x3FFF) === 0) {
                    await new Promise(resolve => setTimeout(resolve, 0));
                    if (generation !== findGeneration) { return; }
                }
            }
            for (let i = 0, matched = 0; i < TOTAL_SIZE; i++) {
                if (!hasData(i)) {
                    matched = 0;
                } else {
                    while (matched > 0 && DATA[i] !== bytes[matched]) {
                        matched = prefix[matched - 1];
                        if ((++work & 0x3FFF) === 0) {
                            await new Promise(resolve => setTimeout(resolve, 0));
                            if (generation !== findGeneration) { return; }
                        }
                    }
                    if (DATA[i] === bytes[matched]) { matched++; }
                    if (matched === bytes.length) {
                        matches.push(i - bytes.length + 1);
                        if (matches.length >= FIND_MAX_MATCHES) { break; }
                        matched = prefix[matched - 1];
                    }
                }
                if ((++work & 0x3FFF) === 0) {
                    await new Promise(resolve => setTimeout(resolve, 0));
                    if (generation !== findGeneration) { return; }
                }
            }
        }
        if (generation !== findGeneration) { return; }
        findMatches = matches;
        if (findMatches.length > 0) {
            findCurrentIdx = direction < 0 ? findMatches.length - 1 : 0;
            goToFindMatch();
        } else {
            findInfo.textContent = S.findNoMatches;
        }
        applyFindHighlightsToVisible();
    }

    function goToFindMatch() {
        if (findCurrentIdx < 0 || findCurrentIdx >= findMatches.length) { return; }
        const offset = findMatches[findCurrentIdx];
        findInfo.textContent = (findCurrentIdx + 1) + ' / ' + findCountLabel();
        const bytes = getFindBytes();
        if (!bytes) { return; }
        jumpToOffset(offset, offset + bytes.length - 1);
    }

    function applyFindHighlightsToVisible() {
        document.querySelectorAll('.hex-cell.find-highlight, .hex-cell.find-current').forEach(el => {
            el.classList.remove('find-highlight', 'find-current');
        });
        if (findMatches.length === 0) { return; }

        const bytes = getFindBytes();
        if (!bytes) { return; }

        // Build sets only for visible range
        const visStartOff = visibleStartRow * BYTES_PER_ROW;
        const visEndOff = visibleEndRow * BYTES_PER_ROW;

        const matchSet = new Set();
        const currentSet = new Set();
        // Matches are sorted. Merge their visible portions so overlapping long
        // patterns never revisit the same cell thousands of times.
        let coveredUntil = visStartOff;
        for (let mi = 0; mi < findMatches.length; mi++) {
            const mOff = findMatches[mi];
            if (mOff >= visEndOff) { break; }
            const end = Math.min(mOff + bytes.length, visEndOff, TOTAL_SIZE);
            const start = Math.max(Math.floor(mOff / unitSize) * unitSize, coveredUntil);
            for (let off = start; off < end; off += unitSize) {
                matchSet.add(off);
            }
            coveredUntil = Math.max(coveredUntil, Math.ceil(end / unitSize) * unitSize);
        }
        if (findCurrentIdx >= 0 && findCurrentIdx < findMatches.length) {
            const currentOff = findMatches[findCurrentIdx];
            const start = Math.max(Math.floor(currentOff / unitSize) * unitSize, visStartOff);
            const end = Math.min(currentOff + bytes.length, visEndOff, TOTAL_SIZE);
            for (let off = start; off < end; off += unitSize) { currentSet.add(off); }
        }

        hexBody.querySelectorAll('.hex-cell[data-offset]').forEach(el => {
            const off = parseInt(el.dataset.offset, 10);
            if (currentSet.has(off)) {
                el.classList.add('find-current');
            } else if (matchSet.has(off)) {
                el.classList.add('find-highlight');
            }
        });
    }

    findBtn.addEventListener('click', toggleFind);
    function closeFind() {
        clearTimeout(findDebounceTimer);
        findGeneration++;
        findBar.classList.remove('visible');
        findBtn.setAttribute('aria-expanded', 'false');
        findMatches = [];
        findCurrentIdx = -1;
        findInfo.textContent = '';
        applyFindHighlightsToVisible();
        const target = findReturnFocus?.isConnected ? findReturnFocus : hexContainer;
        target.focus();
        findReturnFocus = null;
    }
    document.getElementById('findClose').addEventListener('click', closeFind);
    // 키 입력마다 전체 데이터를 스캔하면 대용량 파일에서 웹뷰가 수 초씩
    // 멈춘다(M11) — memoryMapViewer의 searchTimeout 패턴과 동일한 디바운스.
    let findDebounceTimer;
    findHexInput.addEventListener('input', () => {
        clearTimeout(findDebounceTimer);
        // Invalidate active work immediately, before the next debounce fires.
        findGeneration++;
        findMatches = [];
        findCurrentIdx = -1;
        findInfo.textContent = '';
        applyFindHighlightsToVisible();
        findDebounceTimer = setTimeout(doFind, 250);
    });
    findModeSelect.addEventListener('change', () => {
        updateFindPlaceholder();
        persistPreferences();
        doFind();
    });
    function moveFind(direction) {
        clearTimeout(findDebounceTimer);
        if (findMatches.length === 0) {
            void doFind(direction);
            return;
        }
        findCurrentIdx = (findCurrentIdx + direction + findMatches.length) % findMatches.length;
        goToFindMatch();
    }
    document.getElementById('findNext').addEventListener('click', () => moveFind(1));
    document.getElementById('findPrev').addEventListener('click', () => moveFind(-1));
    findHexInput.addEventListener('keydown', (e) => {
        if (e.isComposing || e.key !== 'Enter') { return; }
        e.preventDefault();
        moveFind(e.shiftKey ? -1 : 1);
    });
    findBar.addEventListener('keydown', (e) => {
        if (e.isComposing || e.key !== 'Escape') { return; }
        e.preventDefault();
        e.stopPropagation();
        closeFind();
    });

    function buildCopyText(minOff, maxOff) {
        const le = endian === 'little';
        const parts = [];
        for (let off = minOff; off < maxOff && off < TOTAL_SIZE; off += unitSize) {
            // 파일 끝과 선택 끝점에서 모두 멈춘다. 비정렬 symbol이나 짧은 검색
            // 결과가 unit 중간에서 끝나도 선택 밖의 바이트를 덧붙이지 않는다.
            const available = Math.min(unitBytesAt(off), maxOff - off);
            if (available <= 0) { break; }
            const val = readUnit(off, available, le);
            if (val !== null) {
                const shownDigits = available * 2;
                // BigInt 그대로 포맷 — Number() 변환은 2^53 초과 값을 깨뜨린다(M5)
                parts.push(formatHex(val & BigInt('0x' + 'F'.repeat(shownDigits)), shownDigits));
            }
        }
        return parts.join(' ');
    }

    function getSelectionRange() {
        if (selectedOffset < 0) { return undefined; }
        const endOff = selectedEndOffset >= 0 ? selectedEndOffset : selectedOffset;
        const start = Math.min(selectedOffset, endOff);
        const end = Math.max(selectedOffset, endOff) + 1;
        return end > DATA.length ? undefined : { start, end };
    }

    /** 원본 바이트로 옮길 범위. 빈 주소는 바이트로 표현할 수 없으므로 거부한다. */
    function getCopyRange() {
        const range = getSelectionRange();
        if (!range) { return undefined; }
        const { start, end } = range;
        if (!hasDataRange(start, end - start)) {
            hexClipboardStatus.textContent = S.hexClipboardGap;
            return undefined;
        }
        return { start, end };
    }

    function buildRawHex(start, end) {
        const parts = new Array(end - start);
        for (let off = start; off < end; off++) {
            parts[off - start] = DATA[off].toString(16).padStart(2, '0');
        }
        return parts.join('').toUpperCase();
    }

    const isEditable = element => element instanceof Element
        && (element.matches('input, textarea') || element.isContentEditable);
    const gridHasFocus = () => document.activeElement === hexContainer || hexContainer.contains(document.activeElement);

    /** 화면에 보이는 Unit/Endian 값 텍스트와, 원본 바이트로 되살릴 수 있으면 그 Hex. */
    function buildDisplayCopy(range) {
        const { start, end } = range;
        const canRestore = end - start <= CLIPBOARD_MAX_BYTES && hasDataRange(start, end - start);
        return { text: buildCopyText(start, end), hex: canRestore ? buildRawHex(start, end) : undefined };
    }

    // Ctrl/Cmd+C는 화면에 보이는 값 그대로 복사한다. 빈 주소도 화면처럼 채움값으로 들어간다.
    // 확장에는 무엇을 복사했는지 알려, 이 텍스트로 "클립보드에서 Hex 열기"를 하면 원본
    // 바이트와 표시 단위·엔디안을 그대로 되살린다.
    document.addEventListener('copy', (e) => {
        if (!e.clipboardData || isEditable(e.target) || isEditable(document.activeElement)) { return; }
        const sel = window.getSelection();
        if (sel && sel.toString().length > 0) { return; }
        if (!gridHasFocus()) { return; }
        const range = getSelectionRange();
        if (!range) { return; }
        const copied = buildDisplayCopy(range);
        e.clipboardData.setData('text/plain', copied.text);
        e.preventDefault();
        vscode.postMessage({ command: 'rememberHexCopy', text: copied.text, hex: copied.hex, unitSize, endian });
    });

    function copyDisplaySelection() {
        const range = getSelectionRange();
        if (!range) { return; }
        const copied = buildDisplayCopy(range);
        vscode.postMessage({ command: 'copyDisplayText', text: copied.text, hex: copied.hex, unitSize, endian });
    }

    function copyRawSelection() {
        const range = getCopyRange();
        if (!range) { return; }
        const { start, end } = range;
        if (end - start > CLIPBOARD_MAX_BYTES) {
            hexClipboardStatus.textContent = S.hexClipboardTooLarge;
            return;
        }
        vscode.postMessage({ command: 'copyHexBytes', hex: buildRawHex(start, end), unitSize, endian });
    }

    // 우클릭 메뉴는 VS Code가 그린다(webview/context). 메뉴 명령은 어느 웹뷰에서 열렸는지
    // 알려 주지 않으므로 메뉴가 열리기 전에 확장에 알린다. 선택 밖의 바이트를 우클릭하면
    // 일반 편집기처럼 그 바이트를 먼저 선택한다.
    hexContainer.addEventListener('contextmenu', (e) => {
        const cell = e.target instanceof Element ? e.target.closest('.hex-cell[data-offset]') : null;
        if (cell) {
            const off = parseInt(cell.dataset.offset, 10);
            const range = getSelectionRange();
            if (!range || off < range.start || off >= range.end) {
                hexContainer.focus({ preventScroll: true });
                selectUnit(off, false);
                updateSelection();
            }
        }
        vscode.postMessage({ command: 'hexContextMenu' });
    });

    document.getElementById('saveClipboardBinary')?.addEventListener('click', () => {
        vscode.postMessage({ command: 'saveClipboardBinary' });
    });

    // Ctrl+F
    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
            e.preventDefault();
            openFind();
        } else if (e.key === 'Escape' && !e.isComposing && findBar.classList.contains('visible') && !findBar.contains(e.target)) {
            // 찾기 막대 밖(바이트 표 등)에 포커스가 있어도 Esc 한 번으로 찾기를 닫는다.
            e.preventDefault();
            closeFind();
        }
    });

    // --- 데이터 도착을 기다린다 ---
    //
    // HTML 에 Base64 로 박아 넣던 것을 postMessage 로 바꿨으므로, 첫 렌더는
    // 데이터가 온 뒤에 한다. 그 사이에는 "불러오는 중"을 보여 준다 — 빈 표를
    // 그대로 두면 사용자가 "파일이 비었나"로 읽는다.
    const loadingEl = document.getElementById('hexLoading');
    let dataArrived = false;

    const rangeStaleEl = document.getElementById('hexRangeStale');
    const rangeRefreshBtn = document.getElementById('hexRangeRefresh');
    if (rangeRefreshBtn) {
        rangeRefreshBtn.addEventListener('click', () => vscode.postMessage({ command: 'refreshRangeSource' }));
    }

    window.addEventListener('message', (event) => {
        const msg = event.data;
        if (msg?.command === 'hexSourceChanged') {
            if (rangeStaleEl) { rangeStaleEl.hidden = false; }
            return;
        }
        if (msg?.command === 'hexClipboardCopied') {
            hexClipboardStatus.textContent = msg.mode === 'raw' ? S.hexClipboardCopied : S.hexClipboardDisplayCopied;
            return;
        }
        if (msg?.command === 'hexCopyRequest') {
            if (msg.mode === 'raw') { copyRawSelection(); } else { copyDisplaySelection(); }
            return;
        }
        if (
            !msg || msg.command !== 'hexData'
            || (EXPECTED_DELIVERY_ID !== null && msg.deliveryId !== EXPECTED_DELIVERY_ID)
        ) { return; }
        // 구조화 복제로 온 Uint8Array 를 그대로 쓴다 — 복사하지 않는다.
        DATA = msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
        if (msg.gap) {
            GAP_BITMAP = msg.gap instanceof Uint8Array ? msg.gap : new Uint8Array(msg.gap);
        }
        dataArrived = true;
        if (loadingEl) { loadingEl.style.display = 'none'; }
        render();
        const initial = msg.initialSelection;
        if (
            initial && Number.isSafeInteger(initial.startOffset) && Number.isSafeInteger(initial.endOffset)
            && initial.startOffset >= 0 && initial.endOffset >= initial.startOffset
            && initial.endOffset < TOTAL_SIZE
        ) {
            // 가상 스크롤은 Go-to 경로를 재사용하되 symbol/section의 정확한 byte
            // 끝점을 넘기고, 키보드 범위 확장은 마지막 선택 바이트에서 이어 간다.
            jumpToOffset(initial.startOffset, initial.endOffset, initial.endOffset);
        }
        if (typeof msg.deliveryId === 'string') {
            vscode.postMessage({ command: 'dataReceived', deliveryId: msg.deliveryId });
        }
    });

    // **리스너를 건 뒤에** 준비됐다고 알린다 (0.6.47).
    //
    // 예전에는 호스트가 HTML 을 넣자마자 데이터를 보냈다. 그 시점에는 이
    // 문서의 스크립트가 아직 돌지 않았을 수 있고, 그러면 메시지가 유실된 채
    // 15초 뒤 "불러오지 못했습니다" 만 남았다 — 재시도도 없었다. 코드 주석은
    // "VS Code 가 큐잉하므로 유실되지 않는다" 고 단언했지만 API 문서는 그런
    // 보장을 하지 않는다. 이제 이 신호를 받은 뒤에 보낸다.
    vscode.postMessage({ command: 'ready' });

    // 데이터가 끝내 오지 않는 경우(호스트 오류 등) 무한 "불러오는 중"에
    // 갇히지 않도록, 잠시 뒤 안내 문구를 바꾼다.
    setTimeout(() => {
        if (!dataArrived && loadingEl) { loadingEl.textContent = S.loadFailed; }
    }, 15000);
})();
</script>
</body>
</html>`;
}

export class HexEditorProvider implements vscode.CustomReadonlyEditorProvider {
    private readonly parsedDocuments = new WeakMap<vscode.CustomDocument, { stamp: string; result: Promise<HexParseResult> }>();
    private readonly disposedDocuments = new WeakSet<vscode.CustomDocument>();

    constructor(private context: vscode.ExtensionContext, private recordHistory?: HexViewerHistoryRecorder) {}

    openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
        const document = {
            uri,
            dispose: () => {
                this.parsedDocuments.delete(document);
                this.disposedDocuments.add(document);
            },
        };
        return document;
    }

    resolveCustomEditor(
        document: vscode.CustomDocument,
        webviewPanel: vscode.WebviewPanel
    ): Thenable<void> {
        let disposed = false;
        let handshake: HexWebviewHandshake | undefined;
        webviewPanel.onDidDispose(() => {
            disposed = true;
            handshake?.dispose();
        });
        return withHexViewerAnalysisProgress(document.uri.fsPath, async () => {
            if (disposed || this.disposedDocuments.has(document)) { return; }
            handshake = await this.resolveCustomEditorNow(document, webviewPanel,
                () => !disposed && !this.disposedDocuments.has(document));
            if (disposed) { handshake?.dispose(); }
        });
    }

    private async resolveCustomEditorNow(
        document: vscode.CustomDocument,
        webviewPanel: vscode.WebviewPanel,
        isCurrent: () => boolean
    ): Promise<HexWebviewHandshake | undefined> {
        webviewPanel.webview.options = { enableScripts: true, localResourceRoots: [] };
        const filePath = document.uri.fsPath;
        const fileName = path.basename(filePath);

        let stat: fs.Stats;
        try {
            stat = await fs.promises.stat(filePath);
        } catch (e: any) {
            const msg = t(`파일을 읽을 수 없습니다: ${e.message}`, `Cannot read file: ${e.message}`);
            webviewPanel.webview.html = buildErrorHtml(webviewPanel.webview, msg, 'error');
            vscode.window.showErrorMessage(plainNotificationText(msg));
            return;
        }

        if (stat.size > HEX_VIEWER_MAX_FILE_SIZE) {
            const msg = t(
                `파일 크기(${formatFileSize(stat.size)})가 Hex Viewer 처리 한도(${formatFileSize(HEX_VIEWER_MAX_FILE_SIZE)})를 초과합니다. 대용량 파일은 외부 Hex Editor를 사용해 주세요.`,
                `File size (${formatFileSize(stat.size)}) exceeds the Hex Viewer limit (${formatFileSize(HEX_VIEWER_MAX_FILE_SIZE)}). Please use an external hex editor for large files.`
            );
            webviewPanel.webview.html = buildErrorHtml(webviewPanel.webview, msg, 'error');
            vscode.window.showErrorMessage(plainNotificationText(msg));
            return;
        }

        let result: HexParseResult;
        let parsing: Promise<HexParseResult> | undefined;
        try {
            // VS Code는 같은 파일의 분할 패널에 같은 CustomDocument를 넘긴다.
            // 같은 스냅샷만 공유하며, 파일 교체·수정 뒤 새 패널은 다시 읽는다.
            const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
            const cached = this.parsedDocuments.get(document);
            parsing = cached?.stamp === stamp ? cached.result : parseFile(filePath);
            this.parsedDocuments.set(document, { stamp, result: parsing });
            result = await parsing;
        } catch (e: any) {
            if (this.parsedDocuments.get(document)?.result === parsing) { this.parsedDocuments.delete(document); }
            if (!isCurrent()) { return; }
            const detail = localizeHexParseError(String(e?.message ?? e));
            const msg = t(`파일 파싱 실패 (${fileName}): ${detail}`, `Failed to parse file (${fileName}): ${detail}`);
            webviewPanel.webview.html = buildErrorHtml(webviewPanel.webview, msg, 'error');
            vscode.window.showErrorMessage(plainNotificationText(msg));
            return;
        }

        if (!isCurrent()) { return; }
        if (result.byteCount === 0) {
            const msg = describeEmptyHexData(result, fileName);
            webviewPanel.webview.html = buildErrorHtml(webviewPanel.webview, msg, 'info');
            vscode.window.showWarningMessage(plainNotificationText(msg));
            return;
        }

        // 에디터 인스턴스별 disposable + 핸드셰이크 상태 — 전역 공유 시 다른
        // 패널/에디터의 핸들러를 dispose 하거나(M7) 그쪽 폴백 전송을 잘라먹는
        // cross-talk 이 생긴다.
        let handshake: HexWebviewHandshake;
        try {
            handshake = renderWithReadyHandshake(this.context, webviewPanel.webview, fileName, result, isCurrent);
        } catch (e: any) {
            const msg = t(
                `Hex Viewer 렌더링 실패 (${fileName}): ${e.message}`,
                `Failed to render Hex Viewer (${fileName}): ${e.message}`
            );
            webviewPanel.webview.html = buildErrorHtml(webviewPanel.webview, msg, 'error');
            vscode.window.showErrorMessage(plainNotificationText(msg));
            return;
        }
        this.recordHistory?.({ filePath, fileName });
        return handshake;
    }
}
