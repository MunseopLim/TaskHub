import * as assert from 'assert';
import * as vscode from 'vscode';
import {
    buildHistoryItemAriaLabel,
    formatHistoryRunSource,
    historyEntryFromRunLog,
    HistoryProvider,
    isRunLogHistoryEntry,
    mergeRunLogHistory,
    type HistoryEntry,
    type RunLogHistorySummary,
} from '../providers/historyProvider';
import { t } from '../i18n';

/**
 * VS Code History가 워크스페이스 실행 로그의 CLI·MCP 실행을 함께 보여 주는 규칙.
 * 같은 실행이 두 행이 되지 않는지, 출처 필드가 없는 이전 로그를 어떻게 부르는지 고정한다.
 */
suite('History — CLI·MCP 실행 로그', () => {
    const folder = 'file:///workspace';

    function summary(overrides: Partial<RunLogHistorySummary> = {}): RunLogHistorySummary {
        return {
            runId: '.taskhub/logs/build-0123/2026-12-04T00-00-00-000Z-aaaa.log',
            actionId: 'build',
            actionTitle: 'Build',
            startedAt: 1_000,
            finishedAt: 2_500,
            outcome: 'success',
            source: 'cli',
            ...overrides,
        };
    }

    function stored(actionId: string, timestamp: number, extra: Partial<HistoryEntry> = {}): HistoryEntry {
        return { actionId, actionTitle: actionId, timestamp, status: 'success', ...extra };
    }

    function makeContext(): vscode.ExtensionContext {
        const state = new Map<string, unknown>();
        return {
            workspaceState: {
                get: <T>(key: string, fallback?: T) => (state.has(key) ? state.get(key) as T : fallback),
                update: (key: string, value: unknown) => { state.set(key, value); return Promise.resolve(); },
                keys: () => Array.from(state.keys()),
            },
        } as unknown as vscode.ExtensionContext;
    }

    test('로그 요약을 보고서로 열 수 있는 History 항목으로 옮긴다', () => {
        const entry = historyEntryFromRunLog(summary({ outcome: 'cancelled', source: 'mcp' }), folder);
        assert.deepStrictEqual(entry, {
            entryType: 'action',
            actionId: 'build',
            actionTitle: 'Build',
            timestamp: 1_000,
            status: 'cancelled',
            cancelKind: 'stopped',
            durationMs: 1_500,
            runLog: { workspaceFolderUri: folder, relativePath: summary().runId },
            runSource: 'mcp',
        });
        assert.strictEqual(historyEntryFromRunLog(summary({ outcome: 'stopped' }), folder).status, 'cancelled');
        assert.strictEqual(historyEntryFromRunLog(summary({ outcome: 'failure' }), folder).status, 'failure');
        assert.ok(isRunLogHistoryEntry(entry));
        assert.ok(!isRunLogHistoryEntry(stored('x', 1)));
    });

    test('출처 필드가 없는 이전 로그는 출처 미확인으로 부른다', () => {
        assert.strictEqual(formatHistoryRunSource('unknown', 'ko'), '출처 미확인');
        assert.strictEqual(formatHistoryRunSource('unknown', 'en'), 'Unknown source');
        assert.strictEqual(formatHistoryRunSource('cli'), 'CLI');
        assert.strictEqual(formatHistoryRunSource('mcp'), 'MCP');
        const entry = historyEntryFromRunLog(summary({ source: 'unknown' }), folder);
        assert.ok(buildHistoryItemAriaLabel(entry, 'Build', 1_000, 'ko').endsWith(', 출처 미확인'));
    });

    test('확장 기록이 가리키는 로그와 확장 출처 로그는 다시 행으로 만들지 않는다', () => {
        const cli = historyEntryFromRunLog(summary({ startedAt: 3_000 }), folder);
        const referenced = historyEntryFromRunLog(summary({ runId: '.taskhub/logs/b/ref.log', startedAt: 2_000, source: 'unknown' }), folder);
        const extension = historyEntryFromRunLog(summary({ runId: '.taskhub/logs/b/ext.log', startedAt: 1_500, source: 'extension' }), folder);
        const sameIdentity = historyEntryFromRunLog(summary({ runId: '.taskhub/logs/b/other.log', startedAt: 500, source: 'unknown', actionId: 'old' }), folder);
        const history = [
            stored('build', 2_000, { runLog: { workspaceFolderUri: folder, relativePath: '.taskhub/logs/b/ref.log' } }),
            stored('old', 500),
        ];
        const merged = mergeRunLogHistory(history, [cli, referenced, extension, sameIdentity], 10);
        assert.deepStrictEqual(merged.map(entry => [entry.actionId, entry.timestamp, entry.runSource]),
            [['build', 3_000, 'cli'], ['build', 2_000, undefined], ['old', 500, undefined]]);
    });

    test('최신순으로 섞고 maxItems를 적용하되 실행 중인 저장 항목은 남긴다', () => {
        const history = [stored('live', 100, { status: 'running' }), stored('done', 50)];
        const runs = [3_000, 2_000, 1_000].map(startedAt =>
            historyEntryFromRunLog(summary({ runId: `.taskhub/logs/b/${startedAt}.log`, startedAt, finishedAt: startedAt }), folder));
        const merged = mergeRunLogHistory(history, runs, 3);
        assert.deepStrictEqual(merged.map(entry => entry.timestamp), [3_000, 2_000, 100]);
        // 로그에서 읽은 실행이 없으면 저장된 목록을 그대로 쓴다(maxItems 정리는 저장 때 이미 했다).
        const many = [stored('a', 3), stored('b', 2), stored('c', 1)];
        assert.deepStrictEqual(mergeRunLogHistory(many, [], 1), many);
    });

    test('패널은 저장된 기록과 CLI 실행을 한 목록으로 보여 주고 출처를 행에 적는다', async () => {
        const provider = new HistoryProvider(makeContext(), {
            getMaxItems: () => 10,
            loadRunLogEntries: async () => [historyEntryFromRunLog(summary({ startedAt: Date.now() }), folder)],
        });
        provider.addHistoryEntry(stored('ide', Date.now() - 10_000, { durationMs: 10 }));
        const items = await provider.getChildren();
        assert.deepStrictEqual(items.map(item => item.getEntry().actionId), ['build', 'ide']);
        const [cli, ide] = items;
        assert.strictEqual(cli.contextValue, 'historyRunLogItem');
        assert.ok(String(cli.description).endsWith(' · CLI'), `출처 배지가 없다: ${cli.description}`);
        assert.ok(String(cli.tooltip).includes(t('실행 출처: CLI', 'Run source: CLI')));
        // 행을 누르면 아무것도 다시 실행하지 않고 보고서를 연다.
        assert.strictEqual(cli.command?.command, 'taskhub.viewActionRunReport');
        assert.strictEqual(ide.contextValue, 'historyItem');
        assert.ok(!String(ide.description).includes('VS Code'), '확장 실행 행에도 출처 배지가 붙었다');
        assert.strictEqual(ide.command, undefined);
        // 실행 로그 행은 저장되지 않는다.
        assert.deepStrictEqual(provider.getHistory().map(entry => entry.actionId), ['ide']);
    });

    test('실행 로그를 읽지 못해도 저장된 기록은 보이고 오류는 한 번만 알린다', async () => {
        const errors: unknown[] = [];
        const provider = new HistoryProvider(makeContext(), {
            getMaxItems: () => 10,
            loadRunLogEntries: () => Promise.reject(new Error('EACCES')),
            onRunLogLoadError: error => errors.push(error),
        });
        provider.addHistoryEntry(stored('ide', 1));
        assert.deepStrictEqual((await provider.getChildren()).map(item => item.getEntry().actionId), ['ide']);
        await provider.getChildren();
        assert.strictEqual(errors.length, 1);
    });
});
