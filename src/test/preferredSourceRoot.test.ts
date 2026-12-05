import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    BUILD_COPY_LINKED_CONTEXT_KEY,
    COMPARE_WITH_BUILD_COPY_COMMAND,
    MANAGE_PREFERRED_SOURCE_ROOT_COMMAND,
    OPEN_BUILD_COPY_COMMAND,
    OPEN_SOURCE_ORIGINAL_COMMAND,
    PREFERRED_SOURCE_ROOTS_STATE_KEY,
    PreferredSourceRoots,
    buildCopyPairsForFile,
    counterpartPath,
    isPathWithin,
    navigateBuildCopy,
    statusBarPresentation,
    statusBarRootState,
} from '../preferredSourceRoot';
import { selectDwarfSourceCandidate } from '../memoryMapViewer';

class MemoryMemento implements vscode.Memento {
    readonly data = new Map<string, unknown>();
    keys(): readonly string[] { return [...this.data.keys()]; }
    get<T>(key: string, defaultValue?: T): T | undefined {
        return this.data.has(key) ? this.data.get(key) as T : defaultValue;
    }
    async update(key: string, value: unknown): Promise<void> {
        if (value === undefined) { this.data.delete(key); } else { this.data.set(key, JSON.parse(JSON.stringify(value))); }
    }
}

function folder(dir: string, index: number): vscode.WorkspaceFolder {
    return { uri: vscode.Uri.file(dir), name: path.basename(dir), index };
}

function rootsFor(memento: vscode.Memento, folders: vscode.WorkspaceFolder[]): PreferredSourceRoots {
    return new PreferredSourceRoots(memento, () => folders, uri => folders
        .filter(entry => isPathWithin(uri.fsPath, entry.uri.fsPath))
        .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0]);
}

function write(filePath: string, text = ''): string {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, text);
    return filePath;
}

suite('Preferred source root', () => {
    let tmp: string;
    let workspaceA: string;
    let workspaceB: string;
    let shared: string;

    setup(() => {
        // VS Code 의 Uri.fsPath 는 Windows 드라이브 문자를 소문자로 돌려준다. 기대값도 같은 형태로 만든다.
        tmp = vscode.Uri.file(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'taskhub-srcroot-')))).fsPath;
        workspaceA = path.join(tmp, 'app');
        workspaceB = path.join(tmp, 'sdk');
        shared = path.join(tmp, 'shared-build');
        for (const dir of [
            path.join(workspaceA, 'boards', 'alpha', 'src'),
            path.join(workspaceA, 'boards', 'beta', 'src'),
            path.join(workspaceB, 'fw', 'src'),
            shared,
        ]) {
            fs.mkdirSync(dir, { recursive: true });
        }
    });

    teardown(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    suite('path helpers', () => {
        test('containment is per path segment, so a sibling sharing a prefix is outside', () => {
            const root = path.join(tmp, 'project');
            assert.strictEqual(isPathWithin(root, root), true);
            assert.strictEqual(isPathWithin(path.join(root, 'src', 'a.c'), root), true);
            assert.strictEqual(isPathWithin(path.join(tmp, 'project-b', 'a.c'), root), false);
            assert.strictEqual(isPathWithin(path.join(tmp, 'a.c'), root), false);
            assert.strictEqual(isPathWithin(path.join(root, '..file'), root), true, 'a name starting with .. is still inside');
        });

        test('the same relative path is mapped between the two roots', () => {
            const source = path.join(tmp, 'src-root');
            const build = path.join(tmp, 'build-root');
            assert.strictEqual(counterpartPath(path.join(source, 'drv', 'uart.c'), source, build), path.join(build, 'drv', 'uart.c'));
            assert.strictEqual(counterpartPath(source, source, build), undefined, 'the root itself is not a file pair');
            assert.strictEqual(counterpartPath(path.join(tmp, 'other.c'), source, build), undefined);
        });
    });

    suite('multi-root storage', () => {
        test('each workspace folder keeps, changes and clears its own root', async () => {
            const memento = new MemoryMemento();
            const folders = [folder(workspaceA, 0), folder(workspaceB, 1)];
            const roots = rootsFor(memento, folders);
            let changes = 0;
            roots.onDidChange(() => { changes++; });

            assert.strictEqual(await roots.setSourceRoot(folders[0], path.join(workspaceA, 'boards', 'alpha')), 'active');
            assert.strictEqual(await roots.setSourceRoot(folders[1], path.join(workspaceB, 'fw')), 'active');
            assert.strictEqual(roots.state(folders[0])?.relativePath, 'boards/alpha', 'stored relative to the folder with / separators');
            assert.strictEqual(roots.activeRootForUri(vscode.Uri.file(path.join(workspaceA, 'main.c'))),
                path.join(workspaceA, 'boards', 'alpha'));
            assert.strictEqual(roots.activeRootForUri(vscode.Uri.file(path.join(workspaceB, 'x.c'))), path.join(workspaceB, 'fw'));

            await roots.setSourceRoot(folders[0], path.join(workspaceA, 'boards', 'beta'));
            assert.strictEqual(roots.state(folders[0])?.relativePath, 'boards/beta');
            assert.strictEqual(roots.state(folders[1])?.relativePath, 'fw', 'changing one folder leaves the other');

            await roots.clearSourceRoot(folders[0]);
            assert.strictEqual(roots.state(folders[0]), undefined);
            assert.strictEqual(roots.activeRootForUri(vscode.Uri.file(path.join(workspaceA, 'main.c'))), undefined);
            assert.strictEqual(roots.state(folders[1])?.relativePath, 'fw');
            assert.strictEqual(changes, 4);

            const reopened = rootsFor(memento, folders);
            assert.strictEqual(reopened.state(folders[1])?.relativePath, 'fw', 'the selection survives a reload');
            assert.strictEqual(reopened.state(folders[0]), undefined);
        });

        test('a folder outside the workspace folder is refused and not stored', async () => {
            const memento = new MemoryMemento();
            const folders = [folder(workspaceA, 0), folder(workspaceB, 1)];
            const roots = rootsFor(memento, folders);
            assert.strictEqual(await roots.setSourceRoot(folders[0], path.join(workspaceB, 'fw')), 'outside');
            assert.strictEqual(await roots.setSourceRoot(folders[0], path.join(workspaceA, 'missing')), 'missing');
            assert.strictEqual(roots.state(folders[0]), undefined);
            assert.strictEqual(memento.get(PREFERRED_SOURCE_ROOTS_STATE_KEY), undefined);
        });

        test('a stored path that escapes the folder is disabled', async () => {
            const memento = new MemoryMemento();
            const folders = [folder(workspaceA, 0)];
            await memento.update(PREFERRED_SOURCE_ROOTS_STATE_KEY, {
                [folders[0].uri.toString()]: { sourceRoot: '../sdk/fw' },
            });
            const roots = rootsFor(memento, folders);
            assert.strictEqual(roots.state(folders[0])?.status, 'outside');
            assert.strictEqual(roots.activeRootForUri(vscode.Uri.file(path.join(workspaceA, 'a.c'))), undefined);
        });

        test('a root that becomes a link to outside the workspace is disabled', async function () {
            const linkPath = path.join(workspaceA, 'linked');
            try {
                fs.symlinkSync(path.join(workspaceB, 'fw'), linkPath, 'junction');
            } catch {
                this.skip();
            }
            const roots = rootsFor(new MemoryMemento(), [folder(workspaceA, 0)]);
            assert.strictEqual(await roots.setSourceRoot(folder(workspaceA, 0), linkPath), 'outside');
        });

        test('a deleted or moved root is disabled and becomes active again when the path returns', async () => {
            const folders = [folder(workspaceA, 0)];
            const roots = rootsFor(new MemoryMemento(), folders);
            const alpha = path.join(workspaceA, 'boards', 'alpha');
            const file = vscode.Uri.file(path.join(alpha, 'src', 'main.c'));
            await roots.setSourceRoot(folders[0], alpha);
            assert.strictEqual(roots.activeRootForUri(file), alpha);

            const moved = path.join(workspaceA, 'boards', 'alpha-old');
            fs.renameSync(alpha, moved);
            assert.strictEqual(roots.state(folders[0])?.status, 'missing');
            assert.strictEqual(roots.activeRootForUri(file), undefined);
            const presentation = statusBarPresentation(roots.state(folders[0])!);
            assert.ok(presentation.text.startsWith('$(warning)'));
            assert.match(presentation.tooltip, /cannot be found|찾을 수 없어/);

            fs.renameSync(moved, alpha);
            assert.strictEqual(roots.activeRootForUri(file), alpha);

            fs.rmSync(alpha, { recursive: true, force: true });
            assert.strictEqual(roots.state(folders[0])?.status, 'missing');
        });
    });

    suite('status bar', () => {
        test('shows the active editor folder root by its short name and stays hidden for folders without one', async () => {
            const folders = [folder(workspaceA, 0), folder(workspaceB, 1)];
            const roots = rootsFor(new MemoryMemento(), folders);
            assert.strictEqual(statusBarRootState(roots, undefined), undefined, 'nothing selected, nothing shown');
            await roots.setSourceRoot(folders[0], path.join(workspaceA, 'boards', 'alpha'));

            const inA = statusBarRootState(roots, vscode.Uri.file(path.join(workspaceA, 'main.c')));
            assert.strictEqual(inA?.folder, folders[0]);
            const presentation = statusBarPresentation(inA!);
            assert.strictEqual(presentation.text, '$(root-folder) alpha');
            assert.ok(presentation.tooltip.includes('app/boards/alpha'));
            assert.match(presentation.tooltip, /does not check whether it is part of the actual build|실제 빌드에 포함되는지는 확인하지 않습니다/);

            assert.strictEqual(statusBarRootState(roots, vscode.Uri.file(path.join(workspaceB, 'x.c'))), undefined);
            assert.strictEqual(statusBarRootState(roots, undefined)?.folder, folders[0], 'one root is shown without an editor');
            await roots.setSourceRoot(folders[1], workspaceB);
            assert.strictEqual(statusBarRootState(roots, undefined), undefined, 'two roots without an editor are ambiguous');
            assert.strictEqual(statusBarPresentation(roots.state(folders[1])!).text, '$(root-folder) sdk',
                'the folder itself is named by the folder');
        });
    });

    suite('Memory Map root choice', () => {
        test('the ELF folder decides, and only a single root is used for an ELF without one', async () => {
            const folders = [folder(workspaceA, 0), folder(workspaceB, 1)];
            const roots = rootsFor(new MemoryMemento(), folders);
            const alpha = path.join(workspaceA, 'boards', 'alpha');
            await roots.setSourceRoot(folders[0], alpha);
            assert.strictEqual(roots.activeRootForFile(path.join(workspaceA, 'out', 'app.elf')), alpha);
            assert.strictEqual(roots.activeRootForFile(path.join(workspaceB, 'out', 'app.elf')), alpha);
            assert.strictEqual(roots.activeRootForFile(path.join(tmp, 'outside.elf')), alpha);
            await roots.setSourceRoot(folders[1], path.join(workspaceB, 'fw'));
            assert.strictEqual(roots.activeRootForFile(path.join(tmp, 'outside.elf')), undefined);
            assert.strictEqual(roots.activeRootForFile(path.join(workspaceB, 'out', 'app.elf')), path.join(workspaceB, 'fw'));
        });

        const target = (md5?: string) => ({
            id: 'source-preferred',
            label: 'main',
            location: {
                address: 0x08000000,
                endAddress: 0x08000010,
                filePath: '/build/src/main.c',
                md5,
                line: 1,
                column: 0,
                isStatement: true,
            },
        });

        test('without checksums the preferred candidate is listed first but still chosen by the user', async () => {
            const other = path.join(workspaceA, 'boards', 'beta', 'src', 'main.c');
            const preferred = path.join(workspaceA, 'boards', 'alpha', 'src', 'main.c');
            let shown: vscode.QuickPickItem[] = [];
            const selected = await selectDwarfSourceCandidate(target(), [other, preferred], new Map(), {
                preferredSourceRoot: path.join(workspaceA, 'boards', 'alpha'),
                showQuickPick: async items => { shown = items; return undefined; },
            });
            assert.strictEqual(selected, undefined, 'the root never selects a file by itself');
            assert.deepStrictEqual(shown.map(item => (item as any).filePath), [preferred, other]);
            assert.match(String(shown[0].description), /Preferred source root|선호 소스 루트/);
            assert.doesNotMatch(String(shown[1].description), /Preferred source root|선호 소스 루트/);
            assert.doesNotMatch(String(shown[0].description), /Matches ELF record|ELF 기록과 일치/);
        });

        test('checksum results still decide the order before the preferred root', async () => {
            const outsideMatch = path.join(workspaceA, 'boards', 'beta', 'src', 'main.c');
            const insideMatch = path.join(workspaceA, 'boards', 'alpha', 'src', 'main.c');
            const insideMismatch = path.join(workspaceA, 'boards', 'alpha', 'old', 'main.c');
            let shown: vscode.QuickPickItem[] = [];
            await selectDwarfSourceCandidate(target('00112233445566778899aabbccddeeff'),
                [insideMismatch, outsideMatch, insideMatch], new Map(), {
                    preferredSourceRoot: path.join(workspaceA, 'boards', 'alpha'),
                    compareCandidates: async () => [
                        { filePath: insideMismatch, status: 'mismatch' },
                        { filePath: outsideMatch, status: 'match' },
                        { filePath: insideMatch, status: 'match' },
                    ],
                    showQuickPick: async items => { shown = items; return undefined; },
                });
            assert.deepStrictEqual(shown.map(item => (item as any).filePath), [insideMatch, outsideMatch, insideMismatch]);
        });

        test('a remembered choice belongs to the root it was made under', async () => {
            const first = path.join(workspaceA, 'boards', 'alpha', 'src', 'main.c');
            const second = path.join(workspaceA, 'boards', 'beta', 'src', 'main.c');
            const remembered = new Map<string, string>();
            let picks = 0;
            const options = (root: string) => ({
                preferredSourceRoot: root,
                showQuickPick: async (items: any[]) => { picks++; return items.find(item => item.filePath === second); },
            });
            const alphaRoot = path.join(workspaceA, 'boards', 'alpha');
            assert.strictEqual(await selectDwarfSourceCandidate(target(), [first, second], remembered, options(alphaRoot)), second);
            assert.strictEqual(await selectDwarfSourceCandidate(target(), [first, second], remembered, options(alphaRoot)), second);
            assert.strictEqual(picks, 1);
            await selectDwarfSourceCandidate(target(), [first, second], remembered, options(path.join(workspaceA, 'boards', 'beta')));
            assert.strictEqual(picks, 2, 'changing the root asks again');
        });
    });

    suite('original and build copy', () => {
        test('the build root must not overlap the source root and is cleared with it', async () => {
            const folders = [folder(workspaceA, 0)];
            const roots = rootsFor(new MemoryMemento(), folders);
            const alpha = path.join(workspaceA, 'boards', 'alpha');
            assert.strictEqual(await roots.setBuildRoot(folders[0], shared), 'no-source-root');
            await roots.setSourceRoot(folders[0], alpha);
            assert.strictEqual(await roots.setBuildRoot(folders[0], path.join(alpha, 'src')), 'overlap');
            assert.strictEqual(await roots.setBuildRoot(folders[0], workspaceA), 'overlap');
            assert.strictEqual(await roots.setBuildRoot(folders[0], path.join(tmp, 'missing')), 'missing');
            assert.strictEqual(roots.state(folders[0])?.buildRoot, undefined);
            assert.strictEqual(await roots.setBuildRoot(folders[0], shared), 'active');
            assert.strictEqual(roots.state(folders[0])?.buildRoot?.absolutePath, shared);

            await roots.clearBuildRoot(folders[0]);
            assert.strictEqual(roots.state(folders[0])?.buildRoot, undefined);
            assert.strictEqual(roots.state(folders[0])?.relativePath, 'boards/alpha');
            await roots.setBuildRoot(folders[0], shared);
            await roots.clearSourceRoot(folders[0]);
            assert.strictEqual(roots.state(folders[0]), undefined);
        });

        test('pairs map the same relative path in either direction, and a shared build root can belong to several folders', async () => {
            const folders = [folder(workspaceA, 0), folder(workspaceB, 1)];
            const roots = rootsFor(new MemoryMemento(), folders);
            const alpha = path.join(workspaceA, 'boards', 'alpha');
            const fw = path.join(workspaceB, 'fw');
            await roots.setSourceRoot(folders[0], alpha);
            await roots.setBuildRoot(folders[0], shared);
            const original = path.join(alpha, 'src', 'main.c');
            const copy = path.join(shared, 'src', 'main.c');

            assert.deepStrictEqual(buildCopyPairsForFile(roots, original).map(pair => [pair.side, pair.original, pair.copy]),
                [['source', original, copy]]);
            assert.deepStrictEqual(buildCopyPairsForFile(roots, copy).map(pair => [pair.side, pair.original, pair.copy]),
                [['build', original, copy]]);
            assert.deepStrictEqual(buildCopyPairsForFile(roots, path.join(workspaceA, 'other.c')), []);

            await roots.setSourceRoot(folders[1], fw);
            await roots.setBuildRoot(folders[1], shared);
            assert.deepStrictEqual(buildCopyPairsForFile(roots, copy).map(pair => pair.original),
                [original, path.join(fw, 'src', 'main.c')]);
        });

        async function withNavigationStubs<T>(run: (calls: { commands: unknown[][]; messages: string[]; picks: number }) => Promise<T>,
            pick?: (items: any[]) => any): Promise<T> {
            const originalExecute = vscode.commands.executeCommand;
            const originalWarning = vscode.window.showWarningMessage;
            const originalInfo = vscode.window.showInformationMessage;
            const originalPick = vscode.window.showQuickPick;
            const calls = { commands: [] as unknown[][], messages: [] as string[], picks: 0 };
            try {
                (vscode.commands as any).executeCommand = async (...args: unknown[]) => { calls.commands.push(args); };
                (vscode.window as any).showWarningMessage = async (message: string) => { calls.messages.push(message); return undefined; };
                (vscode.window as any).showInformationMessage = async (message: string) => { calls.messages.push(message); return undefined; };
                (vscode.window as any).showQuickPick = async (items: any[]) => { calls.picks++; return pick?.(items); };
                return await run(calls);
            } finally {
                vscode.commands.executeCommand = originalExecute;
                vscode.window.showWarningMessage = originalWarning;
                vscode.window.showInformationMessage = originalInfo;
                vscode.window.showQuickPick = originalPick;
            }
        }

        test('open and compare commands use existing counterparts and never copy files', async () => {
            const folders = [folder(workspaceA, 0)];
            const roots = rootsFor(new MemoryMemento(), folders);
            const alpha = path.join(workspaceA, 'boards', 'alpha');
            await roots.setSourceRoot(folders[0], alpha);
            await roots.setBuildRoot(folders[0], shared);
            const original = write(path.join(alpha, 'src', 'main.c'), 'int a;\n');
            const copy = write(path.join(shared, 'src', 'main.c'), 'int b;\n');
            const onlyOriginal = write(path.join(alpha, 'src', 'new.c'));

            await withNavigationStubs(async calls => {
                await navigateBuildCopy(roots, 'copy', vscode.Uri.file(original));
                assert.strictEqual(calls.commands[0][0], 'vscode.open');
                assert.strictEqual((calls.commands[0][1] as vscode.Uri).fsPath, copy);

                await navigateBuildCopy(roots, 'original', vscode.Uri.file(copy));
                assert.strictEqual((calls.commands[1][1] as vscode.Uri).fsPath, original);

                for (const start of [original, copy]) {
                    await navigateBuildCopy(roots, 'compare', vscode.Uri.file(start));
                    const diff = calls.commands[calls.commands.length - 1];
                    assert.strictEqual(diff[0], 'vscode.diff');
                    assert.strictEqual((diff[1] as vscode.Uri).fsPath, original, 'the original is always on the left');
                    assert.strictEqual((diff[2] as vscode.Uri).fsPath, copy);
                }

                const before = calls.commands.length;
                await navigateBuildCopy(roots, 'copy', vscode.Uri.file(onlyOriginal));
                assert.strictEqual(calls.commands.length, before, 'a missing copy is reported, not created');
                assert.match(calls.messages[calls.messages.length - 1], /No matching build copy|대응하는 빌드 복사본이 없습니다/);
                assert.strictEqual(fs.existsSync(path.join(shared, 'src', 'new.c')), false);

                await navigateBuildCopy(roots, 'original', vscode.Uri.file(original));
                assert.match(calls.messages[calls.messages.length - 1], /is the original|원본입니다/);
            });
        });

        test('a shared build root opens the folder that has the file and asks only when several do', async () => {
            const folders = [folder(workspaceA, 0), folder(workspaceB, 1)];
            const roots = rootsFor(new MemoryMemento(), folders);
            const alpha = path.join(workspaceA, 'boards', 'alpha');
            const fw = path.join(workspaceB, 'fw');
            for (const [index, root] of [[0, alpha], [1, fw]] as const) {
                await roots.setSourceRoot(folders[index], root);
                await roots.setBuildRoot(folders[index], shared);
            }
            const copy = write(path.join(shared, 'src', 'main.c'));
            write(path.join(fw, 'src', 'main.c'));

            await withNavigationStubs(async calls => {
                await navigateBuildCopy(roots, 'original', vscode.Uri.file(copy));
                assert.strictEqual(calls.picks, 0);
                assert.strictEqual((calls.commands[0][1] as vscode.Uri).fsPath, path.join(fw, 'src', 'main.c'));
            });

            write(path.join(alpha, 'src', 'main.c'));
            await withNavigationStubs(async calls => {
                await navigateBuildCopy(roots, 'original', vscode.Uri.file(copy));
                assert.strictEqual(calls.picks, 1);
                assert.strictEqual((calls.commands[0][1] as vscode.Uri).fsPath, path.join(alpha, 'src', 'main.c'));
            }, items => items.find(item => item.pair.state.folder.name === 'app'));
        });

        test('a file outside every pair explains that it is not linked', async () => {
            const roots = rootsFor(new MemoryMemento(), [folder(workspaceA, 0)]);
            await withNavigationStubs(async calls => {
                await navigateBuildCopy(roots, 'copy', vscode.Uri.file(path.join(workspaceA, 'main.c')));
                assert.strictEqual(calls.commands.length, 0);
                assert.match(calls.messages[0], /not inside a preferred source root|선호 소스 루트나 연결한 빌드 복사본 루트 안에 없습니다/);
            });
        });
    });

    test('the extension registers the commands and hides navigation until a build root is linked', async () => {
        await vscode.extensions.getExtension('Munseop.taskhub')!.activate();
        const commands = await vscode.commands.getCommands(true);
        for (const command of [
            MANAGE_PREFERRED_SOURCE_ROOT_COMMAND,
            OPEN_SOURCE_ORIGINAL_COMMAND,
            OPEN_BUILD_COPY_COMMAND,
            COMPARE_WITH_BUILD_COPY_COMMAND,
        ]) {
            assert.ok(commands.includes(command), `${command} is registered`);
        }
        const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
        const palette = manifest.contributes.menus.commandPalette as Array<{ command: string; when?: string }>;
        for (const command of [OPEN_SOURCE_ORIGINAL_COMMAND, OPEN_BUILD_COPY_COMMAND, COMPARE_WITH_BUILD_COPY_COMMAND]) {
            assert.strictEqual(palette.find(entry => entry.command === command)?.when, BUILD_COPY_LINKED_CONTEXT_KEY);
        }
        assert.strictEqual(palette.find(entry => entry.command === MANAGE_PREFERRED_SOURCE_ROOT_COMMAND), undefined,
            'managing the root stays visible in the palette');
    });
});
