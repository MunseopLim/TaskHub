import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { t } from './i18n';
import { filePathIdentityKey } from './pathIdentity';

/**
 * workspace folder마다 사용자가 고른 선호 소스 root 하나와, 선택적으로 연결한
 * 빌드 복사본 root 하나를 기억한다.
 *
 * 선호 root는 사용자 선택 힌트일 뿐이다. 실제 컴파일·링크 참여의 증거로 쓰지 않으며,
 * Hover 후보를 좁히는 데와 Memory Map 소스 후보 정렬에만 사용한다. 빌드 root는
 * 같은 상대경로의 파일을 열고 비교하는 데만 쓰고 Hover 판정에는 쓰지 않는다.
 * TaskHub는 파일을 복사하거나 다른 확장의 설정을 고치지 않는다.
 */

export const PREFERRED_SOURCE_ROOTS_STATE_KEY = 'taskhub.preferredSourceRoots';
export const MANAGE_PREFERRED_SOURCE_ROOT_COMMAND = 'taskhub.managePreferredSourceRoot';
export const OPEN_SOURCE_ORIGINAL_COMMAND = 'taskhub.openSourceOriginal';
export const OPEN_BUILD_COPY_COMMAND = 'taskhub.openBuildCopy';
export const COMPARE_WITH_BUILD_COPY_COMMAND = 'taskhub.compareWithBuildCopy';
export const BUILD_COPY_LINKED_CONTEXT_KEY = 'taskhub.buildCopyRootLinked';
export const PREFERRED_SOURCE_ROOT_STATUS_ID = 'taskhub.preferredSourceRoot';

interface StoredPreferredSourceRoot {
    /** workspace folder 기준 상대경로. 빈 문자열은 folder 자체이며 구분자는 `/`다. */
    sourceRoot: string;
    /** 빌드 복사본 root의 절대경로. 공용 빌드 경로는 workspace 밖에 있을 수 있다. */
    buildRoot?: string;
}

export type PreferredRootStatus = 'active' | 'missing' | 'outside';
export type BuildRootStatus = 'active' | 'missing' | 'overlap';

export interface PreferredSourceRootState {
    folder: vscode.WorkspaceFolder;
    relativePath: string;
    absolutePath: string;
    status: PreferredRootStatus;
    buildRoot?: { absolutePath: string; status: BuildRootStatus };
}

/** `child`가 `parent` 자신이거나 그 아래에 있는지 lexical하게 판정한다. */
export function isPathWithin(child: string, parent: string): boolean {
    const relative = path.relative(filePathIdentityKey(parent), filePathIdentityKey(child));
    return relative === ''
        || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function realpathOrUndefined(filePath: string): string | undefined {
    try {
        return fs.realpathSync.native(filePath);
    } catch {
        return undefined;
    }
}

function isDirectory(filePath: string): boolean {
    try {
        return fs.statSync(filePath).isDirectory();
    } catch {
        return false;
    }
}

function isFile(filePath: string): boolean {
    try {
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

/** 저장된 상대경로가 지금도 workspace folder 안의 실제 폴더를 가리키는지 확인한다. */
export function evaluateSourceRoot(
    folderPath: string,
    relativePath: string
): { absolutePath: string; status: PreferredRootStatus } {
    const absolutePath = path.resolve(folderPath, relativePath);
    if (path.isAbsolute(relativePath) || !isPathWithin(absolutePath, folderPath)) {
        return { absolutePath, status: 'outside' };
    }
    if (!isDirectory(absolutePath)) {
        return { absolutePath, status: 'missing' };
    }
    const realRoot = realpathOrUndefined(absolutePath);
    const realFolder = realpathOrUndefined(folderPath);
    if (!realRoot || !realFolder) {
        return { absolutePath, status: 'missing' };
    }
    // 심볼릭 링크로 workspace 밖을 가리키게 바뀐 root는 사용하지 않는다.
    if (!isPathWithin(realRoot, realFolder)) {
        return { absolutePath, status: 'outside' };
    }
    return { absolutePath, status: 'active' };
}

/** 빌드 root가 존재하고 선호 root와 겹치지 않는지 확인한다. */
export function evaluateBuildRoot(buildRoot: string, sourceRoot: string): BuildRootStatus {
    if (!isDirectory(buildRoot)) { return 'missing'; }
    const realBuild = realpathOrUndefined(buildRoot) ?? buildRoot;
    const realSource = realpathOrUndefined(sourceRoot) ?? sourceRoot;
    // 한쪽이 다른 쪽을 포함하면 같은 파일이 원본이자 복사본이 되어 방향을 정할 수 없다.
    if (isPathWithin(realBuild, realSource) || isPathWithin(realSource, realBuild)
        || isPathWithin(buildRoot, sourceRoot) || isPathWithin(sourceRoot, buildRoot)) {
        return 'overlap';
    }
    return 'active';
}

/** `fromRoot` 아래 파일을 `toRoot` 아래 같은 상대경로로 옮긴 경로를 만든다. */
export function counterpartPath(filePath: string, fromRoot: string, toRoot: string): string | undefined {
    if (!isPathWithin(filePath, fromRoot)) { return undefined; }
    const relative = path.relative(fromRoot, filePath);
    if (relative === '') { return undefined; }
    return path.join(toRoot, relative);
}

function toStoredRelative(folderPath: string, absolutePath: string): string {
    return path.relative(folderPath, absolutePath).split(path.sep).join('/');
}

function folderKey(folder: vscode.WorkspaceFolder): string {
    return folder.uri.toString();
}

/** 상태바와 안내에 쓰는 workspace 기준 표시 경로. */
export function preferredRootDisplayPath(state: Pick<PreferredSourceRootState, 'folder' | 'relativePath'>): string {
    return state.relativePath ? `${state.folder.name}/${state.relativePath}` : state.folder.name;
}

/** 상태바의 짧은 이름: workspace 상대경로의 마지막 부분. */
export function preferredRootShortName(state: Pick<PreferredSourceRootState, 'folder' | 'relativePath'>): string {
    const segments = state.relativePath.split('/').filter(segment => segment.length > 0);
    return segments.length > 0 ? segments[segments.length - 1] : state.folder.name;
}

export class PreferredSourceRoots implements vscode.Disposable {
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChange = this.changed.event;

    constructor(
        private readonly memento: vscode.Memento,
        private readonly workspaceFolders: () => readonly vscode.WorkspaceFolder[]
            = () => vscode.workspace.workspaceFolders ?? [],
        private readonly workspaceFolderForUri: (uri: vscode.Uri) => vscode.WorkspaceFolder | undefined
            = uri => vscode.workspace.getWorkspaceFolder(uri)
    ) {}

    dispose(): void {
        this.changed.dispose();
    }

    private readAll(): Record<string, StoredPreferredSourceRoot> {
        const raw = this.memento.get<unknown>(PREFERRED_SOURCE_ROOTS_STATE_KEY);
        const result: Record<string, StoredPreferredSourceRoot> = {};
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return result; }
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
            if (!value || typeof value !== 'object') { continue; }
            const entry = value as { sourceRoot?: unknown; buildRoot?: unknown };
            if (typeof entry.sourceRoot !== 'string') { continue; }
            result[key] = {
                sourceRoot: entry.sourceRoot,
                buildRoot: typeof entry.buildRoot === 'string' && entry.buildRoot.length > 0
                    ? entry.buildRoot : undefined,
            };
        }
        return result;
    }

    private async update(
        folder: vscode.WorkspaceFolder,
        change: (entry: StoredPreferredSourceRoot | undefined) => StoredPreferredSourceRoot | undefined
    ): Promise<void> {
        const all = this.readAll();
        const key = folderKey(folder);
        const next = change(all[key]);
        if (next) { all[key] = next; } else { delete all[key]; }
        await this.memento.update(PREFERRED_SOURCE_ROOTS_STATE_KEY, all);
        this.changed.fire();
    }

    folderFor(uri: vscode.Uri): vscode.WorkspaceFolder | undefined {
        return this.workspaceFolderForUri(uri);
    }

    folders(): readonly vscode.WorkspaceFolder[] {
        return this.workspaceFolders();
    }

    /** 저장된 값을 지금의 파일 시스템 기준으로 평가한다. */
    state(folder: vscode.WorkspaceFolder): PreferredSourceRootState | undefined {
        const entry = this.readAll()[folderKey(folder)];
        if (!entry) { return undefined; }
        const evaluated = evaluateSourceRoot(folder.uri.fsPath, entry.sourceRoot);
        const state: PreferredSourceRootState = {
            folder,
            relativePath: entry.sourceRoot,
            absolutePath: evaluated.absolutePath,
            status: evaluated.status,
        };
        if (entry.buildRoot) {
            state.buildRoot = {
                absolutePath: entry.buildRoot,
                status: evaluateBuildRoot(entry.buildRoot, evaluated.absolutePath),
            };
        }
        return state;
    }

    /** 현재 열린 workspace folder 가운데 선호 root가 저장된 것. */
    states(): PreferredSourceRootState[] {
        const states: PreferredSourceRootState[] = [];
        for (const folder of this.workspaceFolders()) {
            const state = this.state(folder);
            if (state) { states.push(state); }
        }
        return states;
    }

    /** 선택 경로를 검사해 저장한다. workspace folder 밖이면 저장하지 않고 상태를 돌려준다. */
    async setSourceRoot(folder: vscode.WorkspaceFolder, absolutePath: string): Promise<PreferredRootStatus> {
        const relativePath = toStoredRelative(folder.uri.fsPath, path.resolve(absolutePath));
        const evaluated = evaluateSourceRoot(folder.uri.fsPath, relativePath);
        if (evaluated.status !== 'active') { return evaluated.status; }
        await this.update(folder, entry => ({ sourceRoot: relativePath, buildRoot: entry?.buildRoot }));
        return 'active';
    }

    /** 선호 root를 해제한다. 빌드 root는 선호 root와 한 쌍이므로 함께 해제한다. */
    async clearSourceRoot(folder: vscode.WorkspaceFolder): Promise<void> {
        await this.update(folder, () => undefined);
    }

    async setBuildRoot(folder: vscode.WorkspaceFolder, absolutePath: string): Promise<BuildRootStatus | 'no-source-root'> {
        const state = this.state(folder);
        if (!state) { return 'no-source-root'; }
        const buildRoot = path.resolve(absolutePath);
        const status = evaluateBuildRoot(buildRoot, state.absolutePath);
        if (status !== 'active') { return status; }
        await this.update(folder, entry => entry ? { ...entry, buildRoot } : undefined);
        return 'active';
    }

    async clearBuildRoot(folder: vscode.WorkspaceFolder): Promise<void> {
        await this.update(folder, entry => entry ? { sourceRoot: entry.sourceRoot } : undefined);
    }

    /** Hover: 문서가 속한 workspace folder의 사용 가능한 선호 root. */
    activeRootForUri(uri: vscode.Uri): string | undefined {
        const folder = this.workspaceFolderForUri(uri);
        if (!folder) { return undefined; }
        const state = this.state(folder);
        return state?.status === 'active' ? state.absolutePath : undefined;
    }

    /**
     * Memory Map: ELF가 속한 workspace folder의 선호 root. ELF가 workspace 밖에 있거나
     * 그 folder에 선호 root가 없으면, 사용 가능한 선호 root가 하나뿐일 때만 그것을 쓴다.
     */
    activeRootForFile(filePath: string): string | undefined {
        const folder = this.workspaceFolderForUri(vscode.Uri.file(filePath));
        const own = folder ? this.state(folder) : undefined;
        if (own) { return own.status === 'active' ? own.absolutePath : undefined; }
        const active = this.states().filter(state => state.status === 'active');
        return active.length === 1 ? active[0].absolutePath : undefined;
    }
}

let currentRoots: PreferredSourceRoots | undefined;

/** Memory Map 소스 후보 정렬에 쓸 선호 root. 확장이 활성화되기 전에는 없다. */
export function preferredSourceRootForFile(filePath: string): string | undefined {
    return currentRoots?.activeRootForFile(filePath);
}

/** 상태바에 보일 선호 root. 활성 편집기의 folder 기준이고, 편집기가 없으면 저장된 것이 하나일 때만. */
export function statusBarRootState(
    roots: PreferredSourceRoots,
    activeUri: vscode.Uri | undefined
): PreferredSourceRootState | undefined {
    const folder = activeUri ? roots.folderFor(activeUri) : undefined;
    if (folder) { return roots.state(folder); }
    const states = roots.states();
    return states.length === 1 ? states[0] : undefined;
}

function rootStatusText(status: PreferredRootStatus): string | undefined {
    switch (status) {
        case 'missing':
            return t('경로를 찾을 수 없어 사용하지 않습니다.', 'Not used because the path cannot be found.');
        case 'outside':
            return t('workspace folder 밖을 가리켜 사용하지 않습니다.', 'Not used because it points outside the workspace folder.');
        default:
            return undefined;
    }
}

function buildRootStatusText(status: BuildRootStatus): string | undefined {
    switch (status) {
        case 'missing':
            return t('빌드 복사본 루트를 찾을 수 없습니다.', 'The build copy root cannot be found.');
        case 'overlap':
            return t('빌드 복사본 루트가 선호 소스 루트와 겹쳐 사용하지 않습니다.',
                'The build copy root is not used because it overlaps the preferred source root.');
        default:
            return undefined;
    }
}

export function statusBarPresentation(state: PreferredSourceRootState): { text: string; tooltip: string } {
    const shortName = preferredRootShortName(state);
    const icon = state.status === 'active' ? '$(root-folder)' : '$(warning)';
    const lines = [
        t(`TaskHub 선호 소스 루트: ${preferredRootDisplayPath(state)}`,
            `TaskHub preferred source root: ${preferredRootDisplayPath(state)}`),
    ];
    const rootIssue = rootStatusText(state.status);
    if (rootIssue) { lines.push(rootIssue); }
    if (state.buildRoot) {
        lines.push(t(`빌드 복사본 루트: ${state.buildRoot.absolutePath}`, `Build copy root: ${state.buildRoot.absolutePath}`));
        const buildIssue = buildRootStatusText(state.buildRoot.status);
        if (buildIssue) { lines.push(buildIssue); }
    }
    lines.push(t('직접 고른 힌트이며 실제 빌드에 포함되는지는 확인하지 않습니다.',
        'This is a hint you selected; TaskHub does not check whether it is part of the actual build.'));
    lines.push(t('클릭하여 변경하거나 해제합니다.', 'Click to change or clear it.'));
    return { text: `${icon} ${shortName}`, tooltip: lines.join('\n') };
}

interface FolderPickItem extends vscode.QuickPickItem {
    folder: vscode.WorkspaceFolder;
}

async function pickWorkspaceFolder(roots: PreferredSourceRoots, arg: unknown): Promise<vscode.WorkspaceFolder | undefined> {
    const folders = roots.folders();
    if (folders.length === 0) {
        vscode.window.showWarningMessage(t(
            '선호 소스 루트를 설정하려면 먼저 workspace folder를 여세요.',
            'Open a workspace folder before setting a preferred source root.'
        ));
        return undefined;
    }
    if (arg instanceof vscode.Uri) {
        const folder = roots.folderFor(arg);
        if (folder) { return folder; }
    }
    if (folders.length === 1) { return folders[0]; }
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    const activeFolder = activeUri ? roots.folderFor(activeUri) : undefined;
    const items: FolderPickItem[] = folders.map(folder => {
        const state = roots.state(folder);
        return {
            label: folder.name,
            description: state ? preferredRootDisplayPath(state) : t('선호 소스 루트 없음', 'No preferred source root'),
            folder,
        };
    });
    if (activeFolder) {
        items.sort((a, b) => Number(b.folder.uri.toString() === activeFolder.uri.toString())
            - Number(a.folder.uri.toString() === activeFolder.uri.toString()));
    }
    const selected = await vscode.window.showQuickPick(items, {
        placeHolder: t('선호 소스 루트를 설정할 workspace folder를 선택하세요', 'Select the workspace folder for the preferred source root'),
    });
    return selected?.folder;
}

async function chooseSourceRoot(roots: PreferredSourceRoots, folder: vscode.WorkspaceFolder): Promise<void> {
    const current = roots.state(folder);
    const picked = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        defaultUri: current?.status === 'active' ? vscode.Uri.file(current.absolutePath) : folder.uri,
        openLabel: t('선호 소스 루트로 사용', 'Use as Preferred Source Root'),
    });
    const selected = picked?.[0];
    if (!selected) { return; }
    const status = await roots.setSourceRoot(folder, selected.fsPath);
    if (status === 'outside') {
        vscode.window.showErrorMessage(t(
            `선택한 폴더가 workspace folder '${folder.name}' 밖에 있습니다: ${selected.fsPath}`,
            `The selected folder is outside the workspace folder '${folder.name}': ${selected.fsPath}`
        ));
    } else if (status === 'missing') {
        vscode.window.showErrorMessage(t(
            `선택한 폴더를 찾을 수 없습니다: ${selected.fsPath}`,
            `The selected folder cannot be found: ${selected.fsPath}`
        ));
    }
}

async function chooseBuildRoot(roots: PreferredSourceRoots, folder: vscode.WorkspaceFolder): Promise<void> {
    const current = roots.state(folder);
    const picked = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        defaultUri: current?.buildRoot ? vscode.Uri.file(current.buildRoot.absolutePath) : undefined,
        openLabel: t('빌드 복사본 루트로 사용', 'Use as Build Copy Root'),
    });
    const selected = picked?.[0];
    if (!selected) { return; }
    const status = await roots.setBuildRoot(folder, selected.fsPath);
    if (status === 'overlap') {
        vscode.window.showErrorMessage(t(
            `빌드 복사본 루트는 선호 소스 루트와 겹칠 수 없습니다: ${selected.fsPath}`,
            `The build copy root cannot overlap the preferred source root: ${selected.fsPath}`
        ));
    } else if (status === 'missing') {
        vscode.window.showErrorMessage(t(
            `선택한 폴더를 찾을 수 없습니다: ${selected.fsPath}`,
            `The selected folder cannot be found: ${selected.fsPath}`
        ));
    } else if (status === 'no-source-root') {
        vscode.window.showWarningMessage(t(
            '빌드 복사본 루트를 연결하려면 먼저 선호 소스 루트를 선택하세요.',
            'Select a preferred source root before linking a build copy root.'
        ));
    }
}

type ManageAction = 'select' | 'clear' | 'link-build' | 'unlink-build';

interface ManagePickItem extends vscode.QuickPickItem {
    action: ManageAction;
}

export async function managePreferredSourceRoot(roots: PreferredSourceRoots, arg?: unknown): Promise<void> {
    const folder = await pickWorkspaceFolder(roots, arg);
    if (!folder) { return; }
    const state = roots.state(folder);
    if (!state) {
        await chooseSourceRoot(roots, folder);
        return;
    }
    const items: ManagePickItem[] = [
        {
            action: 'select',
            label: `$(folder-opened) ${t('선호 소스 루트 변경…', 'Change Preferred Source Root…')}`,
            description: preferredRootDisplayPath(state),
            detail: rootStatusText(state.status),
        },
        {
            action: 'clear',
            label: `$(close) ${t('선호 소스 루트 해제', 'Clear Preferred Source Root')}`,
            description: state.buildRoot
                ? t('연결한 빌드 복사본 루트도 함께 해제합니다', 'Also unlinks the build copy root')
                : undefined,
        },
        {
            action: 'link-build',
            label: `$(link) ${state.buildRoot
                ? t('빌드 복사본 루트 변경…', 'Change Build Copy Root…')
                : t('빌드 복사본 루트 연결…', 'Link Build Copy Root…')}`,
            description: state.buildRoot?.absolutePath
                ?? t('같은 상대경로의 복사본을 열고 비교합니다', 'Open and compare copies at the same relative path'),
            detail: state.buildRoot ? buildRootStatusText(state.buildRoot.status) : undefined,
        },
    ];
    if (state.buildRoot) {
        items.push({
            action: 'unlink-build',
            label: `$(debug-disconnect) ${t('빌드 복사본 루트 연결 해제', 'Unlink Build Copy Root')}`,
        });
    }
    const selected = await vscode.window.showQuickPick(items, {
        placeHolder: t(`${folder.name}의 선호 소스 루트`, `Preferred source root for ${folder.name}`),
    });
    switch (selected?.action) {
        case 'select':
            await chooseSourceRoot(roots, folder);
            break;
        case 'clear':
            await roots.clearSourceRoot(folder);
            break;
        case 'link-build':
            await chooseBuildRoot(roots, folder);
            break;
        case 'unlink-build':
            await roots.clearBuildRoot(folder);
            break;
        default:
            break;
    }
}

export interface BuildCopyPair {
    state: PreferredSourceRootState;
    original: string;
    copy: string;
    /** 기준 파일이 어느 쪽 root 안에 있는지. */
    side: 'source' | 'build';
}

/** 파일이 속한 원본·빌드 복사본 쌍을 모두 찾는다. 공용 빌드 root는 여러 folder가 공유할 수 있다. */
export function buildCopyPairsForFile(roots: PreferredSourceRoots, filePath: string): BuildCopyPair[] {
    const pairs: BuildCopyPair[] = [];
    for (const state of roots.states()) {
        if (state.status !== 'active' || state.buildRoot?.status !== 'active') { continue; }
        const buildRoot = state.buildRoot.absolutePath;
        const fromBuild = counterpartPath(filePath, buildRoot, state.absolutePath);
        if (fromBuild) {
            pairs.push({ state, original: fromBuild, copy: filePath, side: 'build' });
            continue;
        }
        const fromSource = counterpartPath(filePath, state.absolutePath, buildRoot);
        if (fromSource) {
            pairs.push({ state, original: filePath, copy: fromSource, side: 'source' });
        }
    }
    return pairs;
}

type NavigationKind = 'original' | 'copy' | 'compare';

interface PairPickItem extends vscode.QuickPickItem {
    pair: BuildCopyPair;
}

function targetFileUri(arg: unknown): vscode.Uri | undefined {
    if (arg instanceof vscode.Uri) { return arg; }
    return vscode.window.activeTextEditor?.document.uri;
}

async function showLinkSetupHint(roots: PreferredSourceRoots, message: string): Promise<void> {
    const anyLinked = roots.states().some(state => state.buildRoot !== undefined);
    if (anyLinked) {
        vscode.window.showWarningMessage(message);
        return;
    }
    const manage = t('선호 소스 루트 관리', 'Manage Preferred Source Root');
    const selected = await vscode.window.showWarningMessage(message, manage);
    if (selected === manage) {
        await vscode.commands.executeCommand(MANAGE_PREFERRED_SOURCE_ROOT_COMMAND);
    }
}

export async function navigateBuildCopy(roots: PreferredSourceRoots, kind: NavigationKind, arg?: unknown): Promise<void> {
    const uri = targetFileUri(arg);
    if (!uri || uri.scheme !== 'file') {
        vscode.window.showWarningMessage(t('열린 파일이 없습니다.', 'No file is open.'));
        return;
    }
    const all = buildCopyPairsForFile(roots, uri.fsPath);
    if (all.length === 0) {
        await showLinkSetupHint(roots, t(
            '현재 파일이 선호 소스 루트나 연결한 빌드 복사본 루트 안에 없습니다.',
            'The current file is not inside a preferred source root or a linked build copy root.'
        ));
        return;
    }
    const wantedSide = kind === 'original' ? 'build' : kind === 'copy' ? 'source' : undefined;
    const pairs = wantedSide ? all.filter(pair => pair.side === wantedSide) : all;
    if (pairs.length === 0) {
        vscode.window.showInformationMessage(kind === 'original'
            ? t('현재 파일이 원본입니다.', 'The current file is the original.')
            : t('현재 파일이 빌드 복사본입니다.', 'The current file is the build copy.'));
        return;
    }
    // 같은 공용 빌드 root를 여러 folder가 공유하면 실제로 대응 파일이 있는 쪽만 고른다.
    const counterpart = (pair: BuildCopyPair): string => pair.side === 'build' ? pair.original : pair.copy;
    const existing = pairs.filter(pair => isFile(counterpart(pair)));
    if (existing.length === 0) {
        const missing = counterpart(pairs[0]);
        vscode.window.showWarningMessage(pairs[0].side === 'build'
            ? t(`대응하는 원본 파일이 없습니다: ${missing}`, `No matching original file: ${missing}`)
            : t(`대응하는 빌드 복사본이 없습니다: ${missing}`, `No matching build copy: ${missing}`));
        return;
    }
    let pair = existing[0];
    if (existing.length > 1) {
        const items: PairPickItem[] = existing.map(candidate => ({
            label: candidate.state.folder.name,
            description: preferredRootDisplayPath(candidate.state),
            detail: counterpart(candidate),
            pair: candidate,
        }));
        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: t('대응 파일이 있는 workspace folder를 선택하세요', 'Select the workspace folder with the matching file'),
        });
        if (!selected) { return; }
        pair = selected.pair;
    }

    if (kind === 'compare') {
        const name = path.basename(pair.original);
        await vscode.commands.executeCommand('vscode.diff',
            vscode.Uri.file(pair.original),
            vscode.Uri.file(pair.copy),
            t(`${name} (원본 ↔ 빌드 복사본)`, `${name} (Original ↔ Build Copy)`));
        return;
    }
    const target = vscode.Uri.file(counterpart(pair));
    const editor = vscode.window.activeTextEditor;
    const options: vscode.TextDocumentShowOptions = {};
    if (editor && editor.document.uri.toString() === uri.toString()) {
        options.selection = editor.selection;
        options.viewColumn = editor.viewColumn;
    }
    await vscode.commands.executeCommand('vscode.open', target, options);
}

/** 상태바·명령·context key를 등록하고 Hover와 Memory Map이 쓸 저장소를 돌려준다. */
export function activatePreferredSourceRoots(context: vscode.ExtensionContext): PreferredSourceRoots {
    const roots = new PreferredSourceRoots(context.workspaceState);
    currentRoots = roots;
    const status = vscode.window.createStatusBarItem(
        PREFERRED_SOURCE_ROOT_STATUS_ID,
        vscode.StatusBarAlignment.Left,
        9
    );
    status.name = t('TaskHub 선호 소스 루트', 'TaskHub Preferred Source Root');
    const refresh = (): void => {
        const state = statusBarRootState(roots, vscode.window.activeTextEditor?.document.uri);
        void vscode.commands.executeCommand('setContext', BUILD_COPY_LINKED_CONTEXT_KEY,
            roots.states().some(entry => entry.buildRoot !== undefined));
        if (!state) {
            status.hide();
            return;
        }
        const presentation = statusBarPresentation(state);
        status.text = presentation.text;
        status.tooltip = presentation.tooltip;
        status.command = {
            command: MANAGE_PREFERRED_SOURCE_ROOT_COMMAND,
            title: t('선호 소스 루트 관리', 'Manage Preferred Source Root'),
            arguments: [state.folder.uri],
        };
        status.show();
    };
    context.subscriptions.push(
        roots,
        status,
        new vscode.Disposable(() => {
            if (currentRoots === roots) { currentRoots = undefined; }
        }),
        roots.onDidChange(refresh),
        vscode.window.onDidChangeActiveTextEditor(refresh),
        vscode.window.onDidChangeWindowState(windowState => {
            // 다른 앱에서 폴더를 지우거나 옮긴 뒤 돌아오면 비활성 표시를 갱신한다.
            if (windowState.focused) { refresh(); }
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(refresh),
        vscode.commands.registerCommand(MANAGE_PREFERRED_SOURCE_ROOT_COMMAND,
            (arg?: unknown) => managePreferredSourceRoot(roots, arg)),
        vscode.commands.registerCommand(OPEN_SOURCE_ORIGINAL_COMMAND,
            (arg?: unknown) => navigateBuildCopy(roots, 'original', arg)),
        vscode.commands.registerCommand(OPEN_BUILD_COPY_COMMAND,
            (arg?: unknown) => navigateBuildCopy(roots, 'copy', arg)),
        vscode.commands.registerCommand(COMPARE_WITH_BUILD_COPY_COMMAND,
            (arg?: unknown) => navigateBuildCopy(roots, 'compare', arg)),
    );
    refresh();
    return roots;
}
