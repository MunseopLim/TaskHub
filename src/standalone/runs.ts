import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Workspace } from './core';
import { TaskHubError } from './errors';
import type { Inputs } from './inputs';
import { t } from './language';

type RunSummary = Awaited<ReturnType<Workspace['run']>>;

/** Runs `start_action` keeps going at once in one MCP server. `run_action` is not counted or limited. */
export const MAX_ACTIVE_RUNS = 4;
/** Finished runs kept for status and output queries; older ones remain in the run logs. */
const MAX_FINISHED_RUNS = 50;
/** Most recent output kept per run, in UTF-16 code units. */
const OUTPUT_TAIL_LIMIT = 256 * 1024;

/**
 * The most recent console output of one run, with each line marked by the task that printed it
 * (`[task]` for stdout, `[task stderr]` for stderr). The text it receives already has known secrets masked;
 * a task whose run log hides its output contributes one notice instead of its output.
 */
class OutputTail {
    private text = '';
    private dropped = false;
    private atLineStart = true;
    private lastKey: string | undefined;
    private endedWithReturn = false;
    private readonly hiddenTasks = new Set<string>();

    append(text: string, stream: 'stdout' | 'stderr', taskId: string, sensitive: boolean) {
        if (sensitive) {
            if (this.hiddenTasks.has(taskId)) { return; }
            this.hiddenTasks.add(taskId);
            text = t('(민감한 값을 다루는 태스크라 출력을 표시하지 않습니다)\n', '(output hidden: this task handles sensitive values)\n');
            stream = 'stdout';
        }
        const key = `${taskId}\0${stream}`;
        // A `\n` right after a released `\r` only ends that line; other line ends become `\n` so the tail counts lines.
        if (this.endedWithReturn && this.lastKey === key && text.startsWith('\n')) { text = text.slice(1); }
        this.endedWithReturn = /\r$/.test(text);
        text = text.replace(/\r\n?/g, '\n');
        if (!text) { return; }
        // Another task's unfinished line ends here, so this one starts on a line of its own.
        if (!this.atLineStart && this.lastKey !== key) { this.text += '\n'; this.atLineStart = true; }
        this.lastKey = key;
        const prefix = stream === 'stderr' ? `[${taskId} stderr] ` : `[${taskId}] `;
        for (const line of text.split(/(?<=\n)/)) {
            this.text += (this.atLineStart ? prefix : '') + line;
            this.atLineStart = line.endsWith('\n');
        }
        if (this.text.length > OUTPUT_TAIL_LIMIT) {
            const cut = this.text.indexOf('\n', this.text.length - OUTPUT_TAIL_LIMIT);
            this.text = cut < 0 ? '' : this.text.slice(cut + 1);
            this.atLineStart = this.atLineStart || !this.text;
            this.dropped = true;
        }
    }

    tail(lines: number) {
        const all = this.text.split('\n');
        if (all[all.length - 1] === '') { all.pop(); }
        const shown = all.slice(-lines);
        return { output: shown.join('\n') + (shown.length && this.atLineStart ? '\n' : ''), lines: shown.length,
            truncated: this.dropped || shown.length < all.length };
    }
}

interface BackgroundRun {
    runId: string;
    actionId: string;
    state: 'running' | 'cancelling' | 'finished';
    startedAt: number;
    finishedAt?: number;
    result?: RunSummary | { exitCode: number; error: string };
    controller: AbortController;
    output: OutputTail;
    done: Promise<void>;
}

/**
 * Background runs of one MCP server, kept in its memory only. A run is the same execution as `run_action`
 * (same engine, run log with `source: mcp`, artifacts); this adds a handle to query, wait for and cancel it.
 * Nothing outlives the server: {@link close} cancels runs still going and waits until they are logged.
 */
export class RunManager {
    private readonly runs = new Map<string, BackgroundRun>();
    private readonly closing = new AbortController();

    constructor(private readonly workspace: Workspace) {}

    start(actionId: string, inputs: Inputs) {
        this.workspace.requireTrust();
        if (this.closing.signal.aborted) { throw new TaskHubError(1, t('MCP 서버가 종료 중입니다.', 'The MCP server is shutting down.')); }
        const active = [...this.runs.values()].filter(run => run.state !== 'finished').length;
        if (active >= MAX_ACTIVE_RUNS) {
            throw new TaskHubError(1, t(
                `동시에 진행할 수 있는 백그라운드 실행은 ${MAX_ACTIVE_RUNS}건입니다. wait_run으로 끝나기를 기다리거나 cancel_run으로 취소한 뒤 다시 시작하세요.`,
                `At most ${MAX_ACTIVE_RUNS} background runs can be in progress. Wait for one with wait_run or cancel one with cancel_run, then start again.`
            ));
        }
        const controller = new AbortController();
        const output = new OutputTail();
        // Trust, the action and the checks before the first task throw here, so a rejected run never gets an ID.
        const execution = this.workspace.start(actionId, inputs, controller.signal,
            (text, stream, taskId, sensitive) => output.append(text, stream, taskId, sensitive), 'mcp');
        const run: BackgroundRun = { runId: randomUUID(), actionId, state: 'running', startedAt: Date.now(), controller, output,
            done: Promise.resolve() };
        const settle = (result: BackgroundRun['result']) => {
            run.result = result;
            run.state = 'finished';
            run.finishedAt = Date.now();
            this.prune();
        };
        run.done = execution.then(settle, error => settle({ exitCode: error instanceof TaskHubError ? error.exitCode : 1,
            error: error instanceof TaskHubError ? error.message : t('액션 실행 실패', 'Action execution failed') }));
        this.runs.set(run.runId, run);
        return this.describe(run);
    }

    status(runId: string) {
        return this.describe(this.find(runId));
    }

    /** Returns when the run finishes, `timeoutSeconds` pass, the request is cancelled or the server closes. */
    async wait(runId: string, timeoutSeconds: number, signal: AbortSignal) {
        const run = this.find(runId);
        if (run.state !== 'finished' && timeoutSeconds > 0) {
            const stop = new AbortController();
            const timer = delay(timeoutSeconds * 1000, undefined, { signal: AbortSignal.any([signal, stop.signal, this.closing.signal]) })
                .catch(() => undefined);
            try { await Promise.race([run.done, timer]); }
            finally { stop.abort(); }
        }
        return this.describe(run);
    }

    output(runId: string, lines: number) {
        const run = this.find(runId);
        return { runId: run.runId, state: run.state, ...run.output.tail(lines) };
    }

    cancel(runId: string) {
        const run = this.find(runId);
        if (run.state === 'running') {
            run.state = 'cancelling';
            run.controller.abort();
        }
        return this.describe(run);
    }

    /**
     * The run log ID of a finished background run, so `get_run_log` also takes the background run ID.
     * Undefined when `runId` is not a background run of this server.
     */
    logId(runId: string): string | undefined {
        const run = this.runs.get(runId);
        if (!run) { return undefined; }
        if (run.state !== 'finished') {
            throw new TaskHubError(2, t('실행이 아직 끝나지 않았습니다.', 'The run has not finished yet.'));
        }
        const logId = run.result && 'runId' in run.result ? run.result.runId : null;
        if (!logId) { throw new TaskHubError(2, t('이 실행에는 저장된 실행 로그가 없습니다.', 'This run has no saved run log.')); }
        return logId;
    }

    /** Cancels runs still going and waits until each has stopped its processes and written its log. */
    async close() {
        this.closing.abort();
        for (const run of this.runs.values()) {
            if (run.state === 'running') { run.state = 'cancelling'; run.controller.abort(); }
        }
        await Promise.allSettled([...this.runs.values()].map(run => run.done));
    }

    private find(runId: string) {
        const run = this.runs.get(runId);
        if (!run) {
            throw new TaskHubError(2, t('백그라운드 실행을 찾을 수 없습니다. 이 MCP 서버에서 시작했고 최근 실행인지 확인하세요.',
                'Background run not found. Only recent runs started by this MCP server are kept.'));
        }
        return run;
    }

    private describe(run: BackgroundRun) {
        return { runId: run.runId, actionId: run.actionId, state: run.state, startedAt: run.startedAt,
            ...(run.finishedAt !== undefined && { finishedAt: run.finishedAt }), ...(run.result && { result: run.result }) };
    }

    private prune() {
        const finished = [...this.runs.values()].filter(run => run.state === 'finished');
        for (const run of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_RUNS))) { this.runs.delete(run.runId); }
    }
}
