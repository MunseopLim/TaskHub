import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import { setTimeout } from 'timers/promises';
import * as vscode from 'vscode';
import { buildActionCommandId } from '../extension';
import type { ActionItem } from '../schema';

type EventCounts = Record<'created' | 'changed' | 'deleted', number>;

/** 테스트 호스트의 VS Code 로그 폴더에서 파일 감시 로그를 찾아 이 테스트와 관련된 줄만 남긴다. */
async function readFileWatcherLog(fileName: string): Promise<string> {
    const logsDir = process.env.TASKHUB_TEST_LOGS_DIR;
    if (!logsDir) { return '(TASKHUB_TEST_LOGS_DIR 없음)'; }
    const found: string[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory() && depth < 3) {
                await walk(full, depth + 1);
            } else if (entry.name === 'fileWatcher.log') {
                found.push(full);
            }
        }
    };
    await walk(logsDir, 0);
    if (found.length === 0) { return `(${logsDir} 안에 fileWatcher.log 없음)`; }
    // 감시 시작·중지 줄은 이벤트 줄이 많아도 잘리지 않도록 따로 모은다.
    const lifecycle: string[] = [];
    const events: string[] = [];
    for (const file of found) {
        const text = await fs.readFile(file, 'utf8').catch(error => `(읽기 실패: ${error})`);
        for (const line of text.split(/\r?\n/)) {
            if (/Request to start watching|Started watching|Stopped watching|stopping|backend|\[(error|warning)\]/.test(line)
                && !line.includes('fs.watchFile')) {
                lifecycle.push(line);
            } else if (line.includes(fileName) || line.includes('watch-probe-')) {
                events.push(line);
            }
        }
    }
    return [...lifecycle.slice(-20), ...events.slice(-30)].join('\n') || '(관련 줄 없음)';
}

/** .vscode-test.mjs가 미리 준비한 작업 폴더에서 실제 확장의 파일 감시를 검증한다 (R05). */
suite('선택한 프리셋 파일 감시', function () {
    // 감시 준비(최대 20초)와 명령 대기 세 번(각 최대 15초)을 합친 시간
    this.timeout(90000);

    test('선택한 워크스페이스 프리셋의 내용 변경과 삭제를 반영한다', async () => {
        const folder = vscode.workspace.workspaceFolders?.[0];
        assert.ok(folder, '프리셋 감시 테스트용 워크스페이스가 필요하다');
        const presetsDir = path.join(folder.uri.fsPath, '.vscode', 'presets');
        const presetPath = path.join(presetsDir, 'preset-watch-regression.json');
        const initialPreset = await fs.readFile(presetPath, 'utf8');
        const [initialAction]: ActionItem[] = JSON.parse(initialPreset);
        assert.ok(initialAction?.id, '초기 프리셋에 액션 ID가 필요하다');
        const extension = vscode.extensions.getExtension('Munseop.taskhub');
        assert.ok(extension, 'TaskHub 확장을 찾을 수 없다');
        await extension.activate();

        // 확장과 같은 패턴의 감시자로 VS Code가 이벤트를 전달했는지 따로 센다.
        // 실패 시 VS Code 파일 감시 단계에서 끊겼는지, TaskHub가 반영하지 못했는지 구분한다.
        const counts: EventCounts = { created: 0, changed: 0, deleted: 0 };
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '.vscode/presets/preset-*.json'));
        // VS Code 1.150부터 재귀 감시가 확장의 감시 요청 뒤에 늦게 시작되어, 명령이 등록된 직후의 쓰기는
        // 감시가 붙기 전에 일어나 이벤트가 사라질 수 있다. 같은 폴더의 탐침 파일로 준비를 확인한다.
        // 탐침 이름은 preset-*.json 패턴에 걸리지 않는다.
        let probeSeen = false;
        const probeWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '.vscode/presets/watch-probe-*.tmp'));
        const subscriptions = [
            watcher.onDidCreate(() => { counts.created++; }),
            watcher.onDidChange(() => { counts.changed++; }),
            watcher.onDidDelete(() => { counts.deleted++; }),
            probeWatcher.onDidCreate(() => { probeSeen = true; }),
            probeWatcher.onDidChange(() => { probeSeen = true; }),
        ];
        const probes: string[] = [];
        let lastWrite = '(없음)';

        const failWithDiagnostics = async (message: string, stage: string, delta?: EventCounts): Promise<never> => {
            const received = delta ? `created=${delta.created} changed=${delta.changed} deleted=${delta.deleted}` : '(해당 없음)';
            assert.fail([
                message,
                `VS Code ${vscode.version} / ${process.platform}: 이 단계에서 같은 패턴의 감시자가 받은 이벤트 ${received}, 마지막 쓰기 ${lastWrite}`,
                stage,
                '--- fileWatcher.log ---',
                await readFileWatcherLog(path.basename(presetPath)),
            ].join('\n'));
        };

        const waitForWatcherReady = async (): Promise<void> => {
            const deadline = Date.now() + 20000;
            for (let n = 0; !probeSeen && Date.now() < deadline; n++) {
                const probe = path.join(presetsDir, `watch-probe-${n}.tmp`);
                probes.push(probe);
                lastWrite = `${probe} @ ${new Date().toISOString()}`;
                await fs.writeFile(probe, String(n));
                for (let i = 0; i < 5 && !probeSeen; i++) { await setTimeout(100); }
            }
            if (!probeSeen) {
                await failWithDiagnostics(
                    '[감시 준비] 20초 동안 탐침 파일 이벤트를 받지 못했다',
                    'VS Code 파일 감시가 작업 폴더에서 이벤트를 전달하지 않는다 — 확장 이전 단계에서 끊김'
                );
            }
        };

        const waitForCommands = async (step: string, expected: Record<string, boolean>, expectsFileEvent: boolean): Promise<void> => {
            const before = { ...counts };
            const states = Object.entries(expected);
            const deadline = Date.now() + 15000;
            while (Date.now() < deadline) {
                const commands = await vscode.commands.getCommands(true);
                if (states.every(([id, present]) => commands.includes(id) === present)) { return; }
                await setTimeout(200);
            }
            const delta: EventCounts = {
                created: counts.created - before.created,
                changed: counts.changed - before.changed,
                deleted: counts.deleted - before.deleted,
            };
            const received = delta.created + delta.changed + delta.deleted;
            const stage = !expectsFileEvent
                ? '파일 이벤트가 필요 없는 단계다 — 초기 프리셋 로드나 선택 설정을 확인할 것'
                : received === 0
                    ? '같은 패턴의 감시자도 이벤트를 받지 못했다 — 확장 이전 단계(VS Code 파일 감시)에서 끊김'
                    : '같은 패턴의 감시자는 이벤트를 받았다 — TaskHub가 반영하지 못함';
            await failWithDiagnostics(
                `[${step}] 시간 내에 프리셋 명령 상태를 반영하지 못했다 (${states.map(([id, present]) => `${id} ${present ? '등록' : '해제'}`).join(', ')})`,
                stage,
                expectsFileEvent ? delta : undefined
            );
        };

        const oldCommand = buildActionCommandId(initialAction.id);
        const newId = 'presetWatch.new';
        const newCommand = buildActionCommandId(newId);
        try {
            await waitForCommands('초기 로드', { [oldCommand]: true, [newCommand]: false }, false);
            await waitForWatcherReady();

            lastWrite = `${presetPath} 변경 @ ${new Date().toISOString()}`;
            await fs.writeFile(presetPath, JSON.stringify([{ ...initialAction, id: newId }]));
            await waitForCommands('내용 변경', { [oldCommand]: false, [newCommand]: true }, true);

            lastWrite = `${presetPath} 삭제 @ ${new Date().toISOString()}`;
            await fs.unlink(presetPath);
            await waitForCommands('삭제', { [oldCommand]: false, [newCommand]: false }, true);
        } finally {
            subscriptions.forEach(subscription => subscription.dispose());
            watcher.dispose();
            probeWatcher.dispose();
            await Promise.all(probes.map(probe => fs.rm(probe, { force: true })));
            // 테스트 CLI의 watch 모드에서는 다음 실행도 같은 워크스페이스를 연다.
            await fs.writeFile(presetPath, initialPreset);
        }
    });
});
