import * as assert from 'assert';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    Action, MainViewProvider, executeAction, executeActionPipeline,
    executeShellCommand, registerStopActionCommand, runCommandCaptureLines, TaskTransitionEvent,
} from '../extension';
import { Action as PipelineAction, ActionItem, Task } from '../schema';
import { HistoryProvider } from '../providers/historyProvider';
import { actionStates } from '../providers/actionStatus';
import { buildBuiltinVariableContext } from '../builtinVariables';
import { ActionRunLogCollector } from '../runLogStore';
import { resolveWindowsDirectExecutable, TaskScheduler } from '../pipelineUtils';

/** `/proc/<pid>/stat`의 상태와 부모 PID. 형식은 `pid (comm) state ppid ...`이고 comm 에 괄호·공백이 있을 수 있어 마지막 ')' 뒤를 읽는다. */
function parseProcStat(text: string): { state: string; ppid: number } | undefined {
    const close = text.lastIndexOf(')');
    if (close < 0) { return undefined; }
    const [state, ppid] = text.slice(close + 2).split(' ');
    return state && /^\d+$/.test(ppid ?? '') ? { state, ppid: Number(ppid) } : undefined;
}

function procStat(pid: number): { state: string; ppid: number } | undefined {
    try { return parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return undefined; }
}

/**
 * `pid`가 아직 끝나지 않았으면 그 상태를, 끝났으면 `undefined`를 돌려준다.
 *
 * `kill(pid, 0)`은 종료됐지만 아직 거둬지지 않은 프로세스(Linux 상태 Z/X)에도
 * 성공한다. 남이 거둘 좀비(예: init 에 입양된 손자)는 이미 끝난 것으로 본다.
 * **이 프로세스의 직속 자식인 좀비는 끝나지 않은 것으로 본다** — Node 는 libuv 가
 * 자식을 거둔 뒤에야 `exit`/`close` 를 내므로, 그런 좀비가 보인다는 것은 `close`
 * 전에 진행했다는 증거다.
 */
function runningState(pid: number): string | undefined {
    try {
        process.kill(pid, 0);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') { return undefined; }
        throw error;
    }
    if (process.platform !== 'linux') { return 'running'; }
    const stat = procStat(pid);
    // kill 이후 사이에 거둬졌다.
    if (!stat) { return undefined; }
    const exited = stat.state === 'Z' || stat.state === 'X';
    if (exited && stat.ppid !== process.pid) { return undefined; }
    return `state ${stat.state}, ppid ${stat.ppid}, test pid ${process.pid}`;
}

suite('실행 경계 회귀', function () {
    this.timeout(15000);
    let workspace: string;
    let context: vscode.ExtensionContext;

    setup(() => {
        workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'taskhub-execution-review-'));
        const state = new Map<string, unknown>();
        const memento = {
            get: (key: string, fallback?: unknown) => state.has(key) ? state.get(key) : fallback,
            update: async (key: string, value: unknown) => { state.set(key, value); },
            keys: () => [...state.keys()],
        };
        context = {
            extensionPath: path.resolve(__dirname, '..', '..'), subscriptions: [],
            workspaceState: memento, globalState: memento,
            extensionMode: vscode.ExtensionMode.Test,
            extension: { packageJSON: { version: '0.0.0-test' } },
        } as unknown as vscode.ExtensionContext;
    });

    teardown(() => {
        actionStates.clear();
        fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    function run(action: PipelineAction, options: Parameters<typeof executeActionPipeline>[5] = {}): Promise<void> {
        return executeActionPipeline(action, context, 'review', workspace, [workspace], {
            builtinVariables: buildBuiltinVariableContext({
                workspaceFolder: workspace, extensionPath: context.extensionPath,
                environment: {}, strict: true,
            }),
            ...options,
        });
    }

    test('IT-300: Windows 캡처와 목록 생성은 cwd에 심은 시스템 셸 대신 실제 시스템 셸을 실행한다', async function () {
        if (process.platform !== 'win32') { this.skip(); }
        const whoami = path.join(process.env.SystemRoot!, 'System32', 'whoami.exe');
        for (const name of ['powershell.exe', 'pwsh.exe', 'cmd.exe']) {
            fs.copyFileSync(whoami, path.join(workspace, name));
        }
        assert.strictEqual((await executeShellCommand('echo', ['trusted-command'], workspace)).stdout.trim(), 'trusted-command');
        assert.strictEqual((await executeShellCommand('Write-Output trusted-shell', [], workspace,
            undefined, undefined, undefined, undefined, undefined, undefined, false, undefined, undefined, false, true)).stdout.trim(), 'trusted-shell');
        assert.deepStrictEqual(await runCommandCaptureLines('echo trusted-cmd', workspace), ['trusted-cmd']);
    });

    test('IT-301: Windows 캡처의 대소문자가 다른 환경 재정의는 실제 자식과 PATH 실행 계획에 적용된다', async function () {
        if (process.platform !== 'win32') { this.skip(); }
        const directory = path.join(workspace, 'toolchain');
        fs.mkdirSync(directory);
        fs.copyFileSync(resolveWindowsDirectExecutable('node')!, path.join(directory, 'env-probe.exe'));
        fs.writeFileSync(path.join(workspace, 'env.cjs'), "process.stdout.write(process.env.TEMP);");
        const result = await executeShellCommand('env-probe', ['env.cjs'], workspace,
            { path: directory, temp: 'taskhub-override' });
        assert.strictEqual(result.stdout, 'taskhub-override');
    });

    for (const type of ['command', 'shell'] as const) {
        test(`${type} 캡처는 stdin EOF를 전달해 입력 없는 명령을 종료한다`, async () => {
            fs.writeFileSync(path.join(workspace, 'stdin.cjs'),
                "const fs = require('fs'); process.stdout.write('eof:' + fs.readFileSync(0, 'utf8').length);");
            const output = path.join(workspace, 'result.txt');
            await run({ description: '', tasks: [{
                id: 'read', type, command: 'node', args: ['stdin.cjs'], timeoutSeconds: 3,
                passTheResultToNextTask: true, output: { mode: 'file', filePath: output },
            }] });
            assert.strictEqual(fs.readFileSync(output, 'utf8'), 'eof:0');
        });
    }

    for (const selector of ['when', 'switch'] as const) {
        function failingTask(continueOnError: boolean): Task {
            const common = { id: 'bad', parallel: true, continueOnError };
            return selector === 'when'
                ? { ...common, type: 'stringManipulation', function: 'trim', input: 'x', when: { var: '${env:MISSING}', equals: 'x' } }
                : { ...common, type: 'switch', on: '${env:MISSING}', cases: { x: { type: 'stringManipulation', function: 'trim', input: 'x' } } };
        }

        test(`${selector} 평가 실패도 continueOnError와 로그·진행 상태를 따른다`, async () => {
            const action: PipelineAction = { description: '', tasks: [failingTask(true), {
                id: 'after', type: 'writeFile', path: 'after.txt', content: 'continued',
            }] };
            const collector = new ActionRunLogCollector('review', 'review', Date.now(), action.tasks);
            const transitions: TaskTransitionEvent[] = [];
            await run(action, { runLogCollector: collector, onTaskTransition: e => transitions.push(e) });
            assert.strictEqual(fs.readFileSync(path.join(workspace, 'after.txt'), 'utf8'), 'continued');
            assert.ok(transitions.some(e => e.taskId === 'bad' && e.state === 'skipped'));
            const failed = collector.finish('success', Date.now()).tasks.find(t => t.taskId === 'bad')!;
            assert.strictEqual(failed.status, 'continued');
            assert.strictEqual(failed.errorCode, 'sensitive-hidden');
            assert.ok(failed.error && !failed.error.includes('MISSING'), '환경변수 조건의 오류는 기존 민감정보 정책대로 가린다');
        });

        test(`${selector} 평가 실패 후에도 이미 시작한 병렬 형제가 끝날 때까지 추적한다`, async () => {
            const original = vscode.window.showOpenDialog;
            let release!: (value: vscode.Uri[] | undefined) => void;
            let opened!: () => void;
            const shown = new Promise<void>(resolve => { opened = resolve; });
            const dialog = new Promise<vscode.Uri[] | undefined>(resolve => { release = resolve; });
            (vscode.window as any).showOpenDialog = () => { opened(); return dialog; };
            let settled = false;
            const execution = run({ description: '', tasks: [
                { id: 'dialog', type: 'fileDialog', parallel: true }, failingTask(false),
            ] }).then(() => { settled = true; }, error => { settled = true; return error as Error; });
            try {
                await shown;
                await new Promise<void>(resolve => setImmediate(resolve));
                assert.strictEqual(settled, false, '형제 대화상자가 남아 있는데 실행 추적을 종료했다');
                release(undefined);
                assert.ok(await execution instanceof Error);
            } finally {
                release(undefined);
                await execution;
                (vscode.window as any).showOpenDialog = original;
            }
        });
    }

    test('parseProcStat는 comm 의 괄호·공백과 무관하게 상태와 부모 PID를 읽는다', () => {
        assert.deepStrictEqual(parseProcStat('7 (node) S 3097 7 7 0 -1'), { state: 'S', ppid: 3097 });
        assert.deepStrictEqual(parseProcStat('123 (a) b) c) Z 1 2 3'), { state: 'Z', ppid: 1 });
        assert.deepStrictEqual(parseProcStat('9 (my proc) R 42 9'), { state: 'R', ppid: 42 });
        assert.strictEqual(parseProcStat('garbage'), undefined);
        assert.strictEqual(parseProcStat('5 (x) Z'), undefined);
    });

    test('runningState는 남이 거둘 좀비만 끝난 것으로 본다', async function () {
        if (process.platform === 'win32') { this.skip(); }
        // 백그라운드 sleep 의 부모는 exec 된 `sleep 5` 가 되고, 그 부모는 자식을 거두지 않는다.
        // 백그라운드 쪽을 0.3초 재워 셸이 exec 하기 전에 거두는 일이 없게 한다.
        const holder = spawn('/bin/sh', ['-c', 'sleep 0.3 & echo $!; exec sleep 5'], { stdio: ['ignore', 'pipe', 'ignore'] });
        try {
            const zombie = await new Promise<number>((resolve, reject) => {
                let text = '';
                holder.stdout!.on('data', chunk => {
                    text += chunk;
                    if (text.includes('\n')) { resolve(Number(text.trim())); }
                });
                holder.on('error', reject);
            });
            assert.ok(runningState(holder.pid!), 'A sleeping process is running.');
            if (process.platform === 'linux') {
                const deadline = Date.now() + 3000;
                while (procStat(zombie)?.state !== 'Z' && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 20)); }
                assert.deepStrictEqual(procStat(zombie), { state: 'Z', ppid: holder.pid }, 'The background child must be a zombie of the holder.');
                // kill(pid, 0) 은 좀비에도 성공한다 — 그래서 runningState 가 필요하다.
                process.kill(zombie, 0);
                assert.strictEqual(runningState(zombie), undefined);
            }
        } finally {
            holder.kill('SIGKILL');
        }
    });

    test('runningState는 이 프로세스가 아직 거두지 않은 직속 자식 좀비를 끝나지 않은 것으로 본다', async function () {
        if (process.platform !== 'linux') { this.skip(); }
        const child = spawn('/bin/sh', ['-c', 'exit 0'], { stdio: 'ignore' });
        const exited = new Promise(resolve => child.on('close', resolve));
        const pid = child.pid!;
        // 이벤트 루프를 막아 libuv 가 거두지 못하게 한 채로 좀비가 되기를 기다린다.
        const deadline = Date.now() + 3000;
        while (procStat(pid)?.state !== 'Z' && Date.now() < deadline) { /* busy wait */ }
        const stat = procStat(pid);
        const state = runningState(pid);
        await exited;
        assert.deepStrictEqual(stat, { state: 'Z', ppid: process.pid });
        assert.match(state ?? '', /^state Z, ppid \d+/);
        assert.strictEqual(runningState(pid), undefined, 'Once reaped, the child is gone.');
    });

    test('예기치 않은 스케줄러 예외는 실행 중인 형제 프로세스를 중단하고 종료까지 기다린다', async () => {
        const originalDialog = vscode.window.showOpenDialog;
        const originalComplete = TaskScheduler.prototype.markCompleted;
        const marker = new Error('unexpected scheduler failure');
        const pidFile = path.join(workspace, 'child.pid');
        const script = path.join(workspace, 'child.cjs');
        fs.writeFileSync(script, [
            "const fs = require('fs');",
            // 실패했을 때 직속 자식이었는지 알 수 있게 부모와 실행 파일도 남긴다. rename 으로 반쯤 쓴 내용이 읽히지 않게 한다.
            "fs.writeFileSync('child.pid.tmp', [process.pid, process.ppid, process.execPath].join(' '));",
            "fs.renameSync('child.pid.tmp', 'child.pid');",
            // SIGTERM 뒤에도 잠시 살아 있어, 종료를 기다리지 않고 진행하는 회귀가 타이밍과 무관하게 걸린다.
            // 0.3초는 종료 유예(1초)와 drain 상한(2초) 안이다.
            "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300));",
            "setInterval(() => {}, 1000);",
        ].join('\n'));
        let release!: (uris: vscode.Uri[]) => void;
        const dialog = new Promise<vscode.Uri[]>(resolve => { release = resolve; });
        vscode.window.showOpenDialog = () => dialog;
        TaskScheduler.prototype.markCompleted = function (id) {
            if (id === 'scheduler-error') { throw marker; }
            originalComplete.call(this, id);
        };
        let childPid: number | undefined;
        const execution = run({ description: '', tasks: [
            { id: 'sibling', type: 'command', command: 'node', args: [script], parallel: true, passTheResultToNextTask: true, timeoutSeconds: 10 },
            { id: 'scheduler-error', type: 'fileDialog', parallel: true },
        ] }, { abortDrainTimeoutMs: 2000 }).then(() => undefined, error => error);
        try {
            const deadline = Date.now() + 5000;
            while (!fs.existsSync(pidFile) && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 20)); }
            assert.ok(fs.existsSync(pidFile), 'The sibling must be running before injecting the scheduler exception.');
            const childInfo = fs.readFileSync(pidFile, 'utf8');
            childPid = Number(childInfo.split(' ')[0]);
            assert.ok(childPid > 0, childInfo);
            assert.ok(runningState(childPid), 'The sibling must still be running before the exception.');
            release([vscode.Uri.file(script)]);
            assert.strictEqual(await execution, marker);
            // 일정 시간 기다렸다 확인하지 않는다. 거부 시점에 이미 끝나 있어야 한다.
            const after = runningState(childPid);
            assert.strictEqual(after, undefined,
                `Pipeline rejection must wait for the owned child to exit (child pid/ppid/exec: ${childInfo}; now ${after}).`);
        } finally {
            release([]);
            if (childPid) { try { process.kill(childPid, 'SIGKILL'); } catch { /* Already drained. */ } }
            await execution;
            vscode.window.showOpenDialog = originalDialog;
            TaskScheduler.prototype.markCompleted = originalComplete;
        }
    });

    test('Stop을 두 번 눌러도 History는 cancelled이고 실패 알림이 없다', async () => {
        const originalDialog = vscode.window.showOpenDialog;
        const originalError = vscode.window.showErrorMessage;
        const originalRegister = vscode.commands.registerCommand;
        let release!: (value: vscode.Uri[] | undefined) => void;
        let opened!: () => void;
        const shown = new Promise<void>(resolve => { opened = resolve; });
        const dialog = new Promise<vscode.Uri[] | undefined>(resolve => { release = resolve; });
        const errors: string[] = [];
        let stop!: (item: Action) => void;
        (vscode.window as any).showOpenDialog = () => { opened(); return dialog; };
        (vscode.window as any).showErrorMessage = async (message: string) => { errors.push(message); };
        (vscode.commands as any).registerCommand = (_id: string, handler: typeof stop) => {
            stop = handler;
            return new vscode.Disposable(() => {});
        };
        const item: ActionItem = { id: 'double-stop', title: 'double-stop', action: {
            description: '', tasks: [{ id: 'dialog', type: 'fileDialog' }],
        } };
        const history = new HistoryProvider(context);
        const view = new MainViewProvider(context, () => [item]);
        const registration = registerStopActionCommand(history);
        const execution = executeAction(item, context, view, history).catch(error => error);
        try {
            await shown;
            const row = new Action(item.title, item.action!, vscode.TreeItemCollapsibleState.None, context, item.id);
            stop(row);
            stop(row);
            release(undefined);
            await execution;
            assert.strictEqual(history.getHistory()[0].status, 'cancelled');
            assert.strictEqual(history.getHistory()[0].cancelKind, 'stopped');
            assert.deepStrictEqual(errors, []);
        } finally {
            release(undefined);
            await execution;
            registration.dispose();
            view.dispose();
            (vscode.commands as any).registerCommand = originalRegister;
            (vscode.window as any).showOpenDialog = originalDialog;
            (vscode.window as any).showErrorMessage = originalError;
        }
    });

    test('큰 stderr는 오류 요약만 제한하고 원본 진단 출력은 보존한다', async () => {
        fs.writeFileSync(path.join(workspace, 'failure.cjs'),
            "process.stderr.write('x'.repeat(1024 * 1024) + '\\nfinal diagnostic'); process.exitCode = 7;");
        await assert.rejects(executeShellCommand('node', ['failure.cjs'], workspace), (error: any) => {
            assert.ok(error.message.length < 4500);
            assert.match(error.message, /final diagnostic/);
            assert.match(error.message, /7/);
            assert.ok(error.stderr.length > 1024 * 1024);
            return true;
        });
    });

    test('큰 stderr가 History와 실패 알림에 전체 저장되지 않는다', async () => {
        const script = path.join(workspace, 'history-failure.cjs');
        fs.writeFileSync(script, "process.stderr.write('x'.repeat(1024 * 1024) + '\\nfinal diagnostic'); process.exitCode = 7;");
        const originalError = vscode.window.showErrorMessage;
        const messages: string[] = [];
        (vscode.window as any).showErrorMessage = async (message: string) => { messages.push(message); };
        const item: ActionItem = { id: 'bounded-failure', title: 'bounded-failure', action: {
            description: '', tasks: [{ id: 'fail', type: 'command', command: 'node', args: [script], passTheResultToNextTask: true }],
        } };
        const history = new HistoryProvider(context);
        const view = new MainViewProvider(context, () => [item]);
        try {
            await assert.rejects(executeAction(item, context, view, history));
            const entry = history.getHistory()[0];
            assert.strictEqual(entry.status, 'failure');
            assert.ok(entry.output && entry.output.length < 4500);
            assert.match(entry.output, /final diagnostic/);
            assert.strictEqual(messages.length, 1);
            assert.ok(messages[0].length < 600);
            assert.match(messages[0], /final diagnostic/);
            assert.match(messages[0], /7/);
        } finally {
            view.dispose();
            (vscode.window as any).showErrorMessage = originalError;
        }
    });

    test('stderr의 명령 링크는 실패 알림에서만 무력화하고 History 원문은 유지한다', async () => {
        const script = path.join(workspace, 'notification-link.cjs');
        const untrustedText = '[Inspect](command:taskhub.testProbe)';
        fs.writeFileSync(script, `process.stderr.write(${JSON.stringify(untrustedText)}); process.exitCode = 7;`);
        const originalError = vscode.window.showErrorMessage;
        const messages: string[] = [];
        (vscode.window as any).showErrorMessage = async (message: string) => { messages.push(message); };
        try {
            for (const failMessage of [undefined, '[Failure](command:taskhub.testProbe)']) {
                const item: ActionItem = { id: 'notification-link', title: '[Action](command:taskhub.testProbe)', action: {
                    description: '', failMessage,
                    tasks: [{ id: 'fail', type: 'command', command: 'node', args: [script], passTheResultToNextTask: true }],
                } };
                const history = new HistoryProvider(context);
                const view = new MainViewProvider(context, () => [item]);
                try {
                    await assert.rejects(executeAction(item, context, view, history));
                    assert.ok(history.getHistory()[0].output?.includes(untrustedText), 'History 진단 원문을 바꾸면 안 된다');
                    const message = messages.at(-1)!;
                    assert.ok(message.includes('［Inspect］(command：taskhub.testProbe)'), message);
                    assert.ok(!/[\[\]]|command:/i.test(message), '알림에서 외부 명령 링크를 클릭할 수 있으면 안 된다');
                } finally {
                    view.dispose();
                }
            }
            assert.strictEqual(messages.length, 2);
        } finally {
            (vscode.window as any).showErrorMessage = originalError;
        }
    });

    test('민감·일반 병렬 실패가 섞인 디버그 재실행 알림도 stderr 명령 링크를 무력화한다', async () => {
        const untrustedText = '[Inspect](command:taskhub.testProbe)';
        const secret = 'notification-review-synthetic-secret';
        const publicScript = path.join(workspace, 'public-parallel-failure.cjs');
        const sensitiveScript = path.join(workspace, 'sensitive-parallel-failure.cjs');
        fs.writeFileSync(publicScript, `process.stderr.write(${JSON.stringify(untrustedText)}); process.exitCode = 7;`);
        fs.writeFileSync(sensitiveScript, 'process.stderr.write(process.argv[2]); process.exitCode = 8;');
        const originalInput = vscode.window.showInputBox;
        const originalError = vscode.window.showErrorMessage;
        const messages: Array<{ message: string; choices: unknown[] }> = [];
        (vscode.window as any).showInputBox = async () => secret;
        (vscode.window as any).showErrorMessage = async (message: string, ...choices: unknown[]) => {
            messages.push({ message, choices });
        };
        const item: ActionItem = { id: 'mixed-notification-link', title: 'Mixed parallel failures', action: {
            description: '', tasks: [
                { id: 'token', type: 'inputBox', password: true },
                { id: 'sensitive', type: 'command', command: 'node', args: [sensitiveScript, '${token.value}'], parallel: true, passTheResultToNextTask: true },
                { id: 'public', type: 'command', command: 'node', args: [publicScript], parallel: true, passTheResultToNextTask: true },
            ],
        } };
        const history = new HistoryProvider(context);
        const view = new MainViewProvider(context, () => [item]);
        try {
            await assert.rejects(executeAction(item, context, view, history), (error: unknown) => {
                assert.ok(error instanceof AggregateError, 'Both parallel failures must reach the same notification.');
                assert.strictEqual(error.errors.length, 2);
                assert.ok(error.message.includes(untrustedText), 'The ordinary stderr must remain intact in the aggregate error.');
                assert.ok(!error.message.includes(secret), 'The sensitive failure must still hide its original output.');
                return true;
            });
            assert.strictEqual(messages.length, 1);
            const notification = messages[0];
            assert.strictEqual(notification.choices.length, 1, 'This must exercise the sensitive-debug offer, not the regular failure toast.');
            assert.match(String(notification.choices[0]), /sensitive debug|민감 디버그/);
            assert.ok(notification.message.includes('［Inspect］(command：taskhub.testProbe)'), notification.message);
            assert.ok(!/[\[\]]|command:/i.test(notification.message));
            assert.ok(history.getHistory()[0].output?.includes(untrustedText), 'History must preserve the ordinary stderr.');
            assert.ok(!JSON.stringify(history.getHistory()[0]).includes(secret));
        } finally {
            view.dispose();
            (vscode.window as any).showInputBox = originalInput;
            (vscode.window as any).showErrorMessage = originalError;
        }
    });

});
