import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ErrorCode, McpError, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { Ajv } from 'ajv';
import type { Workspace } from './core.js';
import { parseInputs } from './inputs.js';
import { MAX_ACTIVE_RUNS, RunManager } from './runs.js';
import { TaskHubError } from './errors.js';
import { t } from './language.js';

const id = { type: 'string', minLength: 1 };
const input = { type: 'object', additionalProperties: { anyOf: [
    { type: 'string' }, { type: 'boolean' }, { type: 'array', items: { type: 'string' } },
] } };
function tool(name: string, description: string, properties: Record<string, object> = {}, required: string[] = []): Tool {
    return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
const tools = [
    tool('list_actions', t('워크스페이스 액션을 나열합니다.', 'List workspace actions.')),
    tool('validate_action', t('액션의 설정과 실행 가능 여부를 확인합니다.', 'Validate an action and its standalone execution requirements.'), { actionId: id }, ['actionId']),
    tool('preview_action', t('액션을 미리 봅니다. inputs를 주면 실행 전에 입력과 독립 실행 제약을 점검합니다.',
        'Preview an action without executing it. With inputs, also check them and the standalone execution constraints before a run.'),
    { actionId: id, inputs: input }, ['actionId']),
    tool('run_action', t('시작 시 신뢰한 워크스페이스에서 액션을 실행하고 끝날 때까지 기다립니다.',
        'Run a named action in the workspace trusted at launch and wait until it finishes.'), { actionId: id, inputs: input }, ['actionId']),
    tool('start_action', t(`액션을 백그라운드로 시작하고 runId를 반환합니다. 이 서버에서 동시에 ${MAX_ACTIVE_RUNS}건까지 진행합니다.`,
        `Start an action in the background and return its runId. At most ${MAX_ACTIVE_RUNS} runs of this server are in progress at once.`),
    { actionId: id, inputs: input }, ['actionId']),
    tool('get_run_status', t('백그라운드 실행의 상태와 끝난 경우 결과를 봅니다.', 'Get the state of a background run and its result once finished.'),
        { runId: id }, ['runId']),
    tool('wait_run', t('백그라운드 실행이 끝나거나 timeoutSeconds(기본 30초)가 지날 때까지 기다립니다.',
        'Wait until a background run finishes or timeoutSeconds (default 30) pass.'),
    { runId: id, timeoutSeconds: { type: 'integer', minimum: 0, maximum: 600 } }, ['runId']),
    tool('read_run_output', t('백그라운드 실행의 최근 출력 줄을 봅니다. 알려진 비밀값은 가립니다.',
        'Read the most recent output lines of a background run, with known secrets masked.'),
    { runId: id, lines: { type: 'integer', minimum: 1, maximum: 2000 } }, ['runId']),
    tool('cancel_run', t('백그라운드 실행을 취소하고 프로세스 트리를 종료합니다.', 'Cancel a background run and stop its process tree.'),
        { runId: id }, ['runId']),
    tool('list_run_history', t('저장된 실행 이력을 최신순으로 봅니다.', 'List retained workspace runs, newest first.'),
        { limit: { type: 'integer', minimum: 1, maximum: 999999 } }),
    tool('get_run_log', t('실행 ID로 로그를 조회합니다.', 'Read the log for a run ID.'), { runId: id }, ['runId']),
];
const ajv = new Ajv();
const validators = new Map(tools.map(spec => [spec.name, ajv.compile(spec.inputSchema)]));

export async function serve(workspace: Workspace, signal: AbortSignal, version: string): Promise<void> {
    const server = new Server({ name: 'taskhub', version }, { capabilities: { tools: {} } });
    const runs = new RunManager(workspace);
    let initialized = false;
    server.oninitialized = () => { initialized = !!server.getClientVersion(); };
    const ready = () => {
        if (!initialized) { throw new McpError(ErrorCode.InvalidRequest, 'MCP initialization required.'); }
    };
    server.setRequestHandler(ListToolsRequestSchema, () => { ready(); return { tools }; });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
        ready();
        const { name, arguments: args = {} } = request.params;
        const validate = validators.get(name);
        if (!validate) { throw new McpError(ErrorCode.InvalidParams, 'Unknown tool.'); }
        if (!validate(args)) { throw new McpError(ErrorCode.InvalidParams, 'Invalid tool arguments. See tools/list.'); }
        let data;
        let isError = false;
        try {
            const actionId = args.actionId as string;
            const runId = args.runId as string;
            switch (name) {
                case 'list_actions': data = { actions: workspace.list() }; break;
                case 'validate_action': data = workspace.validate(actionId); isError = !data.valid; break;
                case 'preview_action':
                    data = workspace.preview(actionId, args.inputs === undefined ? undefined : parseInputs(args.inputs));
                    isError = data.inputCheck?.ready === false;
                    break;
                case 'run_action':
                    data = await workspace.run(actionId, parseInputs(args.inputs ?? {}), extra.signal, undefined, 'mcp');
                    isError = data.exitCode !== 0;
                    break;
                case 'list_run_history': data = await workspace.history(args.limit as number | undefined); break;
                case 'get_run_log': data = await workspace.log(runs.logId(runId) ?? runId); break;
                case 'start_action': data = runs.start(actionId, parseInputs(args.inputs ?? {})); break;
                case 'get_run_status': data = runs.status(runId); break;
                case 'wait_run': data = await runs.wait(runId, (args.timeoutSeconds as number | undefined) ?? 30, extra.signal); break;
                case 'read_run_output': data = runs.output(runId, (args.lines as number | undefined) ?? 100); break;
                case 'cancel_run': data = runs.cancel(runId); break;
            }
        } catch (error) {
            isError = true;
            data = { exitCode: error instanceof TaskHubError ? error.exitCode : 1,
                error: error instanceof TaskHubError ? error.message : t('요청 처리 실패', 'Request failed') };
        }
        return { content: [{ type: 'text', text: JSON.stringify(data) }], isError };
    });
    const transport = new StdioServerTransport();
    const closed = new Promise<void>(resolve => { server.onclose = resolve; });
    const close = () => { void server.close(); };
    await server.connect(transport);
    process.stdin.once('end', close);
    process.stdout.once('error', close);
    signal.addEventListener('abort', close, { once: true });
    if (signal.aborted || process.stdin.readableEnded) { close(); }
    try { await closed; }
    finally {
        process.stdin.off('end', close);
        process.stdout.off('error', close);
        signal.removeEventListener('abort', close);
        // Background runs live only as long as this server: stop them and wait until each is logged.
        await runs.close();
    }
}
