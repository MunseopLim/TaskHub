import * as assert from 'assert';
import * as vscode from 'vscode';
import {
    buildHistoryItemAriaLabel,
    formatHistoryRunSource,
    HISTORY_HIDDEN_RUN_LOG_LIMIT,
    historyEntryFromRunLog,
    HistoryProvider,
    isRunLogEntryHidden,
    isRunLogHistoryEntry,
    mergeRunLogHistory,
    normalizeRunLogVisibility,
    pruneHiddenRunLogs,
    type HistoryEntry,
    type RunLogHistoryLoad,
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
            loadRunLogEntries: async () => ({
                entries: [historyEntryFromRunLog(summary({ startedAt: Date.now() }), folder)],
                scannedFolderUris: [folder],
            }),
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

    suite('제목의 개수', () => {
        /** VS Code는 접히거나 가려진 뷰에 getChildren을 부르지 않는다. 그 상태를 visible로 흉내 낸다. */
        function makeView(visible: boolean) {
            return { title: '', visible } as unknown as vscode.TreeView<never>;
        }

        function deferred<T>() {
            let resolve!: (value: T) => void;
            const promise = new Promise<T>(r => { resolve = r; });
            return { promise, resolve };
        }

        const settle = () => new Promise(resolve => setImmediate(resolve));

        test('그린 뒤 접힌 뷰에 기록이 더해져도 제목 개수를 다시 센다', async () => {
            let cliRuns: HistoryEntry[] = [historyEntryFromRunLog(summary({ startedAt: 5_000 }), folder)];
            let loads = 0;
            const provider = new HistoryProvider(makeContext(), {
                getMaxItems: () => 10,
                loadRunLogEntries: async () => { loads++; return { entries: cliRuns, scannedFolderUris: [folder] }; },
            });
            const view = makeView(true);
            provider.view = view as never;
            provider.addHistoryEntry(stored('ide', 1));
            await provider.getChildren();
            assert.strictEqual(view.title, t('실행 기록 (2)', 'History (2)'));

            (view as { visible: boolean }).visible = false;
            provider.addHistoryEntry(stored('ide-2', 2));
            await settle();
            assert.strictEqual(view.title, t('실행 기록 (3)', 'History (3)'), '접힌 뷰의 제목이 마지막으로 그린 개수에 머문다');

            // CLI 실행이 로그로만 생겨도 실행 로그 감시의 refresh로 센다.
            cliRuns = [...cliRuns, historyEntryFromRunLog(summary({ runId: 'b.log', startedAt: 6_000 }), folder)];
            provider.refresh();
            await settle();
            assert.strictEqual(view.title, t('실행 기록 (4)', 'History (4)'));

            // 보이는 뷰는 getChildren이 세므로 따로 읽지 않는다.
            (view as { visible: boolean }).visible = true;
            const before = loads;
            provider.refresh();
            await settle();
            assert.strictEqual(loads, before, '보이는 뷰에서도 개수를 따로 셌다');
        });

        const empty: RunLogHistoryLoad = { entries: [], scannedFolderUris: [folder] };
        const oneCliRun: RunLogHistoryLoad = {
            entries: [historyEntryFromRunLog(summary({ startedAt: 5_000 }), folder)],
            scannedFolderUris: [folder],
        };

        /** 실행 로그 읽기를 테스트가 하나씩 끝내는 provider를 한 번 그린 뒤 접은 상태로 돌려준다. */
        async function renderedThenCollapsed(getMaxItems: () => number = () => 10) {
            const pending: Array<ReturnType<typeof deferred<RunLogHistoryLoad>>> = [];
            const provider = new HistoryProvider(makeContext(), {
                getMaxItems,
                loadRunLogEntries: () => {
                    const next = deferred<RunLogHistoryLoad>();
                    pending.push(next);
                    return next.promise;
                },
            });
            const view = makeView(true);
            provider.view = view as never;
            const first = provider.getChildren();
            pending[0].resolve(empty);
            await first;
            pending.length = 0;
            (view as { visible: boolean }).visible = false;
            return { provider, pending, view };
        }

        test('세는 중에 온 refresh는 끝난 뒤 한 번으로 모으고 마지막 상태를 제목에 남긴다', async () => {
            const { provider, pending, view } = await renderedThenCollapsed();
            provider.addHistoryEntry(stored('a', 1));
            provider.addHistoryEntry(stored('b', 2));
            provider.addHistoryEntry(stored('c', 3));
            assert.strictEqual(pending.length, 1, 'refresh마다 실행 로그를 따로 읽었다');

            pending[0].resolve(empty);
            await settle();
            assert.strictEqual(pending.length, 2, '세는 중에 온 refresh를 다시 세지 않았다');
            pending[1].resolve(empty);
            await settle();
            assert.strictEqual(pending.length, 2);
            assert.strictEqual(view.title, t('실행 기록 (3)', 'History (3)'));
        });

        test('늦게 끝난 세기가 그 뒤에 시작한 getChildren의 개수를 덮지 않는다', async () => {
            const { provider, pending, view } = await renderedThenCollapsed();
            provider.addHistoryEntry(stored('a', 1));
            (view as { visible: boolean }).visible = true;
            const rendering = provider.getChildren();
            assert.strictEqual(pending.length, 2);

            pending[1].resolve(oneCliRun);
            await rendering;
            assert.strictEqual(view.title, t('실행 기록 (2)', 'History (2)'));
            pending[0].resolve(empty);
            await settle();
            assert.strictEqual(view.title, t('실행 기록 (2)', 'History (2)'), '먼저 시작한 세기가 나중 개수를 덮었다');
        });

        test('늦게 끝난 getChildren이 그 뒤에 시작한 세기의 개수를 덮지 않는다', async () => {
            const { provider, pending, view } = await renderedThenCollapsed();
            (view as { visible: boolean }).visible = true;
            provider.addHistoryEntry(stored('a', 1));
            const rendering = provider.getChildren();
            // 그리는 중에 뷰가 접히고 새 실행 로그가 생겼다.
            (view as { visible: boolean }).visible = false;
            provider.refresh();
            assert.strictEqual(pending.length, 2);

            pending[1].resolve(oneCliRun);
            await settle();
            assert.strictEqual(view.title, t('실행 기록 (2)', 'History (2)'));
            pending[0].resolve(empty);
            await rendering;
            assert.strictEqual(view.title, t('실행 기록 (2)', 'History (2)'), '먼저 시작한 getChildren이 나중 개수를 덮었다');
        });

        test('뷰가 없거나 한 번도 그리지 않았으면 실행 로그를 읽지 않고 저장된 개수를 쓴다', async () => {
            let loads = 0;
            const provider = new HistoryProvider(makeContext(), {
                getMaxItems: () => 10,
                loadRunLogEntries: async () => { loads++; return oneCliRun; },
            });
            // 활성화 중 복구의 refresh는 TreeView를 만들기 전에 온다.
            provider.addHistoryEntry(stored('a', 1));
            const view = makeView(false);
            provider.view = view as never;
            provider.addHistoryEntry(stored('b', 2));
            await settle();
            assert.strictEqual(loads, 0, 'History를 열지 않았는데 실행 로그를 읽었다');
            assert.strictEqual(view.title, t('실행 기록 (2)', 'History (2)'));
        });

        test('세기가 실패해도 다음 refresh에서 다시 센다', async () => {
            let failNext = false;
            const { provider, pending, view } = await renderedThenCollapsed(() => {
                if (failNext) {
                    failNext = false;
                    throw new Error('boom');
                }
                return 10;
            });
            failNext = true;
            provider.refresh();
            pending[0].resolve(empty);
            await settle();
            provider.refresh();
            assert.strictEqual(pending.length, 2, '실패한 세기가 진행 중 표시를 풀지 않았다');
            pending[1].resolve(oneCliRun);
            await settle();
            assert.strictEqual(view.title, t('실행 기록 (1)', 'History (1)'));
        });

        test('dispose 뒤에는 이어 세지 않고 제목도 바꾸지 않는다', async () => {
            const { provider, pending, view } = await renderedThenCollapsed();
            provider.refresh();
            provider.refresh();
            const before = view.title;
            provider.dispose();
            pending[0].resolve(oneCliRun);
            await settle();
            assert.strictEqual(pending.length, 1, 'dispose 뒤에 실행 로그를 다시 읽었다');
            assert.strictEqual(view.title, before);
        });
    });

    suite('숨기기와 모두 지우기', () => {
        const otherFolder = 'file:///workspace-b';

        function run(startedAt: number, extra: Partial<RunLogHistorySummary> = {}, root = folder): HistoryEntry {
            return historyEntryFromRunLog(summary({
                runId: `.taskhub/logs/build-0123/${startedAt}.log`,
                startedAt,
                finishedAt: startedAt + 10,
                ...extra,
            }), root);
        }

        /** 로그 목록을 바꿔 가며 같은 provider를 다시 그리게 한다. */
        function makeProvider(context = makeContext()) {
            let load: RunLogHistoryLoad = { entries: [], scannedFolderUris: [folder, otherFolder] };
            const provider = new HistoryProvider(context, {
                getMaxItems: () => 50,
                loadRunLogEntries: async () => load,
            });
            return {
                provider,
                context,
                setRuns(entries: HistoryEntry[], scannedFolderUris = [folder, otherFolder]) {
                    load = { entries, scannedFolderUris };
                },
                async shown(): Promise<Array<[string, number]>> {
                    return (await provider.getChildren()).map(item => [item.getEntry().actionId, item.getEntry().timestamp]);
                },
            };
        }

        test('모두 지우기는 그 시각까지 시작된 실행 로그 행을 숨기고 이후 실행은 다시 보인다', async () => {
            const harness = makeProvider();
            const before = [
                run(1_000),
                run(2_000, { source: 'mcp' }),
                run(3_000, { source: 'unknown' }),
                run(2_500, {}, otherFolder),
            ];
            harness.setRuns(before);
            harness.provider.addHistoryEntry(stored('ide', 2_200));
            assert.strictEqual((await harness.shown()).length, 5);

            harness.provider.clearAllHistory(3_000);
            assert.deepStrictEqual(harness.provider.getHistory(), [], '저장된 확장 기록은 지금처럼 삭제된다');
            assert.deepStrictEqual(await harness.shown(), [], '시작 시각이 지우기 시각과 같은 행까지 숨긴다');

            harness.setRuns([...before, run(3_001), run(4_000, { source: 'mcp' }, otherFolder)]);
            assert.deepStrictEqual(await harness.shown(), [['build', 4_000], ['build', 3_001]]);
            // 새 확장 실행도 평소대로 보인다.
            harness.provider.addHistoryEntry(stored('ide', 5_000));
            assert.deepStrictEqual((await harness.shown()).map(([id]) => id), ['ide', 'build', 'build']);

            // 다른 provider(창 다시 열기)도 같은 워크스페이스 상태를 읽는다.
            const reopened = new HistoryProvider(harness.context, {
                getMaxItems: () => 50,
                loadRunLogEntries: async () => ({ entries: before, scannedFolderUris: [folder, otherFolder] }),
            });
            assert.deepStrictEqual((await reopened.getChildren()).map(item => item.getEntry().actionId), ['ide']);
        });

        test('모두 지우기 시각은 뒤로 가지 않는다', () => {
            const harness = makeProvider();
            harness.provider.clearAllHistory(5_000);
            harness.provider.clearAllHistory(4_000);
            assert.strictEqual(harness.provider.getRunLogVisibility().clearedAt, 5_000);
        });

        test('행 숨기기는 그 실행만 가리고 로그 목록·저장된 기록은 건드리지 않는다', async () => {
            const harness = makeProvider();
            const a = run(1_000);
            const b = run(2_000, { source: 'unknown' });
            const sameRunIdOtherFolder = run(1_000, {}, otherFolder);
            const runs = [a, b, sameRunIdOtherFolder];
            harness.setRuns(runs);
            harness.provider.addHistoryEntry(stored('ide', 1_500));

            assert.ok(harness.provider.hideRunLogEntry(a));
            assert.ok(harness.provider.hideRunLogEntry(b), '출처 미확인 행도 숨길 수 있다');
            assert.deepStrictEqual(await harness.shown(), [['ide', 1_500], ['build', 1_000]]);
            const [remaining] = (await harness.provider.getChildren()).filter(item => item.getEntry().runLog);
            assert.strictEqual(remaining.getEntry().runLog?.workspaceFolderUri, otherFolder,
                '같은 상대 경로라도 다른 워크스페이스 폴더의 로그는 따로 숨긴다');
            assert.strictEqual(runs.length, 3);
            assert.deepStrictEqual(harness.provider.getHistory().map(entry => entry.actionId), ['ide']);

            // 저장된 확장 기록은 숨기기 대상이 아니다(삭제 명령을 쓴다).
            assert.ok(!harness.provider.hideRunLogEntry(stored('ide', 1_500)));
            assert.ok(!harness.provider.hideRunLogEntry({ ...a, runLog: undefined }));
            assert.strictEqual(harness.provider.getRunLogVisibility().hidden.length, 2);
        });

        test('저장된 확장 기록 삭제는 숨김 상태와 무관하게 그대로 동작한다', async () => {
            const harness = makeProvider();
            harness.setRuns([run(1_000)]);
            harness.provider.addHistoryEntry(stored('keep', 3_000));
            harness.provider.addHistoryEntry(stored('drop', 2_000));
            harness.provider.deleteHistoryItem(stored('drop', 2_000));
            assert.deepStrictEqual(harness.provider.getHistory().map(entry => entry.actionId), ['keep']);
            assert.deepStrictEqual(await harness.shown(), [['keep', 3_000], ['build', 1_000]]);
            assert.deepStrictEqual(harness.provider.getRunLogVisibility(), { hidden: [] });
        });

        test('숨김 목록은 사라진 로그를 정리하되 읽지 못했거나 닫힌 폴더의 항목은 남긴다', async () => {
            const harness = makeProvider();
            const a = run(1_000);
            const b = run(2_000);
            const c = run(3_000, {}, otherFolder);
            harness.setRuns([a, b, c]);
            for (const entry of [a, b, c]) { harness.provider.hideRunLogEntry(entry); }

            // b의 로그가 회전으로 지워졌고 otherFolder는 이번에 읽지 못했다.
            harness.setRuns([a], [folder]);
            await harness.shown();
            assert.deepStrictEqual(
                harness.provider.getRunLogVisibility().hidden.map(item => [item.workspaceFolderUri, item.timestamp]),
                [[folder, 1_000], [otherFolder, 3_000]]
            );

            // 로그를 읽지 못하면 아무것도 정리하지 않는다.
            const failing = new HistoryProvider(harness.context, {
                loadRunLogEntries: () => Promise.reject(new Error('EACCES')),
                onRunLogLoadError: () => undefined,
            });
            await failing.getChildren();
            assert.strictEqual(harness.provider.getRunLogVisibility().hidden.length, 2);

            // 모두 지우기가 덮는 개별 항목은 비운다.
            harness.provider.clearAllHistory(5_000);
            assert.deepStrictEqual(harness.provider.getRunLogVisibility(), { clearedAt: 5_000, hidden: [] });
        });

        test('숨김 목록은 상한을 넘지 않고 먼저 숨긴 항목부터 버린다', () => {
            const many = Array.from({ length: HISTORY_HIDDEN_RUN_LOG_LIMIT + 5 }, (_, index) => ({
                workspaceFolderUri: folder,
                relativePath: `.taskhub/logs/b/${index}.log`,
                timestamp: 10_000 - index,
            }));
            const pruned = pruneHiddenRunLogs({ hidden: many });
            assert.strictEqual(pruned.hidden.length, HISTORY_HIDDEN_RUN_LOG_LIMIT);
            assert.strictEqual(pruned.hidden[0].relativePath, '.taskhub/logs/b/5.log');
            assert.strictEqual(pruned.hidden.at(-1)?.relativePath, `.taskhub/logs/b/${HISTORY_HIDDEN_RUN_LOG_LIMIT + 4}.log`,
                '방금 숨긴 항목은 시작 시각이 오래돼도 남는다');
            // 같은 로그를 두 번 숨겨도 한 번만 센다.
            assert.strictEqual(pruneHiddenRunLogs({ hidden: [many[0], many[0]] }).hidden.length, 1);
        });

        test('provider로 상한을 넘겨 숨겨도 목록은 상한에 머문다', () => {
            const harness = makeProvider();
            for (let index = 0; index < HISTORY_HIDDEN_RUN_LOG_LIMIT + 3; index++) {
                harness.provider.hideRunLogEntry(run(index + 1));
            }
            const hidden = harness.provider.getRunLogVisibility().hidden;
            assert.strictEqual(hidden.length, HISTORY_HIDDEN_RUN_LOG_LIMIT);
            assert.strictEqual(hidden.at(-1)?.timestamp, HISTORY_HIDDEN_RUN_LOG_LIMIT + 3);
        });

        test('손상된 저장값은 맞는 항목만 읽고, 확장 기록에는 숨김 규칙을 적용하지 않는다', () => {
            const visibility = normalizeRunLogVisibility({
                clearedAt: 'yesterday',
                hidden: [
                    null,
                    { workspaceFolderUri: folder, relativePath: 'x.log' },
                    { workspaceFolderUri: folder, relativePath: 'ok.log', timestamp: 7 },
                ],
            });
            assert.deepStrictEqual(visibility, { hidden: [{ workspaceFolderUri: folder, relativePath: 'ok.log', timestamp: 7 }] });
            assert.deepStrictEqual(normalizeRunLogVisibility(undefined), { hidden: [] });
            const cleared = { clearedAt: 10, hidden: [] };
            assert.ok(isRunLogEntryHidden(run(5), cleared));
            assert.ok(!isRunLogEntryHidden(stored('ide', 5), cleared));
            assert.ok(!isRunLogEntryHidden(run(5, { source: 'extension' }), cleared),
                '확장 출처 로그는 History 항목과 합쳐지므로 숨김 대상이 아니다');
        });
    });
});
