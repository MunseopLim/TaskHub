import * as assert from 'assert';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    MCP_LAUNCHER_FILE, buildMcpLauncher, copiedMessage, copyMcpConfiguration, formatMcpConfig, launcherTargetFor,
    mcpServerCommand, mcpServerName, nodeMajor, pickWorkspaceFolder, quoteShellWord, stableExecutablePath,
    type McpConfigFormat,
} from '../mcpSetup';

const extensionRoot = path.resolve(__dirname, '../..');
const shell = process.platform === 'win32' ? 'powershell' : 'posix';

/** Runs a launcher the way MCP clients do: VS Code's own executable with Electron switched to Node. */
function runLauncher(launcher: string, args: string[], input?: string) {
    return spawnSync(process.execPath, [launcher, ...args], {
        encoding: 'utf8', input, timeout: 60_000,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', LANG: 'en_US.UTF-8', LC_ALL: '', LC_MESSAGES: '' },
    });
}

/** A stand-in CLI reporting which folder ran it, its arguments, and what a program it starts would inherit. */
function writeFakeCli(folder: string) {
    fs.mkdirSync(path.join(folder, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'dist', 'cli.js'), [
        'const path = require("path");',
        'const { spawnSync } = require("child_process");',
        // A shell, not process.execPath: without the variable VS Code's executable would open a window.
        'const child = process.platform === "win32"',
        '    ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", "echo %ELECTRON_RUN_AS_NODE%"], { encoding: "utf8" })',
        '    : spawnSync("/bin/sh", ["-c", "echo ${ELECTRON_RUN_AS_NODE-unset}"], { encoding: "utf8" });',
        'process.stdout.write(JSON.stringify({ dir: path.basename(path.dirname(__dirname)), argv: process.argv.slice(2),',
        '    runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, child: child.stdout.trim() }));',
    ].join('\n'));
}
const unsetInChild = process.platform === 'win32' ? '%ELECTRON_RUN_AS_NODE%' : 'unset';

function writeActions(workspace: string, ids: string[]) {
    fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.vscode', 'actions.json'),
        JSON.stringify(ids.map(id => ({ id, title: id, action: { description: id, tasks: [] } }))));
}

function folder(fsPath: string, scheme = 'file'): vscode.WorkspaceFolder {
    const uri = scheme === 'file' ? vscode.Uri.file(fsPath) : vscode.Uri.from({ scheme, path: fsPath });
    return { uri, name: path.basename(fsPath), index: 0 };
}

type WindowStubs = Partial<Record<'showQuickPick' | 'showWarningMessage' | 'showInformationMessage' | 'showErrorMessage', unknown>>;
/** Replaces window prompts for one block and always restores them. */
async function withWindow<T>(stubs: WindowStubs, body: () => Promise<T>): Promise<T> {
    const window = vscode.window as unknown as Record<string, unknown>;
    const original = Object.fromEntries(Object.keys(stubs).map(key => [key, window[key]]));
    Object.assign(window, stubs);
    try { return await body(); } finally { Object.assign(window, original); }
}

suite('MCP 설정 복사', () => {
    let temp: string;
    setup(() => { temp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskhub mcp 한글 ')); });
    teardown(() => { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });

    test('VSIX에 확장의 CLI와 CLI가 읽는 파일이 들어가고 tgz 전용 실행 파일은 빠진다', async function () {
        this.timeout(60_000);
        const { listFiles } = require('@vscode/vsce') as { listFiles(options: { cwd: string }): Promise<string[]> };
        const files = new Set((await listFiles({ cwd: extensionRoot })).map(file => file.replace(/\\/g, '/')));
        for (const file of ['dist/cli.js', 'dist/actionsValidator.js', 'dist/regexWorker.js', 'package.json']) {
            assert.ok(files.has(file), `${file} must ship in the VSIX`);
        }
        assert.ok(![...files].some(file => file.startsWith('bin/')), 'the npm launcher belongs to the tgz only');
    });

    test('설치 폴더 이름이면 확장 폴더에서 찾고, 개발 사본은 그 경로의 CLI를 그대로 쓴다', () => {
        const extensions = path.join('/home/user/.vscode/extensions');
        assert.deepStrictEqual(launcherTargetFor(path.join(extensions, 'munseop.taskhub-0.9.6'), 'Munseop.taskhub'),
            { extensionsDir: extensions, prefix: 'munseop.taskhub-' });
        assert.deepStrictEqual(launcherTargetFor(path.join(extensions, 'Munseop.TaskHub-1.0.0-linux-x64'), 'Munseop.taskhub'),
            { extensionsDir: extensions, prefix: 'munseop.taskhub-' });
        // The launcher would not accept these folder names either, so they are not treated as installs.
        for (const name of ['/work/TaskHub', path.join(extensions, 'munseop.taskhub-extra-1.0.0'), path.join(extensions, 'munseop.taskhub-1.0.0foo')]) {
            assert.deepStrictEqual(launcherTargetFor(name, 'Munseop.taskhub'), { cli: path.join(name, 'dist', 'cli.js') });
        }
    });

    test('런처는 정리 대기와 CLI 없는 폴더를 빼고 숫자로 가장 높은 버전을 실행하며, 액션이 시작하는 프로그램에 Node 실행 변수를 넘기지 않는다', () => {
        const extensions = path.join(temp, 'extensions');
        for (const name of ['munseop.taskhub-0.9.5', 'munseop.taskhub-0.10.1-linux-x64', 'munseop.taskhub-0.10.0',
            'Munseop.TaskHub-0.11.0', 'munseop.taskhub-extra-9.0.0', 'other.taskhub-9.0.0', 'munseop.taskhub-9.9', 'munseop.taskhub-9.0.0foo']) {
            writeFakeCli(path.join(extensions, name));
        }
        // Uninstalled but not yet deleted (VS Code removes it on the next start; keys are matched case-insensitively),
        // and a folder without the CLI.
        fs.writeFileSync(path.join(extensions, '.obsolete'), JSON.stringify({ 'munseop.taskhub-0.11.0': true }));
        fs.mkdirSync(path.join(extensions, 'munseop.taskhub-0.12.0'));
        const launcher = path.join(temp, MCP_LAUNCHER_FILE);
        fs.writeFileSync(launcher, buildMcpLauncher(launcherTargetFor(path.join(extensions, 'munseop.taskhub-0.9.5'), 'Munseop.taskhub')));

        const result = runLauncher(launcher, ['mcp', '--workspace', 'a b']);
        assert.strictEqual(result.status, 0, result.stderr);
        assert.deepStrictEqual(JSON.parse(result.stdout),
            { dir: 'munseop.taskhub-0.10.1-linux-x64', argv: ['mcp', '--workspace', 'a b'], runAsNode: null, child: unsetInChild });
    });

    test('손상된 .obsolete는 무시하고 설치된 버전을 실행한다', () => {
        const extensions = path.join(temp, 'extensions');
        writeFakeCli(path.join(extensions, 'munseop.taskhub-1.2.3'));
        const launcher = path.join(temp, MCP_LAUNCHER_FILE);
        fs.writeFileSync(launcher, buildMcpLauncher({ extensionsDir: extensions, prefix: 'munseop.taskhub-' }));
        for (const obsolete of ['{broken', 'null']) {
            fs.writeFileSync(path.join(extensions, '.obsolete'), obsolete);
            const result = runLauncher(launcher, []);
            assert.strictEqual(result.status, 0, result.stderr);
            assert.strictEqual(JSON.parse(result.stdout).dir, 'munseop.taskhub-1.2.3');
        }
    });

    test('실행할 CLI가 없으면 찾은 위치와 다시 설정하는 방법을 알리고 실패한다', () => {
        const launcher = path.join(temp, MCP_LAUNCHER_FILE);
        const missing = [
            { target: { extensionsDir: path.join(temp, 'removed'), prefix: 'munseop.taskhub-' }, where: path.join(temp, 'removed') },
            { target: { cli: path.join(temp, 'dev', 'dist', 'cli.js') }, where: path.join(temp, 'dev', 'dist', 'cli.js') },
        ];
        for (const { target, where } of missing) {
            fs.writeFileSync(launcher, buildMcpLauncher(target));
            const result = runLauncher(launcher, ['mcp']);
            assert.strictEqual(result.status, 1);
            assert.strictEqual(result.stdout, '');
            assert.ok(result.stderr.includes(where), result.stderr);
            assert.match(result.stderr, /Copy MCP Configuration/);
        }
    });

    test('IT-316: VS Code의 내장 Node로 런처가 배포 CLI의 stdio MCP를 시작하고 JSON-RPC 응답만 출력한다', async function () {
        this.timeout(60_000);
        assert.ok(nodeMajor(process.versions.node) >= 22, `test host Node ${process.versions.node}`);
        const launcher = path.join(temp, MCP_LAUNCHER_FILE);
        fs.writeFileSync(launcher, buildMcpLauncher(launcherTargetFor(extensionRoot, 'Munseop.taskhub')));
        writeActions(temp, ['mcp.smoke']);
        const child = spawn(process.execPath, [launcher, 'mcp', '--workspace', temp], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stderr.on('data', chunk => { stderr += chunk; });
        const exited = new Promise<number | null>(resolve => child.on('close', resolve));
        const frames: { id?: number; result?: { serverInfo?: { version: string }; content?: { text: string }[] } }[] = [];
        let pending = '';
        // Registered before any `respond` listener, so frames are parsed before they are looked up.
        child.stdout.on('data', chunk => {
            stdout += chunk;
            pending += chunk;
            const lines = pending.split('\n');
            pending = lines.pop()!;
            frames.push(...lines.filter(line => line.trim()).map(line => JSON.parse(line)));
        });
        const respond = (id: number) => new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`no response ${id}: ${stdout} ${stderr}`)), 30_000);
            const check = () => {
                if (frames.some(frame => frame.id === id)) { clearTimeout(timer); child.stdout.off('data', check); resolve(); }
            };
            child.stdout.on('data', check);
        });
        const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n');
        // Like a real client: wait for the initialize response, then confirm and call a tool.
        const initialized = respond(1);
        send({ jsonrpc: '2.0', id: 1, method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-setup-test', version: '1' } } });
        await initialized;
        const listed = respond(2);
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_actions', arguments: {} } });
        await listed;
        child.stdin.end();
        assert.strictEqual(await exited, 0, stderr);
        assert.deepStrictEqual(frames.map(frame => frame.id), [1, 2], stdout);
        assert.strictEqual(frames[0].result?.serverInfo?.version, require(path.join(extensionRoot, 'package.json')).version);
        assert.deepStrictEqual(JSON.parse(frames[1].result!.content![0].text).actions.map((action: { id: string }) => action.id), ['mcp.smoke']);
    });

    test('클라이언트 설정과 등록 명령은 같은 서버 명령을 담고 경로를 셸에 맞게 인용하며 --trust를 넣지 않는다', () => {
        const server = mcpServerCommand("/Apps/VS Code's/Code Helper", '/data/global storage/taskhub-mcp.cjs', '/work/my project');
        const expected = {
            command: "/Apps/VS Code's/Code Helper",
            args: ['/data/global storage/taskhub-mcp.cjs', 'mcp', '--workspace', '/work/my project'],
            env: { ELECTRON_RUN_AS_NODE: '1' },
        };
        assert.deepStrictEqual(JSON.parse(formatMcpConfig('taskhub-x', server, 'json', 'posix')), { mcpServers: { 'taskhub-x': expected } });
        assert.deepStrictEqual(JSON.parse(formatMcpConfig('taskhub-x', server, 'vscode', 'posix')),
            { servers: { 'taskhub-x': { type: 'stdio', ...expected } } });
        assert.strictEqual(formatMcpConfig('taskhub-x', server, 'claude', 'posix'),
            `claude mcp add taskhub-x --env ELECTRON_RUN_AS_NODE=1 -- '/Apps/VS Code'\\''s/Code Helper' '/data/global storage/taskhub-mcp.cjs' mcp --workspace '/work/my project'`);
        // PowerShell drops a bare `--` before a script wrapper (npm's claude.ps1/codex.ps1), so it is quoted.
        const windows = mcpServerCommand('C:\\Program Files\\Microsoft VS Code\\Code.exe', 'C:\\Users\\O\'Ne\u2019il\\taskhub-mcp.cjs', 'D:\\work');
        assert.strictEqual(formatMcpConfig('taskhub-work', windows, 'codex', 'powershell'),
            `codex mcp add taskhub-work --env ELECTRON_RUN_AS_NODE=1 '--' 'C:\\Program Files\\Microsoft VS Code\\Code.exe' 'C:\\Users\\O''Ne\u2019\u2019il\\taskhub-mcp.cjs' mcp --workspace 'D:\\work'`);
        for (const format of ['json', 'vscode', 'claude', 'codex'] as const) {
            assert.ok(!formatMcpConfig('taskhub', server, format, 'posix').includes('--trust'));
        }
        assert.strictEqual(quoteShellWord('', 'posix'), `''`);
        assert.strictEqual(quoteShellWord('--', 'posix'), '--');
        assert.strictEqual(quoteShellWord('$HOME', 'powershell'), `'$HOME'`);
    });

    test('서버 이름은 프로젝트 폴더에서 만들고 클라이언트가 받는 문자만 쓴다', () => {
        const hashed = (prefix: string) => new RegExp(`^${prefix}-[0-9a-f]{6}$`);
        assert.match(mcpServerName('/work/My Firmware (v2)', 'linux'), hashed('taskhub-my-firmware-v2'));
        assert.match(mcpServerName('C:\\work\\board_A', 'win32'), hashed('taskhub-board_a'));
        assert.match(mcpServerName('/work/펌웨어', 'darwin'), hashed('taskhub'));
        assert.match(mcpServerName('/work/' + 'a'.repeat(39) + '-b', 'linux'), hashed('taskhub-a{39}'));
        // Same folder name in different projects, and folders without ASCII letters, stay apart in one client.
        assert.notStrictEqual(mcpServerName('/teamA/firmware', 'linux'), mcpServerName('/teamB/firmware', 'linux'));
        assert.notStrictEqual(mcpServerName('/work/펌웨어', 'linux'), mcpServerName('/work/설정', 'linux'));
        // Copying again for the same folder replaces the client entry instead of adding another.
        assert.strictEqual(mcpServerName('/teamA/firmware/', 'linux'), mcpServerName('/teamA/firmware', 'linux'));
        assert.strictEqual(mcpServerName('C:\\Work\\FW', 'win32'), mcpServerName('c:\\work\\fw\\', 'win32'));
        assert.notStrictEqual(mcpServerName('/work/FW', 'linux'), mcpServerName('/work/fw', 'linux'));
        assert.strictEqual(mcpServerName('/teamA/firmware'), mcpServerName('/teamA/firmware', process.platform));
    });

    test('복사 안내는 형식별로 붙여 넣을 곳과 --trust 위치를 알리고, 원격 창에서는 원격 호스트에서만 동작함을 알린다', () => {
        const json = copiedMessage('json', 'taskhub-fw', 'fw', undefined);
        assert.ok(['taskhub-fw', 'mcpServers', 'args', '--trust'].every(part => json.includes(part)), json);
        assert.ok(copiedMessage('vscode', 'taskhub-fw', 'fw', undefined).includes('mcp.json'));
        const claude = copiedMessage('claude', 'taskhub-fw', 'fw', undefined);
        assert.ok(claude.includes('fw') && claude.includes('--trust'), claude);
        assert.ok(!claude.includes('ssh-remote'));
        const remote = copiedMessage('codex', 'taskhub-fw', 'fw', 'ssh-remote');
        assert.ok(remote.includes('ssh-remote'), remote);
    });

    test('폴더가 없으면 폴더 열기를 제안하고, 로컬 폴더가 여럿이면 고르게 하며, 하나면 묻지 않는다', async () => {
        const errors: unknown[][] = [];
        const picks: { label: string }[][] = [];
        const a = folder(path.join(temp, 'a'));
        const b = folder(path.join(temp, 'b'));
        await withWindow({
            showErrorMessage: async (...args: unknown[]) => { errors.push(args); return undefined; },
            showQuickPick: async (items: { label: string; folder: vscode.WorkspaceFolder }[]) => { picks.push(items); return items[1]; },
        }, async () => {
            assert.strictEqual(await pickWorkspaceFolder([]), undefined);
            assert.strictEqual(await pickWorkspaceFolder([folder('/virtual', 'vscode-vfs')]), undefined);
            assert.strictEqual(errors.length, 2);
            assert.strictEqual(errors[0].length, 2, 'the error offers an Open Folder button');
            assert.strictEqual(await pickWorkspaceFolder([a]), a);
            assert.strictEqual(picks.length, 0);
            assert.strictEqual(await pickWorkspaceFolder([a, folder('/virtual', 'vscode-vfs'), b]), b);
            assert.deepStrictEqual(picks[0].map(item => item.label), ['a', 'b']);
        });
    });

    test('내장 Node가 22 미만이면 필요한 VS Code 버전과 tgz 대안을 알리고 폴더 선택·런처·클립보드를 건드리지 않는다', async () => {
        const warnings: unknown[][] = [];
        let picked = false;
        const storage = path.join(temp, 'storage');
        await vscode.env.clipboard.writeText('unchanged');
        await withWindow({
            showQuickPick: async () => { picked = true; return undefined; },
            showWarningMessage: async (...args: unknown[]) => { warnings.push(args); return undefined; },
        }, async () => {
            const context = { extensionPath: extensionRoot, extension: { id: 'Munseop.taskhub' }, globalStorageUri: vscode.Uri.file(storage) };
            await copyMcpConfiguration(context as unknown as vscode.ExtensionContext, '20.18.1');
        });
        assert.strictEqual(warnings.length, 1);
        assert.strictEqual(warnings[0].length, 1, 'a plain notification, not a launcher confirmation');
        assert.ok(['20.18.1', '1.101', 'tgz'].every(part => String(warnings[0][0]).includes(part)), String(warnings[0][0]));
        assert.strictEqual(picked, false);
        assert.strictEqual(fs.existsSync(storage), false);
        assert.strictEqual(await vscode.env.clipboard.readText(), 'unchanged');
    });

    test('확장에 CLI가 없거나 런처를 쓸 수 없으면 오류를 알리고 아무것도 복사하지 않는다', async () => {
        const errors: string[] = [];
        const blocker = path.join(temp, 'not-a-folder');
        fs.writeFileSync(blocker, '');
        await vscode.env.clipboard.writeText('unchanged');
        await withWindow({
            showErrorMessage: async (message: string) => { errors.push(message); return undefined; },
            showQuickPick: async (items: { format?: string }[]) => items.find(item => item.format === 'json'),
            showWarningMessage: async (_message: string, _options: unknown, ...buttons: string[]) => buttons[0],
        }, async () => {
            const missing = { extensionPath: temp, extension: { id: 'Munseop.taskhub' }, globalStorageUri: vscode.Uri.file(path.join(temp, 's')) };
            await copyMcpConfiguration(missing as unknown as vscode.ExtensionContext);
            // The storage folder cannot be created under a regular file.
            const unwritable = { extensionPath: extensionRoot, extension: { id: 'Munseop.taskhub' }, globalStorageUri: vscode.Uri.file(path.join(blocker, 'storage')) };
            await copyMcpConfiguration(unwritable as unknown as vscode.ExtensionContext);
        });
        assert.strictEqual(errors.length, 2, errors.join('\n'));
        assert.ok(errors[0].includes(path.join(temp, 'dist', 'cli.js')), errors[0]);
        // fsPath, as the message shows it (VS Code lowercases the Windows drive letter).
        assert.ok(errors[1].includes(vscode.Uri.file(path.join(blocker, 'storage', MCP_LAUNCHER_FILE)).fsPath), errors[1]);
        assert.strictEqual(fs.existsSync(path.join(temp, 's')), false);
        assert.strictEqual(await vscode.env.clipboard.readText(), 'unchanged');
    });

    test('IT-317: 명령은 런처 위치를 확인받아 만들고, 같은 내용이면 다시 묻지 않으며, 형식마다 같은 서버를 복사하고, 취소하면 아무것도 바꾸지 않는다', async function () {
        this.timeout(60_000);
        const extension = vscode.extensions.getExtension('Munseop.taskhub');
        assert.ok(extension);
        await extension.activate();
        const prompts: { message: string; modal: boolean; detail?: string; buttons: string[] }[] = [];
        const infos: string[] = [];
        let format: McpConfigFormat | undefined = 'claude';
        let answer: (buttons: string[]) => string | undefined = buttons => buttons[0];
        let launcher: string | undefined;
        const workspace = vscode.workspace.workspaceFolders![0].uri.fsPath;
        const expected = (file: string, chosen: McpConfigFormat) => formatMcpConfig(mcpServerName(workspace),
            mcpServerCommand(stableExecutablePath(process.execPath), file, workspace), chosen, shell);
        const content = buildMcpLauncher(launcherTargetFor(extensionRoot, 'Munseop.taskhub'));
        try {
            await withWindow({
                showQuickPick: async (items: readonly { format?: string }[]) => items.find(item => item.format === format),
                showWarningMessage: async (message: string, ...rest: unknown[]) => {
                    const modal = typeof rest[0] === 'object' && rest[0] !== null;
                    const options = modal ? rest.shift() as { detail?: string } : undefined;
                    const buttons = rest as string[];
                    prompts.push({ message, modal, detail: options?.detail, buttons });
                    return answer(buttons);
                },
                showInformationMessage: async (message: string) => { infos.push(message); return undefined; },
            }, async () => {
                await vscode.commands.executeCommand('taskhub.copyMcpConfiguration');
                assert.strictEqual(prompts.length, 1);
                assert.strictEqual(prompts[0].modal, true);
                const location = /(?:Location|위치): (.+)\n/.exec(prompts[0].detail ?? '');
                assert.ok(location, prompts[0].detail);
                launcher = location[1];
                assert.strictEqual(path.basename(launcher), MCP_LAUNCHER_FILE);
                assert.strictEqual(fs.readFileSync(launcher, 'utf8'), content);
                assert.strictEqual(await vscode.env.clipboard.readText(), expected(launcher, 'claude'));
                assert.strictEqual(infos.length, 1);
                assert.ok(infos[0].includes('--trust') && infos[0].includes(mcpServerName(workspace)), infos[0]);

                // The copied server command really starts the bundled CLI.
                writeActions(temp, ['copied.config']);
                const served = runLauncher(launcher, ['list', '--json', '--workspace', temp]);
                assert.strictEqual(served.status, 0, served.stderr);
                assert.deepStrictEqual(JSON.parse(served.stdout).actions.map((action: { id: string }) => action.id), ['copied.config']);

                // An identical launcher is reused without asking, for every format.
                for (const chosen of ['json', 'vscode', 'codex'] as const) {
                    format = chosen;
                    await vscode.commands.executeCommand('taskhub.copyMcpConfiguration');
                    assert.strictEqual(await vscode.env.clipboard.readText(), expected(launcher, chosen));
                }
                assert.strictEqual(prompts.length, 1);

                // A changed launcher: view the differences, then decline. Nothing is written or copied.
                fs.writeFileSync(launcher, '// edited\n');
                await vscode.env.clipboard.writeText('unchanged');
                answer = buttons => buttons.length === 2 ? buttons[1] : undefined;
                await vscode.commands.executeCommand('taskhub.copyMcpConfiguration');
                assert.strictEqual(prompts.length, 3);
                assert.match(prompts[1].message, /differs|다릅니다/);
                assert.strictEqual(prompts[2].modal, false, 'the decision after viewing leaves the editor usable');
                assert.ok(vscode.workspace.textDocuments.some(document => document.uri.scheme === 'taskhub-mcp-launcher' && document.getText() === content),
                    'the proposed contents open read-only in an editor');
                assert.strictEqual(fs.readFileSync(launcher, 'utf8'), '// edited\n');
                assert.strictEqual(await vscode.env.clipboard.readText(), 'unchanged');

                // A missing launcher and a cancelled format choice: still nothing is written or copied.
                fs.rmSync(launcher);
                format = undefined;
                await vscode.commands.executeCommand('taskhub.copyMcpConfiguration');
                assert.strictEqual(prompts.length, 3);
                assert.strictEqual(fs.existsSync(launcher), false);
                assert.strictEqual(await vscode.env.clipboard.readText(), 'unchanged');

                // Viewing first, then agreeing in the non-modal prompt, writes it.
                format = 'json';
                answer = buttons => buttons.length === 2 ? buttons[1] : buttons[0];
                await vscode.commands.executeCommand('taskhub.copyMcpConfiguration');
                assert.strictEqual(fs.readFileSync(launcher, 'utf8'), content);
                assert.strictEqual(await vscode.env.clipboard.readText(), expected(launcher, 'json'));
            });
        } finally {
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            if (launcher) { fs.rmSync(launcher, { force: true }); }
        }
    });
});
