import * as fs from 'node:fs';
import * as path from 'node:path';
import { attachPipelineTaskIds, buildBuiltinVariableContext } from '../builtinVariables';
import { inferTaskDependencies, INTERACTIVE_TASK_TYPES, isCredentialEnvName, maskSecretText, normalizeQuickPickItems, quickPickProducesArgsResult,
    quickPickUsesItemsFromCommand, interpolatePipelineVariables, type TaskGraph } from '../pipelineUtils';
import { buildQuickPickResult, interpolateQuickPickItems, quickPickEntries } from '../quickPickValues';
import { runWithRegexBudget } from '../regexBudget';
import type { Task } from '../schema';
import { parsePathInfo } from '../taskValues';
import { TaskHubError } from './errors';
import { t } from './language';

export type Inputs = Record<string, string | string[] | boolean>;

export function parseInputs(value: unknown): Inputs {
    if (value && typeof value === 'object' && !Array.isArray(value)
        && Object.values(value).every(v => typeof v === 'string' || typeof v === 'boolean'
            || (Array.isArray(v) && v.every(entry => typeof entry === 'string')))) {
        return Object.assign(Object.create(null), value);
    }
    throw new TaskHubError(2, t('입력은 태스크 ID와 문자열·문자열 배열·불리언 값의 객체여야 합니다.',
        'Inputs must map task IDs to strings, string arrays or booleans.'));
}

export function missingInput(task: Task) {
    return new TaskHubError(2, t(`필수 입력이 없습니다: ${task.id}`, `Missing required input: ${task.id}`));
}

export function inputResult(task: Task, inputs: Inputs, context: Record<string, unknown>, root: string, dynamicItems?: unknown[]) {
    if (!Object.hasOwn(inputs, task.id)) { throw missingInput(task); }
    const value = inputs[task.id];
    const invalid = () => new TaskHubError(2, t(`입력 형식을 확인하세요: ${task.id}`, `Invalid input for task: ${task.id}`));
    const expand = (v: string) => interpolatePipelineVariables(v, context);
    switch (task.type) {
        case 'confirm':
            if (![true, false, 'true', 'false'].includes(value as boolean | string)) { throw invalid(); }
            if (value !== true && value !== 'true') { throw new TaskHubError(130, t('확인이 취소되었습니다.', 'Confirmation declined.')); }
            return { confirmed: 'true' };
        case 'inputBox': {
            if (typeof value !== 'string') { throw invalid(); }
            if (task.validatePattern) {
                const pattern = task.validatePattern;
                let validator: RegExp | undefined;
                try {
                    validator = new RegExp(pattern);
                } catch (error) {
                    // Match the schema and extension: invalid regex syntax disables validation.
                    if (!(error instanceof SyntaxError)) { throw error; }
                }
                if (validator && !runWithRegexBudget(pattern, validator.test.bind(validator, value))) {
                    throw invalid();
                }
            }
            return { value: expand(task.prefix ?? '') + value + expand(task.suffix ?? '') };
        }
        case 'envPick':
            if (typeof value !== 'string' || !Object.hasOwn(process.env, value)) { throw invalid(); }
            return { value };
        case 'quickPick': {
            const items = dynamicItems ?? interpolateQuickPickItems(normalizeQuickPickItems(task.items) ?? [], context);
            const entries = quickPickEntries(items, t);
            const selected = (Array.isArray(value) ? value : [value]).map(key => {
                if (typeof key !== 'string') { throw invalid(); }
                const byId = entries.find(entry => entry.taskHubItemId === key);
                if (byId) { return byId; }
                const matches = entries.filter(entry => entry.label === key);
                if (matches.length === 1) { return matches[0]; }
                if (!matches.length && key && task.allowCustom && !task.canPickMany) {
                    return { label: key, taskHubValue: key, taskHubCustom: true };
                }
                throw invalid();
            });
            if (!selected.length || (!task.canPickMany && selected.length !== 1)) { throw invalid(); }
            return buildQuickPickResult(selected, task.canPickMany === true, quickPickProducesArgsResult(task));
        }
        default: {
            const values = Array.isArray(value) ? value : [value];
            if (!values.length || (!task.options?.canSelectMany && values.length !== 1)) { throw invalid(); }
            const mode = task.type === 'pathDialog' ? expand(task.mode ?? '') : task.type === 'folderDialog' ? 'folder' : 'file';
            const paths = values.map(v => {
                if (typeof v !== 'string' || !v) { throw invalid(); }
                const absolute = path.resolve(root, v);
                const stat = fs.statSync(absolute, { throwIfNoEntry: false });
                const file = task.type === 'fileDialog' ? task.options?.canSelectFiles !== false : mode === 'file' || mode === 'both';
                const folder = task.type === 'fileDialog' ? task.options?.canSelectFolders === true : mode === 'folder' || mode === 'both';
                if (!(file && stat?.isFile()) && !(folder && stat?.isDirectory())) { throw invalid(); }
                return absolute;
            });
            return { ...parsePathInfo(paths[0]), paths, names: paths.map(p => path.basename(p)), count: paths.length };
        }
    }
}

/**
 * An interactive task whose input must be given before the run starts: it runs unconditionally and first,
 * so a missing value is reported before any command runs. Others are checked when the task is reached.
 */
export function requiredBeforeRun(task: Task, graph: TaskGraph): boolean {
    return !task.when && (graph.nodes.get(task.id)?.inferredDeps.size ?? 0) === 0;
}

/** `ok` valid now · `missing` the run fails · `conditional` needed only if a condition lets the task run ·
 * `invalid` the run fails at the task · `declined` the run is cancelled · `runtime` decided by earlier steps. */
export type InputCheckStatus = 'ok' | 'missing' | 'conditional' | 'invalid' | 'declined' | 'runtime';

export interface InputCheckEntry {
    taskId: string;
    type: string;
    status: InputCheckStatus;
    /** The given value. Password inputs and credential values are shown as `***`. */
    value?: string | string[] | boolean;
    reason?: string;
}

const MASK = '***';

/**
 * Checks the given inputs against an action's interactive tasks with the rules `run` uses
 * ({@link inputResult}, {@link requiredBeforeRun}). Nothing runs: a value that depends on what earlier
 * steps produce (items from a command or from task results, a path an earlier step may create) is `runtime`.
 */
export function checkInputs(tasks: Task[], graph: TaskGraph, inputs: Inputs, root: string, extensionPath: string) {
    const ids = new Set(tasks.map(task => task.id));
    const byId = new Map(tasks.map(task => [task.id, task]));
    const credentials = Object.entries(process.env).filter(([key, value]) => value && isCredentialEnvName(key)).map(([, value]) => value!);
    const mask = (text: string) => maskSecretText(text, credentials, MASK);
    const show = (task: Task, value: Inputs[string]) => task.password ? MASK
        : typeof value === 'boolean' ? value : Array.isArray(value) ? value.map(mask) : mask(value);
    // A task runs only if its condition holds and no task it references was skipped by a condition.
    const conditional = new Map<string, boolean>();
    const isConditional = (task: Task, seen = new Set<string>()): boolean => {
        const known = conditional.get(task.id);
        if (known !== undefined) { return known; }
        if (seen.has(task.id)) { return false; }
        seen.add(task.id);
        const result = !!task.when || [...graph.nodes.get(task.id)?.inferredDeps ?? []]
            .some(dep => byId.has(dep) && isConditional(byId.get(dep)!, seen));
        conditional.set(task.id, result);
        return result;
    };
    const context = attachPipelineTaskIds(buildBuiltinVariableContext({ workspaceFolder: root, extensionPath, strict: false }), ids);
    const entries: InputCheckEntry[] = [];
    for (const task of tasks) {
        if (!INTERACTIVE_TASK_TYPES.has(task.type)) { continue; }
        const entry: InputCheckEntry = { taskId: task.id, type: task.type, status: 'ok' };
        entries.push(entry);
        if (!Object.hasOwn(inputs, task.id)) {
            entry.status = requiredBeforeRun(task, graph) || !isConditional(task) ? 'missing' : 'conditional';
            entry.reason = entry.status === 'missing'
                ? t('필수 입력이 없습니다.', 'Missing required input.')
                : t('조건에 따라 실행되는 태스크입니다. 실행되면 입력이 필요합니다.', 'Runs only if its condition holds; the input is required then.');
            continue;
        }
        entry.value = show(task, inputs[task.id]);
        const dynamicChoices = task.type === 'quickPick' && (quickPickUsesItemsFromCommand(task)
            || inferTaskDependencies({ id: task.id, type: task.type, items: task.items } as Task, ids).size > 0);
        const dynamicMode = task.type === 'pathDialog' && inferTaskDependencies({ id: task.id, type: task.type, mode: task.mode } as Task, ids).size > 0;
        if (dynamicChoices || dynamicMode) {
            entry.status = 'runtime';
            entry.reason = dynamicChoices
                ? t('선택지가 앞 단계 출력에 따라 정해져 실행 시 확인합니다.', 'The choices come from earlier steps, so the value is checked when the task runs.')
                : t('경로 종류가 앞 단계 출력에 따라 정해져 실행 시 확인합니다.', 'The path kind comes from earlier steps, so the value is checked when the task runs.');
            continue;
        }
        try {
            inputResult(task, inputs, context, root);
        } catch (error) {
            if (error instanceof TaskHubError && error.exitCode === 130) {
                entry.status = 'declined';
                entry.reason = t('확인을 거절해 실행이 취소됩니다.', 'The confirmation is declined, so the run is cancelled.');
            } else if (error instanceof TaskHubError && isPathTask(task) && (graph.nodes.get(task.id)?.allDeps.size ?? 0) > 0) {
                entry.status = 'runtime';
                entry.reason = t('경로가 아직 없거나 종류가 다릅니다. 앞 단계가 만들 수 있어 실행 시 확인합니다.',
                    'The path does not exist yet or has another kind. An earlier step may create it, so it is checked when the task runs.');
            } else if (error instanceof TaskHubError) {
                entry.status = 'invalid';
                entry.reason = invalidReason(task);
            } else {
                entry.status = 'runtime';
                entry.reason = t('실행 시 확인합니다.', 'Checked when the task runs.');
            }
        }
    }
    const unknownInputs = Object.keys(inputs).filter(key => !byId.has(key) || !INTERACTIVE_TASK_TYPES.has(byId.get(key)!.type)).map(mask);
    return { entries, unknownInputs };
}

function isPathTask(task: Task) {
    return task.type === 'fileDialog' || task.type === 'folderDialog' || task.type === 'pathDialog';
}

function invalidReason(task: Task): string {
    switch (task.type) {
        case 'quickPick': return task.allowCustom
            ? t('항목 ID나 표시 이름과 맞지 않거나 선택 개수가 맞지 않습니다.', 'Does not match an item ID or label, or the number of picks is wrong.')
            : t('고정 선택지의 항목 ID나 표시 이름과 맞지 않거나 선택 개수가 맞지 않습니다.', 'Does not match an item ID or label of the fixed choices, or the number of picks is wrong.');
        case 'inputBox': return t('문자열이 아니거나 validatePattern과 맞지 않습니다.', 'Not a string, or does not match validatePattern.');
        case 'envPick': return t('이 프로세스 환경에 없는 변수 이름입니다.', 'Names a variable that is not set in this process environment.');
        case 'confirm': return t('true 또는 false여야 합니다.', 'Must be true or false.');
        default: return t('경로가 없거나 종류·개수가 맞지 않습니다.', 'The path does not exist, or its kind or count is wrong.');
    }
}
