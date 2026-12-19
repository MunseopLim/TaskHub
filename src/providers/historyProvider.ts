/**
 * History view TreeDataProvider and its supporting TreeItem (HistoryItem),
 * plus the `HistoryEntry` shape persisted in workspace state.
 *
 * Extracted from `extension.ts` (phase 2 module split). `extension.ts` imports
 * these symbols but does not re-export them. External callers and tests should
 * import them directly from this module.
 */

import * as vscode from 'vscode';
import { t } from '../i18n';

export type HistoryEntryType = 'action' | 'tool';
export type HistoryToolKind = 'memoryMap' | 'hexEditor' | 'jsonEditor';
export type MemoryMapHistoryInputType = 'elf' | 'listing';

export interface HistoryToolMemoryRegion {
    name: string;
    origin: number;
    size: number;
}

export interface HistoryToolMetadata {
    kind: HistoryToolKind;
    filePath: string;
    fileName: string;
    memoryMapInputType?: MemoryMapHistoryInputType;
    memoryMapConfig?: { regions?: HistoryToolMemoryRegion[]; linkerFilePath?: string };
}

export interface ToolHistoryEntryOptions {
    kind: HistoryToolKind;
    filePath: string;
    fileName?: string;
    timestamp?: number;
    memoryMapInputType?: MemoryMapHistoryInputType;
    memoryMapConfig?: { regions?: HistoryToolMemoryRegion[]; linkerFilePath?: string };
}

/**
 * 실행을 시작한 호스트. 저장된 History 항목은 모두 확장 실행이라 이 값을 두지 않는다.
 * CLI·MCP 실행은 워크스페이스의 실행 로그에서 읽어 표시하며, 출처 필드가 없는 이전 로그는 `unknown`이다.
 */
export type HistoryRunSource = 'extension' | 'cli' | 'mcp' | 'unknown';

/** History가 실행 로그 목록에서 읽는 요약. `runLogStore.listActionRunHistory`의 한 행과 같은 모양이다. */
export interface RunLogHistorySummary {
    runId: string;
    actionId: string;
    actionTitle: string;
    startedAt: number;
    finishedAt: number;
    outcome: 'success' | 'failure' | 'stopped' | 'cancelled';
    source: HistoryRunSource;
}

export interface HistoryRunLogReference {
    /** 실행 당시 로그를 저장한 workspace folder의 file URI. */
    workspaceFolderUri: string;
    /** 위 폴더 기준 `.taskhub/logs/.../*.log` 상대 경로. */
    relativePath: string;
}

export interface HistoryEntry {
    /**
     * Legacy entries omit this field and are treated as action entries.
     * Tool entries reuse the same History panel persistence but open a
     * viewer/editor instead of rerunning an action.
     */
    entryType?: HistoryEntryType;
    actionId: string;
    actionTitle: string;
    timestamp: number;
    /**
     * `cancelled` 는 사용자가 취소했거나 이전 세션 종료로 추적이 끊긴 실행이다.
     *
     * 예전에는 중지도 `failure` 로 적어서, 의도적으로 멈춘 것이 빨간 오류
     * 아이콘으로 쌓였다 — 진짜 실패와 눈으로 구분되지 않아 History 를 훑을 때
     * 노이즈가 된다. 0.6.46 **이전에 기록된** 중지는 `failure` 로 남아 있고
     * 마이그레이션하지 않는다: 판별 근거가 오류 메시지 문자열뿐이라 그것에
     * 기대면 문구가 바뀔 때 조용히 깨진다.
     */
    status: 'success' | 'failure' | 'running' | 'cancelled';
    /**
     * `cancelled` 안에서 **무엇이 멈췄는지**를 가른다.
     *
     *  - `stopped` — 사용자가 Stop 버튼을 눌러 실행 중인 것을 끊었다.
     *  - `prompt`  — 대화형 태스크의 프롬프트를 사용자가 닫았다(Escape/Cancel).
     *  - `interrupted` — 이전 확장 호스트 세션이 끝나 실행 결과를 확인할 수 없다.
     *    프로세스가 실제로 종료됐거나 실패했다는 판정은 아니다.
     *
     * 0.6.52 이전에는 둘 다 `cancelled` 하나였고 화면에는 **"중지됨 / Stopped"**
     * 로만 나왔다. 다이얼로그를 닫은 것을 "중지됨"이라고 부르는 것은 사실과
     * 다르고, 스크린 리더에는 그 한 단어가 **유일한** 설명이라 더 나쁘다.
     * 0.6.46 이 `cancelled` 를 `failure` 에서 떼어낸 것과 같은 이유로 한 번 더
     * 가른다.
     *
     * 없으면 `stopped` 로 읽는다 — 이 필드가 생기기 전의 기록은 전부 Stop
     * 이었다. 기존 기록을 마이그레이션하지 않으므로 안전한 기본값이다.
     */
    cancelKind?: 'stopped' | 'prompt' | 'interrupted';
    output?: string;
    tool?: HistoryToolMetadata;
    /**
     * Per-task captured input values from interactive tasks (inputBox /
     * quickPick / envPick / fileDialog / folderDialog / pathDialog / confirm), keyed by
     * task id. Replay-with-saved-inputs (`taskhub.rerunFromHistoryWithInputs`)
     * uses these values as preset task results so the dialogs are skipped.
     * Absent for entries written before this field existed and for actions
     * that have no interactive tasks. `password: true` inputBoxes are
     * deliberately omitted to avoid persisting secrets.
     */
    inputs?: Record<string, unknown>;
    /**
     * `inputs`가 수집될 당시의 task type. Named Input Profile이 같은 id를
     * 다른 interactive type의 값으로 오인하지 않도록 함께 저장한다.
     * 0.7.27 이전 History에는 없으며, 그 값은 프로필 저장 시 검증 불가로 본다.
     */
    inputTaskTypes?: Record<string, string>;
    /**
     * Per-task resolved command lines for `command` / `shell` tasks, keyed by
     * task id. Captured at execution time AFTER `${...}` interpolation, so the
     * stored string is exactly what ran — including the directory the user
     * picked from a dialog. Used by `taskhub.viewHistoryCommand` to show the
     * command without re-running it. Absent for entries written before this
     * field existed and for actions with no command/shell tasks.
     */
    commands?: Record<string, string>;
    /**
     * Wall-clock execution time in milliseconds. Set when the entry
     * transitions from `running` to a terminal status. Absent for entries
     * still in flight and for entries written before this field existed.
     * Used to render the "last run" badge on each `HistoryItem`.
     */
    durationMs?: number;
    /**
     * 큰 로그 본문은 workspaceState에 넣지 않고 워크스페이스 파일을 가리킨다.
     * 회전·수동 삭제 뒤에는 참조가 남을 수 있으며, 보고서 UI가 이를 정상적인
     * "더 이상 보관되지 않음" 상태로 처리한다.
     */
    runLog?: HistoryRunLogReference;
    /**
     * Full breadcrumb path (folder titles + action title) at the moment of
     * execution. Used to disambiguate `HistoryItem` labels when two actions
     * share the same title (e.g. `Firmware/Build` vs `Bootloader/Build`,
     * or two root-level `Build` actions). Frozen at write time so
     * renaming/deleting the action later doesn't corrupt history. Absent
     * for legacy entries (written before this field existed) and for
     * entries written when the action couldn't be located in the loaded
     * tree. Root-level actions are stored as a single-element path
     * (`['Build']`); the breadcrumb swap requires length > 1, so root
     * entries fall through to `computeDisambiguatedHistoryLabels`'s
     * `Title (actionId)` collision-fallback when their bare title clashes
     * with another action.
     */
    actionPath?: string[];
    /**
     * 실행 로그에서 읽어 만든 항목에만 있다(workspaceState에 저장하지 않는다). 없으면 확장 실행이다.
     */
    runSource?: HistoryRunSource;
}

/** 사용자 정의 task id(`__proto__` 포함)를 own property로 보존하는 일반 객체 복사. */
function copyTaskRecord<T>(source: Record<string, T>): Record<string, T> {
    const target: Record<string, T> = {};
    for (const key of Object.keys(source)) {
        Object.defineProperty(target, key, {
            value: source[key],
            enumerable: true,
            configurable: true,
            writable: true,
        });
    }
    return target;
}

/** 실행 로그에서 읽은 CLI·MCP·출처 미확인 실행인지. 이런 행은 저장하지 않으므로 삭제·입력 재사용이 없다. */
export function isRunLogHistoryEntry(entry: HistoryEntry | undefined): boolean {
    return !!entry?.runSource && entry.runSource !== 'extension';
}

export function historyRunSource(entry: HistoryEntry): HistoryRunSource {
    return entry.runSource ?? 'extension';
}

/** 행·툴팁·보고서에 쓰는 출처 이름. 제품명은 번역하지 않는다. */
export function formatHistoryRunSource(source: HistoryRunSource, lang: 'ko' | 'en' = 'ko'): string {
    switch (source) {
        case 'extension': return 'VS Code';
        case 'cli': return 'CLI';
        case 'mcp': return 'MCP';
        case 'unknown': return lang === 'ko' ? '출처 미확인' : 'Unknown source';
    }
}

/** 실행 로그 한 행을 History 항목으로 옮긴다. 로그를 연 보고서가 같은 실행인지 확인할 수 있게 시작 시각을 그대로 쓴다. */
export function historyEntryFromRunLog(summary: RunLogHistorySummary, workspaceFolderUri: string): HistoryEntry {
    const status: HistoryEntry['status'] = summary.outcome === 'success'
        ? 'success'
        : summary.outcome === 'failure' ? 'failure' : 'cancelled';
    return {
        entryType: 'action',
        actionId: summary.actionId,
        actionTitle: summary.actionTitle,
        timestamp: summary.startedAt,
        status,
        // CLI·MCP의 취소는 Ctrl+C나 클라이언트의 요청 취소다. 프롬프트를 닫은 것이 아니다.
        ...(status === 'cancelled' ? { cancelKind: 'stopped' as const } : {}),
        durationMs: Math.max(0, summary.finishedAt - summary.startedAt),
        runLog: { workspaceFolderUri, relativePath: summary.runId },
        runSource: summary.source,
    };
}

function runLogKey(reference: HistoryRunLogReference): string {
    return `${reference.workspaceFolderUri}\0${reference.relativePath}`;
}

/** `loadRunLogEntries`가 돌려주는 결과. 숨김 목록 정리는 끝까지 읽은 폴더에서만 한다. */
export interface RunLogHistoryLoad {
    entries: HistoryEntry[];
    /**
     * 로그 폴더를 끝까지 읽은 워크스페이스 폴더의 URI(`HistoryRunLogReference.workspaceFolderUri`와 같은 표기).
     * 읽지 못했거나 닫혀 있는 폴더의 숨김 항목은 로그가 남아 있는지 알 수 없으므로 정리하지 않는다.
     */
    scannedFolderUris: string[];
}

/** 개별로 숨긴 실행 로그. 시작 시각은 '모두 지우기' 시각과 비교하는 데 쓴다. */
export interface HiddenRunLog extends HistoryRunLogReference {
    timestamp: number;
}

/**
 * CLI·MCP·출처 미확인 실행 로그 행의 숨김 상태. 워크스페이스 단위로 workspaceState에 저장하며
 * 로그 파일 자체는 건드리지 않는다.
 */
export interface HistoryRunLogVisibility {
    /** '모두 지우기'를 실행한 시각. 이 시각까지 시작된 실행 로그 행은 모든 워크스페이스 폴더에서 숨긴다. */
    clearedAt?: number;
    /** 행 우클릭 '숨기기'로 숨긴 로그. */
    hidden: HiddenRunLog[];
}

/**
 * 개별 숨김 목록 상한. 로그 회전 기본값(폴더당 100개)보다 넉넉하게 두되, 닫힌 폴더처럼 존재 여부로
 * 정리할 수 없는 항목이 workspaceState에 끝없이 쌓이지 않게 한다. 넘치면 먼저 숨긴 항목부터 버린다.
 */
export const HISTORY_HIDDEN_RUN_LOG_LIMIT = 500;

/** workspaceState에서 읽은 값을 검증한다. 형식이 맞지 않는 항목은 버린다. */
export function normalizeRunLogVisibility(value: unknown): HistoryRunLogVisibility {
    const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    const clearedAt = typeof record.clearedAt === 'number' && Number.isFinite(record.clearedAt)
        ? record.clearedAt
        : undefined;
    const hidden: HiddenRunLog[] = [];
    if (Array.isArray(record.hidden)) {
        for (const item of record.hidden) {
            const candidate = item && typeof item === 'object' ? item as Record<string, unknown> : {};
            if (typeof candidate.workspaceFolderUri === 'string'
                && typeof candidate.relativePath === 'string'
                && typeof candidate.timestamp === 'number'
                && Number.isFinite(candidate.timestamp)) {
                hidden.push({
                    workspaceFolderUri: candidate.workspaceFolderUri,
                    relativePath: candidate.relativePath,
                    timestamp: candidate.timestamp,
                });
            }
        }
    }
    return clearedAt === undefined ? { hidden } : { clearedAt, hidden };
}

/** 실행 로그 행이 '모두 지우기' 또는 개별 숨기기로 가려졌는지. 저장된 확장 기록은 대상이 아니다. */
export function isRunLogEntryHidden(entry: HistoryEntry, visibility: HistoryRunLogVisibility): boolean {
    if (!isRunLogHistoryEntry(entry)) { return false; }
    if (visibility.clearedAt !== undefined && entry.timestamp <= visibility.clearedAt) { return true; }
    if (!entry.runLog) { return false; }
    const key = runLogKey(entry.runLog);
    return visibility.hidden.some(item => runLogKey(item) === key);
}

/**
 * 개별 숨김 목록을 정리한다. '모두 지우기'가 이미 가리는 항목, 끝까지 읽은 폴더에 더 이상 없는 로그,
 * 같은 로그의 중복을 지우고 상한을 넘으면 먼저 숨긴 것부터 버린다.
 */
export function pruneHiddenRunLogs(
    visibility: HistoryRunLogVisibility,
    load?: RunLogHistoryLoad,
    limit = HISTORY_HIDDEN_RUN_LOG_LIMIT
): HistoryRunLogVisibility {
    const scanned = new Set(load?.scannedFolderUris ?? []);
    const existing = new Set<string>();
    for (const entry of load?.entries ?? []) {
        if (entry.runLog) { existing.add(runLogKey(entry.runLog)); }
    }
    const seen = new Set<string>();
    const hidden = visibility.hidden
        .filter(item => {
            const key = runLogKey(item);
            if (seen.has(key)) { return false; }
            seen.add(key);
            if (visibility.clearedAt !== undefined && item.timestamp <= visibility.clearedAt) { return false; }
            return !scanned.has(item.workspaceFolderUri) || existing.has(key);
        });
    // 목록은 숨긴 순서대로다. 방금 숨긴 행이 상한 때문에 바로 다시 보이지 않도록 먼저 숨긴 것부터 버린다.
    const max = Math.max(0, Math.floor(limit));
    hidden.splice(0, Math.max(0, hidden.length - max));
    return visibility.clearedAt === undefined ? { hidden } : { clearedAt: visibility.clearedAt, hidden };
}

function sameRunLogVisibility(a: HistoryRunLogVisibility, b: HistoryRunLogVisibility): boolean {
    return a.clearedAt === b.clearedAt
        && a.hidden.length === b.hidden.length
        && a.hidden.every((item, index) =>
            runLogKey(item) === runLogKey(b.hidden[index]) && item.timestamp === b.hidden[index].timestamp);
}

/**
 * 저장된 History와 실행 로그에서 읽은 항목을 한 목록으로 합친다.
 *
 * - 확장이 기록한 실행은 History 항목이 이미 로그를 가리키므로 같은 실행이 두 행이 되지 않게 뺀다.
 *   출처가 `extension`인 로그는 다른 창의 실행이거나 보관 개수로 정리된 기록이라 다시 꺼내지 않는다.
 * - 최신순으로 섞은 뒤 `maxItems`를 적용하되, 저장된 실행 중 항목은 남긴다(`addHistoryEntry`와 같은 규칙).
 * - 로그에서 읽은 항목이 없으면 저장된 목록을 그대로 돌려준다.
 */
export function mergeRunLogHistory(
    stored: readonly HistoryEntry[],
    fromLogs: readonly HistoryEntry[],
    maxItems: number
): HistoryEntry[] {
    const referenced = new Set<string>();
    const identities = new Set<string>();
    for (const entry of stored) {
        if (entry.runLog) { referenced.add(runLogKey(entry.runLog)); }
        identities.add(`${entry.actionId}\0${entry.timestamp}`);
    }
    const extra = fromLogs.filter(entry =>
        isRunLogHistoryEntry(entry)
        && !(entry.runLog && referenced.has(runLogKey(entry.runLog)))
        && !identities.has(`${entry.actionId}\0${entry.timestamp}`)
    );
    if (extra.length === 0) { return [...stored]; }
    const merged = [...stored, ...extra]
        .map((entry, index) => ({ entry, index }))
        .sort((a, b) => b.entry.timestamp - a.entry.timestamp || a.index - b.index)
        .map(item => item.entry);
    let excess = merged.length - Math.max(1, Math.floor(maxItems));
    for (let index = merged.length - 1; index >= 0 && excess > 0; index--) {
        if (merged[index].status !== 'running') {
            merged.splice(index, 1);
            excess--;
        }
    }
    return merged;
}

export function isToolHistoryEntry(entry: HistoryEntry | undefined): entry is HistoryEntry & { entryType: 'tool'; tool: HistoryToolMetadata } {
    return entry?.entryType === 'tool' && !!entry.tool;
}

function toolDisplayName(kind: HistoryToolKind): string {
    switch (kind) {
        case 'memoryMap': return 'Memory Map';
        case 'hexEditor': return 'Hex Editor';
        case 'jsonEditor': return 'JSON Editor';
    }
}

function basename(filePath: string): string {
    return filePath.split(/[\\/]/).pop() || filePath;
}

export function createToolHistoryEntry(options: ToolHistoryEntryOptions): HistoryEntry {
    const fileName = options.fileName || basename(options.filePath);
    const label = toolDisplayName(options.kind);
    return {
        entryType: 'tool',
        actionId: `taskhub.tool.${options.kind}:${options.memoryMapInputType ?? 'file'}:${options.filePath}`,
        actionTitle: `${label}: ${fileName}`,
        timestamp: options.timestamp ?? Date.now(),
        status: 'success',
        actionPath: [label, options.filePath],
        tool: {
            kind: options.kind,
            filePath: options.filePath,
            fileName,
            memoryMapInputType: options.memoryMapInputType,
            memoryMapConfig: options.memoryMapConfig,
        },
    };
}

/**
 * Format a wall-clock duration in milliseconds for the HistoryItem badge.
 * Tuned for compact display in TreeItem.description.
 *   - <1000ms     → "Nms"
 *   - <60s        → "N.Ns" (one decimal)
 *   - <60min      → "Nm Ms"
 *   - >=1 hour    → "Hh Mm"
 * Negative or non-finite inputs return "0ms" (defensive — wall clock
 * can briefly skew under NTP correction).
 */
export function formatDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms < 0) {
        return '0ms';
    }
    if (ms < 1000) {
        return `${Math.round(ms)}ms`;
    }
    if (ms < 60_000) {
        // Truncate (not round) so 59999ms stays as "59.9s" instead of
        // crossing into "60.0s" — the next branch already covers ≥1min.
        return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
    }
    if (ms < 3_600_000) {
        const m = Math.floor(ms / 60_000);
        const s = Math.floor((ms % 60_000) / 1000);
        return s === 0 ? `${m}m` : `${m}m ${s}s`;
    }
    const h = Math.floor(ms / 3_600_000);
    const m = Math.floor((ms % 3_600_000) / 60_000);
    return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/**
 * Format a history entry timestamp relative to "now" for the HistoryItem
 * badge. Absolute time is preferred over relative (e.g. "5분 전") because
 * TreeItem descriptions don't auto-refresh, so relative text would silently
 * grow stale.
 *   - same calendar day  → "HH:mm"
 *   - previous day       → "어제 HH:mm" / "Yest HH:mm"
 *   - older              → "MM/DD"
 * `now` is injected so the formatter is fully deterministic and unit-testable.
 */
export function formatHistoryTimestamp(timestamp: number, now: number, lang: 'ko' | 'en' = 'ko'): string {
    const t = new Date(timestamp);
    const n = new Date(now);
    const sameYMD = t.getFullYear() === n.getFullYear()
        && t.getMonth() === n.getMonth()
        && t.getDate() === n.getDate();
    const hh = String(t.getHours()).padStart(2, '0');
    const mm = String(t.getMinutes()).padStart(2, '0');
    if (sameYMD) {
        return `${hh}:${mm}`;
    }
    // Yesterday: subtract one day from `now` (handles month/year boundaries).
    const yesterday = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1);
    const isYesterday = t.getFullYear() === yesterday.getFullYear()
        && t.getMonth() === yesterday.getMonth()
        && t.getDate() === yesterday.getDate();
    if (isYesterday) {
        const prefix = lang === 'ko' ? '어제' : 'Yest';
        return `${prefix} ${hh}:${mm}`;
    }
    const month = String(t.getMonth() + 1).padStart(2, '0');
    const day = String(t.getDate()).padStart(2, '0');
    return `${month}/${day}`;
}

/**
 * Build the "last run" badge string for a HistoryItem's `description`.
 * Actions panel does NOT render this badge — the data lives on the
 * history entry, so the History panel is the single home (regression
 * guard: `IT-068b`).
 *
 * Returns `undefined` when no badge should be rendered:
 *   - no entry available
 *   - entry is still `running` (the iconPath spinner is louder than text)
 *
 * Status (success/failure) is conveyed by the colored TreeItem icon
 * (`pass`/`error`); the badge carries only time + duration to avoid
 * doubling up the same signal in two places.
 *
 * Sample outputs (lang='ko'):
 *   - "14:30 · 1.2s"
 *   - "어제 09:15 · 45ms"
 *   - "12/15"  (older entry without a recorded duration)
 *
 * `executeAction` clamps `durationMs` with `Math.max(0, ...)` at write time
 * so a clock-skew negative never reaches storage, but if one slips through
 * (legacy entry from a hypothetical buggy writer), `formatDuration`
 * collapses it to `"0ms"` rather than silently dropping the duration —
 * surfacing "ran instantly" is more truthful than hiding the field.
 */
export function formatLastRunBadge(
    entry: HistoryEntry | undefined,
    now: number,
    lang: 'ko' | 'en' = 'ko'
): string | undefined {
    if (!entry || entry.status === 'running') {
        return undefined;
    }
    const timeText = formatHistoryTimestamp(entry.timestamp, now, lang);
    if (entry.durationMs !== undefined) {
        return `${timeText} · ${formatDuration(entry.durationMs)}`;
    }
    return timeText;
}

/**
 * Collapse the history into "the most recent run of each action", newest
 * first. This is the single source of truth for *recency* across TaskHub:
 * the History panel renders every run, and `taskhub.runAnyAction`'s
 * "Recently used" section is derived from the same list, so an action run
 * from the tree, a keybinding, a history re-run, or the palette itself all
 * feed one ordering.
 *
 * Relies on `HistoryProvider.addHistoryEntry` unshifting (newest first) —
 * the same invariant the History panel already renders on, so no sort here.
 *
 * Tool entries (Memory Map / Hex / JSON viewer) are skipped: they record an
 * "opened file" event, not a runnable action, and their synthetic
 * `taskhub.tool.*` ids never resolve against the action tree.
 *
 * `running` entries are kept — an action still in flight is unambiguously
 * recent, and the caller renders it as such.
 */
export function deriveRecentActionRuns(history: readonly HistoryEntry[]): HistoryEntry[] {
    const seen = new Set<string>();
    const runs: HistoryEntry[] = [];
    for (const entry of history) {
        if (!entry || !entry.actionId) { continue; }
        if (isToolHistoryEntry(entry)) { continue; }
        if (seen.has(entry.actionId)) { continue; }
        seen.add(entry.actionId);
        runs.push(entry);
    }
    return runs;
}

/**
 * The `detail` line shown under a "Recently used" row in the Run Any Action
 * palette. Unlike the History panel — where a colored icon carries
 * success/failure — the palette row has no status icon, so the failure case
 * folds the word in as text; success stays icon-free-but-unambiguous by
 * omission, matching how `formatLastRunBadge` reads in the tree.
 *
 *   success  → "14:30 · 1.2s"
 *   failure  → "실패 · 14:30 · 1.2s" / "Failed · 14:30 · 1.2s"
 *   running  → "실행 중" / "Running"
 */
export function formatRecentRunDetail(
    entry: HistoryEntry | undefined,
    now: number,
    lang: 'ko' | 'en' = 'ko'
): string | undefined {
    if (!entry) { return undefined; }
    if (entry.status === 'running') {
        return lang === 'ko' ? '실행 중' : 'Running';
    }
    const badge = formatLastRunBadge(entry, now, lang);
    if (!badge) { return undefined; }
    if (entry.status === 'failure') {
        return `${lang === 'ko' ? '실패' : 'Failed'} · ${badge}`;
    }
    if (entry.status === 'cancelled') {
        // 프롬프트를 닫은 것을 "중지됨"이라고 부르지 않는다 — `cancelKind` 주석 참조.
        const word = entry.cancelKind === 'prompt'
            ? (lang === 'ko' ? '취소됨' : 'Canceled')
            : entry.cancelKind === 'interrupted'
                ? (lang === 'ko' ? '추적 중단' : 'Interrupted')
                : (lang === 'ko' ? '중지됨' : 'Stopped');
        return `${word} · ${badge}`;
    }
    return badge;
}

/**
 * Build the ARIA label for a `HistoryItem`. The visible row uses
 * `iconPath` (color) for status and `description` for time + duration,
 * neither of which a screen reader can resolve into a status word — so
 * the accessibility label folds the status back in as text:
 *
 *   ko: "Build, 성공, 14:30 · 1.2s"     en: "Build, succeeded, 14:30 · 1.2s"
 *   ko: "Build, 실행 중, 14:30"          en: "Build, running, 14:30"
 *
 * Tool entries (Memory Map / Hex / JSON viewer) always carry
 * `status: 'success'` because they record an "opened" event, not a
 * pass/fail run; their aria label says "opened" rather than "succeeded"
 * so screen readers don't announce a misleading verdict.
 *
 * Pure (no vscode dependency) so unit tests can pin `now` and `lang`.
 */
export function buildHistoryItemAriaLabel(
    entry: HistoryEntry,
    displayLabel: string,
    now: number,
    lang: 'ko' | 'en' = 'ko'
): string {
    const timeText = formatHistoryTimestamp(entry.timestamp, now, lang);
    if (isToolHistoryEntry(entry)) {
        const opened = lang === 'ko' ? '열림' : 'opened';
        return `${displayLabel}, ${opened} ${timeText}`;
    }
    const statusWord = entry.status === 'success'
        ? (lang === 'ko' ? '성공' : 'succeeded')
        : entry.status === 'failure'
            ? (lang === 'ko' ? '실패' : 'failed')
            : entry.status === 'cancelled'
                ? (entry.cancelKind === 'prompt'
                    ? (lang === 'ko' ? '취소됨' : 'canceled')
                    : entry.cancelKind === 'interrupted'
                        ? (lang === 'ko' ? '추적 중단' : 'interrupted')
                        : (lang === 'ko' ? '중지됨' : 'stopped'))
                : (lang === 'ko' ? '실행 중' : 'running');
    const durationPart = entry.durationMs !== undefined
        ? ` · ${formatDuration(entry.durationMs)}`
        : '';
    const sourcePart = isRunLogHistoryEntry(entry)
        ? `, ${formatHistoryRunSource(historyRunSource(entry), lang)}`
        : '';
    return `${displayLabel}, ${statusWord}, ${timeText}${durationPart}${sourcePart}`;
}

/**
 * Compute a display label per history entry, swapping in the full
 * breadcrumb path (`Firmware > Build`) for entries whose bare title
 * collides with a different action elsewhere in the history.
 *
 * Collision is "two distinct actionIds share the same actionTitle" — the
 * same action run repeatedly does NOT count, so `Build` stays bare when
 * there's only one Build in the panel even if it ran ten times.
 *
 * On collision, the resolution depends on what's recorded for the entry:
 *   - **Folder + title path available** (`actionPath.length > 1`): swap
 *     to `Firmware > Build`. This is the common, informative case.
 *   - **No usable path** (root-level action whose stored path is just
 *     the title, or a legacy entry that lacks the field entirely):
 *     fall back to `Build (actionId)`. The id suffix is the only signal
 *     left when the breadcrumb itself can't disambiguate.
 *
 * After the path swap, a SECOND pass guards against distinct actionIds
 * that ended up with identical path-joined labels — possible when the
 * action tree has duplicate folder structures, or when a legacy entry
 * stored a path that now matches a renamed action's current path. Such
 * entries get an `(actionId)` suffix so the panel never shows two
 * visually identical rows that point at different actions. Same-id
 * repeated runs sharing the same path do NOT get the suffix.
 *
 * Invariant: distinct actionIds in the history never share a final
 * display label (label is either undefined, in which case
 * `HistoryItem` falls back to the bare title — only safe when the
 * bare title is itself unambiguous, or carries enough disambiguation
 * to identify which action this row belongs to).
 *
 * Returned array is index-aligned with `history` so callers can pass
 * `labels[i]` straight to the corresponding `HistoryItem` constructor.
 */
export function computeDisambiguatedHistoryLabels(history: HistoryEntry[]): (string | undefined)[] {
    // Step 1: title-based collision → swap in full breadcrumb path, or
    // fall back to `Title (actionId)` when there's no usable path.
    const titleToActionIds = new Map<string, Set<string>>();
    for (const entry of history) {
        let set = titleToActionIds.get(entry.actionTitle);
        if (!set) {
            set = new Set();
            titleToActionIds.set(entry.actionTitle, set);
        }
        set.add(entry.actionId);
    }
    const pathLabels: (string | undefined)[] = history.map(entry => {
        const collides = (titleToActionIds.get(entry.actionTitle)?.size ?? 0) > 1;
        if (!collides) {
            return undefined;  // HistoryItem falls back to entry.actionTitle
        }
        if (entry.actionPath && entry.actionPath.length > 1) {
            return entry.actionPath.join(' > ');
        }
        // Title collision but no usable path (root-level action, or
        // legacy entry without actionPath). The breadcrumb can't help —
        // attach actionId so distinct ids never share a row label.
        return `${entry.actionTitle} (${entry.actionId})`;
    });

    // Step 2: path-based collision → append `(actionId)` suffix when two
    // distinct actionIds resolve to the same path-joined label. Step 1's
    // `Title (actionId)` fallback is already id-tagged, so it never
    // participates in further collisions here.
    const labelToActionIds = new Map<string, Set<string>>();
    for (let i = 0; i < pathLabels.length; i++) {
        const label = pathLabels[i];
        if (!label) {
            continue;
        }
        let set = labelToActionIds.get(label);
        if (!set) {
            set = new Set();
            labelToActionIds.set(label, set);
        }
        set.add(history[i].actionId);
    }
    return pathLabels.map((label, i) => {
        if (!label) {
            return undefined;
        }
        const ids = labelToActionIds.get(label);
        if (ids && ids.size > 1) {
            return `${label} (${history[i].actionId})`;
        }
        return label;
    });
}

/**
 * Periodic auto-refresh for the history view so badges that contain a
 * relative-day reference (`HH:mm` → `어제 HH:mm` → `MM/DD`) don't go stale
 * when VS Code stays open across midnight.
 *
 * Implementation note: TreeItem.description is computed inside the
 * `HistoryItem` constructor, which only runs when `getChildren()` is
 * called. Firing `historyProvider.refresh()` here re-emits the
 * `onDidChangeTreeData` event; VS Code calls `getChildren()` again only
 * if the view is visible. While hidden, a view that was rendered once also
 * recounts its title (one cached run-log scan per `intervalMs`).
 *
 * Returns a `Disposable` so the caller can attach it to
 * `context.subscriptions` and ensure the timer stops on extension
 * deactivate.
 */
export function startHistoryAutoRefresh(
    target: { refresh(): void },
    intervalMs: number,
    timers: {
        setInterval(callback: () => void, delayMs: number): ReturnType<typeof setInterval>;
        clearInterval(handle: ReturnType<typeof setInterval>): void;
    } = {
        setInterval: (callback, delayMs) => setInterval(callback, delayMs),
        clearInterval: handle => clearInterval(handle),
    }
): vscode.Disposable {
    const handle = timers.setInterval(() => target.refresh(), intervalMs);
    return { dispose: () => timers.clearInterval(handle) };
}

export class HistoryItem extends vscode.TreeItem {
    constructor(private entry: HistoryEntry, displayLabel?: string) {
        // `displayLabel` is supplied by `HistoryProvider.getChildren` when a
        // same-title collision is detected across history; otherwise it falls
        // back to the bare action title so root-level / non-colliding entries
        // stay terse.
        super(displayLabel ?? entry.actionTitle, vscode.TreeItemCollapsibleState.None);

        const isToolEntry = isToolHistoryEntry(entry);
        if (isToolEntry && entry.tool.kind === 'memoryMap') {
            this.iconPath = new vscode.ThemeIcon('graph');
        } else if (isToolEntry && entry.tool.kind === 'hexEditor') {
            this.iconPath = new vscode.ThemeIcon('file-binary');
        } else if (isToolEntry && entry.tool.kind === 'jsonEditor') {
            this.iconPath = new vscode.ThemeIcon('json');
        } else if (entry.status === 'success') {
            this.iconPath = new vscode.ThemeIcon('pass', new vscode.ThemeColor('charts.green'));
        } else if (entry.status === 'failure') {
            this.iconPath = new vscode.ThemeIcon('error', new vscode.ThemeColor('charts.red'));
        } else if (entry.status === 'cancelled') {
            // 취소나 추적 중단은 실제 실패를 뜻하지 않으므로 오류색을 쓰지 않는다.
            this.iconPath = new vscode.ThemeIcon('circle-slash', new vscode.ThemeColor('disabledForeground'));
        } else {
            this.iconPath = new vscode.ThemeIcon('history');
        }

        // Composable flag suffixes (`.inputs` / `.output` / `.commands`) so
        // menu `when` clauses can match each capability independently with a
        // regex (`viewItem =~ /\.commands\b/`) instead of enumerating every
        // 2^3 combination as a distinct contextValue string.
        const hasInputs = !!(entry.inputs && Object.keys(entry.inputs).length > 0);
        const hasCommands = !!(entry.commands && Object.keys(entry.commands).length > 0);
        const flags: string[] = [];
        if (hasInputs) { flags.push('inputs'); }
        if (entry.output) { flags.push('output'); }
        if (hasCommands) { flags.push('commands'); }
        const fromRunLog = isRunLogHistoryEntry(entry);
        // 실행 로그에서 읽은 행은 저장된 History가 아니므로 삭제 메뉴가 없다. 보고서·다시 실행·숨기기만 제공한다.
        const baseContext = isToolEntry ? 'historyToolItem' : fromRunLog ? 'historyRunLogItem' : 'historyItem';
        this.contextValue = flags.length > 0 ? `${baseContext}.${flags.join('.')}` : baseContext;

        const date = new Date(entry.timestamp);
        // Surface the full breadcrumb in the tooltip whenever it's available
        // so users can confirm "which Build did I run?" even when the label
        // shows the bare title (no collision detected). When the panel has
        // already disambiguated this entry (path collision → `(actionId)`
        // suffix), prefer the disambiguated text so the tooltip's first
        // line matches the row label exactly.
        const pathSource = isToolEntry
            ? (displayLabel ?? entry.tool.filePath)
            : displayLabel ?? (
                entry.actionPath && entry.actionPath.length > 1
                    ? entry.actionPath.join(' > ')
                    : undefined
            );
        const pathLine = pathSource ? `${pathSource}\n` : '';
        // 이 파일의 나머지(배지·aria 라벨)는 이미 지역화돼 있는데 tooltip 만
        // 영어로 남아 있었다. 한국어 사용자에게는 여기만 영어로 보인다.
        // `cancelled` 는 회색 `circle-slash` 아이콘 **하나로만** 표현되는데,
        // 0.6.52 부터 그 아이콘이 서로 다른 두 결말(Stop / 프롬프트 취소)을
        // 덮는다. 배지와 aria 라벨에는 단어가 들어가지만 배지는 Run Any Action
        // 팔레트 쪽이고 트리 행에는 상태 단어가 없어서, **스크린 리더 사용자는
        // 듣는 구분을 시각 사용자는 못 보는** 역전이 생겼다. 툴팁에 한 줄 더해
        // 그 역전을 없앤다 (행을 더 어지럽히지 않는 자리다).
        const cancelLine = entry.status === 'cancelled' && fromRunLog
            ? t('중지됨 (실행이 취소되었습니다)\n', 'Stopped (the run was cancelled)\n')
            : entry.status === 'cancelled'
            ? (entry.cancelKind === 'prompt'
                ? t('취소됨 (프롬프트를 닫았습니다)\n', 'Cancelled (a prompt was dismissed)\n')
                : entry.cancelKind === 'interrupted'
                    ? t('추적 중단 (이전 세션이 끝나 실행 결과를 확인할 수 없습니다)\n', 'Interrupted (the previous session ended; the execution outcome is unknown)\n')
                    : t('중지됨 (Stop)\n', 'Stopped (Stop button)\n'))
            : '';
        const sourceLine = isToolEntry
            ? ''
            : t(`실행 출처: ${formatHistoryRunSource(historyRunSource(entry), 'ko')}\n`,
                `Run source: ${formatHistoryRunSource(historyRunSource(entry), 'en')}\n`);
        this.tooltip = `${pathLine}${cancelLine}${sourceLine}${isToolEntry
            ? t(`연 시각: ${date.toLocaleString()}`, `Opened at: ${date.toLocaleString()}`)
            : t(`실행 시각: ${date.toLocaleString()}`, `Executed at: ${date.toLocaleString()}`)}`;

        // Last-run badge: time + how-long, rendered in the muted
        // TreeItem.description slot next to actionTitle. Status is
        // conveyed by `iconPath` above (green pass / red error), so the
        // badge text deliberately omits a ✓/✗ prefix — same signal on
        // one row twice was noisy. The tooltip carries the full
        // timestamp; description is the glance form. Running entries
        // return `undefined` so the spinner-equivalent iconPath above
        // is the only visible signal.
        //
        // accessibilityInformation.label folds the status word back in
        // as text so screen readers — which can't resolve icon color
        // into "succeeded" / "failed" — still receive parity with what
        // sighted users see.
        const lang: 'ko' | 'en' = vscode.env.language.startsWith('ko') ? 'ko' : 'en';
        const now = Date.now();
        const badge = formatLastRunBadge(entry, now, lang);
        // 확장 실행에는 출처를 붙이지 않는다 — 대부분의 행이 그렇고, 다른 출처만 눈에 띄면 된다.
        const sourceBadge = fromRunLog ? formatHistoryRunSource(historyRunSource(entry), lang) : undefined;
        if (badge || sourceBadge) {
            this.description = [badge, sourceBadge].filter(Boolean).join(' · ');
        }
        this.accessibilityInformation = {
            label: buildHistoryItemAriaLabel(entry, displayLabel ?? entry.actionTitle, now, lang)
        };

        // History is primarily an inspection surface. A click on an action
        // row only selects it; it must never repeat a build/deploy/file-write
        // as a side effect of trying to inspect the record. Explicit inline
        // and context commands provide fresh-input and saved-input reruns.
        // Tool entries are different: their recorded operation is opening a
        // viewer, so clicking continues to reopen that viewer.
        if (isToolEntry) {
            this.command = {
                command: 'taskhub.openToolFromHistory',
                title: t('다시 열기', 'Open again'),
                arguments: [this.entry]
            };
        } else if (fromRunLog) {
            // CLI·MCP 실행은 보고서가 이 행으로 볼 수 있는 전부다. 보고서 열기는 아무것도 다시 실행하지 않는다.
            this.command = {
                command: 'taskhub.viewActionRunReport',
                title: t('실행 보고서 보기', 'View Run Report'),
                arguments: [this]
            };
        }
    }

    getEntry(): HistoryEntry {
        return this.entry;
    }
}

export class HistoryProvider implements vscode.TreeDataProvider<HistoryItem>, vscode.Disposable {
    private _onDidChangeTreeData: vscode.EventEmitter<HistoryItem | undefined | null | void> = new vscode.EventEmitter<HistoryItem | undefined | null | void>();
    readonly onDidChangeTreeData: vscode.Event<HistoryItem | undefined | null | void> = this._onDidChangeTreeData.event;
    public view: vscode.TreeView<HistoryItem> | undefined;
    private historyKey = 'taskhub.actionHistory';
    /** CLI·MCP 실행 로그 행의 숨김 상태(`HistoryRunLogVisibility`). */
    private runLogVisibilityKey = 'taskhub.historyRunLogVisibility';
    private saveErrorReported = false;
    private visibilitySaveErrorReported = false;

    /** 마지막으로 센 행 수. 실행 로그에서 읽은 행이 있으면 저장된 항목 수와 다르다. */
    private displayedCount: number | undefined;
    /** 개수 세기마다 올린다. 늦게 끝난 세기가 더 나중에 시작한 세기의 개수를 덮지 않게 한다. */
    private countGeneration = 0;
    private hiddenRecountRunning = false;
    private hiddenRecountAgain = false;
    private disposed = false;
    private runLogLoadErrorReported = false;

    constructor(
        private context: vscode.ExtensionContext,
        private readonly options: {
            getMaxItems?: () => number;
            /** 워크스페이스 실행 로그에서 CLI·MCP 실행을 읽는다. 없으면 저장된 History만 보인다. */
            loadRunLogEntries?: () => Promise<RunLogHistoryLoad>;
            onRunLogLoadError?: (error: unknown) => void;
        } = {}
    ) {}

    refresh(): void {
        this._onDidChangeTreeData.fire();
        this.updateTitle();
        this.recountWhileHidden();
    }

    /**
     * 접히거나 가려진 뷰에는 VS Code가 getChildren을 부르지 않아 제목에 마지막으로 그린 개수가 남는다.
     * 접힌 뷰의 머리글에는 제목이 보이므로 개수만 따로 센다. 한 실행에도 refresh가 여러 번 오므로
     * 세는 중에 온 요청은 끝난 뒤 한 번으로 모은다. 한 번도 그리지 않은 뷰는 실행 로그를 읽지 않고
     * 저장된 개수를 둔다 — History를 열지 않은 창에서 로그를 읽지 않게 하는 지연 로드를 지킨다.
     */
    private recountWhileHidden(): void {
        if (this.disposed || !this.view || this.view.visible || this.displayedCount === undefined) { return; }
        if (this.hiddenRecountRunning) {
            this.hiddenRecountAgain = true;
            return;
        }
        this.hiddenRecountRunning = true;
        const generation = ++this.countGeneration;
        void this.getDisplayedHistory().then(history => {
            if (!this.disposed && generation === this.countGeneration) {
                this.displayedCount = history.length;
                this.updateTitle();
            }
        }, () => {
            // 개수를 세지 못하면 이전 제목을 둔다. 다시 보이면 getChildren이 센다.
        }).finally(() => {
            this.hiddenRecountRunning = false;
            if (this.hiddenRecountAgain) {
                this.hiddenRecountAgain = false;
                this.recountWhileHidden();
            }
        });
    }

    dispose(): void {
        this.disposed = true;
        this._onDidChangeTreeData.dispose();
    }

    private updateTitle(): void {
        if (this.view) {
            const count = this.displayedCount ?? this.getHistory().length;
            this.view.title = t(`실행 기록 (${count})`, `History (${count})`);
        }
    }

    getTreeItem(element: HistoryItem): vscode.TreeItem {
        return element;
    }

    async getChildren(element?: HistoryItem): Promise<HistoryItem[]> {
        if (element) { return []; }
        const generation = ++this.countGeneration;
        const history = await this.getDisplayedHistory();
        // Refresh the view title (count) lazily — activation no longer
        // calls refresh(), so we update here on the first render.
        if (generation === this.countGeneration) {
            this.displayedCount = history.length;
            this.updateTitle();
        }
        const labels = computeDisambiguatedHistoryLabels(history);
        return history.map((entry, idx) => new HistoryItem(entry, labels[idx]));
    }

    /** 패널에 보이는 순서의 항목. 저장된 History에 워크스페이스 실행 로그의 CLI·MCP 실행을 더한다. */
    async getDisplayedHistory(): Promise<HistoryEntry[]> {
        const stored = this.getHistory();
        if (!this.options.loadRunLogEntries) { return stored; }
        let load: RunLogHistoryLoad;
        try {
            load = await this.options.loadRunLogEntries();
        } catch (error) {
            // 로그 폴더 하나를 읽지 못해도 저장된 History는 그대로 보여야 한다.
            if (!this.runLogLoadErrorReported) {
                this.runLogLoadErrorReported = true;
                this.options.onRunLogLoadError?.(error);
            }
            return stored;
        }
        // 로그를 읽는 동안 숨기기·모두 지우기가 있었을 수 있으므로 숨김 상태는 읽기가 끝난 뒤에 가져온다.
        const visibility = this.getRunLogVisibility();
        const pruned = pruneHiddenRunLogs(visibility, load);
        if (!sameRunLogVisibility(visibility, pruned)) {
            // 정리는 다음 표시 때 다시 시도되므로 저장 실패를 알리지 않는다.
            void this.saveRunLogVisibility(pruned, false);
        }
        const fromLogs = load.entries.filter(entry => !isRunLogEntryHidden(entry, pruned));
        return mergeRunLogHistory(this.getHistory(), fromLogs, this.getMaxItems());
    }

    getHistory(): HistoryEntry[] {
        return this.context.workspaceState.get<HistoryEntry[]>(this.historyKey, []);
    }

    /** CLI·MCP 실행 로그 행의 숨김 상태. 저장된 값이 손상됐으면 맞는 항목만 읽는다. */
    getRunLogVisibility(): HistoryRunLogVisibility {
        return normalizeRunLogVisibility(this.context.workspaceState.get<unknown>(this.runLogVisibilityKey));
    }

    private async saveRunLogVisibility(visibility: HistoryRunLogVisibility, reportErrors = true): Promise<void> {
        try {
            await this.context.workspaceState.update(this.runLogVisibilityKey, visibility);
        } catch {
            if (reportErrors && !this.visibilitySaveErrorReported) {
                this.visibilitySaveErrorReported = true;
                void vscode.window.showWarningMessage(t(
                    '숨긴 실행 기록을 저장하지 못했습니다. 창을 다시 열면 숨긴 CLI·MCP 실행이 다시 보일 수 있습니다.',
                    'Could not save hidden history rows. Hidden CLI and MCP runs may reappear when the window is reopened.'
                ));
            }
        }
    }

    /**
     * 실행 로그에서 읽은 행 하나를 History에서 숨긴다. 로그 파일은 남는다.
     * 저장된 확장 기록이나 로그 참조가 없는 항목이면 아무것도 하지 않고 false를 돌려준다.
     */
    hideRunLogEntry(entry: HistoryEntry): boolean {
        if (!isRunLogHistoryEntry(entry) || !entry.runLog) { return false; }
        const visibility = this.getRunLogVisibility();
        const next = pruneHiddenRunLogs({
            ...visibility,
            hidden: [...visibility.hidden, {
                workspaceFolderUri: entry.runLog.workspaceFolderUri,
                relativePath: entry.runLog.relativePath,
                timestamp: entry.timestamp,
            }],
        });
        void this.saveRunLogVisibility(next);
        this.refresh();
        return true;
    }

    /**
     * 활성화 시 새 실행을 받기 전에 한 번 호출한다. 이전 호스트가 남긴 running은
     * 현재 세션이 추적할 수 없으며, reload/crash 시 실제 결과도 단정할 수 없다.
     * 생성자나 일반 조회에서 처리하면 같은 세션의 다른 provider가 살아 있는 실행을
     * 취소로 바꿀 수 있으므로 활성화 경계에서만 명시적으로 복구한다.
     */
    async recoverInterruptedRuns(): Promise<void> {
        let changed = false;
        const history = this.getHistory().map(entry => {
            if (entry.status !== 'running' || isToolHistoryEntry(entry)) { return entry; }
            changed = true;
            // 기존 진단·입력·로그 참조를 보존한다. 중단 시각을 알 수 없으므로
            // durationMs를 현재 시각에서 추정하거나 기존 output을 덮어쓰지 않는다.
            return { ...entry, status: 'cancelled' as const, cancelKind: 'interrupted' as const };
        });
        if (!changed) { return; }
        await this.context.workspaceState.update(this.historyKey, history);
        this.refresh();
    }

    private async saveHistory(history: HistoryEntry[]): Promise<void> {
        try {
            await this.context.workspaceState.update(this.historyKey, history);
        } catch {
            // 한 실행에서 상태·입력·명령을 연달아 저장하므로 같은 장애는 한 번만 알린다.
            if (!this.saveErrorReported) {
                this.saveErrorReported = true;
                void vscode.window.showWarningMessage(t(
                    '실행 기록을 저장하지 못했습니다. 창을 다시 열면 최근 기록이 사라질 수 있습니다.',
                    'Could not save execution history. Recent entries may be lost when the window is reopened.'
                ));
            }
        }
    }

    private getMaxItems(): number {
        return this.options.getMaxItems?.()
            ?? vscode.workspace.getConfiguration('taskhub.history').get<number>('maxItems', 10);
    }

    addHistoryEntry(entry: HistoryEntry): void {
        const maxItems = this.getMaxItems();
        const history = this.getHistory();

        history.unshift(entry);

        // 오래된 항목부터 지우되 **실행 중인 항목은 남긴다.** 긴 플래싱 중에 짧은 액션이 상한만큼
        // 실행되면 실행 중 항목이 잘려, 끝났을 때 결과·입력·실행 보고서 링크를 붙일 곳이 없었다.
        // 끝난 항목은 이어지는 입력·명령·로그 기록이 같은 항목을 찾아야 하므로 상태 갱신 때가
        // 아니라 다음 추가 때 정리된다.
        let excess = history.length - maxItems;
        for (let index = history.length - 1; index >= 0 && excess > 0; index--) {
            if (history[index].status !== 'running') {
                history.splice(index, 1);
                excess--;
            }
        }

        void this.saveHistory(history);
        this.refresh();
    }

    updateHistoryStatus(
        actionId: string,
        timestamp: number,
        status: 'success' | 'failure' | 'cancelled',
        output?: string,
        durationMs?: number,
        cancelKind?: HistoryEntry['cancelKind']
    ): void {
        const history = this.getHistory();
        const entry = history.find(e => e.actionId === actionId && e.timestamp === timestamp);
        if (entry) {
            entry.status = status;
            // 재실행이 같은 항목을 갱신할 수 있으므로 `cancelled` 가 아닌
            // 상태로 바뀌면 반드시 지운다 — 남으면 성공 항목이 취소 종류를
            // 달고 다닌다.
            entry.cancelKind = status === 'cancelled' ? (cancelKind ?? 'stopped') : undefined;
            if (output !== undefined) {
                entry.output = output;
            }
            if (durationMs !== undefined) {
                entry.durationMs = durationMs;
            }
            void this.saveHistory(history);
            this.refresh();
        }
    }

    /**
     * Attach captured task inputs to an existing entry matched by
     * `(actionId, timestamp)`. An empty `inputs` object (no interactive
     * tasks ran) clears the field rather than persisting a noise entry, so
     * the rerun-with-inputs context menu only shows up when there is
     * something to replay. Unknown `(actionId, timestamp)` is a silent
     * no-op (mirrors `updateHistoryStatus`).
     */
    setHistoryInputs(
        actionId: string,
        timestamp: number,
        inputs: Record<string, unknown>,
        inputTaskTypes?: Record<string, string>
    ): void {
        const history = this.getHistory();
        const entry = history.find(e => e.actionId === actionId && e.timestamp === timestamp);
        if (!entry) {
            return;
        }
        if (Object.keys(inputs).length === 0) {
            delete entry.inputs;
            delete entry.inputTaskTypes;
        } else {
            entry.inputs = copyTaskRecord(inputs);
            if (inputTaskTypes && Object.keys(inputTaskTypes).length > 0) {
                entry.inputTaskTypes = copyTaskRecord(inputTaskTypes);
            } else {
                delete entry.inputTaskTypes;
            }
        }
        void this.saveHistory(history);
        this.refresh();
    }

    /**
     * Attach resolved command lines to an existing entry matched by
     * `(actionId, timestamp)`. Empty input (no command/shell tasks ran)
     * clears the field so the "view command" affordance only appears when
     * there is something to show. Unknown `(actionId, timestamp)` is a silent
     * no-op (mirrors `setHistoryInputs`).
     */
    setHistoryCommands(actionId: string, timestamp: number, commands: Record<string, string>): void {
        const history = this.getHistory();
        const entry = history.find(e => e.actionId === actionId && e.timestamp === timestamp);
        if (!entry) {
            return;
        }
        if (Object.keys(commands).length === 0) {
            delete entry.commands;
        } else {
            entry.commands = copyTaskRecord(commands);
        }
        void this.saveHistory(history);
        this.refresh();
    }

    /** 성공적으로 저장된 영속 로그의 작은 참조만 History 항목에 붙인다. */
    setHistoryRunLog(actionId: string, timestamp: number, runLog: HistoryRunLogReference): void {
        const history = this.getHistory();
        const entry = history.find(e => e.actionId === actionId && e.timestamp === timestamp);
        if (!entry) {
            return;
        }
        entry.runLog = {
            workspaceFolderUri: runLog.workspaceFolderUri,
            relativePath: runLog.relativePath,
        };
        void this.saveHistory(history);
        this.refresh();
    }

    deleteHistoryItem(entry: HistoryEntry): void {
        const history = this.getHistory();
        const index = history.findIndex(e => e.actionId === entry.actionId && e.timestamp === entry.timestamp);
        if (index !== -1) {
            history.splice(index, 1);
            void this.saveHistory(history);
            this.refresh();
        }
    }

    /**
     * 저장된 기록을 지우고, 지금까지 시작된 CLI·MCP·출처 미확인 실행 로그 행을 숨긴다.
     * 로그 파일은 지우지 않으며 이후에 시작된 실행은 다시 보인다. 개별 숨김 목록은 이 시각이 모두 덮으므로 비운다.
     */
    clearAllHistory(now: number = Date.now()): void {
        void this.saveHistory([]);
        const visibility = this.getRunLogVisibility();
        const clearedAt = Math.max(visibility.clearedAt ?? now, now);
        void this.saveRunLogVisibility(pruneHiddenRunLogs({ clearedAt, hidden: visibility.hidden }));
        this.refresh();
    }

    trimHistoryToMax(): void {
        const maxItems = this.getMaxItems();
        const history = this.getHistory();
        if (history.length > maxItems) {
            let excess = history.length - maxItems;
            for (let index = history.length - 1; index >= 0 && excess > 0; index--) {
                if (history[index].status !== 'running') {
                    history.splice(index, 1);
                    excess--;
                }
            }
            void this.saveHistory(history);
            this.refresh();
        }
    }
}
