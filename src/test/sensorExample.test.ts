import * as assert from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { parseAndValidateActionsContent } from '../actionCatalog';
import type { StartSensorExampleResult } from '../extension';
import type { ActionItem } from '../schema';
import {
    SENSOR_EXAMPLE_ACTION_ID,
    SENSOR_EXAMPLE_DIR,
    SENSOR_EXAMPLE_FILES,
    checkPython,
    planSensorExampleInstall,
    readSensorExampleSource,
    relocateSensorExampleAction,
    sensorExampleFileStateOnDisk,
    sensorExamplePythonCommand,
    serializeActionsLike,
    type SensorExampleFileState,
    type VersionProbe,
} from '../sensorExample';

const extensionRoot = path.resolve(__dirname, '..', '..');

function strings(value: unknown): string[] {
    if (typeof value === 'string') { return [value]; }
    if (Array.isArray(value)) { return value.flatMap(strings); }
    if (value && typeof value === 'object') { return Object.values(value).flatMap(strings); }
    return [];
}

suite('센서 예제 시작 — 계획', () => {
    const source = readSensorExampleSource(extensionRoot);
    const missing = () => 'missing' as SensorExampleFileState;

    test('저장소의 예제 actions.json이 단일 출처이고 스키마·추가 검증을 통과한다', () => {
        const file = path.join(extensionRoot, SENSOR_EXAMPLE_DIR, 'actions.json');
        const actions = parseAndValidateActionsContent(fs.readFileSync(file, 'utf8'), file);
        assert.deepStrictEqual(actions.map(item => item.id), [SENSOR_EXAMPLE_ACTION_ID]);
        assert.deepStrictEqual([...source.files.keys()], [...SENSOR_EXAMPLE_FILES]);
        // 복사할 파일 이름은 액션이 실제로 참조하는 스크립트와 같다.
        assert.ok(strings(source.action).includes(`${SENSOR_EXAMPLE_DIR}/image_pipeline.py`));
    });

    test('빈 워크스페이스에는 기본 폴더·기본 ID로 파일 전부와 액션 하나를 넣는다', () => {
        const plan = planSensorExampleInstall({ source, workspaceActions: [], takenIds: new Set(), fileState: missing });
        assert.strictEqual(plan.directory, SENSOR_EXAMPLE_DIR);
        assert.strictEqual(plan.actionId, SENSOR_EXAMPLE_ACTION_ID);
        assert.strictEqual(plan.actionAlreadyPresent, false);
        assert.deepStrictEqual(plan.filesToWrite.map(file => file.relativePath),
            SENSOR_EXAMPLE_FILES.map(name => `${SENSOR_EXAMPLE_DIR}/${name}`));
        assert.deepStrictEqual(plan.merged, [source.action]);
    });

    test('기존 액션은 그대로 두고 뒤에 붙이며, 대상 파일이나 다른 소스가 쓰는 ID는 피한다', () => {
        const existing: ActionItem[] = [
            { id: 'build', title: 'Build', action: { tasks: [{ id: 'a', type: 'shell', command: 'make' }] } } as ActionItem,
            { id: 'group', title: 'Group', children: [
                { id: SENSOR_EXAMPLE_ACTION_ID, title: 'Mine', action: { tasks: [{ id: 'a', type: 'shell', command: 'x' }] } } as ActionItem,
            ] } as ActionItem,
        ];
        const snapshot = JSON.stringify(existing);
        const plan = planSensorExampleInstall({
            source, workspaceActions: existing, takenIds: new Set([`${SENSOR_EXAMPLE_ACTION_ID}-2`]), fileState: missing,
        });
        assert.strictEqual(plan.actionId, `${SENSOR_EXAMPLE_ACTION_ID}-3`);
        assert.strictEqual(JSON.stringify(plan.merged.slice(0, 2)), snapshot);
        assert.strictEqual(plan.merged.length, 3);
        assert.strictEqual(plan.merged[2].id, plan.actionId);
        assert.strictEqual(JSON.stringify(existing), snapshot, '입력 배열을 바꾸지 않는다');
    });

    test('같은 내용의 액션과 파일이 이미 있으면 아무것도 쓰지 않고 그 ID를 쓴다', () => {
        const installed = { ...source.action, id: 'sensor.release-2' };
        const plan = planSensorExampleInstall({
            source, workspaceActions: [installed], takenIds: new Set(), fileState: () => 'same',
        });
        assert.strictEqual(plan.actionAlreadyPresent, true);
        assert.strictEqual(plan.actionId, 'sensor.release-2');
        assert.deepStrictEqual(plan.filesToWrite, []);
        assert.deepStrictEqual(plan.merged, [installed]);
    });

    test('기본 폴더에 내용이 다른 파일이 있으면 덮어쓰지 않고 다음 폴더로 옮겨 경로를 바꾼다', () => {
        const plan = planSensorExampleInstall({
            source, workspaceActions: [], takenIds: new Set(),
            fileState: relativePath => relativePath.startsWith(`${SENSOR_EXAMPLE_DIR}/`) && relativePath.endsWith('.py') ? 'different' : 'missing',
        });
        const directory = `${SENSOR_EXAMPLE_DIR}-2`;
        assert.strictEqual(plan.directory, directory);
        assert.ok(plan.filesToWrite.every(file => file.relativePath.startsWith(directory + '/')));
        const paths = strings(plan.action).filter(value => value.includes('sensor_pipeline'));
        assert.ok(paths.length >= 5, paths.join(', '));
        assert.ok(paths.every(value => value.startsWith(directory + '/')), paths.join(', '));
        // 경로가 아닌 문자열은 바꾸지 않는다.
        assert.deepStrictEqual(relocateSensorExampleAction(source.action, SENSOR_EXAMPLE_DIR), source.action);
    });

    test('디스크 상태는 줄바꿈 차이를 같은 파일로 보고, 쓰기 형식은 기존 들여쓰기와 줄바꿈을 따른다', () => {
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskhub-sensor-'));
        try {
            fs.mkdirSync(path.join(temp, 'a'));
            fs.writeFileSync(path.join(temp, 'a', 'x.py'), 'one\r\ntwo\r\n');
            const state = sensorExampleFileStateOnDisk(temp);
            assert.strictEqual(state('a/x.py', 'one\ntwo\n'), 'same');
            assert.strictEqual(state('a/x.py', 'one\n'), 'different');
            assert.strictEqual(state('a/y.py', ''), 'missing');
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
        const actions = [{ id: 'a', title: 'A' }] as ActionItem[];
        assert.strictEqual(serializeActionsLike(undefined, actions), JSON.stringify(actions, null, 4) + '\n');
        assert.strictEqual(serializeActionsLike('[\r\n  {}\r\n]', actions), JSON.stringify(actions, null, 2).replace(/\n/g, '\r\n') + '\r\n');
    });
});

suite('센서 예제 시작 — Python 확인', () => {
    const source = readSensorExampleSource(extensionRoot);
    const probe = (result: Awaited<ReturnType<VersionProbe>>): VersionProbe => async () => result;

    test('플랫폼별 Python 명령은 예제 액션의 command에서 읽는다', () => {
        assert.strictEqual(sensorExamplePythonCommand(source.action, 'win32'), 'python');
        assert.strictEqual(sensorExamplePythonCommand(source.action, 'darwin'), 'python3');
        assert.strictEqual(sensorExamplePythonCommand(source.action, 'linux'), 'python3');
    });

    test('Python 3 버전, 미설치, Python 2, 그 밖의 실패를 구분한다', async () => {
        assert.deepStrictEqual(await checkPython('python3', probe({ stdout: 'Python 3.12.1\n', stderr: '' })),
            { status: 'ok', command: 'python3', version: '3.12.1' });
        const enoent = Object.assign(new Error('spawn python3 ENOENT'), { code: 'ENOENT' });
        assert.strictEqual((await checkPython('python3', probe({ error: enoent, stdout: '', stderr: '' }))).status, 'missing');
        assert.strictEqual((await checkPython('python', probe({ stdout: '', stderr: 'Python 2.7.18' }))).status, 'notPython3');
        const failed = await checkPython('python3', probe({ error: Object.assign(new Error('x'), { code: 1 }) as any, stdout: '', stderr: 'boom' }));
        assert.deepStrictEqual(failed, { status: 'failed', command: 'python3', detail: 'boom' });
    });

    test('기본 확인은 실제 프로세스로 없는 명령을 미설치로 판정한다', async function () {
        this.timeout(15000);
        assert.strictEqual((await checkPython('taskhub-no-such-python-' + process.pid)).status, 'missing');
    });
});

suite('센서 예제 시작 — 명령', () => {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const actionsPath = workspaceFolder ? path.join(workspaceFolder, '.vscode', 'actions.json') : '';
    const examplesRoot = workspaceFolder ? path.join(workspaceFolder, 'examples') : '';
    const pythonOk: VersionProbe = async () => ({ stdout: 'Python 3.12.1', stderr: '' });
    const pythonMissing: VersionProbe = async () => ({ error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), stdout: '', stderr: '' });

    function cleanup(): void {
        if (!workspaceFolder) { return; }
        fs.rmSync(actionsPath, { force: true });
        fs.rmSync(path.join(workspaceFolder, '.vscode', 'actions.json.tmp'), { force: true });
        try { fs.rmdirSync(path.join(workspaceFolder, '.vscode')); } catch { /* 다른 파일이 있으면 둔다 */ }
        fs.rmSync(examplesRoot, { recursive: true, force: true });
    }
    setup(cleanup);
    teardown(cleanup);

    /** 모달 버튼을 누르거나(index) 취소하고, 받은 모달과 실행한 명령을 기록한다. */
    async function run(options: { press: number | undefined; probe: VersionProbe }) {
        const original = {
            info: vscode.window.showInformationMessage,
            warn: vscode.window.showWarningMessage,
            error: vscode.window.showErrorMessage,
        };
        const modals: { kind: string; message: string; detail: string; buttons: string[] }[] = [];
        const notices: { kind: string; message: string }[] = [];
        const fake = (kind: string) => async (message: string, ...rest: any[]) => {
            const first = rest[0];
            if (first && typeof first === 'object' && first.modal) {
                const buttons = rest.slice(1).filter(item => typeof item === 'string');
                modals.push({ kind, message, detail: String(first.detail ?? ''), buttons });
                return options.press === undefined ? undefined : buttons[options.press];
            }
            notices.push({ kind, message });
            return undefined;
        };
        (vscode.window as any).showInformationMessage = fake('info');
        (vscode.window as any).showWarningMessage = fake('warning');
        (vscode.window as any).showErrorMessage = fake('error');
        try {
            const result = await vscode.commands.executeCommand<StartSensorExampleResult>(
                'taskhub.startSensorExample', { pythonProbe: options.probe }
            );
            return { result, modals, notices };
        } finally {
            (vscode.window as any).showInformationMessage = original.info;
            (vscode.window as any).showWarningMessage = original.warn;
            (vscode.window as any).showErrorMessage = original.error;
        }
    }

    test('빈 화면 버튼은 등록된 명령을 가리키고 builtinActions=never일 때는 나오지 않는다', async () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(extensionRoot, 'package.json'), 'utf8'));
        const welcome = manifest.contributes.viewsWelcome as { contents: string; when?: string }[];
        const nls = JSON.parse(fs.readFileSync(path.join(extensionRoot, 'package.nls.json'), 'utf8'));
        const withButton = welcome.filter(entry => /command:taskhub\.startSensorExample\b/.test(nls[entry.contents.slice(1, -1)] ?? ''));
        assert.deepStrictEqual(withButton.map(entry => entry.when), ['workbenchState != empty && config.taskhub.builtinActions != never']);
        assert.ok((await vscode.commands.getCommands(true)).includes('taskhub.startSensorExample'));
    });

    test('취소하면 파일을 쓰지 않는다', async function () {
        this.timeout(20000);
        if (!workspaceFolder) { this.skip(); }
        const { result, modals } = await run({ press: undefined, probe: pythonOk });
        assert.strictEqual(result?.status, 'cancelled');
        assert.strictEqual(modals.length, 1);
        assert.ok(!fs.existsSync(actionsPath));
        assert.ok(!fs.existsSync(examplesRoot));
    });

    test('파일을 복사하고 기존 actions.json에 병합하며, 다시 실행하면 같은 항목을 재사용한다', async function () {
        this.timeout(20000);
        if (!workspaceFolder) { this.skip(); }
        fs.mkdirSync(path.dirname(actionsPath), { recursive: true });
        const mine = [{ id: SENSOR_EXAMPLE_ACTION_ID, title: 'Mine', action: { description: 'mine', tasks: [{ id: 'a', type: 'shell', command: 'echo mine' }] } }];
        fs.writeFileSync(actionsPath, JSON.stringify(mine, null, 2) + '\n');

        const first = await run({ press: 0, probe: pythonOk });
        assert.strictEqual(first.result?.status, 'added', JSON.stringify(first.notices));
        assert.strictEqual(first.result?.actionId, `${SENSOR_EXAMPLE_ACTION_ID}-2`);
        assert.strictEqual(first.modals[0].kind, 'info');
        assert.match(first.modals[0].detail, /sensor\.release-2/);
        const written = JSON.parse(fs.readFileSync(actionsPath, 'utf8')) as ActionItem[];
        assert.deepStrictEqual(written[0], mine[0], '기존 항목은 그대로 남는다');
        assert.deepStrictEqual(written.map(item => item.id), [SENSOR_EXAMPLE_ACTION_ID, `${SENSOR_EXAMPLE_ACTION_ID}-2`]);
        for (const name of SENSOR_EXAMPLE_FILES) {
            assert.strictEqual(
                fs.readFileSync(path.join(workspaceFolder!, SENSOR_EXAMPLE_DIR, name), 'utf8'),
                fs.readFileSync(path.join(extensionRoot, SENSOR_EXAMPLE_DIR, name), 'utf8')
            );
        }
        // 다음 단계 안내(실행·정의 열기)가 뜬다.
        assert.ok(first.notices.some(notice => notice.message.includes(`${SENSOR_EXAMPLE_ACTION_ID}-2`)), JSON.stringify(first.notices));

        const before = fs.readFileSync(actionsPath, 'utf8');
        const second = await run({ press: 0, probe: pythonMissing });
        assert.strictEqual(second.result?.status, 'present');
        assert.strictEqual(second.result?.actionId, `${SENSOR_EXAMPLE_ACTION_ID}-2`);
        assert.strictEqual(fs.readFileSync(actionsPath, 'utf8'), before, 'actions.json을 다시 쓰지 않는다');
        // Python이 없으면 경고 모달로 이유와 대안을 먼저 알린다.
        assert.strictEqual(second.modals[0].kind, 'warning');
        assert.match(second.modals[0].detail, /PATH/);
    });

    test('사용자의 예제 폴더 파일이 다르면 덮어쓰지 않고 다음 폴더에 넣는다', async function () {
        this.timeout(20000);
        if (!workspaceFolder) { this.skip(); }
        const userScript = path.join(workspaceFolder!, SENSOR_EXAMPLE_DIR, 'image_pipeline.py');
        fs.mkdirSync(path.dirname(userScript), { recursive: true });
        fs.writeFileSync(userScript, 'print("mine")\n');
        const { result } = await run({ press: 0, probe: pythonOk });
        assert.strictEqual(result?.status, 'added');
        assert.strictEqual(result?.directory, `${SENSOR_EXAMPLE_DIR}-2`);
        assert.strictEqual(fs.readFileSync(userScript, 'utf8'), 'print("mine")\n');
        const written = JSON.parse(fs.readFileSync(actionsPath, 'utf8')) as ActionItem[];
        assert.ok(strings(written).includes(`${SENSOR_EXAMPLE_DIR}-2/image_pipeline.py`));
    });

    test('기존 actions.json이 깨져 있으면 아무것도 쓰지 않는다', async function () {
        this.timeout(20000);
        if (!workspaceFolder) { this.skip(); }
        fs.mkdirSync(path.dirname(actionsPath), { recursive: true });
        fs.writeFileSync(actionsPath, '[ { broken');
        const { result, modals, notices } = await run({ press: 0, probe: pythonOk });
        assert.strictEqual(result?.status, 'failed');
        assert.strictEqual(modals.length, 0);
        assert.ok(notices.some(notice => notice.kind === 'error'));
        assert.strictEqual(fs.readFileSync(actionsPath, 'utf8'), '[ { broken');
        assert.ok(!fs.existsSync(examplesRoot));
    });
});

suite('센서 예제 시작 — 복사본의 CLI 실행', () => {
    test('명령이 만든 워크스페이스에서 README의 CLI 절차(preview → run → history)가 그대로 동작한다', async function () {
        this.timeout(120_000);
        const source = readSensorExampleSource(extensionRoot);
        const python = await checkPython(sensorExamplePythonCommand(source.action, process.platform)!);
        if (python.status !== 'ok') { this.skip(); }
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskhub-sensor-cli-'));
        try {
            const plan = planSensorExampleInstall({
                source, workspaceActions: [], takenIds: new Set(), fileState: sensorExampleFileStateOnDisk(temp),
            });
            for (const file of plan.filesToWrite) {
                fs.mkdirSync(path.dirname(path.join(temp, file.relativePath)), { recursive: true });
                fs.writeFileSync(path.join(temp, file.relativePath), file.content);
            }
            fs.mkdirSync(path.join(temp, '.vscode'));
            fs.writeFileSync(path.join(temp, '.vscode', 'actions.json'), serializeActionsLike(undefined, plan.merged));
            const cli = path.join(extensionRoot, 'bin', 'taskhub.cjs');
            const node = (args: string[]) => spawnSync('node', [cli, ...args, '--workspace', temp],
                { encoding: 'utf8', timeout: 100_000 });

            const preview = node(['preview', plan.actionId]);
            assert.strictEqual(preview.status, 0, preview.stdout + preview.stderr);
            const run = node(['run', plan.actionId, '--trust', '--json']);
            assert.ifError(run.error);
            assert.strictEqual(run.status, 0, run.stdout + run.stderr);
            assert.strictEqual(JSON.parse(run.stdout).outcome, 'success');
            assert.ok(fs.statSync(path.join(temp, SENSOR_EXAMPLE_DIR, 'build', 'sensor-node-release.zip')).size > 0);
            const history = node(['history', '--json']);
            assert.strictEqual(history.status, 0, history.stdout + history.stderr);
            assert.match(history.stdout, new RegExp(plan.actionId.replace(/\./g, '\\.')));
        } finally {
            fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
        }
    });
});
