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
const FOOTER = '🤖 Generated with [Claude' + ' Code](https://example.com)';
const FENCE = '```';
/** 규칙을 설명할 뿐 서명이 아닌 문장 */
const RULE_TEXT = 'AI 도구 서명(Co-Authored' + `-By, \`${TAG}\`, \`Generated with Claude` + ' Code`)은 넣지 않는다.';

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

/** commit-msg 테스트가 Windows CI에서 조용히 skip되지 않게, CI에서는 sh가 없으면 실패한다. */
function requireSh(context: Mocha.Context): void {
    const available = !spawnSync('sh', ['-c', 'exit 0']).error;
    if (process.env.CI) {
        assert.ok(available, 'CI에서는 sh로 commit-msg hook을 실행해야 한다');
    } else if (!available) {
        context.skip();
    }
}

function gitVersionAtLeast(major: number, minor: number): boolean {
    const m = /(\d+)\.(\d+)/.exec(spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout ?? '');
    return !!m && (Number(m[1]) > major || (Number(m[1]) === major && Number(m[2]) >= minor));
}

suite('AI 도구 서명 차단 hook', function () {
    this.timeout(60_000);
    let dir: string;

    setup(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskhub-attribution-'));
        fs.writeFileSync(path.join(dir, 'signed.md'), `본문\n\n${FOOTER}\n`);
        fs.writeFileSync(path.join(dir, 'clean.md'), '본문\n');
        fs.writeFileSync(path.join(dir, 'rule.md'), `## 요약\n\n${RULE_TEXT}\n`);
        fs.mkdirSync(path.join(dir, 'sub'));
        fs.writeFileSync(path.join(dir, 'sub', 'signed.md'), '본문\n');
        fs.writeFileSync(path.join(dir, 'sub', 'clean.md'), `본문\n\n${TRAILER}\n`);
    });

    teardown(async () => {
        // rmSync의 네이티브 삭제는 Windows의 읽기 전용 Git 객체에서 EPERM을 반복한다(releaseVersion.test.ts와 같다).
        // 비동기 rm은 쓰기 속성을 복구하고 실제 파일 잠금만 제한적으로 재시도한다.
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    test('Claude Code hook은 커밋·PR 명령에 들어간 서명을 막는다', () => {
        const home = path.relative(os.homedir(), path.join(dir, 'signed.md'));
        const blocked: Array<[string, string]> = [
            ['-m 여러 줄', `git commit -m "x\n\n${TRAILER}"`],
            ['-m 두 번', `git add . && git commit -m "x" -m "${TRAILER}"`],
            ['$(cat heredoc)', `git commit -m "$(cat <<'EOF'\n[0.9.20] x\n\n${TRAILER}\nEOF\n)"`],
            ['-F - heredoc', `git commit -F - <<'EOF'\nx\n\n${TRAILER}\nEOF`],
            ['pipe로 -F -', `printf 'x\\n\\n${TRAILER}\\n' | git commit -F -`],
            ['-F 파일', 'git commit -F signed.md'],
            ['-F 붙여 쓰기', 'git commit -Fsigned.md'],
            ['--file=', 'git commit --file=signed.md'],
            ['~ 경로', `git commit -F ~/${home.split(path.sep).join('/')}`],
            ['$(cat 파일)', 'git commit -m "$(cat signed.md)"'],
            ['같은 명령에서 만든 파일', `cat > body.md <<'EOF'\n본문\n\n${FOOTER}\nEOF\ngh pr create --title t --body-file body.md`],
            ['cd 뒤 상대 경로', 'cd sub && git commit -F clean.md'],
            ['git -C 상대 경로', 'git -C sub commit -F clean.md'],
            ['git -C 와 -c', `git -C /x -c user.name="A B" commit -m "${TAG} fix"`],
            ['git -P', `git -P commit -m "${TAG} fix"`],
            ['감싸기 명령', `(command git commit -m "${TAG} fix")`],
            ['bash -c', `bash -c "git commit -m '${TAG} fix'"`],
            ['환경 변수 대입', `GIT_EDITOR=true git commit -m "${TAG} x"`],
            ['PR 생성 본문', `gh pr create --title t --body "${FOOTER}"`],
            ['PR 생성 제목', `gh pr create --title "${TAG} x" --body ok`],
            ['PR body-file', 'gh pr create --title t --body-file signed.md'],
            ['PR 편집', 'gh pr edit 12 -F signed.md'],
            ['squash 병합 본문', `gh pr merge 3 --squash --body "${FOOTER}"`],
            ['짧은 옵션 묶음 -am', `git commit -am "${TAG} fix"`],
            ['-m 붙여 쓰기 큰따옴표', `git commit -m"${TAG} fix"`],
            ['-m 붙여 쓰기 작은따옴표', `git commit -m'${TAG} fix'`],
            ['--message=', `git commit --message="${TAG} fix"`],
            ["$'…' 문자열", `git commit -m $'x\\n\\n${TRAILER}'`],
            ['--trailer', `git commit -m x --trailer "${TRAILER}"`],
            ['--trailer= 와 = 구분자', 'git commit -m x --trailer="Co-authored' + '-by=Claude <a@b>"'],
            ['heredoc 메시지의 제목 태그', `git commit -m "$(cat <<'EOF'\n${TAG} x\nEOF\n)"`],
            ['$(<파일)', 'git commit -m "$(<signed.md)"'],
            ['tee 로 만든 파일', `printf 'x\\n\\n${TRAILER}\\n' | tee m.txt >/dev/null && git commit -F m.txt`],
            ['줄바꿈된 pipe', `printf 'x\\n\\n${TRAILER}\\n' |\n  git commit -F -`],
            ['|& pipe', `printf '${TRAILER}' |& git commit -F -`],
            ['heredoc 뒤에 && 가 이어진 명령', `cat > m.txt <<'EOF' && git add -A\nx\n\n${TRAILER}\nEOF\ngit commit -F m.txt`],
            ['pipe로 gh 본문', `printf '${FOOTER}' | gh pr create --title t --body-file -`],
            ['리다이렉션 뒤 -m', `git commit 2>&1 -m "${TAG} x"`],
            ['timeout 접두어', `timeout 60 git commit -m "${TAG} x"`],
            ['if 문', `if git commit -m "${TAG} x"; then echo ok; fi`],
            ['--git-dir 값', `git --git-dir .git commit -m "${TAG} x"`],
        ];
        for (const [name, command] of blocked) {
            assert.strictEqual(runClaudeHook(command, dir), 'deny', name);
        }
    });

    test('Claude Code hook은 서명이 없거나 커밋·PR 명령이 아니면 통과시킨다', () => {
        const allowed: Array<[string, string]> = [
            ['정상 커밋', 'git commit -m "[0.9.20] x"'],
            ['규칙을 설명하는 커밋 제목', `git commit -m "문서 — ${TAG} 태그 금지 규칙 설명"`],
            ['규칙을 설명하는 PR 본문 파일', 'gh pr edit 13 --body-file rule.md'],
            ['규칙을 설명하는 PR 본문 인자', `gh pr create --title t --body "${RULE_TEXT}"`],
            ['깨끗한 본문 파일', 'gh pr edit 12 --body-file clean.md'],
            ['git -C 가 가리키는 쪽 파일은 깨끗하다', 'git -C sub commit -F signed.md'],
            ['cd 가 가리키는 쪽 파일은 깨끗하다', 'cd sub && git commit -F signed.md'],
            ['없는 파일', 'git commit -F missing.md'],
            ['풀 수 없는 변수', 'git commit -F "$TASKHUB_UNSET_VARIABLE_FOR_TEST/msg"'],
            ['같은 명령의 깨끗한 파일', `cat > body.md <<'EOF'\n본문\nEOF\ngh pr create --title t --body-file body.md`],
            ['문서를 쓰는 heredoc', `cat > doc.md <<'EOF'\ngit commit 할 때\n${TRAILER}\nEOF`],
            ['스크립트 문자열', `python3 - <<'EOF'\ns = "\`git commit --no-verify\` ${TAG}"\nEOF`],
            ['커밋 뒤 다른 명령', `git commit -m ok && rg -n "${TAG}" CLAUDE.md`],
            ['pipe 아닌 앞 명령', `echo "${TRAILER}" && git commit -F -`],
            ['검색', `grep -n "${TRAILER}" CLAUDE.md`],
            ['다른 git 명령', `git log --grep "${TAG}"`],
            ['다른 gh pr 명령', `gh pr view 12 --json body | grep "${FOOTER}"`],
            ['|| 는 pipe가 아니다', `printf '${TRAILER}' || git commit -F -`],
            ['PR 본문 코드 블록 속 커밋 예시', `gh pr create --title t --body "설명\n${FENCE}\ngit commit -m '${TAG} x'\n${FENCE}"`],
            ['다른 명령이 연 heredoc', `cat > notes.md <<'EOF' && git commit -m ok\n${TRAILER}\nEOF`],
            ['산술 시프트', `echo $((1<<2))\ngit commit -m ok`],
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

    test('commit-msg hook은 서명 자리만 보고 규칙 설명·주석·verbose diff는 막지 않는다', function () {
        requireSh(this);
        const run = (message: string) => {
            const file = path.join(dir, 'COMMIT_EDITMSG');
            fs.writeFileSync(file, message);
            return spawnSync('sh', [COMMIT_MSG_HOOK, file], { encoding: 'utf8', cwd: dir }).status;
        };
        assert.strictEqual(run(`x\n\n${TRAILER}\n`), 1, 'trailer');
        assert.strictEqual(run(`${TAG} x\n`), 1, '제목 앞 태그');
        assert.strictEqual(run(`\n${TAG} x\n`), 1, '빈 줄 뒤 제목 앞 태그');
        assert.strictEqual(run(`x\n\n${FOOTER}\n`), 1, 'footer');
        assert.strictEqual(run('[0.9.20] x\n'), 0, '정상');
        assert.strictEqual(run(`문서 — ${TAG} 태그 금지 규칙 설명\n\n${RULE_TEXT}\n- Co-Authored` + '-By: 줄은 넣지 않는다\n'), 0, '규칙 설명');
        assert.strictEqual(run(`x\n\n${TAG} 로 시작하는 본문 줄은 제목이 아니다\n`), 0, '본문 줄의 태그');
        assert.strictEqual(run(`[0.9.20] x\n# ${TAG} 주석은 메시지가 아니다\n`), 0, '주석');
        assert.strictEqual(run(`# 주석은 제목이 아니다\n${TAG} x\n`), 1, '주석 다음 줄이 제목');
        const scissors = '# ------------------------ >8 ------------------------';
        assert.strictEqual(run(`[0.9.20] x\n${scissors}\n# 아래는 diff\n ${TRAILER}\n`), 0, 'verbose diff 문맥 줄');
    });

    test('commit-msg hook은 실제 git commit -v 에서 diff 속 문구로 막지 않고 메시지의 서명은 막는다', function () {
        requireSh(this);
        const variants: Array<[string, string[]]> = [['기본 주석 문자', []]];
        // core.commentString은 Git 2.45부터 commentChar의 별칭이다.
        if (gitVersionAtLeast(2, 45)) { variants.push(['core.commentString=//', ['-c', 'core.commentString=//']]); }
        for (const [name, extra] of variants) {
            const repo = fs.mkdtempSync(path.join(dir, 'repo-'));
            // 러너의 시스템·전역 Git 설정(fsmonitor 등)과 자동 GC가 임시 저장소에 백그라운드 핸들을 남기지 않게 한다.
            // Git for Windows는 장치 경로를 config 파일로 열지 못하므로 빈 파일을 쓴다.
            const globalConfig = path.join(dir, 'empty-gitconfig');
            fs.writeFileSync(globalConfig, '');
            const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
            for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) { delete env[key]; }
            const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
                '-c', 'core.hooksPath=hooks', '-c', 'core.editor=true', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0',
                '-c', 'core.fsmonitor=false', ...extra, ...args],
            { cwd: repo, encoding: 'utf8', env });
            assert.strictEqual(git('init', '-q').status, 0);
            fs.mkdirSync(path.join(repo, 'hooks'));
            fs.copyFileSync(COMMIT_MSG_HOOK, path.join(repo, 'hooks', 'commit-msg'));
            fs.chmodSync(path.join(repo, 'hooks', 'commit-msg'), 0o755);
            // 서명 형태의 줄이 diff 문맥 줄(앞이 공백)로만 나오게 한다.
            fs.writeFileSync(path.join(repo, 'rule.md'), `a\n${TRAILER}\nb\n`);
            assert.strictEqual(git('add', 'rule.md').status, 0);
            assert.strictEqual(git('commit', '-q', '--no-verify', '-m', 'init').status, 0);
            fs.writeFileSync(path.join(repo, 'rule.md'), `a2\n${TRAILER}\nb\n`);
            fs.writeFileSync(path.join(repo, 'msg.txt'), '문서 수정\n');
            assert.strictEqual(git('add', 'rule.md').status, 0);
            const ok = git('commit', '-q', '-v', '-e', '-F', 'msg.txt');
            assert.strictEqual(ok.status, 0, `${name}: ${ok.stderr}`);
            fs.writeFileSync(path.join(repo, 'rule.md'), '바뀜\n');
            fs.writeFileSync(path.join(repo, 'msg.txt'), `문서 수정\n\n${TRAILER}\n`);
            assert.strictEqual(git('add', 'rule.md').status, 0);
            const blocked = git('commit', '-q', '-v', '-e', '-F', 'msg.txt');
            assert.notStrictEqual(blocked.status, 0, `${name}: 서명이 있는 커밋은 막혀야 한다`);
            assert.match(blocked.stderr, /commit-msg:/, `${name}: commit-msg hook이 막아야 한다`);
        }
    });
});
