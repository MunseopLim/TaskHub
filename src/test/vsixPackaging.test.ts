import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BUNDLED_PRESET_FILES } from '../extension';
import { SENSOR_EXAMPLE_ACTIONS_FILE, SENSOR_EXAMPLE_DIR, SENSOR_EXAMPLE_FILES } from '../sensorExample';

const extensionRoot = path.resolve(__dirname, '../..');

// `PackageManager.None` (a numeric enum, not the string 'none') skips `npm list`; the default, which is what
// `vsce package` does, lists the dependencies installed under `cwd`.
const { listFiles, PackageManager } = require('@vscode/vsce') as {
    listFiles(options: { cwd: string; packageManager?: number }): Promise<string[]>;
    PackageManager: { None: number };
};
const { bundledPackages, buildNotices } = require(path.join(extensionRoot, 'scripts', 'third-party-notices.cjs')) as {
    bundledPackages(metafiles: unknown[]): string[];
    buildNotices(root: string, metafiles: unknown[]): string;
};

async function packaged(cwd: string, packageManager?: number): Promise<string[]> {
    return (await listFiles({ cwd, packageManager })).map(file => file.replace(/\\/g, '/')).sort();
}

function write(root: string, file: string, content = 'x'): void {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
}

/** Every extension-relative path the manifest points at: icons, view icons and JSON validation schemas. */
function manifestPaths(value: unknown, key = ''): string[] {
    if (Array.isArray(value)) { return value.flatMap(item => manifestPaths(item)); }
    if (typeof value === 'string') {
        return (key === 'icon' || key === 'url') && !/^(https?:|\$\()/.test(value) ? [path.posix.normalize(value)] : [];
    }
    if (value && typeof value === 'object') {
        return Object.entries(value).flatMap(([name, item]) => manifestPaths(item, name === 'light' || name === 'dark' ? key : name));
    }
    return [];
}

function metafile(...inputs: string[]): unknown {
    return { inputs: Object.fromEntries(inputs.map(input => [input, {}])), outputs: {} };
}

suite('VSIX 패키지 구성', () => {
    let temp: string;
    setup(() => { temp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskhub-vsix-')); });
    teardown(() => { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });

    test('허용 목록에 든 실행 파일과 README·CHANGELOG만 넣고 루트의 로그·메모, 개발 산출물, 설치본에서 링크가 깨지는 문서는 빼낸다', async function () {
        this.timeout(60_000);
        fs.copyFileSync(path.join(extensionRoot, '.vscodeignore'), path.join(temp, '.vscodeignore'));
        fs.copyFileSync(path.join(extensionRoot, 'package.json'), path.join(temp, 'package.json'));
        const shipped = ['package.nls.json', 'package.nls.ko.json', 'README.md', 'CHANGELOG.md',
            'LICENSE', 'dist/extension.js', 'dist/cli.js', 'dist/THIRD-PARTY-NOTICES.txt',
            'schema/actions.schema.json', 'media/actions.json', 'media/h_icon.png', 'media/h_icon.svg',
            'presets/preset-example.json', 'examples/sensor_pipeline/actions.json', 'examples/sensor_pipeline/image_pipeline.py',
            'examples/sensor_pipeline/.gitignore'];
        const stray = ['zz-broken.log', 'notes.md', 'TaskHub_Design.md', '.env', '.DS_Store', 'media/.DS_Store',
            'dist/extension.js.map', 'dist/taskhub-cli-1.0.0.tgz', 'bin/taskhub.cjs', 'schema/.vscode/settings.json',
            'presets/preset-mine.json', 'docs/images/raw.png', 'src/extension.ts', 'out/test/a.js', 'scripts/build.cjs',
            'examples/README.md', 'examples/sensor_pipeline/README.md', 'examples/sensor_pipeline/build/sensor-node.bin',
            'examples/command_shell/actions.json', 'node_modules/ajv/package.json', 'taskhub-1.0.0.vsix', 'CLAUDE.md', 'AGENTS.md',
            // Leftovers inside the shipped folders: temporary bundles, backups, drafts.
            'dist/temporary-review.js', 'dist/extension.old.js', 'media/customer-actions.backup.json', 'media/new_icon.svg',
            'docs/local-draft.md', 'docs/images/draft.webp', 'schema/old.schema.json', 'presets/preset-example.json.bak',
            // Markdown vsce ships unprocessed: its relative links would break in the installed copy.
            'README.en.md', 'CONTRIBUTING.md', 'docs/features.md', 'docs/architecture.md', 'docs/images/hex-viewer.webp'];
        for (const file of [...shipped, ...stray]) { write(temp, file); }
        assert.deepStrictEqual(await packaged(temp, PackageManager.None), ['package.json', ...shipped].sort());
    });

    test('실제 패키지의 번들·런타임 파일은 빌드 출력, 매니페스트·코드의 참조와 정확히 같고, Markdown은 vsce가 링크를 바꾸는 둘뿐이다', async function () {
        this.timeout(60_000);
        const files = await packaged(extensionRoot);
        const inFolder = (folder: string) => files.filter(file => file.startsWith(folder + '/')).sort();

        // Every bundle esbuild.js writes, and nothing else from dist/.
        const metaDir = path.join(extensionRoot, 'out', 'build');
        const outputs = new Set(fs.readdirSync(metaDir).filter(name => name.endsWith('.meta.json'))
            .flatMap(name => Object.keys((JSON.parse(fs.readFileSync(path.join(metaDir, name), 'utf8')) as { outputs: object }).outputs))
            .filter(file => file.endsWith('.js')));
        assert.ok(outputs.has('dist/extension.js') && outputs.has('dist/cli.js'), [...outputs].join(', '));
        assert.deepStrictEqual(inFolder('dist'), [...outputs, 'dist/THIRD-PARTY-NOTICES.txt'].sort());

        // Files the manifest and the code read from the installed extension folder, and nothing else.
        const manifest = manifestPaths(JSON.parse(fs.readFileSync(path.join(extensionRoot, 'package.json'), 'utf8')));
        assert.ok(manifest.includes('media/h_icon.png') && manifest.includes('schema/actions.schema.json'), manifest.join(', '));
        const runtime = new Set([...manifest, ...[...BUNDLED_PRESET_FILES].map(file => 'presets/' + file),
            'media/actions.json', 'media/actions_example.json', 'media/links_example.json', 'media/favorites_example.json']);
        assert.deepStrictEqual([...inFolder('media'), ...inFolder('presets'), ...inFolder('schema')], [...runtime].sort());

        // The sensor example the Actions empty state copies into a workspace, and no other example file.
        assert.deepStrictEqual(inFolder('examples'),
            [SENSOR_EXAMPLE_ACTIONS_FILE, ...SENSOR_EXAMPLE_FILES].map(file => `${SENSOR_EXAMPLE_DIR}/${file}`).sort());

        // vsce renames README.md/CHANGELOG.md and rewrites their relative links and images to the repository on GitHub.
        // Any other Markdown would ship with relative links to renamed or unshipped files, so none ships.
        assert.deepStrictEqual(files.filter(file => /\.(md|markdown)$/i.test(file)).sort(), ['CHANGELOG.md', 'README.md']);
        assert.deepStrictEqual(inFolder('docs'), []);
        const repository = (JSON.parse(fs.readFileSync(path.join(extensionRoot, 'package.json'), 'utf8')) as { repository?: { url?: string } }).repository;
        assert.match(repository?.url ?? '', /^https:\/\/github\.com\//, 'vsce needs a GitHub repository to rewrite README/CHANGELOG links');
        // The rewritten links point at the repository, so their targets must exist there.
        for (const file of ['README.md', 'CHANGELOG.md']) {
            const text = fs.readFileSync(path.join(extensionRoot, file), 'utf8');
            for (const match of text.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
                if (/^[a-z][a-z0-9+.-]*:/i.test(match[1])) { continue; }
                const target = path.posix.normalize(decodeURI(match[1]));
                assert.ok(fs.existsSync(path.join(extensionRoot, target)), `${file} links to missing ${target}`);
            }
        }

        for (const file of ['CHANGELOG.md', 'LICENSE', 'package.nls.json', 'package.nls.ko.json']) {
            assert.ok(files.includes(file), `${file} must ship in the VSIX`);
        }
        assert.deepStrictEqual(files.filter(file => /\.(map|tgz|log|vsix)$/.test(file)), []);
    });

    test('실제로 만든 VSIX ZIP 안의 Markdown 링크는 ZIP 안 파일(대소문자 그대로)이나 저장소에 있는 파일의 GitHub 주소를 가리킨다', async function () {
        this.timeout(120_000);
        // vsce renames files while writing the ZIP (README.md → readme.md, LICENSE → LICENSE.txt), which a
        // listFiles() check cannot see. `pack` writes the real archive without running the prepublish build.
        const { pack } = require('@vscode/vsce/out/package') as {
            pack(options: { cwd: string; packagePath: string; dependencies: boolean }): Promise<unknown>;
        };
        const packagePath = path.join(temp, 'taskhub.vsix');
        const log = console.log;
        console.log = () => undefined;
        try {
            await pack({ cwd: extensionRoot, packagePath, dependencies: false });
        } finally {
            console.log = log;
        }
        const AdmZip = require('adm-zip') as new (file: string) => { getEntries(): Array<{ entryName: string; getData(): Buffer }> };
        const entries = new AdmZip(packagePath).getEntries();
        const names = new Set(entries.map(entry => entry.entryName));
        assert.ok(names.has('extension/readme.md') && names.has('extension/changelog.md') && names.has('extension/dist/THIRD-PARTY-NOTICES.txt'),
            [...names].join(', '));
        const markdown = entries.filter(entry => /\.md$/i.test(entry.entryName));
        assert.deepStrictEqual(markdown.map(entry => entry.entryName).sort(), ['extension/changelog.md', 'extension/readme.md']);
        const repository = 'https://github.com/MunseopLim/TaskHub/';
        let checked = 0;
        for (const entry of markdown) {
            const text = entry.getData().toString('utf8');
            for (const match of text.matchAll(/\]\(([^)\s]+)\)|<img[^>]*\ssrc="([^"]+)"/g)) {
                const target = (match[1] ?? match[2]).replace(/#.*$/, '');
                if (!target || /^mailto:/.test(target)) { continue; }
                checked++;
                const file = new RegExp(`^${repository.replace(/[.]/g, '\\.')}(?:blob|raw)/HEAD/(.+)$`).exec(target);
                if (file) {
                    // What vsce made of a relative link: the file must exist in the repository.
                    const repoPath = decodeURIComponent(file[1]);
                    assert.ok(fs.existsSync(path.join(extensionRoot, repoPath)), `${entry.entryName} → ${target} is not in the repository`);
                } else if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
                    continue;
                } else {
                    // A link left relative must open inside the installed folder, with the exact case.
                    const inZip = path.posix.normalize(path.posix.join(path.posix.dirname(entry.entryName), decodeURI(target)));
                    assert.ok(names.has(inZip), `${entry.entryName} → ${target} is not in the VSIX`);
                }
            }
        }
        assert.ok(checked > 20, `only ${checked} links checked`);
    });

    test('라이선스 고지는 빌드한 모든 번들이 실제로 포함한 npm 패키지를 빠짐없이 담는다', () => {
        const metaDir = path.join(extensionRoot, 'out', 'build');
        const metafiles = fs.readdirSync(metaDir).filter(name => name.endsWith('.meta.json'))
            .map(name => JSON.parse(fs.readFileSync(path.join(metaDir, name), 'utf8')) as unknown);
        const notices = fs.readFileSync(path.join(extensionRoot, 'dist', 'THIRD-PARTY-NOTICES.txt'), 'utf8');
        const locations = bundledPackages(metafiles);
        const headers = new Set(notices.split('\n'));
        // Fixed points outside the shared regex: a scoped package, an extension-only one, and one nested under another package.
        for (const name of ['@modelcontextprotocol/sdk', 'yauzl', 'signal-exit']) {
            assert.ok([...headers].some(line => new RegExp(`^${name.replace(/[/.]/g, '\\$&')} \\d+\\.\\d+\\.\\d+$`).test(line)), `${name} needs a notice`);
        }
        assert.ok(locations.some(location => /node_modules\/proper-lockfile\/node_modules\/signal-exit$/.test(location)), locations.join(', '));
        for (const location of locations) {
            const { name, version } = JSON.parse(fs.readFileSync(path.join(extensionRoot, location, 'package.json'), 'utf8')) as { name: string; version: string };
            assert.ok(headers.has(`${name} ${version}`), `${name} ${version} needs a notice`);
        }
    });

    test('같은 패키지·버전은 한 번만, 버전이 다르면 각각 적고, 라이선스 파일이 없는 패키지는 빌드를 멈춘다', () => {
        write(temp, 'node_modules/b/package.json', JSON.stringify({ name: 'b', version: '1.0.0' }));
        write(temp, 'node_modules/b/LICENSE', 'B license');
        write(temp, 'node_modules/@s/a/package.json', JSON.stringify({ name: '@s/a', version: '2.0.0' }));
        write(temp, 'node_modules/@s/a/license.md', 'A license');
        write(temp, 'node_modules/@s/a/node_modules/b/package.json', JSON.stringify({ name: 'b', version: '1.0.0' }));
        write(temp, 'node_modules/@s/a/node_modules/b/LICENSE', 'B license');
        const notices = buildNotices(temp, [
            metafile('src/x.ts', 'node_modules/b/index.js', 'node_modules/@s/a/lib/a.js'),
            metafile('node_modules/b/other.js', 'node_modules/@s/a/node_modules/b/index.js'),
        ]);
        assert.strictEqual(notices, '@s/a 2.0.0\nA license\n\nb 1.0.0\nB license');
        write(temp, 'node_modules/d/node_modules/b/package.json', JSON.stringify({ name: 'b', version: '0.9.0' }));
        write(temp, 'node_modules/d/node_modules/b/LICENCE.txt', 'Old B licence');
        write(temp, 'node_modules/d/package.json', JSON.stringify({ name: 'd', version: '1.0.0' }));
        write(temp, 'node_modules/d/license', 'D license');
        // Inputs that are not package files (plugin namespaces, sources) add nothing.
        assert.strictEqual(buildNotices(temp, [
            metafile('schema:actions-validator', 'node_modules/d/node_modules/b/x.js', 'node_modules/d/i.js', 'node_modules/b/x.js'),
            { inputs: {} },
        ]), 'b 0.9.0\nOld B licence\n\nb 1.0.0\nB license\n\nd 1.0.0\nD license');
        write(temp, 'node_modules/c/package.json', JSON.stringify({ name: 'c', version: '1.0.0' }));
        assert.throws(() => buildNotices(temp, [metafile('node_modules/c/index.js')]), /Missing bundled license in node_modules\/c/);
    });
});
