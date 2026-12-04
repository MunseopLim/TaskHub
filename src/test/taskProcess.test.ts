import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import * as extension from '../extension';
import {
    ShellCommandError,
    TaskProcessRegistry,
    runCapturedProcess,
    shouldUntrackTerminatedChild,
    type CapturedProcessRequest,
    type TaskChildProcess,
} from '../taskProcess';

/** `exitCode`·`signalCode` 만 보는 registry 계약을 검사하기 위한 가짜 child. */
function fakeChild(pid: number): TaskChildProcess & { exitCode: number | null; signalCode: NodeJS.Signals | null } {
    const child = new EventEmitter() as unknown as TaskChildProcess & { exitCode: number | null; signalCode: NodeJS.Signals | null };
    Object.assign(child, { pid, exitCode: null, signalCode: null });
    return child;
}

async function flushMicrotasks(): Promise<void> {
    await new Promise(resolve => setImmediate(resolve));
}

suite('taskProcess — 태스크 프로세스 실행·종료 모듈', () => {
    suite('기존 export 호환', () => {
        test('extension.ts 는 같은 클래스·함수를 그대로 다시 내보낸다', () => {
            // `executeSingleTask` 의 `err instanceof ShellCommandError` 와 테스트들의
            // `instanceof` 단언이 두 모듈 사이에서 갈라지면 진단 처리가 조용히 꺼진다.
            assert.strictEqual(extension.ShellCommandError, ShellCommandError);
            assert.strictEqual(extension.shouldUntrackTerminatedChild, shouldUntrackTerminatedChild);
            assert.strictEqual(typeof extension.resolveRawShellExecutable, 'function');
            assert.strictEqual(extension.RAW_SHELL_UNSUPPORTED_ERROR, 'RawShellUnsupportedError');
        });
    });

    suite('TaskProcessRegistry', () => {
        test('generation 을 지정한 종료는 같은 태스크의 다른 실행을 건드리지 않는다', async () => {
            const killed: TaskChildProcess[] = [];
            const registry = new TaskProcessRegistry(async child => {
                killed.push(child);
                (child as { exitCode: number | null }).exitCode = 143;
                return true;
            }, () => undefined);
            const oldRun = fakeChild(101);
            const newRun = fakeChild(102);
            registry.track('build', 'compile', 1, oldRun);
            registry.track('build', 'compile', 2, newRun);

            assert.strictEqual(registry.terminate('build', 'compile', 1), true);
            await flushMicrotasks();

            assert.deepStrictEqual(killed, [oldRun]);
            assert.deepStrictEqual(registry.trackedChildren('build'), [newRun]);
            assert.deepStrictEqual(Array.from(registry.actionIds()), ['build']);
        });

        test('종료가 확인되지 않은 프로세스는 추적에 남기고 경고를 남긴다', async () => {
            const logs: string[] = [];
            const registry = new TaskProcessRegistry(async () => false, line => logs.push(line));
            const survivor = fakeChild(201);
            registry.track('flash', 'deploy', undefined, survivor);

            assert.strictEqual(registry.terminate('flash'), true);
            await flushMicrotasks();

            assert.deepStrictEqual(registry.trackedChildren('flash'), [survivor]);
            assert.ok(logs.some(line => line.includes('[WARN] Process 201') && line.includes("task 'deploy'")), logs.join('\n'));

            // 프로세스가 나중에 실제로 끝나면 close 경로의 untrack 이 정리한다.
            registry.untrack('flash', 'deploy', undefined, survivor);
            assert.strictEqual(registry.hasTrackedActions(), false);
            assert.strictEqual(registry.terminate('flash'), false);
        });

        test('인스턴스마다 registry 가 분리된다 (extension.ts 재로드 테스트의 전제)', () => {
            const first = new TaskProcessRegistry(async () => true, () => undefined);
            const second = new TaskProcessRegistry(async () => true, () => undefined);
            first.track('a', 't', 1, fakeChild(301));
            assert.strictEqual(first.hasTrackedActions(), true);
            assert.strictEqual(second.hasTrackedActions(), false);
            assert.strictEqual(second.collectShutdownChildren().size, 0);
        });

        test('보조 프로세스는 종료 대상에 포함되고 close 뒤 빠진다', () => {
            const registry = new TaskProcessRegistry(async () => true, () => undefined);
            const auxiliary = fakeChild(401);
            const actionChild = fakeChild(402);
            registry.trackAuxiliary(auxiliary);
            registry.track('a', 't', 1, actionChild);
            assert.deepStrictEqual(Array.from(registry.collectShutdownChildren()), [auxiliary, actionChild]);
            auxiliary.emit('close', 0, null);
            assert.deepStrictEqual(Array.from(registry.collectShutdownChildren()), [actionChild]);
            registry.clearActionTracking();
            assert.strictEqual(registry.collectShutdownChildren().size, 0);
        });
    });

    suite('runCapturedProcess', function () {
        this.timeout(20000);
        let dir: string;

        setup(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskhub-task-process-'));
        });

        teardown(() => {
            fs.rmSync(dir, { recursive: true, force: true });
        });

        function writeScript(name: string, body: string): string {
            fs.writeFileSync(path.join(dir, name), body);
            return `node ${name}`;
        }

        function request(command: string, overrides: Partial<CapturedProcessRequest> = {}): CapturedProcessRequest {
            return {
                command,
                args: [],
                raw: true,
                workingDirectory: dir,
                shownWorkingDirectory: dir,
                childEnv: process.env,
                useUtf8Console: true,
                windowsLookup: { env: process.env, cwd: dir },
                showVerboseLogs: false,
                captureLimitBytes: 1024 * 1024,
                redactCapturedOutput: false,
                discardCapturedOutput: false,
                taskKey: 'step',
                ...overrides,
            };
        }

        test('성공하면 stdout·stderr 를 돌려주고 추적을 정리하며 주입한 로그에 태스크 접두를 붙인다', async () => {
            const logs: string[] = [];
            const registry = new TaskProcessRegistry(async () => true, () => undefined);
            const command = writeScript('ok.js', "process.stdout.write('out-line'); process.stderr.write('err-line');");
            const result = await runCapturedProcess(
                request(command, { showVerboseLogs: true, actionKey: 'act', runGeneration: 7 }),
                { registry, log: line => logs.push(line), killTree: async () => true }
            );
            assert.deepStrictEqual(result, { stdout: 'out-line', stderr: 'err-line' });
            assert.strictEqual(registry.hasTrackedActions(), false, 'close 뒤에는 registry 에 남지 않는다');
            assert.ok(logs.some(line => line.startsWith('[task:step] [INFO] Executing command:')), logs.join('\n'));
            assert.ok(logs.includes('[task:step] [INFO] STDOUT: out-line'), logs.join('\n'));
        });

        test('0 이 아닌 종료는 출력과 종료 코드를 담은 ShellCommandError 로 거부한다', async () => {
            const registry = new TaskProcessRegistry(async () => true, () => undefined);
            const command = writeScript('fail.js', "process.stdout.write('partial'); process.stderr.write('main.c:3: error: boom'); process.exit(3);");
            await assert.rejects(
                runCapturedProcess(request(command), { registry, log: () => undefined, killTree: async () => true }),
                (error: unknown) => {
                    assert.ok(error instanceof ShellCommandError);
                    assert.strictEqual(error.exitCode, 3);
                    assert.strictEqual(error.stdout, 'partial');
                    assert.strictEqual(error.stderr, 'main.c:3: error: boom');
                    assert.ok(error.message.includes('main.c:3: error: boom'));
                    return true;
                }
            );
        });

        test('캡처 상한을 넘으면 트리 종료를 요청하고 CaptureLimitError 로 거부한다', async () => {
            const registry = new TaskProcessRegistry(async () => true, () => undefined);
            const killed: TaskChildProcess[] = [];
            const command = writeScript('flood.js', "process.stdout.write('x'.repeat(4096));");
            await assert.rejects(
                runCapturedProcess(request(command, { captureLimitBytes: 1024 }), {
                    registry,
                    log: () => undefined,
                    killTree: async child => { killed.push(child); return true; },
                }),
                (error: unknown) => error instanceof Error && error.name === 'CaptureLimitError'
            );
            assert.strictEqual(killed.length, 1, '상한 초과는 한 번만 트리 종료를 요청한다');
        });
    });
});
