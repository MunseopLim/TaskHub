import * as fs from 'node:fs';
import * as path from 'node:path';
import { getActionsValidator, mergeActions, taskHubRoot, parseAndValidateActionsContent, traverseActionItems } from '../actionCatalog';
import { locateActionSpans, runDoctorPerSource } from '../doctor';
import { buildTaskGraph, resolveWithinWorkspace } from '../pipelineUtils';
import { buildPreviewReport } from '../previewRun';
import type { Action, ActionItem } from '../schema';
import { listActionRunHistory, readActionRunLog, RunLogStore, type ActionRunLogSource, RUN_LOG_DEFAULT_MAX_FILES, RUN_LOG_DEFAULT_MAX_TOTAL_BYTES,
    RUN_LOG_DEFAULT_RETENTION_DAYS } from '../runLogStore';
import { t } from './language';
import { TaskHubError } from './errors';
import { checkInputs, type InputCheckEntry, type Inputs } from './inputs';
import { executionIssues, ideOnlyReferences, preflightRun, runPipeline, type ConsoleListener } from './runner';

/**
 * The actions file reduced to one action, with every other character blanked so lines and columns
 * stay those of the original file. Doctor then reports only this action's findings, at their real positions.
 */
export function isolateAction(rawText: string, id: string): string | undefined {
    const text = rawText.replace(/^\uFEFF/, '');
    const span = locateActionSpans(text).get(id);
    const open = text.indexOf('[');
    const close = text.lastIndexOf(']');
    if (!span || open < 0 || open > span.start || close < span.end) { return undefined; }
    let isolated = '';
    for (let index = 0; index < text.length; index++) {
        const char = text[index];
        const kept = (index >= span.start && index < span.end) || index === open || index === close || char === '\n' || char === '\r';
        isolated += kept ? char : ' ';
    }
    return isolated;
}

/** The input check appended to the Preview report. */
function formatInputCheck(check: { ready: boolean; inputs: InputCheckEntry[]; unknownInputs: string[]; issues: string[] }): string {
    const label: Record<InputCheckEntry['status'], string> = {
        ok: t('확인됨', 'ok'), missing: t('누락', 'missing'), conditional: t('조건부 필요', 'needed if run'),
        invalid: t('맞지 않음', 'invalid'), declined: t('거절', 'declined'), runtime: t('실행 시 결정', 'decided at run time'),
    };
    const lines = [t('입력 사전 점검', 'Input check'), '───────────'];
    for (const entry of check.inputs) {
        const value = entry.value === undefined ? '' : ' = ' + JSON.stringify(entry.value);
        lines.push(`  [${label[entry.status]}] ${entry.taskId} (${entry.type})${value}${entry.reason ? ' — ' + entry.reason : ''}`);
    }
    if (!check.inputs.length) { lines.push(t('  입력이 필요한 태스크가 없습니다.', '  No task takes input.')); }
    for (const key of check.unknownInputs) { lines.push(t(`  [알 수 없음] ${key} — 입력을 받는 태스크 ID가 아닙니다.`, `  [unknown] ${key} — not the ID of a task that takes input.`)); }
    for (const issue of check.issues) { lines.push(`  ✗ ${issue}`); }
    lines.push(check.ready ? t('결과: 실행 전 점검 통과', 'Result: ready to run') : t('결과: 실행 전에 고칠 문제가 있습니다', 'Result: fix the problems above before running'));
    return lines.join('\n');
}

/** The action files exist but cannot be parsed or fail the schema. */
class InvalidActionsError extends TaskHubError {}

interface WorkspaceOptions {
    trusted?: boolean;
    actionsFile?: string;
    preset?: string;
    captureOutput?: boolean;
}

export class Workspace {
    readonly root: string;
    readonly extensionPath = taskHubRoot;
    private readonly logs: RunLogStore;
    constructor(directory: string, private readonly options: WorkspaceOptions = {}) {
        try {
            // The native realpath also expands Windows 8.3 short names (RUNNER~1), so every
            // later workspace-boundary check compares the same canonical spelling.
            this.root = fs.realpathSync.native(directory);
            if (!fs.statSync(this.root).isDirectory()) { throw new Error(); }
        } catch {
            throw new TaskHubError(2, t('워크스페이스 디렉터리를 열 수 없습니다.', 'Cannot open workspace directory.'));
        }
        this.logs = new RunLogStore(this.root);
    }

    private source(name: string, optional: boolean) {
        const filePath = path.resolve(this.root, name);
        try {
            // An absolute source is an explicit launcher setting, never a tool parameter.
            if (!path.isAbsolute(name)) { resolveWithinWorkspace(filePath, [this.root], this.root); }
            const stat = fs.statSync(filePath, { throwIfNoEntry: false });
            if (!stat && optional) { return []; }
            if (!stat?.isFile()) { throw new Error(); }
            return [{ filePath, rawText: fs.readFileSync(filePath, 'utf8'), sourceLabel: name,
                workspaceFolder: this.root, workspaceRoots: [this.root], extensionPath: this.extensionPath }];
        } catch {
            throw new TaskHubError(2, t(`액션 파일을 열 수 없습니다: ${name}`, `Cannot read action file: ${name}`));
        }
    }

    private sources() {
        const workspace = this.source(this.options.actionsFile ?? '.vscode/actions.json', !!this.options.preset && !this.options.actionsFile);
        return [...workspace, ...(this.options.preset ? this.source(this.options.preset, false) : [])];
    }

    doctor() {
        return runDoctorPerSource(this.sources(), getActionsValidator());
    }

    private actions() {
        const sources = this.sources();
        const actions = new Map<string, ActionItem & { action: Action }>();
        try {
            const items = sources.reduce<ActionItem[]>((existing, source) =>
                mergeActions(existing, parseAndValidateActionsContent(source.rawText, source.filePath), 'keep-existing'), []);
            traverseActionItems(items, item => {
                if (!item.type && item.action) { actions.set(item.id, { ...item, action: item.action }); }
            });
        } catch {
            throw new InvalidActionsError(2, t('actions.json 오류를 doctor로 확인하세요.', 'Invalid actions.json. Run doctor for diagnostics.'));
        }
        return actions;
    }

    list() {
        return Array.from(this.actions().values(), ({ id, title, action }) => ({ id, title, description: action.description }));
    }

    action(id: string) {
        const item = this.actions().get(id);
        if (!item) { throw new TaskHubError(2, t(`액션을 찾을 수 없습니다: ${id}`, `Action not found: ${id}`)); }
        return item;
    }

    /**
     * Without `inputs` this is the extension's Preview report. With them it also checks the inputs by the
     * rules `run` applies, and lists steps standalone execution cannot run, without running anything.
     */
    preview(id: string, inputs?: Inputs) {
        const item = this.action(id);
        const report = buildPreviewReport(item, { workspaceFolder: this.root, workspaceRoots: [this.root], extensionPath: this.extensionPath });
        if (!inputs) { return { actionId: id, report }; }
        const tasks = item.action.tasks;
        const issues = [...executionIssues(tasks), ...ideOnlyReferences(tasks)];
        const { entries, unknownInputs } = checkInputs(tasks, buildTaskGraph(tasks, { dropMissingDeps: true }), inputs, this.root, this.extensionPath);
        const ready = !issues.length && !unknownInputs.length && entries.every(entry => ['ok', 'conditional', 'runtime'].includes(entry.status));
        const inputCheck = { ready, inputs: entries, unknownInputs, issues };
        return { actionId: id, report: report + '\n\n' + formatInputCheck(inputCheck), inputCheck };
    }

    /** Doctor findings inside the action's definition, with their positions in the actions file. */
    validate(id: string) {
        let item;
        try {
            item = this.action(id);
        } catch (error) {
            if (!(error instanceof InvalidActionsError)) { throw error; }
            // Without a valid file the action cannot be isolated; the whole-file findings explain why.
            return { actionId: id, valid: false, findings: this.doctor(), issues: [t(
                'actions.json에 오류가 있어 액션을 읽지 못했습니다. 파일 전체 진단을 표시합니다.',
                'Could not read the action because actions.json has errors. Showing the diagnostics of the whole file.'
            )] };
        }
        // Like the merged catalog, the first source that defines the id provides the action.
        const source = this.sources().map(candidate => ({ candidate, isolated: isolateAction(candidate.rawText, id) }))
            .find(entry => entry.isolated !== undefined);
        const findings = source ? runDoctorPerSource([{ ...source.candidate, rawText: source.isolated! }], getActionsValidator()) : [];
        const issues = executionIssues(item.action.tasks);
        return { actionId: id, valid: !issues.length && !findings.some(f => f.severity === 'error'), findings, issues };
    }

    requireTrust() {
        if (!this.options.trusted) {
            throw new TaskHubError(3, t('실행하려면 시작 옵션에 --trust를 지정하세요.', 'Execution requires --trust at launch.'));
        }
    }

    /**
     * `onOutput` shows command output while it runs; the run log still follows `captureOutput`.
     * `source` is stored in the run log so VS Code History can tell CLI and MCP runs apart.
     */
    async run(id: string, inputs: Inputs, signal: AbortSignal, onOutput?: ConsoleListener, source: Exclude<ActionRunLogSource, 'extension'> = 'cli') {
        return await this.start(id, inputs, signal, onOutput, source);
    }

    /**
     * Like {@link run}, but trust, the action and the checks made before any task starts fail here, synchronously,
     * so a caller that keeps the run in the background can reject it before giving out a run ID.
     */
    start(id: string, inputs: Inputs, signal: AbortSignal, onOutput?: ConsoleListener, source: Exclude<ActionRunLogSource, 'extension'> = 'cli') {
        this.requireTrust();
        const item = this.action(id);
        preflightRun(item.action.tasks, inputs);
        return this.execute(item, inputs, signal, onOutput, source);
    }

    private async execute(item: ActionItem & { action: Action }, inputs: Inputs, signal: AbortSignal, onOutput: ConsoleListener | undefined,
        source: Exclude<ActionRunLogSource, 'extension'>) {
        const result = await runPipeline(item, this.root, this.extensionPath, inputs, signal, !!this.options.captureOutput, onOutput, source);
        const { actionId, startedAt, finishedAt, outcome, error } = result.log;
        // Tasks a condition turned off, with the (already redacted) reason, so a skipped step is visible without the log.
        const skipped = result.log.tasks.filter(task => task.status === 'condition-skipped')
            .map(task => ({ taskId: task.taskId, reason: task.error ?? '' }));
        // Failures `continueOnError` carried past; without them a successful summary would hide a broken step.
        const continued = result.log.tasks.filter(task => task.status === 'continued')
            .map(task => ({ taskId: task.taskId, error: task.error ?? '' }));
        const summary = { actionId, startedAt, finishedAt, outcome, exitCode: result.exitCode, error, skipped, continued };
        try {
            const saved = await this.logs.write(result.log, { maxFiles: RUN_LOG_DEFAULT_MAX_FILES,
                retentionDays: RUN_LOG_DEFAULT_RETENTION_DAYS, maxTotalBytes: RUN_LOG_DEFAULT_MAX_TOTAL_BYTES });
            return { ...summary, runId: saved.workspaceRelativePath,
                warning: saved.rotationWarning ? t('이전 로그 정리에 실패했습니다.', 'Log rotation failed.') : undefined };
        } catch {
            return { ...summary, runId: null, warning: t('실행 로그 저장에 실패했습니다.', 'Could not save the run log.') };
        }
    }

    /** 최신 실행부터 반환한다. `limit`은 건너뛴 로그 수에 영향을 주지 않는다. */
    async history(limit?: number) {
        const history = await listActionRunHistory(this.root);
        return limit === undefined ? history : { ...history, runs: history.runs.slice(0, limit) };
    }

    async log(runId: string) {
        try { return await readActionRunLog(this.root, runId); }
        catch { throw new TaskHubError(2, t('실행 로그를 읽을 수 없습니다.', 'Cannot read the requested run log.')); }
    }
}
