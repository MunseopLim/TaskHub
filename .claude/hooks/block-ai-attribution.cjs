#!/usr/bin/env node
// Claude Code PreToolUse(Bash) hook — 커밋 메시지와 PR 제목·본문에 AI 도구 서명을 넣지 못하게 막는다.
// 규칙: CLAUDE.md / AGENTS.md "커밋 메시지". 로컬 git 커밋은 .githooks/commit-msg도 같은 패턴을 검사한다.
// 판정은 src/test/attributionHooks.test.ts가 검증한다.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const PATTERN = /co-authored-by:|\[claude\]|generated with \[?claude code/i;
// 셸 낱말 하나: 따옴표 안의 공백도 같은 낱말로 본다.
const WORD = String.raw`(?:[^\s"'();&|<>]|"[^"]*"|'[^']*')+`;
// 명령 앞에 붙어도 실제로는 git/gh를 실행하는 접두어와 환경 변수 대입
const PREFIX = String.raw`(?:(?:command|exec|env|sudo|nohup|time)\s+|\w+=${WORD}\s+)*`;
const TARGET = new RegExp(
    String.raw`^${PREFIX}(?:git(?:\s+-[Cc]\s+${WORD}|\s+--${WORD})*\s+commit\b|gh\s+pr\s+(?:create|edit|merge)\b)`);
// git commit -F/--file, gh pr --body-file/-F 로 넘긴 본문 파일 (-Fmsg 처럼 붙여 써도 된다)
const FILE_ARG = new RegExp(String.raw`(?:^|\s)(?:-F|--file=|--file\s+|--body-file=|--body-file\s+)\s*(${WORD})`, 'g');

/**
 * 명령 문자열을 최상위 명령 단위로 나눈다. 따옴표·$( )·heredoc 본문 안의 구분자는 무시하고,
 * heredoc 본문은 그 heredoc을 연 명령에 붙인다. 셸 문법을 모두 해석하지는 않는다.
 */
function splitCommands(src) {
    const commands = [];
    let current = '';
    let quote = '';
    let depth = 0;
    const pendingHeredocs = [];
    const flush = () => {
        if (current.trim()) { commands.push(current.trim()); }
        current = '';
    };
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (quote !== "'" && ch === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
            const m = /^<<-?\s*(?:'([^']*)'|"([^"]*)"|\\?([\w.-]+))/.exec(src.slice(i));
            if (m) {
                pendingHeredocs.push(m[1] ?? m[2] ?? m[3]);
                current += m[0];
                i += m[0].length - 1;
                continue;
            }
        }
        if (ch === '\n' && pendingHeredocs.length > 0) {
            // heredoc 본문은 구분자 줄까지 통째로 현재 명령에 붙인다.
            let rest = src.slice(i + 1);
            current += '\n';
            let consumed = 0;
            while (pendingHeredocs.length > 0) {
                const delimiter = pendingHeredocs.shift();
                const lines = rest.split('\n');
                let n = 0;
                while (n < lines.length && lines[n].replace(/^\t+/, '') !== delimiter) { n++; }
                const body = lines.slice(0, Math.min(n + 1, lines.length)).join('\n');
                current += body + '\n';
                consumed += body.length + 1;
                rest = rest.slice(body.length + 1);
            }
            i += consumed;
            continue;
        }
        if (quote) {
            current += ch;
            if (ch === '\\' && quote === '"' && i + 1 < src.length) { current += src[++i]; continue; }
            if (ch === quote) { quote = ''; }
            continue;
        }
        if (ch === '\\' && i + 1 < src.length) { current += ch + src[++i]; continue; }
        if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
        if (ch === '$' && src[i + 1] === '{') {
            const end = src.indexOf('}', i);
            const stop = end === -1 ? src.length : end + 1;
            current += src.slice(i, stop);
            i = stop - 1;
            continue;
        }
        if (ch === '$' && src[i + 1] === '(') { depth++; current += '$('; i++; continue; }
        if (ch === '(' && depth > 0) { depth++; current += ch; continue; }
        if (ch === ')' && depth > 0) { depth--; current += ch; continue; }
        if (depth === 0) {
            if (ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
                flush();
                continue;
            }
        }
        current += ch;
    }
    flush();
    return commands;
}

function unquote(word) {
    return word.replace(/"([^"]*)"|'([^']*)'/g, (_, d, s) => d ?? s);
}

/** ~, $VAR, ${VAR}를 풀어 파일 경로를 만든다. 풀 수 없는 값이 있으면 undefined. */
function resolveFile(word, cwd) {
    let unresolved = false;
    let value = unquote(word).replace(/\$\{(\w+)\}|\$(\w+)/g, (_, a, b) => {
        const v = process.env[a ?? b];
        if (v === undefined) { unresolved = true; return ''; }
        return v;
    });
    if (unresolved || value === '' || value === '-') { return undefined; }
    if (value === '~' || value.startsWith('~/')) { value = path.join(os.homedir(), value.slice(1)); }
    return path.resolve(cwd, value);
}

function findAttribution(command, cwd) {
    for (const segment of splitCommands(command)) {
        if (!TARGET.test(segment)) { continue; }
        if (PATTERN.test(segment)) { return 'command'; }
        for (const m of segment.matchAll(FILE_ARG)) {
            const file = resolveFile(m[1], cwd);
            if (!file) { continue; }
            try {
                if (PATTERN.test(fs.readFileSync(file, 'utf8'))) { return m[1]; }
            } catch {
                // 읽을 수 없는 파일은 git/gh가 직접 오류를 낸다.
            }
        }
    }
    return undefined;
}

function main() {
    let input;
    try {
        input = JSON.parse(fs.readFileSync(0, 'utf8'));
    } catch {
        return;
    }
    const command = input?.tool_input?.command;
    if (typeof command !== 'string') { return; }
    const found = findAttribution(command, typeof input.cwd === 'string' ? input.cwd : process.cwd());
    if (!found) { return; }
    const where = found === 'command' ? '' : ` (파일: ${found})`;
    process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'AI 도구 서명(Co-Authored-By, [claude], "Generated with Claude Code")은 커밋 메시지와 '
                + `PR 제목·본문에 넣지 않는다 (CLAUDE.md "커밋 메시지"). 해당 줄을 지우고 다시 실행하라.${where}`,
        },
    }));
}

if (require.main === module) {
    try {
        main();
    } catch {
        // hook 자체의 오류로 관계없는 명령을 막지 않는다.
    }
    process.exit(0);
}

module.exports = { splitCommands, findAttribution };
