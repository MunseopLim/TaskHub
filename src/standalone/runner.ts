import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { unzipLocations } from '../archiveTaskPaths';
import { createZipArchive, extractZipArchive } from '../archiveUtils';
import { attachPipelineTaskIds, BUILTIN_VARIABLE_NAMES, buildBuiltinVariableContext, redactSensitiveBuiltinVariables } from '../builtinVariables';
import { applyDiagnosticMatchers } from '../diagnosticMatcher';
import { applyOutputCapture, buildForEachValue, buildTaskGraph, expandArgTemplate, formatConditionNotMet, isCredentialEnvName, maskSecretText, secretRanges, formatGraphIssue,
    getCommandString, inferTaskDependencies, INTERACTIVE_TASK_TYPES, interpolateCommandPreservingTokens,
    interpolatePipelineVariables, interpolateToolValue, materializeSwitchBranchTask, PipelineBuiltinUnavailableError,
    parseReferenceAlternatives, quickPickUsesItemsFromCommand, resolveForEachItems, resolveTaskWorkingDirectory,
    taskReferencesSensitiveBuiltin, validateTaskGraph, walkInterpolatedTaskStrings, writeWorkspaceFileSync } from '../pipelineUtils';
import { runPipelineEngine, type PipelineTaskAttempt } from '../pipelineEngine';
import { mergeProcessEnvironment } from '../processEnvironment';
import { parsePickLines } from '../quickPickValues';
import { ActionRunLogCollector, directTaskArtifact, runLogArtifactPath, type ActionRunLogSource, type TaskRunLogOutput } from '../runLogStore';
import type { ActionItem, Action, Task } from '../schema';
import { aggregateForEachResults, transformString, writeTaskFile } from '../taskValues';
import { TaskHubError } from './errors';
import { inputResult, missingInput, requiredBeforeRun, type Inputs } from './inputs';
import { t } from './language';
import { ProcessFailure, ProcessInterrupted, runProcess, type OutputListener, type ProcessStreams } from './process';

type Result = Record<string, unknown>;
type Runnable = ActionItem & { action: Action };

function unsupported(task: Task): string | undefined {
    if (task.type === 'browser') { return 'browser'; }
    if (task.interactiveTerminal) { return 'interactiveTerminal'; }
    if (task.isOneShot) { return 'isOneShot'; }
    if (task.type === 'switch') {
        for (const branch of [...Object.values(task.cases ?? {}), task.defaultCase]) {
            if (branch) {
                const reason = unsupported(materializeSwitchBranchTask(task, branch));
                if (reason) { return reason; }
            }
        }
    }
}

export function executionIssues(tasks: Task[]): string[] {
    const issues = validateTaskGraph(tasks, buildTaskGraph(tasks)).map(formatGraphIssue);
    for (const task of tasks) {
        const reason = unsupported(task);
        if (reason) { issues.push(t(`${task.id}: 독립 실행에서 지원하지 않는 설정 ${reason}`, `${task.id}: unsupported in standalone execution: ${reason}`)); }
    }
    return issues;
}

/** Built-ins only an editor provides. Without a task of the same name, standalone execution cannot resolve them. */
const IDE_ONLY_BUILTINS: ReadonlySet<string> = new Set(BUILTIN_VARIABLE_NAMES.filter(name => name !== 'workspaceFolder' && name !== 'extensionPath'));

/**
 * References to IDE-only built-ins (`${file}`, `${selectedText}`, ...) whose every `??` alternative needs an
 * editor. Such a task fails when it runs; unlike {@link executionIssues} this does not refuse the whole run,
 * because a condition or `continueOnError` may still let the action finish.
 */
export function ideOnlyReferences(tasks: Task[]): string[] {
    const ids = new Set(tasks.map(task => task.id));
    const issues: string[] = [];
    for (const task of tasks) {
        const names = new Set<string>();
        for (const text of walkInterpolatedTaskStrings(task)) {
            for (const match of text.matchAll(/\$\{([^}]+)\}/g)) {
                const alternatives = parseReferenceAlternatives(match[1] ?? '');
                if (alternatives.length && alternatives.every(alt => alt.key === undefined && IDE_ONLY_BUILTINS.has(alt.head) && !ids.has(alt.head))) {
                    for (const alt of alternatives) { names.add(alt.head); }
                }
            }
        }
        for (const name of names) {
            issues.push(t(`${task.id}: 독립 실행에서는 IDE 내장 변수 \${${name}}를 사용할 수 없습니다.`,
                `${task.id}: IDE built-in variable \${${name}} is unavailable in standalone execution.`));
        }
    }
    return issues;
}

/**
 * The checks made before any task starts: settings standalone execution refuses, input keys that name no
 * interactive task, and inputs that unconditional first tasks need. Returns the graph the run uses.
 */
export function preflightRun(tasks: Task[], inputs: Inputs) {
    const issues = executionIssues(tasks);
    if (issues.length) { throw new TaskHubError(2, issues.join('\n')); }
    const graph = buildTaskGraph(tasks);
    const interactiveIds = new Set(tasks.filter(task => INTERACTIVE_TASK_TYPES.has(task.type)).map(task => task.id));
    if (Object.keys(inputs).some(id => !interactiveIds.has(id))) {
        throw new TaskHubError(2, t('알 수 없는 입력 태스크 ID입니다.', 'Unknown input task ID.'));
    }
    for (const task of tasks) {
        if (interactiveIds.has(task.id) && requiredBeforeRun(task, graph) && !Object.hasOwn(inputs, task.id)) {
            throw missingInput(task);
        }
    }
    return graph;
}

interface Execution {
    root: string;
    inputs: Inputs;
    sensitive: boolean;
    secrets: Set<string>;
    captureOutput: boolean;
    signal: AbortSignal;
    log: ActionRunLogCollector;
    /** Shows command output live, like the extension's terminal. Unset for JSON output and MCP. */
    onOutput?: ConsoleListener;
    /** Set while a forEach runs so the iterations' outputs are logged once, as the extension does. */
    outputSink?: IterationSink;
}

/** Logged outputs of a forEach's iterations, and their streams for a secret scan of the joined text. */
interface IterationSink {
    outputs: TaskRunLogOutput[];
    streams: ProcessStreams[];
    bytes: number;
}

/** A command's output that was not stored because `--capture-output` was off. */
const notCaptured = (): TaskRunLogOutput => ({ availability: 'not-applicable', notCaptured: true });

/** Upper bound for the iterations' logged output that a forEach keeps in memory. */
const ITERATION_LOG_LIMIT = 32 * 1024 * 1024;

/**
 * The extension logs a forEach task's aggregate result, whose streams join the iterations with newlines.
 * The joined text is checked for secrets again: a multi-line credential printed one line per iteration
 * appears only once the iterations are joined.
 */
function mergeIterationOutputs(sink: IterationSink, exec: Execution): TaskRunLogOutput | undefined {
    // Scan even when nothing is logged: the sensitive mark also guards the results passed to later tasks.
    const scanned = commandLogOutput({ output: sink.streams.map(streams => streams.output).join('\n'),
        stderr: sink.streams.map(streams => streams.stderr).join('\n') }, exec);
    const { outputs } = sink;
    if (!outputs.length) { return undefined; }
    if (exec.sensitive || outputs.some(output => output.availability === 'redacted')) { return { availability: 'redacted' }; }
    return outputs.find(output => output.availability !== 'captured') ?? scanned;
}

function commandLogOutput(streams: ProcessStreams, exec: Execution): TaskRunLogOutput {
    // Inspect complete streams before exposing them, including secrets split across chunks.
    for (const secret of exec.secrets) {
        const value = secret.trim();
        if (value && (streams.output.includes(value) || streams.stderr.includes(value))) {
            exec.sensitive = true;
            break;
        }
    }
    if (exec.sensitive) { return { availability: 'redacted' }; }
    return exec.captureOutput
        ? { availability: 'captured', stdout: streams.output, stderr: streams.stderr }
        : notCaptured();
}

/**
 * Receives command output for a console, whole lines at a time with known secrets masked.
 * `sensitive` is set for a task whose run log hides its output (a password, environment built-in or derived value).
 */
export type ConsoleListener = (text: string, stream: 'stdout' | 'stderr', taskId: string, sensitive: boolean) => void;

/** Shorter secrets are not masked in live output; run logs still treat output containing them as sensitive. */
const CONSOLE_MASK_MIN_LENGTH = 4;

/** Longest partial line held back while waiting for its newline. */
const CONSOLE_LINE_LIMIT = 64 * 1024;

/**
 * Adapts a console listener to one process. Output is passed on at line ends (`\n` or `\r`, so progress
 * lines update live) with known secrets masked. Masking works on the raw text: every occurrence of every
 * secret is found and overlapping ones are merged, so one secret cannot leave part of another visible.
 * A secret printed over several lines is masked too: as many complete lines as the longest secret spans
 * are held back until later output shows whether it continues, and text is never released in the middle
 * of a match. Values derived from a secret (encoded, reversed) cannot be recognized.
 */
function consoleOutput(exec: Execution, taskId: string): { listener: OutputListener; flush(): void } | undefined {
    const target = exec.onOutput;
    if (!target) { return undefined; }
    /** Raw, unmasked text not yet released. */
    const pending = { stdout: '', stderr: '' };
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    const secrets = () => [...exec.secrets].map(secret => secret.trim()).filter(value => value.length >= CONSOLE_MASK_MIN_LENGTH);
    const send = (stream: 'stdout' | 'stderr', raw: string, values: string[]) => {
        if (raw) { target(maskSecretText(raw, values, SECRET_PLACEHOLDER, CONSOLE_MASK_MIN_LENGTH), stream, taskId, exec.sensitive); }
    };
    const release = (stream: 'stdout' | 'stderr', raw: string, final: boolean) => {
        const values = secrets();
        if (final) { pending[stream] = ''; send(stream, raw, values); return; }
        // A trailing `\r` is released at once so a progress line shows now; a `\n` that follows it
        // later ends the same line, which the console handles.
        const spans = Math.max(0, ...values.map(value => value.split(/\r\n|\r|\n/).length - 1));
        const ends = [...raw.matchAll(/\r\n|\r|\n/g)].map(match => match.index! + match[0].length);
        let cut = ends.length > spans ? ends[ends.length - 1 - spans] : 0;
        if (!cut && raw.length > CONSOLE_LINE_LIMIT) {
            // No line end for a long time: release most of it, keeping enough to finish a secret.
            const longest = Math.max(0, ...values.map(value => value.length));
            cut = Math.max(0, raw.length - Math.max(0, longest - 1));
        }
        // Never split a match: a secret that crosses the cut stays pending as a whole.
        for (const [start, end] of secretRanges(raw, values, CONSOLE_MASK_MIN_LENGTH)) {
            if (start < cut && end > cut) { cut = start; }
        }
        pending[stream] = raw.slice(cut);
        send(stream, raw.slice(0, cut), values);
    };
    return {
        listener: (chunk, stream) => release(stream, pending[stream] + decoders[stream].write(chunk), false),
        flush: () => {
            for (const stream of ['stdout', 'stderr'] as const) {
                release(stream, pending[stream] + decoders[stream].end(), true);
            }
        },
    };
}

async function executeBody(task: Task, context: Result, exec: Execution): Promise<Result> {
    exec.signal.throwIfAborted();
    const expand = (v: string) => interpolatePipelineVariables(v, context);
    if (task.type === 'switch') {
        if (task.forEach !== undefined) {
            throw new TaskConfigError(t(`태스크 '${task.id}'에서 'switch'와 'forEach'를 함께 사용할 수 없습니다.`, `Task '${task.id}' cannot combine 'switch' with 'forEach'.`));
        }
        const selected = expand(task.on!);
        const matched = Object.hasOwn(task.cases!, selected);
        const branch = matched ? task.cases![selected] : task.defaultCase;
        const result = branch ? await executeBody(materializeSwitchBranchTask(task, branch), context, exec) : {};
        return { ...result, matched, selected };
    }
    if (task.forEach !== undefined) {
        const items = resolveForEachItems(task.forEach, context);
        const values: Result[] = [];
        let size = 0;
        const outerSink = exec.outputSink;
        const sink: IterationSink = { outputs: [], streams: [], bytes: 0 };
        exec.outputSink = sink;
        try {
            for (const [index, item] of items.entries()) {
                const local = Object.assign(Object.create(null), context, { each: buildForEachValue(item, index, items.length) });
                const value = await executeBody({ ...task, forEach: undefined }, local, exec);
                size += Buffer.byteLength(JSON.stringify(value));
                if (size > 32 * 1024 * 1024) { throw new Error(t('반복 결과 한도 초과', 'Iteration result limit exceeded')); }
                values.push(value);
            }
        } finally { exec.outputSink = outerSink; }
        recordTaskOutput(task, exec, mergeIterationOutputs(sink, exec));
        return aggregateForEachResults(values);
    }

    const processTask = async (raw: boolean, command: string, args: string[], capture: boolean, show = false) => {
        const env = Object.fromEntries(Object.entries(task.env ?? {}).map(([key, value]) => [key, expand(value)]));
        addCredentialValues(exec.secrets, env);
        const cwd = resolveTaskWorkingDirectory(task.cwd && expand(task.cwd), exec.root)!;
        const shown = show ? consoleOutput(exec, task.id) : undefined;
        try {
            return await runProcess(raw, command, args, cwd, mergeProcessEnvironment(process.env, env), exec.signal, capture,
                shown?.listener);
        } finally { shown?.flush(); }
    };
    const checkSecretWrite = () => {
        if (exec.sensitive && !task.allowSecretContent) {
            throw new TaskHubError(2, t('민감한 파일 쓰기에는 allowSecretContent가 필요합니다.', 'Writing sensitive content requires allowSecretContent.'));
        }
    };
    let result: Result;
    let output: TaskRunLogOutput | undefined;
    if (INTERACTIVE_TASK_TYPES.has(task.type)) {
        if (!Object.hasOwn(exec.inputs, task.id)) { throw missingInput(task); }
        let dynamicItems;
        if (quickPickUsesItemsFromCommand(task)) {
            const command = expand(getCommandString(task.itemsFromCommand));
            const { output: text } = await processTask(true, command, [], true);
            // itemsExclude is a literal field (docs/actions.md), as in the extension.
            const exclude = [task.itemsExclude ?? []].flat();
            dynamicItems = parsePickLines(text.split(/\r?\n/).map(line => line.trim()).filter(Boolean), task.itemsFromCommandFormat ?? 'lines', exclude, t);
        }
        result = { ...inputResult(task, exec.inputs, context, exec.root, dynamicItems) };
    } else if (task.type === 'command' || task.type === 'shell') {
        const raw = task.type === 'shell';
        const template = getCommandString(task.command);
        if (!template) { throw new TaskHubError(2, t('현재 플랫폼 명령이 없습니다.', 'Missing command for this platform.')); }
        const command = raw ? expand(template) : interpolateCommandPreservingTokens(template, context);
        const args = (task.args ?? []).flatMap(arg => expandArgTemplate(arg, context));
        const recordOutput = exec.captureOutput && !exec.sensitive;
        const streams = await processTask(raw, command, args, task.passTheResultToNextTask === true || recordOutput, true).catch(error => {
            if (error instanceof ProcessFailure && error.captured) {
                exec.log.recordOutput(task.id, commandLogOutput(error.streams, exec));
                // The extension also reports diagnostics of a failed build, the case where they matter most.
                recordDiagnostics(task, exec, error.streams.output, error.streams.stderr);
            } else if (error instanceof ProcessInterrupted) {
                // The extension keeps the capture state without content for a stopped command.
                exec.log.recordOutput(task.id, exec.sensitive ? { availability: 'redacted' } : exec.captureOutput ? { availability: 'captured' } : notCaptured());
            } else if (error instanceof ProcessFailure) {
                exec.log.recordOutput(task.id, exec.sensitive ? { availability: 'redacted' } : notCaptured());
            }
            throw error;
        });
        if (exec.outputSink && exec.outputSink.bytes <= ITERATION_LOG_LIMIT) { exec.outputSink.streams.push(streams); }
        output = commandLogOutput(streams, exec);
        result = task.passTheResultToNextTask ? streams : {};
    } else if (task.type === 'stringManipulation') {
        result = transformString({ ...task, input: task.input === undefined ? undefined : expand(task.input) }, t);
    } else if (task.type === 'writeFile' || task.type === 'appendFile') {
        checkSecretWrite();
        result = writeTaskFile(t, task, context, [exec.root], exec.root, task.type === 'appendFile', exec.sensitive);
        recordArtifact(task, exec, directTaskArtifact(task.type, result));
    } else if (task.type === 'zip' || task.type === 'unzip') {
        // The extension's rules: zip names its archive itself, unzip may take it from an earlier result.
        const locations = task.type === 'unzip'
            ? unzipLocations({ ...task, archive: task.archive && expand(task.archive), destination: task.destination && expand(task.destination) }, context)
            : { archive: task.archive ? expand(task.archive) : undefined, destination: undefined };
        const source = locations.archive;
        if (!source) { throw new TaskHubError(2, t('압축 파일 경로가 필요합니다.', 'An archive path is required.')); }
        const cwd = resolveTaskWorkingDirectory(task.cwd && expand(task.cwd), exec.root)!;
        const archive = path.resolve(cwd, source);
        const tool = task.tool && interpolateToolValue(task.tool, context);
        if (tool === undefined && path.extname(archive).toLowerCase() !== '.zip') {
            throw new TaskHubError(2, t('내장 엔진에는 .zip 파일이 필요합니다.', 'Built-in archive operations require .zip.'));
        }
        if (task.type === 'zip') {
            const sources = [task.source ?? []].flat().map(v => path.resolve(cwd, expand(v)));
            if (!sources.length) { throw new TaskHubError(2, t('압축할 경로가 필요합니다.', 'Archive sources are required.')); }
            if (tool !== undefined) { await processTask(false, tool, ['a', archive, ...sources], false); }
            else { await createZipArchive(archive, sources, { signal: exec.signal }); }
            result = { archivePath: archive };
            recordArtifact(task, exec, directTaskArtifact(task.type, result));
        } else {
            const outputDir = path.resolve(cwd, locations.destination ?? path.dirname(archive));
            if (tool !== undefined) { await processTask(false, tool, ['x', archive, '-o' + outputDir, '-aoa'], false); }
            else { await extractZipArchive(archive, outputDir, { signal: exec.signal }); }
            result = { outputDir };
        }
    } else {
        throw new TaskHubError(2, t('지원하지 않는 태스크입니다.', 'Unsupported task type.'));
    }

    if (typeof result.output === 'string') {
        Object.assign(result, applyOutputCapture(result.output, task.output?.capture));
        recordDiagnostics(task, exec, result.output, typeof result.stderr === 'string' ? result.stderr : '');
    }
    if (task.passTheResultToNextTask && task.output?.mode) {
        const content = task.output.content ? expand(task.output.content)
            : typeof result.output === 'string' ? result.output : JSON.stringify(result, null, 2);
        if (task.output.mode === 'file') {
            checkSecretWrite();
            const overwrite = task.output.overwrite;
            recordArtifact(task, exec, writeWorkspaceFileSync(expand(task.output.filePath ?? ''), [exec.root], exec.root, content, {
                overwrite: typeof overwrite === 'string' ? expand(overwrite).trim().toLowerCase() === 'true' : overwrite === true,
                mode: exec.sensitive ? 0o600 : undefined,
            }));
        } else if (exec.captureOutput && !exec.sensitive) {
            output = { availability: 'captured', stdout: content, stderr: output?.stderr };
        }
    }
    recordTaskOutput(task, exec, output);
    return result;
}

/** A file TaskHub wrote, logged as the extension does. In a sensitive context the path is hidden too. */
function recordArtifact(task: Task, exec: Execution, filePath: string | undefined) {
    if (filePath) { exec.log.recordArtifact(task.id, runLogArtifactPath(filePath, exec.sensitive)); }
}

function recordDiagnostics(task: Task, exec: Execution, stdout: string, stderr: string) {
    if (!task.output?.diagnostics || exec.sensitive) { return; }
    const totals = { error: 0, warning: 0, info: 0, hint: 0 };
    for (const d of applyDiagnosticMatchers([stdout, stderr].filter(Boolean).join('\n'), task.output.diagnostics)) {
        totals[d.severity]++;
    }
    exec.log.recordDiagnostics(task.id, totals);
}

function recordTaskOutput(task: Task, exec: Execution, output: TaskRunLogOutput | undefined) {
    if (!output) { return; }
    const sink = exec.outputSink;
    if (!sink) { exec.log.recordOutput(task.id, output); return; }
    sink.bytes += Buffer.byteLength(output.stdout ?? '') + Buffer.byteLength(output.stderr ?? '');
    // Past the limit the content is dropped, so the log reports a truncated capture instead of growing without bound.
    sink.outputs.push(sink.bytes > ITERATION_LOG_LIMIT && output.availability === 'captured'
        ? { availability: 'capture-truncated', truncated: true } : output);
}

/** A task definition the executor rejects at run time. Like the extension, continueOnError still applies. */
class TaskConfigError extends TaskHubError {
    constructor(message: string) { super(2, message); }
}

/** Names the missing variable without its value. IDE-only values (editor, selection, clipboard) never exist here. */
function unavailableBuiltinMessage(error: PipelineBuiltinUnavailableError): string {
    const variable = error.variable;
    if (variable?.startsWith('env:')) {
        const name = variable.slice('env:'.length);
        return t(`환경변수 ${name}이(가) 정의되지 않았습니다.`, `Environment variable ${name} is not defined.`);
    }
    return variable
        ? t(`독립 실행에서는 IDE 내장 변수 \${${variable}}를 사용할 수 없습니다.`, `IDE built-in variable \${${variable}} is unavailable in standalone execution.`)
        : t('사용할 수 없는 내장 변수를 참조합니다.', 'References an unavailable built-in variable.');
}

function addCredentialValues(secrets: Set<string>, environment: NodeJS.ProcessEnv) {
    for (const [key, value] of Object.entries(environment)) {
        if (value && isCredentialEnvName(key)) { secrets.add(value); }
    }
}

/** Where the standalone host shows a resolved condition: secrets and values derived from them are masked. */
function conditionDisplay(task: Task, gateContext: Result, sensitive: ReadonlySet<string>, secrets: ReadonlySet<string>) {
    const context: Result = { ...redactSensitiveBuiltinVariables(gateContext, SECRET_PLACEHOLDER) };
    for (const id of sensitive) {
        if (Object.hasOwn(context, id)) { context[id] = maskLeaves(context[id]); }
    }
    return maskSecretText(interpolatePipelineVariables(task.when!.var, Object.assign(Object.create(null), context)), secrets, SECRET_PLACEHOLDER);
}

const SECRET_PLACEHOLDER = '***';

function maskLeaves(value: unknown): unknown {
    if (Array.isArray(value)) { return value.map(maskLeaves); }
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, maskLeaves(entry)]));
    }
    return SECRET_PLACEHOLDER;
}

/** Upper bound of the combined task results kept for later tasks. */
const TOTAL_RESULT_LIMIT = 64 * 1024 * 1024;

/** `source` records which host started the run; the parity test leaves it out, as the extension's collector there does. */
export async function runPipeline(item: Runnable, root: string, extensionPath: string, inputs: Inputs,
    signal: AbortSignal, captureOutput: boolean, onOutput?: ConsoleListener, source?: ActionRunLogSource) {
    const tasks = item.action.tasks;
    const graph = preflightRun(tasks, inputs);
    const ids = new Set(graph.order);
    const secrets = new Set<string>();
    addCredentialValues(secrets, process.env);
    for (const task of tasks) {
        const value = inputs[task.id];
        if (task.password && typeof value === 'string' && value) { secrets.add(value); }
    }
    const builtins = attachPipelineTaskIds(buildBuiltinVariableContext({ workspaceFolder: root, extensionPath, strict: true }), ids);
    const log = new ActionRunLogCollector(item.id, item.title, Date.now(), tasks, source);
    const sensitive = new Set<string>();
    const stepResults: Result = Object.create(null);
    const stop = new AbortController();
    const runSignal = AbortSignal.any([signal, stop.signal]);
    /** Task bodies that may outlive their task (a timeout). The run ends only after they settle. */
    const pending = new Set<Promise<unknown>>();

    const prepare = (task: Task): PipelineTaskAttempt => {
        // Like the extension, envPick yields a variable name, not its value; `${env:...}` references stay sensitive.
        const hidden = task.password === true || taskReferencesSensitiveBuiltin(task, ids)
            || inferTaskDependencies(task, sensitive).size > 0;
        const timeout = new AbortController();
        const taskSignal = AbortSignal.any([runSignal, timeout.signal]);
        let running: Promise<unknown> | undefined;
        return {
            start(conditionFailure) {
                const body = (async () => {
                    if (conditionFailure) { throw conditionFailure.error; }
                    taskSignal.throwIfAborted();
                    const execution: Execution = { root, inputs, sensitive: hidden, secrets, captureOutput, signal: taskSignal, log, onOutput };
                    const result = await executeBody(task, Object.assign(Object.create(null), builtins, stepResults), execution);
                    taskSignal.throwIfAborted();
                    if (execution.sensitive) { sensitive.add(task.id); }
                    return result;
                })();
                pending.add(body);
                const settle = () => { pending.delete(body); };
                running = body.then(settle, settle);
                return body;
            },
            // The process tree is stopped before the task settles, so a following task never races it.
            onTimeout: () => { timeout.abort(); return running; },
            // Outputs are logged while the body runs, where the complete streams are still available.
            succeeded: () => undefined,
            failed(err) {
                // System errors can embed interpolated paths, argv or stderr. Only deliberately public messages cross this boundary.
                const cancelled = runSignal.aborted || (err instanceof TaskHubError && err.exitCode === 130);
                const detail = cancelled ? t('실행 취소', 'Cancelled')
                    : err.name === 'TaskTimeoutError' || timeout.signal.aborted ? t('시간 초과', 'Timed out')
                    : err instanceof TaskHubError || err instanceof ProcessFailure ? err.message
                    : err instanceof PipelineBuiltinUnavailableError ? unavailableBuiltinMessage(err)
                    : hidden ? t('민감한 태스크 실패', 'Sensitive task failed') : t('태스크 실행 실패', 'Task execution failed');
                const exitCode = cancelled ? 130 : err instanceof TaskHubError ? err.exitCode : err instanceof PipelineBuiltinUnavailableError ? 2 : 1;
                return {
                    error: new TaskHubError(exitCode, task.id + ': ' + detail),
                    // Missing or invalid CLI input must not be skipped silently. Configuration errors the extension
                    // continues past (an unavailable built-in, a rejected task shape) keep continueOnError.
                    continuable: !cancelled && (exitCode !== 2 || err instanceof PipelineBuiltinUnavailableError || err instanceof TaskConfigError),
                    log: {
                        error: detail,
                        ...(hidden && !(err instanceof TaskHubError) ? { errorCode: 'sensitive-hidden' as const } : {}),
                        ...(err instanceof ProcessFailure ? { exitCode: err.code, signal: err.signal } : {}),
                        // Like the extension, a failed command that used sensitive data never reports its output.
                        ...(hidden && (task.type === 'command' || task.type === 'shell') ? { output: { availability: 'redacted' as const } } : {}),
                    },
                };
            },
        };
    };

    let failure: TaskHubError | undefined;
    try {
        const { failures } = await runPipelineEngine({
            tasks, graph, maxConcurrency: 4, totalResultLimitBytes: TOTAL_RESULT_LIMIT, builtinVariables: builtins, log, stepResults,
            prepare,
            skippedReferenceReason: () => t('조건으로 꺼진 태스크의 결과를 참조합니다.', 'References a task skipped by its condition.'),
            conditionNotMetReason: (task, gateContext) => {
                const shown = conditionDisplay(task, gateContext, sensitive, secrets);
                return formatConditionNotMet(task.when!, shown, shown !== interpolatePipelineVariables(task.when!.var, gateContext), t,
                    text => maskSecretText(text, secrets, SECRET_PLACEHOLDER));
            },
            abortInFlight: async inFlight => {
                stop.abort();
                await Promise.allSettled(inFlight.values());
            },
            resultLimitError: () => new TaskHubError(1, t('액션 결과 용량 초과', 'Action result limit exceeded')),
            stalledError: () => new TaskHubError(1, t('다음에 실행할 태스크를 결정하지 못했습니다.', 'Could not determine the next task to run.')),
        });
        const first = failures[0]?.error;
        failure = first === undefined ? undefined : first instanceof TaskHubError ? first : new TaskHubError(1, t('태스크 실행 실패', 'Task execution failed'));
    } catch (error) {
        failure = error instanceof TaskHubError ? error : new TaskHubError(1, t('액션 실행 실패', 'Action execution failed'));
    } finally {
        // A timed-out body is still stopping its process; the log is complete only after it settles.
        await Promise.allSettled(pending);
    }
    const exitCode = signal.aborted ? 130 : failure?.exitCode ?? 0;
    const outcome = exitCode === 130 ? 'cancelled' : exitCode ? 'failure' : 'success';
    return { exitCode, log: log.finish(outcome, Date.now(), failure?.message) };
}
