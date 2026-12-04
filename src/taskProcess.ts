/**
 * 태스크가 직접 띄우는 하위 프로세스의 실행·종료.
 *
 * `extension.ts` 에서 분리했다. 이 모듈은 **프로세스 수준의 책임만** 진다:
 * spawn 경로 선택(POSIX 셸 / Windows native argv / PowerShell 폴백), 출력 수집과
 * 상한, 시간 제한·취소에 따른 트리 종료, 액션·태스크별 하위 프로세스 registry.
 *
 * 무엇을 실행할지(보간·cwd·환경 병합·설정 읽기)와 액션 실행 문맥(취소 토큰,
 * 민감 데이터 표시)은 호출부가 정한다. 로그를 쓸 채널과 트리 종료 함수도
 * 호출부가 넘긴다 — 모듈이 자기 OutputChannel 을 만들면 같은 이름의 채널이
 * 둘이 되고, `extension.ts` 를 다시 불러오는 테스트가 출력을 가로챌 수 없다.
 */
import { spawn } from 'child_process';
import { StringDecoder } from 'string_decoder';
import type { CancellationToken } from 'vscode';
import { t } from './i18n';
import { windowsCmdPath, windowsPowerShellPath } from './processEnvironment';
import {
    buildNativeCommandInvocation,
    buildPosixCommandLine,
    buildPowerShellFileRedirectionPreamble,
    buildPowerShellInvocation,
    buildPowerShellUtf8Preamble,
    buildRawPowerShellCommandLine,
    buildRawShellCommandLine,
    encodePowerShellScript,
    mergeCommandAndArgs,
    rawCommandUsesChainOperators,
    resolvePwshPath,
    resolveWindowsTaskSpawn,
    selectWindowsRawShell,
    withPowerShellExitCode,
    wouldExceedCaptureLimit,
    type WindowsExecutableLookup,
} from './pipelineUtils';

export type TaskChildProcess = ReturnType<typeof spawn>;
export type ProcessLog = (line: string) => void;
export type ProcessTreeKiller = (child: TaskChildProcess) => Promise<boolean>;
export type RawOutputObserver = (target: 'stdout' | 'stderr', chunk: string) => void;

/**
 * Error thrown by `executeShellCommand` when the spawned process exits
 * with a non-zero code. Carries the captured `stdout` / `stderr` strings
 * so callers (notably `executeSingleTask` for `output.diagnostics`) can
 * still parse compiler errors out of a *failed* build — the case where
 * Problems-panel navigation matters most. The `message` mirrors the
 * historical reject value (stderr or a synthetic "exit code N") so
 * existing failure-message UX (history.output, action failure toast) is
 * preserved verbatim.
 */
export class ShellCommandError extends Error {
    constructor(
        message: string,
        public readonly stdout: string,
        public readonly stderr: string,
        public readonly exitCode: number | null,
        /**
         * 종료 시그널. 프로세스가 죽어서 끝난 경우 `exitCode` 는 `null` 이라
         * 그것만으로는 "왜 끝났는지"를 알 수 없다 — 비밀번호를 쓰는 태스크는
         * 상세 출력을 가리므로, 이 값이 사용자에게 남는 몇 안 되는 단서다.
         */
        public readonly signal: NodeJS.Signals | null = null
    ) {
        super(message);
        this.name = 'ShellCommandError';
    }
}

/**
 * 확장 비활성화 시 추적 중인 VS Code Task와 직접 spawn한 프로세스를 모두 끝낸다.
 * child 종료는 병렬로 기다려, 프로세스마다 최대 2초인 `killProcessTree` 상한이
 * 여러 개 있을 때 직렬로 누적되지 않게 한다.
 */
export async function terminateTrackedWork(
    taskExecutions: Iterable<{ terminate(): void }>,
    childProcesses: Iterable<TaskChildProcess>,
    killTree: ProcessTreeKiller
): Promise<void> {
    for (const execution of taskExecutions) {
        try { execution.terminate(); } catch { /* 다른 실행과 child 종료는 계속한다. */ }
    }
    await Promise.allSettled(Array.from(childProcesses, child => killTree(child)));
}

/**
 * 종료를 시도한 자식을 registry 에서 빼도 되는가.
 *
 * 기준은 "시그널을 보냈다"가 아니라 **"끝났다"** 이다. `killProcessTree` 는
 * timeout·권한 문제·`ESRCH` 로 실패해도 resolve 하므로, 그 반환값이나 호출
 * 사실만으로 지우면 아직 살아 있는 프로세스가 *Stop All* 의 시야에서 사라진다.
 *
 * `child.killed` 도 쓰지 않는다 — 그 값 역시 "시그널 전송됨"일 뿐이다.
 */
export function shouldUntrackTerminatedChild(
    child: { exitCode: number | null; signalCode: NodeJS.Signals | null }
): boolean {
    return child.exitCode !== null || child.signalCode !== null;
}

/**
 * 액션 실행 generation 과 태스크 id 를 합친 내부 키. 늦게 도착한 이전 실행의
 * 이벤트가 같은 id 를 쓰는 새 실행의 슬롯을 덮거나 지우지 못하게 한다.
 */
export function taskGenerationBucketKey(taskId: string, generation?: number): string {
    return `${generation ?? 'legacy'}\u0000${taskId}`;
}

interface ChildProcessBucket {
    readonly taskId: string;
    readonly generation: number | undefined;
    readonly processes: Set<TaskChildProcess>;
}

/**
 * 액션·태스크별로 직접 spawn 한 프로세스와 준비 단계 보조 프로세스의 registry.
 *
 * *Stop Action*·시간 제한·*Stop All*·확장 종료가 모두 이 registry 를 통해
 * 프로세스 트리를 끝낸다. 항목은 **종료가 확인된 뒤에만** 뺀다.
 */
export class TaskProcessRegistry {
    private readonly actionChildProcesses = new Map<string, Map<string, ChildProcessBucket>>();

    /**
     * 태스크 실행 전 준비 단계의 보조 프로세스(`itemsFromCommand` 목록 생성, 로그인 셸 env 탐색).
     * POSIX에서 `detached`로 자기 프로세스 그룹을 가지므로, 창을 다시 로드할 때 종료하지 않으면
     * 네트워크를 기다리는 `git fetch` 같은 명령이 extension host 밖에서 고아로 계속 돈다.
     * 액션 registry에는 속하지 않으므로 `deactivate()`만 이 집합을 함께 종료한다.
     */
    private readonly auxiliaryChildProcesses = new Set<TaskChildProcess>();

    constructor(
        private readonly killTree: ProcessTreeKiller,
        private readonly log: ProcessLog
    ) {}

    trackAuxiliary(child: TaskChildProcess): void {
        this.auxiliaryChildProcesses.add(child);
        const release = () => { this.auxiliaryChildProcesses.delete(child); };
        child.once('close', release);
        child.once('error', release);
    }

    /** 확장 종료 때 트리째 종료할 모든 하위 프로세스(액션 registry + 준비 단계 보조 프로세스). */
    collectShutdownChildren(): Set<TaskChildProcess> {
        const childProcesses = new Set<TaskChildProcess>(this.auxiliaryChildProcesses);
        for (const perAction of this.actionChildProcesses.values()) {
            for (const bucket of perAction.values()) {
                for (const child of bucket.processes) { childProcesses.add(child); }
            }
        }
        return childProcesses;
    }

    /** 지금 이 액션에 대해 *Stop All* 이 볼 수 있는 자식 프로세스들 (읽기 전용 사본). */
    trackedChildren(actionId: string): TaskChildProcess[] {
        const perAction = this.actionChildProcesses.get(actionId);
        if (!perAction) { return []; }
        const found: TaskChildProcess[] = [];
        for (const bucket of perAction.values()) {
            for (const child of bucket.processes) { found.push(child); }
        }
        return found;
    }

    /** 추적 중인 하위 프로세스가 있는 액션 id. */
    actionIds(): IterableIterator<string> {
        return this.actionChildProcesses.keys();
    }

    hasTrackedActions(): boolean {
        return this.actionChildProcesses.size > 0;
    }

    /** 액션 registry 를 비운다 (프로세스를 종료하지 않는다 — 확장 종료 정리용). */
    clearActionTracking(): void {
        this.actionChildProcesses.clear();
    }

    track(actionKey: string, taskKey: string, generation: number | undefined, child: TaskChildProcess): void {
        const bucketKey = taskGenerationBucketKey(taskKey, generation);
        let perAction = this.actionChildProcesses.get(actionKey);
        if (!perAction) {
            perAction = new Map();
            this.actionChildProcesses.set(actionKey, perAction);
        }
        let bucket = perAction.get(bucketKey);
        if (!bucket) {
            bucket = {
                taskId: taskKey,
                generation,
                processes: new Set<TaskChildProcess>(),
            };
            perAction.set(bucketKey, bucket);
        }
        bucket.processes.add(child);
    }

    untrack(actionKey: string, taskKey: string, generation: number | undefined, child: TaskChildProcess): void {
        const bucketKey = taskGenerationBucketKey(taskKey, generation);
        const perAction = this.actionChildProcesses.get(actionKey);
        if (!perAction) { return; }
        const bucket = perAction.get(bucketKey);
        if (!bucket) { return; }
        bucket.processes.delete(child);
        if (bucket.processes.size === 0) {
            perAction.delete(bucketKey);
            if (perAction.size === 0) {
                this.actionChildProcesses.delete(actionKey);
            }
        }
    }

    /**
     * 액션(또는 그 한 태스크·한 generation)의 하위 프로세스 트리를 종료한다.
     * 종료 시도를 시작했으면 true. 완료는 기다리지 않는다(동기 계약).
     */
    terminate(actionId: string, taskId?: string, generation?: number): boolean {
        const perAction = this.actionChildProcesses.get(actionId);
        if (!perAction || perAction.size === 0) {
            return false;
        }

        const killSet = (set: Set<TaskChildProcess>, label: string): boolean => {
            if (set.size === 0) { return false; }
            for (const child of set) {
                try {
                    // 트리 종료 — 셸 래퍼만 죽이면 그 아래 빌드/플래시 명령이
                    // 고아로 남아 계속 돈다 (0.6.36 이전의 동작).
                    //
                    // `child.killed` 로 건너뛰지 않는다: 그 값은 "시그널 전송됨"일
                    // 뿐이라, 다른 경로가 래퍼에만 kill 을 보낸 상태에서도 자손은
                    // 살아 있을 수 있다.
                    //
                    // 이 함수는 동기 계약(호출부가 boolean 을 즉시 쓴다)이라
                    // 완료를 기다리지 않는다. 대신 **종료가 확인된 뒤에**
                    // registry 에서 뺀다 — 곧바로 지우면 종료가 실패하거나 늦은
                    // 프로세스를 *Stop All* 로 다시 찾을 수 없고, 이전 프로세스가
                    // 살아 있는 채로 같은 액션을 재실행하게 된다.
                    void this.killTree(child)
                        .then(() => {
                            // **실제로 죽었을 때만** 등록을 해제한다.
                            //
                            // `killProcessTree` 는 timeout·권한 문제·`ESRCH` 로
                            // 실패해도 resolve 한다. 반환값을 무시하고 지우면 아직
                            // 살아 있는 프로세스가 registry 에서 사라져 *Stop All*
                            // 이 다시 찾지 못하고, 사용자는 첫 Stop 이 실패한 것을
                            // 알 방법도 없다. *Stop All* 이 상태 맵 대신 세 소스를
                            // 합집합하는 것도 같은 이유다.
                            //
                            // boolean 대신 프로세스 상태를 직접 본다 — "시그널을
                            // 보냈다"가 아니라 "끝났다"가 판단 기준이다. 남겨 둔
                            // 항목은 나중에 프로세스가 죽을 때 `close` 핸들러의
                            // `untrack` 이 정리하므로 새지 않는다.
                            if (shouldUntrackTerminatedChild(child)) {
                                set.delete(child);
                                return;
                            }
                            this.log(
                                `[WARN] Process ${child.pid} for ${label} did not exit after the termination attempt; ` +
                                'keeping it tracked so *Stop All Actions* can retry.'
                            );
                        })
                        .catch(() => { /* 종료를 확인하지 못했다 — 남겨 두고 재시도에 맡긴다 */ });
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    this.log(`[ERROR] Failed to terminate child process for ${label}: ${msg}`);
                    set.delete(child);
                }
            }
            return true;
        };

        // registry 는 `killSet` 이 프로세스별 종료를 확인하며 비운다. 여기서
        // 통째로 지우면 아직 살아 있는 프로세스를 추적할 방법이 사라진다.
        // 비워진 슬롯만 정리한다.
        const sweepEmpty = () => {
            for (const [key, bucket] of Array.from(perAction)) {
                if (bucket.processes.size === 0) { perAction.delete(key); }
            }
            if (perAction.size === 0) { this.actionChildProcesses.delete(actionId); }
        };

        if (taskId !== undefined) {
            const buckets = generation === undefined
                ? Array.from(perAction.values()).filter(bucket => bucket.taskId === taskId)
                : [perAction.get(taskGenerationBucketKey(taskId, generation))].filter(
                    (bucket): bucket is ChildProcessBucket => bucket !== undefined
                );
            let killed = false;
            for (const bucket of buckets) {
                if (killSet(bucket.processes, `action '${actionId}' task '${taskId}'`)) { killed = true; }
            }
            sweepEmpty();
            return killed;
        }

        let terminatedAny = false;
        for (const bucket of perAction.values()) {
            if (killSet(bucket.processes, `action '${actionId}' task '${bucket.taskId}'`)) { terminatedAny = true; }
        }
        sweepEmpty();
        return terminatedAny;
    }
}

/**
 * raw `shell` 을 실행할 Windows 인터프리터를 고른다. 고를 수 없으면 원인과
 * 해결책을 담아 던진다.
 *
 * Windows PowerShell 5.1 에 `&&` 를 넘기면 *"The token '&&' is not a valid
 * statement separator"* 라는 파스 오류만 나온다 — 사용자는 자기 명령이 틀렸다고
 * 읽지, 인터프리터가 그 문법을 모른다고 읽지 않는다.
 *
 * **`command` 만 넘긴다** (`args` 를 붙인 완성된 줄이 아니다). `args` 는 우리가
 * 항상 인용하므로 그 안의 `&&` 는 연산자가 될 수 없는데, 완성된 줄을 스캔하면
 * 그것까지 걸려 정상 명령이 거부된다.
 */
/** 인터프리터를 고르지 못했을 때의 오류 이름. 상세를 가리는 경로에서도 노출한다. */
export const RAW_SHELL_UNSUPPORTED_ERROR = 'RawShellUnsupportedError';

export function resolveRawShellExecutable(
    command: string,
    lookup: Partial<WindowsExecutableLookup> = {}
): string {
    // POSIX 에서는 PATH 를 `;` 로 쪼개는 Windows 조회가 의미 없다 — 호출부가
    // 모두 win32 가드 안에 있지만, 미래의 호출자가 엉뚱한 오류를 보지 않도록
    // 여기서도 막는다.
    if (process.platform !== 'win32') { return 'powershell.exe'; }
    const needsChain = rawCommandUsesChainOperators(command);
    const executable = selectWindowsRawShell(needsChain, needsChain ? resolvePwshPath(lookup) : undefined);
    if (!executable) {
        // 이름을 붙여 둔다 — 민감 one-shot 처럼 실패 상세를 일부러 가리는
        // 경로에서도 이 메시지만은 그대로 보여야 한다. 명령 텍스트나 비밀을
        // 담지 않으므로 노출해도 안전하다.
        const error = new Error(t(
            `이 명령은 '&&' 또는 '||' 를 사용하는데, Windows PowerShell 5.1('powershell.exe')은 이 연산자를 지원하지 않습니다 — PowerShell 7('pwsh.exe')부터 도입됐습니다. PowerShell 7 을 설치하거나(PATH 에 있으면 자동으로 사용합니다), 태스크를 둘로 나누세요. 파이프라인은 앞 단계가 실패하면 뒤 단계를 실행하지 않으므로 '&&' 와 의미가 같고, 어느 단계가 실패했는지도 드러납니다.`,
            `This command uses '&&' or '||', which Windows PowerShell 5.1 ('powershell.exe') does not support — those operators arrived in PowerShell 7 ('pwsh.exe'). Install PowerShell 7 (it is used automatically when on PATH), or split the task in two. A pipeline already stops at the first failing step, so it means the same thing as '&&' and also shows which step failed.`
        ));
        error.name = RAW_SHELL_UNSUPPORTED_ERROR;
        throw error;
    }
    return executable;
}

/** {@link runCapturedProcess} 에 넘기는, 이미 해석이 끝난 실행 요청. */
export interface CapturedProcessRequest {
    readonly command: string;
    readonly args: string[];
    /** `shell` 타입 — 명령 문자열을 셸에 그대로 넘긴다. `command` 타입은 false. */
    readonly raw: boolean;
    readonly workingDirectory: string | undefined;
    /** 로그에 보일 작업 디렉터리 (가린 값일 수 있다). */
    readonly shownWorkingDirectory: string | undefined;
    readonly childEnv: NodeJS.ProcessEnv;
    readonly useUtf8Console: boolean;
    readonly windowsLookup: Partial<WindowsExecutableLookup>;
    /** 로그에 보일 명령줄. 없으면 실제 명령줄을 쓴다. */
    readonly displayOverride?: string;
    readonly showVerboseLogs: boolean;
    readonly captureLimitBytes: number;
    readonly redactCapturedOutput: boolean;
    readonly discardCapturedOutput: boolean;
    readonly rawOutputObserver?: RawOutputObserver;
    /** registry 에 등록할 액션 키. 없으면 추적하지 않는다. */
    readonly actionKey?: string;
    /** 태스크 키. 레거시 호출자는 빈 문자열. */
    readonly taskKey: string;
    readonly runGeneration?: number;
}

export interface CapturedProcessHost {
    readonly registry: TaskProcessRegistry;
    readonly log: ProcessLog;
    readonly killTree: ProcessTreeKiller;
}

/**
 * Spawn a shell command and capture both stdout AND stderr. On success
 * (exit 0) resolves with `{ stdout, stderr }`; on failure rejects with
 * `ShellCommandError` carrying the same fields plus the exit code.
 * Capture overflow kills the process tree and rejects with
 * `CaptureLimitError`.
 */
export function runCapturedProcess(
    request: CapturedProcessRequest,
    host: CapturedProcessHost
): Promise<{ stdout: string; stderr: string }> {
    const {
        command,
        args,
        raw,
        workingDirectory,
        shownWorkingDirectory,
        childEnv,
        useUtf8Console,
        windowsLookup,
        displayOverride,
        showVerboseLogs,
        captureLimitBytes,
        redactCapturedOutput,
        discardCapturedOutput,
        rawOutputObserver,
        actionKey,
        taskKey: effectiveTaskKey,
        runGeneration,
    } = request;
    const { registry, log, killTree } = host;

    return new Promise((resolve, reject) => {
        let childProcess: TaskChildProcess;
        let displayCommand = '';
        let settled = false;

        // Prefix verbose log lines with the task id so parallel runs are
        // distinguishable in the OutputChannel. Legacy callers (no taskKey)
        // keep the unprefixed format to avoid churn in existing log tooling.
        // Multiline stdout/stderr is split so every continuation line carries
        // the prefix — otherwise only the first line is identifiable when two
        // tasks' output blocks land back-to-back.
        const taskLogPrefix = effectiveTaskKey ? `[task:${effectiveTaskKey}] ` : '';
        const appendVerboseLine = (line: string) => {
            if (!line.includes('\n') && !line.includes('\r')) {
                log(`${taskLogPrefix}${line}`);
                return;
            }
            // Split on every line break form: `\r\n` (Windows) is matched
            // before a bare `\r` so a CRLF pair is consumed once, and bare
            // `\r` (terminal progress lines like `foo\rbar`) gets prefixed
            // too — otherwise progress output stays as one prefix-less blob.
            const parts = line.split(/\r\n|\r|\n/);
            if (parts.length > 0 && parts[parts.length - 1] === '') {
                parts.pop();
            }
            for (const part of parts) {
                log(`${taskLogPrefix}${part}`);
            }
        };

        const trackChildProcess = () => {
            if (!actionKey) { return; }
            registry.track(actionKey, effectiveTaskKey, runGeneration, childProcess);
        };

        const cleanupChildTracking = (target: TaskChildProcess) => {
            if (!actionKey) { return; }
            registry.untrack(actionKey, effectiveTaskKey, runGeneration, target);
        };

        let stdout = '';
        let stderr = '';
        let capturedBytes = 0;
        let captureOverflowed = false;

        const appendCapture = (target: 'stdout' | 'stderr', chunk: string) => {
            // Password-derived pass-through-disabled tasks use pipes only to
            // drain the child safely. Ordinary runs neither retain bytes nor
            // apply the capture limit; explicit sensitive-debug runs install
            // an observer and use the normal bounded capture path instead.
            if (discardCapturedOutput) { return; }
            if (captureOverflowed) { return; }
            const chunkBytes = Buffer.byteLength(chunk, 'utf8');
            if (wouldExceedCaptureLimit(capturedBytes, chunkBytes, captureLimitBytes)) {
                if (rawOutputObserver) {
                    try { rawOutputObserver(target, chunk); } catch { /* debug UI must not alter execution */ }
                }
                // Mark overflow but do NOT add to manuallyTerminatedActions —
                // this is an action *failure*, not a user-initiated stop. The
                // close handler below converts this into a rejected promise so
                // executeAction() reports it through the normal failure path
                // (history 'failure' with the real error message, not
                // "Action stopped by user").
                captureOverflowed = true;
                // 트리를 종료한다. 래퍼만 죽이면 무한히 뿜던 자손이 stdout
                // 파이프를 계속 붙잡아 `close` 가 오지 않고, 액션이 영영
                // 끝나지 않는다 — OOM 은 막았지만 그보다 나쁜 상태가 된다.
                void killTree(childProcess);
                return;
            }
            capturedBytes += chunkBytes;
            if (target === 'stdout') { stdout += chunk; } else { stderr += chunk; }
            if (rawOutputObserver) {
                try { rawOutputObserver(target, chunk); } catch { /* debug UI must not alter execution */ }
            }
        };

        const startPowerShellFallback = () => {
            const invocation = raw
                ? (() => {
                    const line = buildRawPowerShellCommandLine(command, args || []);
                    // 다른 두 경로와 달리 raw 캡처는 UTF-8 프리픽스를 붙이지
                    // 않고 있었다. PowerShell 이 OEM 코드페이지로 파이프에 쓰는데
                    // 우리는 `setEncoding('utf8')` 로 읽으므로, 비-ASCII 출력이
                    // 깨진 채 캡처됐다.
                    const utf8Prefix = buildPowerShellUtf8Preamble(useUtf8Console);
                    return { script: `${utf8Prefix}${line}`, display: line };
                })()
                : buildPowerShellInvocation(command, args || [], useUtf8Console);
            const encoded = encodePowerShellScript(withPowerShellExitCode(invocation.script));
            displayCommand = invocation.display;
            // raw 만 셸을 고른다. 비-raw 경로는 우리가 조립한 PowerShell
            // 스크립트라 5.1 에서도 그대로 돌고, 여기서 바꾸면 검증되지 않은
            // 실행 경로가 하나 더 생긴다. 스캔 대상은 `command` 다 — `args` 는
            // 우리가 인용하므로 그 안의 `&&` 는 연산자가 아니다.
            const shell = raw
                ? resolveRawShellExecutable(command, windowsLookup)
                : windowsPowerShellPath();
            childProcess = spawn(shell, ['-NoProfile', '-EncodedCommand', encoded], {
                cwd: workingDirectory,
                env: childEnv,
                stdio: ['ignore', 'pipe', 'pipe']
            });
            attachChildHandlers();
        };

        const attachChildHandlers = () => {
            const attachedChild = childProcess;
            trackChildProcess();
            // Node 는 'error' 를 두 가지 상황에서 낸다: **spawn 실패**(프로세스가
            // 아예 없다)와 **kill 신호 전달 실패**(프로세스는 살아 있다). 후자에서
            // 추적을 해제하면 살아남은 flash/deploy 프로세스를 *Stop All* 이
            // 다시 찾지 못한다 — `killProcessTree` 결과를 보고서야 해제하는
            // registry 의 계약과 정확히 같은 이유다. 'spawn' 이 온 뒤의 error 는
            // 추적을 유지하고, 실제 종료는 'close' 가 정리한다.
            let spawnConfirmed = false;
            attachedChild.on('spawn', () => { spawnConfirmed = true; });
            // 비밀이 보간된 명령은 가린 것으로 찍는다 — 로그 파일은 공유되기
            // 쉽고, 이력에서 가린 값이 여기로 새면 의미가 없다.
            if (showVerboseLogs) {
                appendVerboseLine(`[INFO] Executing command: ${displayOverride ?? displayCommand} in ${shownWorkingDirectory}`);
            }

            attachedChild.stdout?.setEncoding('utf8');
            attachedChild.stderr?.setEncoding('utf8');

            attachedChild.stdout?.on('data', (data) => { appendCapture('stdout', typeof data === 'string' ? data : String(data)); });
            attachedChild.stderr?.on('data', (data) => { appendCapture('stderr', typeof data === 'string' ? data : String(data)); });

            attachedChild.on('close', (code, signal) => {
                cleanupChildTracking(attachedChild);
                if (attachedChild !== childProcess || settled) {
                    return;
                }

                if (showVerboseLogs) {
                    if (redactCapturedOutput) {
                        appendVerboseLine('[INFO] STDOUT: [REDACTED: task used a password input]');
                        appendVerboseLine('[INFO] STDERR: [REDACTED: task used a password input]');
                    } else {
                        appendVerboseLine(`[INFO] STDOUT: ${stdout}`);
                        appendVerboseLine(`[INFO] STDERR: ${stderr}`);
                    }
                    appendVerboseLine(`[INFO] Command finished with exit code ${code}.`);
                }

                if (captureOverflowed) {
                    settled = true;
                    const limitMb = Math.round(captureLimitBytes / (1024 * 1024));
                    const limitError = new Error(t(
                        `캡처된 출력이 ${limitMb}MB 한도를 초과하여 명령을 중단했습니다. 'taskhub.pipeline.outputCaptureLimitMb' 설정을 높이거나, 캡처가 필요 없다면 'passTheResultToNextTask' 를 꺼서 터미널로 흘려보내세요.`,
                        `Captured output exceeded the ${limitMb} MB limit and the command was aborted. Raise 'taskhub.pipeline.outputCaptureLimitMb', or turn off 'passTheResultToNextTask' so the output streams to the terminal instead of being captured.`
                    ));
                    limitError.name = 'CaptureLimitError';
                    reject(limitError);
                    return;
                }

                settled = true;
                if (code === 0) {
                    resolve({ stdout, stderr });
                } else {
                    // Carry the captured stdout/stderr on the error so callers
                    // can still parse diagnostics out of the failed build (gcc /
                    // clang emit errors on stderr AND exit non-zero).
                    const reason = signal
                        ? t(`명령이 ${signal} 신호로 종료되었습니다.`, `Command terminated by signal ${signal}`)
                        : t(`명령이 종료 코드 ${code}로 실패했습니다.`, `Command failed with exit code ${code}`);
                    // 원문은 diagnostics/run log가 쓰는 stderr에 보존한다. History와
                    // 알림에는 마지막 진단 일부만 남겨 workspaceState의 누적을 제한한다.
                    const summary = stderr.length > 4096 ? `…${stderr.slice(-4096)}` : stderr;
                    reject(new ShellCommandError(
                        summary ? `${reason}\n${summary}` : reason,
                        stdout,
                        stderr,
                        code,
                        signal
                    ));
                }
            });

            attachedChild.on('error', (err) => {
                if (!spawnConfirmed) {
                    // spawn 자체가 실패했다 — 프로세스가 없으므로 추적에 남길
                    // 이유가 없고, 남기면 Stop All 이 죽은 항목을 붙잡는다.
                    cleanupChildTracking(attachedChild);
                }
                if (attachedChild !== childProcess || settled) {
                    return;
                }
                settled = true;
                if (showVerboseLogs) {
                    appendVerboseLine(redactCapturedOutput
                        ? '[ERROR] Failed to start command; details hidden because the task used a password input.'
                        : `[ERROR] Failed to start command: ${err.message}`);
                }
                reject(err);
            });
        };

        // raw 본문이 실행 파일 토큰 하나면 명시적 args 는 native argv 로
        // 보존한다. 셸 문법이 있거나 직접 실행할 수 없으면 기존처럼
        // raw-shell 경로를 탄다.
        const windowsPlan = process.platform === 'win32'
            ? resolveWindowsTaskSpawn(raw, command, args || [], windowsLookup)
            : undefined;
        if (windowsPlan?.strategy === 'native') {
            const native = buildNativeCommandInvocation(command, args || [], windowsPlan.executable);
            displayCommand = native.display;
            // Windows 는 `taskkill /T` 가 pid 로 트리를 잡으므로 detached 가
            // 필요 없다 (POSIX 만 프로세스 그룹이 필요하다).
            childProcess = spawn(native.executable, native.args, {
                cwd: workingDirectory,
                env: childEnv,
                stdio: ['ignore', 'pipe', 'pipe']
            });
            attachChildHandlers();
        } else if (windowsPlan) {
            startPowerShellFallback();
        } else {
            const commandLine = raw
                ? buildRawShellCommandLine(command, args || [])
                : buildPosixCommandLine(command, args || []);
            displayCommand = commandLine;
            childProcess = spawn(commandLine, [], {
                cwd: workingDirectory,
                env: childEnv,
                stdio: ['ignore', 'pipe', 'pipe'],
                shell: true,
                // 자기 프로세스 그룹을 갖게 해야 중지가 셸 아래의 실제 명령까지
                // 죽인다 (killProcessTree 의 `process.kill(-pid)`). 이게 없으면
                // 그룹 종료가 ESRCH 로 실패하고 래퍼만 죽어, 컴파일러·플래셔
                // 같은 자손이 계속 돈다 — Linux/macOS 에서 중지가 사실상
                // 동작하지 않던 원인이다.
                detached: true
            });
            attachChildHandlers();
        }
    });
}

/** {@link launchDetachedProcess} 에 넘기는, 이미 해석이 끝난 실행 요청. */
export interface DetachedProcessRequest {
    readonly command: string;
    readonly args: string[];
    readonly raw: boolean;
    readonly workingDirectory: string | undefined;
    readonly childEnv: NodeJS.ProcessEnv;
    readonly useUtf8Console: boolean;
}

/**
 * 출력 없이(stdio: 'ignore') 백그라운드 프로세스를 띄운다. 비밀번호에서 파생된
 * one-shot 이 터미널을 거치지 않게 하려고 쓴다. `unref()` 와 실패 보고는 호출부가
 * 맡는다. spawn 이 동기적으로 던지면 그대로 던진다.
 *
 * Native commands and the POSIX path additionally use `detached`, which also
 * lets them survive extension-host exit. The Windows PowerShell branch must
 * not: `powershell.exe` started with `DETACHED_PROCESS` exits 0 without running
 * its script at all (measured on Windows CI), which loses the work *and* the
 * failure signal. Surviving host exit is therefore not guaranteed there.
 */
export function launchDetachedProcess(request: DetachedProcessRequest): TaskChildProcess {
    const { command, args, raw, workingDirectory, childEnv, useUtf8Console } = request;
    if (process.platform === 'win32') {
        const plan = resolveWindowsTaskSpawn(raw, command, args, {
            env: childEnv,
            cwd: workingDirectory || process.cwd(),
        });
        if (plan.strategy === 'native') {
            // Node's native argv path already applies Windows quoting rules
            // without PowerShell 5.1 rebinding. Launch the executable that
            // made the plan eligible directly: the former PowerShell ->
            // ProcessStartInfo -> child chain could stall before either the
            // detached work or its non-zero exit reached this process.
            const nativeArgs = mergeCommandAndArgs(command, args).args;
            return spawn(plan.executable, nativeArgs, {
                cwd: workingDirectory,
                env: childEnv,
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
            });
        }
        // PowerShell resolves .cmd/.bat shims and scripts consistently;
        // the encoded wrapper avoids another command-line parse of the
        // already quoted PowerShell invocation.
        // This process has ignored stdio, so no console output encoding
        // is worth setting. Raw `>` / `>>` still use Out-File
        // internally, so preserve only their file encoding.
        const fileEncodingPrefix = raw && useUtf8Console
            ? buildPowerShellFileRedirectionPreamble(true)
            : '';
        const invocation = raw
            ? (() => {
                const line = buildRawPowerShellCommandLine(command, args);
                return { script: `${fileEncodingPrefix}${line}`, display: line };
            })()
            : buildPowerShellInvocation(command, args, false);
        // raw 는 여기서도 인터프리터를 골라야 한다 — 이 경로는 stdio:'ignore'
        // 이고 실패 안내가 일부러 무내용("상세는 숨겼습니다")이라, 5.1 의
        // `&&` 파스 오류가 나면 사용자에게 **아무 진단 단서도 남지 않는다**.
        const shell = raw ? resolveRawShellExecutable(command, { env: childEnv }) : windowsPowerShellPath();
        // powershell.exe does not reliably propagate an external program's
        // exit code unless the script exits explicitly with LASTEXITCODE.
        const script = withPowerShellExitCode(invocation.script);
        // **`detached` 를 쓰지 않는다.** Windows CI 에서 잰 결과,
        // `powershell.exe` 를 `detached`(= `DETACHED_PROCESS`) 로 띄우면
        // 스크립트를 실행하지 않고 ~150ms 만에 **exit 0** 으로 끝난다.
        // 실패조차 아니라서 실패 보고도 걸리지 않아, 백그라운드
        // 작업이 조용히 사라졌다. 같은 인코딩 명령을 detached 없이
        // 띄우면 정상 실행된다. `unref()` 로 확장 호스트를 붙잡지 않는
        // 것은 그대로다.
        return spawn(
            shell,
            ['-NoProfile', '-EncodedCommand', encodePowerShellScript(script)],
            {
                cwd: workingDirectory,
                env: childEnv,
                stdio: 'ignore',
                windowsHide: true,
            }
        );
    }
    return spawn(raw ? buildRawShellCommandLine(command, args) : buildPosixCommandLine(command, args), [], {
        cwd: workingDirectory,
        env: childEnv,
        detached: true,
        stdio: 'ignore',
        shell: true,
    });
}

export interface CommandLinesHost {
    readonly registry: TaskProcessRegistry;
    readonly killTree: ProcessTreeKiller;
    /** 취소 시 reject 할 오류. 호출부의 오류 분류(프롬프트 취소)를 그대로 쓰게 한다. */
    readonly cancelledError: () => Error;
}

/**
 * Run a shell command and return its stdout split into trimmed, non-empty
 * lines. Spawns the user's login shell so PATH-resolved tools like `git` are
 * found. Rejects on non-zero exit, spawn error, timeout, cancellation, or
 * oversized output; the three abort paths terminate the whole process tree.
 */
export function captureCommandLines(
    command: string,
    cwd: string | undefined,
    timeoutMs: number,
    token: CancellationToken | undefined,
    host: CommandLinesHost
): Promise<string[]> {
    const { registry, killTree, cancelledError } = host;
    return new Promise<string[]>((resolve, reject) => {
        // spawn **전에** 검사한다. 이미 중지된 액션의 항목 생성 명령을 잠깐이라도
        // 실행하면 안 된다 — 사용자가 취소한 임의 명령이 부수 효과를 남길 수 있다.
        // (예전에는 spawn 뒤에 확인해, 죽이기 전까지 명령이 돌았다.)
        if (token?.isCancellationRequested) {
            reject(cancelledError());
            return;
        }

        const isWindows = process.platform === 'win32';
        const shell = isWindows ? windowsCmdPath() : (process.env.SHELL || '/bin/sh');
        // cmd의 인용 규칙은 Windows argv 인용과 다르다. Node의 shell:true와
        // 같은 외곽 인용 + /s를 쓰고 libuv의 재인용을 막아 node -e "..."와
        // 공백이 든 실행 파일 경로의 내부 큰따옴표를 그대로 보존한다.
        // /d는 사용자 AutoRun 설정이 목록 생성에 명령을 끼워 넣지 않게 한다.
        const args = isWindows ? ['/d', '/s', '/c', `"${command}"`] : ['-l', '-c', command];

        let child: TaskChildProcess;
        try {
            child = spawn(shell, args, {
                cwd: cwd && cwd.length > 0 ? cwd : undefined,
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsVerbatimArguments: isWindows,
                // POSIX 에서 자기 프로세스 그룹을 갖게 해, 취소 시 그룹 전체에
                // 시그널을 보낼 수 있게 한다 (killProcessTree 참조).
                detached: !isWindows
            });
        } catch (e: unknown) {
            reject(e instanceof Error ? e : new Error(String(e)));
            return;
        }
        registry.trackAuxiliary(child);

        let stdout = '';
        let stderr = '';
        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        let capturedBytes = 0;
        let settled = false;
        const finish = (fn: () => void) => {
            if (settled) { return; }
            settled = true;
            fn();
        };

        // 우리가 죽인 경우의 사유. 트리를 종료하면 `close` 가 비정상 종료
        // 코드와 함께 먼저 도착하는데, 그대로 두면 "exit code 1" 이 사용자
        // 눈에 보이는 오류가 되어 취소·timeout 이라는 진짜 이유를 덮는다.
        let abortReason: Error | undefined;
        const abortWith = (reason: Error) => {
            // **동기 가드**. `killProcessTree` 는 비동기라 종료가 확정되기까지
            // stdout/stderr 이벤트가 계속 들어오는데, 가드가 없으면 출력 상한
            // 검사가 chunk 마다 다시 abort 를 불러 `taskkill` 프로세스·Promise·
            // 리스너·2초 타이머가 폭증한다 — OOM 을 막으려는 코드가 OOM 을
            // 만드는 셈이다. 첫 abort 만 통과시킨다.
            if (abortReason) { return; }
            abortReason = reason;
            clearTimeout(timer);
            cancelSub?.dispose();
            // 종료를 **기다린 뒤** reject 한다. 기다리지 않으면 호출부는
            // "중지됨"을 받았는데 명령은 아직 돌고 있는 상태가 된다.
            void killTree(child).then(() => finish(() => reject(reason)));
        };

        // 셸 래퍼가 아니라 그 아래 실제 명령까지 죽여야 한다 — 세 종료 경로
        // (취소 / timeout / 출력 상한) 모두 `abortWith` 를 거친다. 예전에는
        // 전부 child.kill() 이라 Windows 에서 래퍼만 사라지고 명령이 고아로
        // 남았다.
        const timer = setTimeout(() => {
            abortWith(new Error(t('명령 실행이 시간 내에 완료되지 않았습니다.', 'Command timed out.')));
        }, timeoutMs);

        // *Stop Action* 은 이 spawn 을 activeTasks 로도 child-process registry
        // 로도 볼 수 없다 — 항목 생성 명령은 태스크 실행 이전의 준비 단계라
        // 어느 쪽에도 등록되지 않는다. 취소 토큰이 유일한 연결 고리이고,
        // 이게 없으면 중지를 눌러도 프로세스가 timeout(기본 15초)까지 돌며
        // 그동안 중지가 무반응으로 보인다.
        const cancelSub = token?.onCancellationRequested(() => {
            abortWith(cancelledError());
        });

        // Cap stdout+stderr *combined*: a failing command can spew unbounded
        // stderr, and at the quickPick stage that would balloon extension-host
        // memory. Kill once either stream pushes the total past the limit.
        const MAX_CAPTURE_BYTES = 1024 * 1024;
        const acceptChunk = (chunk: Buffer): boolean => {
            capturedBytes += chunk.length;
            if (capturedBytes > MAX_CAPTURE_BYTES) {
                abortWith(new Error(t('명령 출력이 너무 큽니다.', 'Command output is too large.')));
                return false;
            }
            return true;
        };
        // abort 이후의 chunk 는 **버린다**. 종료가 확정되기 전까지 파이프에
        // 남아 있던 출력이 계속 도착하는데, 그걸 계속 이어 붙이면 상한을
        // 넘긴 뒤에도 메모리가 자란다 — 상한의 의미가 없어진다.
        child.stdout?.on('data', (chunk: Buffer) => {
            if (abortReason || !acceptChunk(chunk)) { return; }
            stdout += stdoutDecoder.write(chunk);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            if (abortReason || !acceptChunk(chunk)) { return; }
            stderr += stderrDecoder.write(chunk);
        });
        child.on('error', (e: Error) => {
            clearTimeout(timer);
            cancelSub?.dispose();
            finish(() => reject(e));
        });
        // Resolve on `close`, not `exit`: `exit` can fire before the stdout
        // stream has flushed its final chunk, dropping the last line for large
        // or slow output. `close` fires only after all stdio streams are done.
        child.on('close', (code: number | null) => {
            clearTimeout(timer);
            cancelSub?.dispose();
            // 우리가 죽여서 닫힌 것이면 그 사유가 우선이다. 트리 종료 뒤에는
            // `close` 가 비정상 코드로 먼저 도착하는데, 그대로 두면 사용자가
            // "exit code 1" 을 보게 되어 취소·timeout 이라는 진짜 이유가
            // 묻힌다 (`abortWith` 의 reject 는 `finish` 가 한 번만 통과시킨다).
            if (abortReason) {
                const reason = abortReason;
                finish(() => reject(reason));
                return;
            }
            stdout += stdoutDecoder.end();
            stderr += stderrDecoder.end();
            if (code !== 0) {
                const detail = stderr.trim() || (code === null
                    ? t('명령이 종료 코드를 남기지 않고 종료되었습니다.', 'Command terminated without an exit code.')
                    : t(`종료 코드 ${code}`, `exit code ${code}`));
                finish(() => reject(new Error(detail)));
                return;
            }
            const lines = stdout.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
            finish(() => resolve(lines));
        });
    });
}
