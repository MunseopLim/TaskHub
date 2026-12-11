import * as assert from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * 커밋 메시지·PR 본문의 AI 도구 서명 차단 hook (CLAUDE.md / AGENTS.md "커밋 메시지").
 * - .claude/hooks/block-ai-attribution.cjs: Claude Code PreToolUse(Bash) hook
 * - .githooks/commit-msg: git commit-msg hook
 * 서명 문구는 저장소 검색에 걸리지 않도록 조각을 이어 만든다.
 */
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CLAUDE_HOOK = path.join(REPO_ROOT, '.claude', 'hooks', 'block-ai-attribution.cjs');
const COMMIT_MSG_HOOK = path.join(REPO_ROOT, '.githooks', 'commit-msg');

const TRAILER = 'Co-Authored' + '-By: Claude <noreply@example.com>';
const TAG = '[cla' + 'ude]';
const FOOTER = 'Generated with [Claude' + ' Code](https://example.com)';

function runClaudeHook(command: string, cwd: string): 'deny' | 'allow' {
    const result = spawnSync(process.execPath, [CLAUDE_HOOK], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }),
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    assert.strictEqual(result.status, 0, `hook은 항상 0으로 끝나야 한다: ${result.stderr}`);
    if (result.stdout === '') { return 'allow'; }
    const output = JSON.parse(result.stdout);
    assert.strictEqual(output.hookSpecificOutput.hookEventName, 'PreToolUse');
    return output.hookSpecificOutput.permissionDecision;
}

function hasSh(): boolean {
    return !spawnSync('sh', ['-c', 'exit 0']).error;
}

suite('AI 도구 서명 차단 hook', function () {
    this.timeout(60_000);
    let dir: string;

    setup(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskhub-attribution-'));
        fs.writeFileSync(path.join(dir, 'signed.md'), `본문\n\n${FOOTER}\n`);
        fs.writeFileSync(path.join(dir, 'clean.md'), '본문\n');
    });

    teardown(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('Claude Code hook은 커밋·PR 명령에 들어간 서명을 막는다', () => {
        const home = path.relative(os.homedir(), path.join(dir, 'signed.md'));
        const blocked: Array<[string, string]> = [
            ['-m 여러 줄', `git commit -m "x\n\n${TRAILER}"`],
            ['-m 두 번', `git add . && git commit -m "x" -m "${TRAILER}"`],
            ['$(cat heredoc)', `git commit -m "$(cat <<'EOF'\n[0.9.20] x\n\n${TRAILER}\nEOF\n)"`],
            ['-F - heredoc', `git commit -F - <<'EOF'\nx\n\n${TRAILER}\nEOF`],
            ['-F 파일', 'git commit -F signed.md'],
            ['-F 붙여 쓰기', 'git commit -Fsigned.md'],
            ['--file=', 'git commit --file=signed.md'],
            ['~ 경로', `git commit -F ~/${home.split(path.sep).join('/')}`],
            ['git -C 와 -c', `git -C /x -c user.name="A B" commit -m "${TAG} fix"`],
            ['감싸기 명령', `(command git commit -m "${TAG} fix")`],
            ['환경 변수 대입', `GIT_EDITOR=true git commit -m "${TAG}"`],
            ['PR 생성 본문', `gh pr create --title t --body "${FOOTER}"`],
            ['PR 생성 제목', `gh pr create --title "${TAG} x" --body ok`],
            ['PR body-file', 'gh pr create --title t --body-file signed.md'],
            ['PR 편집', 'gh pr edit 12 -F signed.md'],
            ['squash 병합 본문', `gh pr merge 3 --squash --body "${FOOTER}"`],
        ];
        for (const [name, command] of blocked) {
            assert.strictEqual(runClaudeHook(command, dir), 'deny', name);
        }
    });

    test('Claude Code hook은 서명이 없거나 커밋·PR 명령이 아니면 통과시킨다', () => {
        const allowed: Array<[string, string]> = [
            ['정상 커밋', 'git commit -m "[0.9.20] x"'],
            ['깨끗한 본문 파일', 'gh pr edit 12 --body-file clean.md'],
            ['없는 파일', 'git commit -F missing.md'],
            ['풀 수 없는 변수', 'git commit -F "$TASKHUB_UNSET_VARIABLE_FOR_TEST/msg"'],
            ['문서를 쓰는 heredoc', `cat > doc.md <<'EOF'\ngit commit 할 때 ${TRAILER} 를 넣지 않는다\nEOF`],
            ['스크립트 문자열', `python3 - <<'EOF'\ns = "\`git commit --no-verify\` ${TAG}"\nEOF`],
            ['커밋 뒤 다른 명령', `git commit -m ok && rg -n "${TAG}" CLAUDE.md`],
            ['검색', `grep -n "${TRAILER}" CLAUDE.md`],
            ['다른 git 명령', `git log --grep "${TAG}"`],
            ['다른 gh pr 명령', `gh pr view 12 --json body | grep "${FOOTER}"`],
        ];
        for (const [name, command] of allowed) {
            assert.strictEqual(runClaudeHook(command, dir), 'allow', name);
        }
    });

    test('Claude Code hook은 잘못된 입력에도 명령을 막지 않는다', () => {
        for (const input of ['', 'not json', 'null', '{}', '{"tool_input":null}', '{"tool_input":{"command":42}}']) {
            const result = spawnSync(process.execPath, [CLAUDE_HOOK], {
                input, encoding: 'utf8', timeout: 30_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            });
            assert.strictEqual(result.status, 0, input);
            assert.strictEqual(result.stdout, '', input);
        }
    });

    test('commit-msg hook은 LF로 체크아웃된다', () => {
        for (const hook of ['commit-msg', 'pre-commit']) {
            const text = fs.readFileSync(path.join(REPO_ROOT, '.githooks', hook), 'utf8');
            assert.ok(!text.includes('\r'), `${hook}에 CR이 있으면 sh가 실행하지 못한다 (.gitattributes 확인)`);
        }
    });

    test('commit-msg hook은 메시지의 서명만 막고 주석과 verbose diff는 보지 않는다', function () {
        if (!hasSh()) { this.skip(); }
        const run = (message: string) => {
            const file = path.join(dir, 'COMMIT_EDITMSG');
            fs.writeFileSync(file, message);
            return spawnSync('sh', [COMMIT_MSG_HOOK, file], { encoding: 'utf8', cwd: dir }).status;
        };
        assert.strictEqual(run(`x\n\n${TRAILER}\n`), 1, 'trailer');
        assert.strictEqual(run(`${TAG} x\n`), 1, 'tag');
        assert.strictEqual(run(`x\n\n${FOOTER}\n`), 1, 'footer');
        assert.strictEqual(run('[0.9.20] x\n'), 0, '정상');
        assert.strictEqual(run(`[0.9.20] x\n# ${TAG} 주석은 메시지가 아니다\n`), 0, '주석');
        const scissors = '# ------------------------ >8 ------------------------';
        assert.strictEqual(run(`[0.9.20] x\n${scissors}\n# 아래는 diff\n+- ${TAG} 태그는 넣지 않는다\n`), 0, 'verbose diff');
    });

    test('commit-msg hook은 실제 git commit -v 에서도 diff 속 문구로 막지 않는다', function () {
        if (!hasSh()) { this.skip(); }
        const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
            '-c', 'core.hooksPath=hooks', '-c', 'core.editor=true', '-c', 'commit.gpgsign=false', ...args],
        { cwd: dir, encoding: 'utf8' });
        assert.strictEqual(git('init', '-q').status, 0);
        fs.mkdirSync(path.join(dir, 'hooks'));
        fs.copyFileSync(COMMIT_MSG_HOOK, path.join(dir, 'hooks', 'commit-msg'));
        fs.chmodSync(path.join(dir, 'hooks', 'commit-msg'), 0o755);
        fs.writeFileSync(path.join(dir, 'rule.md'), `${TAG} 태그는 넣지 않는다\n`);
        fs.writeFileSync(path.join(dir, 'msg.txt'), '문서 수정\n');
        assert.strictEqual(git('add', 'rule.md').status, 0);
        const ok = git('commit', '-q', '-v', '-e', '-F', 'msg.txt');
        assert.strictEqual(ok.status, 0, ok.stderr);
        fs.writeFileSync(path.join(dir, 'rule.md'), '바뀜\n');
        fs.writeFileSync(path.join(dir, 'msg.txt'), `문서 수정\n\n${TRAILER}\n`);
        assert.strictEqual(git('add', 'rule.md').status, 0);
        const blocked = git('commit', '-q', '-v', '-e', '-F', 'msg.txt');
        assert.notStrictEqual(blocked.status, 0, '서명이 있는 커밋은 막혀야 한다');
    });
});
