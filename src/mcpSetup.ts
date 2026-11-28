import * as fs from 'fs';
import { createHash } from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { t } from './i18n';

/** The bundled CLI's floor (`engines.node` of the CLI package). VS Code ships it from this version on. */
export const MCP_MIN_NODE_MAJOR = 22;
export const MCP_MIN_VSCODE_VERSION = '1.101';
export const MCP_LAUNCHER_FILE = 'taskhub-mcp.cjs';

/**
 * Where the launcher finds the CLI. An installed extension is looked up in its extensions folder at every
 * start, because each update installs into a new versioned folder. A development copy has one fixed path.
 */
export type McpLauncherTarget = { extensionsDir: string; prefix: string } | { cli: string };

/** Electron runs as plain Node only with this variable; the launcher removes it before running anything else. */
const RUN_AS_NODE = 'ELECTRON_RUN_AS_NODE';

/**
 * The version part of an installed folder name (`publisher.name-` stripped, lower-cased), optionally with a
 * platform suffix. Shared by {@link launcherTargetFor} and the launcher so both accept the same folders.
 */
const INSTALLED_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-[a-z0-9-]+)?$/;

// Runs under the Node built into VS Code, so it must not need anything newer than the CLI itself.
const LAUNCHER_TEMPLATE = `#!/usr/bin/env node
// TaskHub MCP launcher, written by the TaskHub command "Copy MCP Configuration".
// It starts the CLI of the newest installed TaskHub extension, so updates keep the MCP configuration working.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const target = __TARGET__;
// Only this process runs VS Code's Electron as Node; programs started by actions get their normal behavior.
delete process.env.${RUN_AS_NODE};
function compare(a, b) {
    for (let index = 0; index < 3; index++) {
        if (a[index] !== b[index]) { return a[index] - b[index]; }
    }
    return 0;
}
function newestCli() {
    if (target.cli) { return fs.existsSync(target.cli) ? target.cli : undefined; }
    // Folders VS Code has uninstalled but not deleted yet (it removes them on the next start).
    const obsolete = new Set();
    try {
        const entries = JSON.parse(fs.readFileSync(path.join(target.extensionsDir, '.obsolete'), 'utf8'));
        for (const name of Object.keys(entries || {})) { if (entries[name] === true) { obsolete.add(name.toLowerCase()); } }
    } catch { /* none pending removal */ }
    let names = [];
    try { names = fs.readdirSync(target.extensionsDir); } catch { /* reported below */ }
    let best;
    for (const name of names) {
        const lower = name.toLowerCase();
        const match = lower.startsWith(target.prefix) && ${INSTALLED_VERSION}.exec(lower.slice(target.prefix.length));
        if (!match || obsolete.has(lower)) { continue; }
        const cli = path.join(target.extensionsDir, name, 'dist', 'cli.js');
        const version = match.slice(1, 4).map(Number);
        if ((!best || compare(version, best.version) > 0) && fs.existsSync(cli)) { best = { version, cli }; }
    }
    return best && best.cli;
}
const cli = newestCli();
if (cli) {
    require(cli);
} else {
    const korean = /^ko/i.test(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '');
    const where = target.cli || target.extensionsDir;
    process.stderr.write((korean
        ? 'TaskHub 확장의 CLI를 찾을 수 없습니다: ' + where + '\\nTaskHub를 다시 설치하거나 VS Code에서 "MCP 설정 복사"를 다시 실행하세요.'
        : 'Cannot find the TaskHub extension CLI: ' + where + '\\nReinstall TaskHub or run "Copy MCP Configuration" in VS Code again.') + '\\n');
    // Let the message drain to a piped stderr before exiting.
    process.exitCode = 1;
}
`;

export function buildMcpLauncher(target: McpLauncherTarget): string {
    return LAUNCHER_TEMPLATE.replace('__TARGET__', () => JSON.stringify(target));
}

/**
 * The launcher target for this copy of the extension. Installed folders are named `publisher.name-version`
 * (optionally with a platform suffix); anything else — a development checkout — is used as it is.
 */
export function launcherTargetFor(extensionPath: string, extensionId: string): McpLauncherTarget {
    const prefix = extensionId.toLowerCase() + '-';
    const folder = path.basename(extensionPath).toLowerCase();
    if (folder.startsWith(prefix) && INSTALLED_VERSION.test(folder.slice(prefix.length))) {
        return { extensionsDir: path.dirname(extensionPath), prefix };
    }
    return { cli: path.join(extensionPath, 'dist', 'cli.js') };
}

/** Snap installs run from a numbered revision that a refresh removes; `current` follows the installed revision. */
export function stableExecutablePath(execPath: string): string {
    return execPath.replace(/^\/snap\/([^/]+)\/\d+\//, '/snap/$1/current/');
}

export function nodeMajor(version: string): number {
    return Number.parseInt(version, 10);
}

/**
 * One server name per project folder, so several projects can be registered in a client's user-level
 * configuration (Codex keeps one global list). Names stay within what MCP clients accept.
 *
 * Folder names repeat across projects (`teamA/firmware`, `teamB/firmware`) and some have no ASCII letters
 * at all, so a short hash of the full path keeps the names apart. Copying again for the same folder gives
 * the same name, so the client entry is replaced rather than duplicated. Windows paths are compared
 * case-insensitively, as the file system does.
 */
export function mcpServerName(workspace: string, platform: NodeJS.Platform = process.platform): string {
    const paths = platform === 'win32' ? path.win32 : path.posix;
    const resolved = paths.resolve(workspace);
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved;
    const suffix = createHash('sha256').update(key).digest('hex').slice(0, 6);
    const slug = paths.basename(resolved).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
        .replace(/-+$/, '');
    return slug ? `taskhub-${slug}-${suffix}` : `taskhub-${suffix}`;
}

export interface McpServerCommand {
    command: string;
    args: string[];
    env: Record<string, string>;
}

export function mcpServerCommand(executable: string, launcher: string, workspace: string): McpServerCommand {
    return { command: executable, args: [launcher, 'mcp', '--workspace', workspace], env: { [RUN_AS_NODE]: '1' } };
}

export type ShellKind = 'posix' | 'powershell';

/** Quotes one word for pasting into the terminal. Plain words stay unquoted so the command remains readable. */
export function quoteShellWord(word: string, shell: ShellKind): string {
    if (shell === 'powershell') {
        // A bare `--` ends parameter binding when PowerShell runs a script, and npm installs the clients as
        // `.ps1` wrappers, so it would never reach them. PowerShell also closes strings at typographic quotes.
        if (word !== '--' && /^[A-Za-z0-9_\-./:=@%+,]+$/.test(word)) { return word; }
        return `'${word.replace(/['‘’‚‛]/g, quote => quote + quote)}'`;
    }
    if (/^[A-Za-z0-9_\-./:=@%+,]+$/.test(word)) { return word; }
    return `'${word.replace(/'/g, `'\\''`)}'`;
}

export type McpConfigFormat = 'json' | 'vscode' | 'claude' | 'codex';

/** Client configuration text. `--trust` is never added: allowing execution stays the operator's decision. */
export function formatMcpConfig(name: string, server: McpServerCommand, format: McpConfigFormat, shell: ShellKind): string {
    if (format === 'json') {
        return JSON.stringify({ mcpServers: { [name]: server } }, null, 2);
    }
    if (format === 'vscode') {
        return JSON.stringify({ servers: { [name]: { type: 'stdio', ...server } } }, null, 2);
    }
    const env = Object.entries(server.env).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
    // Name first, then the options, then `--` and the server command: the order both CLIs document.
    return [format, 'mcp', 'add', name, ...env, '--', server.command, ...server.args]
        .map(word => quoteShellWord(word, shell)).join(' ');
}

/** What to do with the copied text, so the next step does not depend on reading the documentation. */
export function copiedMessage(format: McpConfigFormat, name: string, folder: string, remoteName: string | undefined): string {
    const next = {
        json: t(
            `MCP 클라이언트 설정 파일의 "mcpServers" 안에 "${name}" 항목을 넣으세요. 액션 실행까지 허용하려면 "args" 배열 끝에 "--trust"를 추가합니다.`,
            `Put the "${name}" entry inside "mcpServers" in the MCP client's settings file. To allow running actions, add "--trust" to the end of the "args" array.`
        ),
        vscode: t(
            `.vscode/mcp.json의 "servers" 안에 "${name}" 항목을 넣으세요. 액션 실행까지 허용하려면 "args" 배열 끝에 "--trust"를 추가합니다.`,
            `Put the "${name}" entry inside "servers" in .vscode/mcp.json. To allow running actions, add "--trust" to the end of the "args" array.`
        ),
        claude: t(
            `${folder} 폴더의 터미널에 붙여 넣어 실행하세요. Claude Code는 기본적으로 실행한 폴더에 서버를 등록합니다. 액션 실행까지 허용하려면 명령 끝에 --trust를 추가합니다.`,
            `Paste and run it in a terminal in the ${folder} folder; Claude Code registers the server for the folder it runs in by default. To allow running actions, add --trust to the end of the command.`
        ),
        codex: t(
            `터미널에 붙여 넣어 실행하세요. 액션 실행까지 허용하려면 명령 끝에 --trust를 추가합니다.`,
            `Paste and run it in a terminal. To allow running actions, add --trust to the end of the command.`
        ),
    }[format];
    const remote = remoteName ? ' ' + t(
        `이 설정은 원격 호스트(${remoteName})에서 실행하는 MCP 클라이언트에서만 동작하며, VS Code를 업데이트하면 서버 실행 파일 위치가 바뀌므로 다시 복사해야 합니다.`,
        `It works only for MCP clients running on the remote host (${remoteName}), and the server executable moves when VS Code updates, so copy it again after updating.`
    ) : '';
    return t(
        `${folder}용 MCP 설정("${name}", 조회 전용)을 복사했습니다. ${next}${remote}`,
        `Copied the read-only MCP configuration "${name}" for ${folder}. ${next}${remote}`
    );
}

/** The workspace folder the server is fixed to. Only local folders qualify: the client starts the server with paths. */
export async function pickWorkspaceFolder(folders: readonly vscode.WorkspaceFolder[] | undefined = vscode.workspace.workspaceFolders)
    : Promise<vscode.WorkspaceFolder | undefined> {
    const local = (folders ?? []).filter(folder => folder.uri.scheme === 'file');
    if (local.length === 0) {
        const open = t('폴더 열기', 'Open Folder');
        const answer = await vscode.window.showErrorMessage(t(
            'MCP 서버가 사용할 로컬 폴더를 먼저 여세요.',
            'Open the local folder the MCP server should use first.'
        ), open);
        if (answer === open) { await vscode.commands.executeCommand('workbench.action.files.openFolder'); }
        return undefined;
    }
    if (local.length === 1) { return local[0]; }
    const picked = await vscode.window.showQuickPick(
        local.map(folder => ({ label: folder.name, description: folder.uri.fsPath, folder })),
        { placeHolder: t('MCP 서버가 사용할 워크스페이스 폴더 선택', 'Select the workspace folder for the MCP server') }
    );
    return picked?.folder;
}

async function pickFormat(shell: ShellKind): Promise<McpConfigFormat | undefined> {
    const terminal = shell === 'powershell' ? t('PowerShell에서 실행', 'run in PowerShell') : t('터미널(bash·zsh)에서 실행', 'run in a terminal (bash, zsh)');
    const picked = await vscode.window.showQuickPick([
        { label: t('MCP 클라이언트 설정 (JSON)', 'MCP client configuration (JSON)'),
            description: t('Claude Desktop·Cursor 등 · mcpServers', 'Claude Desktop, Cursor, … · mcpServers'), format: 'json' as const },
        { label: t('VS Code 설정 (mcp.json)', 'VS Code configuration (mcp.json)'), description: 'servers', format: 'vscode' as const },
        { label: t('Claude Code 등록 명령', 'Claude Code command'), description: `claude mcp add · ${terminal}`, format: 'claude' as const },
        { label: t('Codex CLI 등록 명령', 'Codex CLI command'), description: `codex mcp add · ${terminal}`, format: 'codex' as const },
    ], { placeHolder: t('복사할 MCP 설정 형식 선택', 'Select the MCP configuration to copy') });
    return picked?.format;
}

/** Read-only view of the launcher about to be written, so it can be reviewed in an editor before agreeing. */
const PREVIEW_SCHEME = 'taskhub-mcp-launcher';
let previewContent = '';
let previewRegistration: vscode.Disposable | undefined;

function previewUri(context: vscode.ExtensionContext): vscode.Uri {
    if (!previewRegistration) {
        previewRegistration = vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, { provideTextDocumentContent: () => previewContent });
        context.subscriptions.push(previewRegistration, { dispose: () => { previewRegistration = undefined; } });
    }
    return vscode.Uri.from({ scheme: PREVIEW_SCHEME, path: '/' + MCP_LAUNCHER_FILE });
}

/** Writes the launcher once its location and contents are approved. Returns false when declined or failed. */
async function ensureLauncher(context: vscode.ExtensionContext, file: string, content: string): Promise<boolean> {
    let existing: string | undefined;
    try { existing = fs.readFileSync(file, 'utf8'); } catch { existing = undefined; }
    if (existing === content) { return true; }
    const confirm = existing === undefined ? t('만들기', 'Create') : t('바꾸기', 'Replace');
    const view = existing === undefined ? t('내용 보기', 'View Contents') : t('변경 내용 보기', 'View Changes');
    const message = existing === undefined
        ? t(`MCP 클라이언트가 실행할 런처 파일(${MCP_LAUNCHER_FILE})을 만듭니다.`, `TaskHub will create the launcher file (${MCP_LAUNCHER_FILE}) that MCP clients run.`)
        : t(`기존 런처 파일(${MCP_LAUNCHER_FILE})의 내용이 TaskHub가 만들 내용과 다릅니다. TaskHub 업데이트나 직접 편집 때문일 수 있습니다.`,
            `The existing launcher file (${MCP_LAUNCHER_FILE}) differs from what TaskHub would write, possibly after a TaskHub update or a manual edit.`);
    const detail = t(
        `위치: ${file}\n\n확장을 업데이트해도 이 런처가 설치된 최신 TaskHub의 CLI를 실행하므로 설정을 다시 복사할 필요가 없습니다. 취소하면 아무것도 복사하지 않습니다.`,
        `Location: ${file}\n\nAfter extension updates, it runs the newest installed TaskHub CLI, so the configuration stays valid. Cancelling copies nothing.`
    );
    let answer = await vscode.window.showWarningMessage(message, { modal: true, detail }, confirm, view);
    if (answer === view) {
        previewContent = content;
        const proposed = previewUri(context);
        if (existing === undefined) {
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(proposed), { preview: true });
        } else {
            await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(file), proposed,
                t(`${MCP_LAUNCHER_FILE}: 현재 ↔ 새 내용`, `${MCP_LAUNCHER_FILE}: current ↔ new`));
        }
        // Not modal, so the opened contents stay readable while deciding.
        answer = await vscode.window.showWarningMessage(`${message} ${t('편집기에서 내용을 확인한 뒤 선택하세요.', 'Review the contents in the editor, then choose.')}`, confirm);
    }
    if (answer !== confirm) { return false; }
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, 'utf8');
        return true;
    } catch (error) {
        void vscode.window.showErrorMessage(t(
            `MCP 런처를 만들 수 없습니다 (${file}): ${error instanceof Error ? error.message : String(error)}`,
            `Cannot create the MCP launcher (${file}): ${error instanceof Error ? error.message : String(error)}`
        ));
        return false;
    }
}

/**
 * `TaskHub: Copy MCP Configuration`. The configuration runs the CLI bundled with this extension using the
 * Node built into VS Code, so no separate Node.js or CLI package is needed. Client settings files are not edited.
 */
export async function copyMcpConfiguration(context: vscode.ExtensionContext, node = process.versions.node): Promise<void> {
    if (nodeMajor(node) < MCP_MIN_NODE_MAJOR) {
        void vscode.window.showWarningMessage(t(
            `이 VS Code에 들어 있는 Node.js ${node}로는 TaskHub CLI를 실행할 수 없습니다. Node.js ${MCP_MIN_NODE_MAJOR} 이상이 필요하며, VS Code ${MCP_MIN_VSCODE_VERSION} 이상에 들어 있습니다. VS Code를 업데이트하거나, Node.js ${MCP_MIN_NODE_MAJOR} 이상과 taskhub-cli 배포 파일(tgz)을 설치해 사용하세요.`,
            `The Node.js ${node} built into this VS Code cannot run the TaskHub CLI. It needs Node.js ${MCP_MIN_NODE_MAJOR} or later, which VS Code ${MCP_MIN_VSCODE_VERSION} and later include. Update VS Code, or install Node.js ${MCP_MIN_NODE_MAJOR}+ and the taskhub-cli package (tgz).`
        ));
        return;
    }
    const bundled = path.join(context.extensionPath, 'dist', 'cli.js');
    if (!fs.existsSync(bundled)) {
        void vscode.window.showErrorMessage(t(
            `이 확장에 CLI가 없습니다: ${bundled}. TaskHub를 다시 설치하세요.`,
            `This extension does not include the CLI: ${bundled}. Reinstall TaskHub.`
        ));
        return;
    }
    const folder = await pickWorkspaceFolder();
    if (!folder) { return; }
    const shell: ShellKind = process.platform === 'win32' ? 'powershell' : 'posix';
    const format = await pickFormat(shell);
    if (!format) { return; }
    const launcher = path.join(context.globalStorageUri.fsPath, MCP_LAUNCHER_FILE);
    if (!await ensureLauncher(context, launcher, buildMcpLauncher(launcherTargetFor(context.extensionPath, context.extension.id)))) { return; }
    const workspace = folder.uri.fsPath;
    const name = mcpServerName(workspace);
    const server = mcpServerCommand(stableExecutablePath(process.execPath), launcher, workspace);
    await vscode.env.clipboard.writeText(formatMcpConfig(name, server, format, shell));
    void vscode.window.showInformationMessage(copiedMessage(format, name, folder.name, vscode.env.remoteName));
}
