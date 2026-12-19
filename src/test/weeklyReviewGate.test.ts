import * as assert from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

// Tests compile to out/test/*.test.js, so the repo root is two levels up.
const repoRoot = path.resolve(__dirname, '../..');
const gatePath = path.join(repoRoot, '.github', 'scripts', 'weekly-review-gate.cjs');

interface GateFile { filename: string; previous_filename?: string; status?: string }
interface Decision { autoMerge: boolean; reasons: string[]; outside: string[] }

const { decide, isLowRiskPath } = require(gatePath) as {
    decide(files: GateFile[], pr: { changedFiles: number; draft: boolean }): Decision;
    isLowRiskPath(filePath: string): boolean;
};

function files(...names: string[]): GateFile[] {
    return names.map(filename => ({ filename, status: 'modified' }));
}

suite('주간 리뷰 자동 병합 판정', () => {
    test('문서·테스트 경로만 자동 병합 대상이다', () => {
        for (const filePath of ['docs/features.md', 'docs/images/a.webp', 'src/test/x.test.ts', 'src/test/fixtures/a.json', 'README.md', 'README.en.md']) {
            assert.strictEqual(isLowRiskPath(filePath), true, filePath);
        }
        for (const filePath of [
            'src/extension.ts', 'src/testing.ts', 'src/tests/x.ts', 'package.json', 'package.nls.json',
            'examples/README.md', 'media/a.js', 'schema/actions.schema.json', '.github/workflows/ci.yml',
            '.githooks/pre-commit', '.claude/approvals.yml', 'scripts/check-release-version.cjs', 'docs', '',
        ]) {
            assert.strictEqual(isLowRiskPath(filePath), false, filePath);
        }
    });

    test('작업 규칙을 담은 루트 문서와 CHANGELOG는 사람이 본다', () => {
        for (const filePath of ['CLAUDE.md', 'AGENTS.md', 'CONTRIBUTING.md', 'CHANGELOG.md']) {
            assert.strictEqual(isLowRiskPath(filePath), false, filePath);
            const decision = decide(files('docs/a.md', filePath), { changedFiles: 2, draft: false });
            assert.strictEqual(decision.autoMerge, false, filePath);
            assert.deepStrictEqual(decision.outside, [filePath]);
        }
    });

    test('이름 변경은 원래 경로도 본다 — 제품 파일을 docs로 옮겨 빼는 변경은 자동 병합하지 않는다', () => {
        const moved = decide(
            [{ filename: 'docs/x.md', previous_filename: 'src/x.ts', status: 'renamed' }],
            { changedFiles: 1, draft: false },
        );
        assert.strictEqual(moved.autoMerge, false);
        assert.deepStrictEqual(moved.outside, ['src/x.ts']);

        const withinDocs = decide(
            [{ filename: 'docs/new.md', previous_filename: 'docs/old.md', status: 'renamed' }],
            { changedFiles: 1, draft: false },
        );
        assert.strictEqual(withinDocs.autoMerge, true);
    });

    test('문서·테스트만 바뀐 PR은 자동 병합하고, 하나라도 벗어나면 하지 않는다', () => {
        assert.deepStrictEqual(
            decide(files('docs/a.md', 'src/test/b.test.ts', 'README.md'), { changedFiles: 3, draft: false }),
            { autoMerge: true, reasons: [], outside: [] },
        );
        const mixed = decide(files('docs/a.md', 'src/extension.ts'), { changedFiles: 2, draft: false });
        assert.strictEqual(mixed.autoMerge, false);
        assert.deepStrictEqual(mixed.outside, ['src/extension.ts']);
    });

    test('초안, 빈 목록, 목록과 changed_files 불일치는 자동 병합하지 않는다', () => {
        assert.strictEqual(decide(files('docs/a.md'), { changedFiles: 1, draft: true }).autoMerge, false);
        assert.strictEqual(decide([], { changedFiles: 0, draft: false }).autoMerge, false);
        const truncated = decide(files('docs/a.md'), { changedFiles: 2, draft: false });
        assert.strictEqual(truncated.autoMerge, false);
        assert.match(truncated.reasons.join(';'), /listed 1 of 2/);
    });

    test('워크플로가 쓰는 형태(stdin의 한 줄 JSON, 인자)로 실행된다', () => {
        const input = [
            JSON.stringify({ filename: 'docs/a.md', status: 'modified' }),
            JSON.stringify({ filename: 'docs/b.md', previous_filename: 'AGENTS.md', status: 'renamed' }),
            '',
        ].join('\n');
        const run = spawnSync(process.execPath, [gatePath, '--changed-files', '2', '--draft', 'false'], { input, encoding: 'utf8' });
        assert.strictEqual(run.status, 0, run.stderr);
        assert.deepStrictEqual(JSON.parse(run.stdout), {
            autoMerge: false,
            reasons: ['1 path(s) outside docs and tests'],
            outside: ['AGENTS.md'],
        });

        const missing = spawnSync(process.execPath, [gatePath, '--draft', 'false'], { input, encoding: 'utf8' });
        assert.notStrictEqual(missing.status, 0, '인자가 없으면 실패해야 워크플로가 auto-merge를 끈다');
    });

    test('워크플로는 base 커밋의 판정 스크립트를 쓰고 PR head를 checkout하지 않는다', () => {
        const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'weekly-review-auto-merge.yml'), 'utf8');
        assert.match(workflow, /pull_request_target:/);
        assert.match(workflow, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
        assert.doesNotMatch(workflow, /pull_request\.head\.(sha|ref)/);
        assert.match(workflow, /node \.github\/scripts\/weekly-review-gate\.cjs/);
        assert.match(workflow, /trap .*--disable-auto/);
    });

    test('워크플로는 같은 저장소의 주간 리뷰 브랜치에서 main으로 연 PR에서만 실행한다', () => {
        // Windows checkout의 CRLF에서도 같은 조건을 읽는다.
        const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'weekly-review-auto-merge.yml'), 'utf8')
            .replace(/\r\n/g, '\n');
        const condition = /^    if: >-\n((?:      .*\n)+)/m.exec(workflow)?.[1].replace(/\s+/g, ' ').trim();
        assert.ok(condition, 'gate job의 if 조건을 찾지 못했다');
        const clauses = condition.split(' && ');
        assert.deepStrictEqual(clauses, [
            "startsWith(github.head_ref, 'claude/weekly-review/')",
            'github.event.pull_request.head.repo.full_name == github.repository',
            "github.event.pull_request.base.ref == 'main'",
        ]);
    });
});
