#!/usr/bin/env node
// Claude Code PreToolUse(Bash) hook — 커밋 메시지와 PR 제목·본문에 AI 도구 서명을 넣지 못하게 막는다.
// 규칙: CLAUDE.md / AGENTS.md "커밋 메시지". 로컬 git 커밋은 .githooks/commit-msg도 같은 서명을 검사한다.
// 실행 전에 명령 문자열만 보고 판단하는 최선의 노력 검사다. 잡지 못하는 경로는 CONTRIBUTING.md "로컬 Git hook"에 적었다.
// 판정은 src/test/attributionHooks.test.ts가 검증한다.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

// ---------------------------------------------------------------------------
// 서명 판정: 서명이 실제로 붙는 자리만 본다. 규칙을 설명하는 문장은 막지 않는다.
// ---------------------------------------------------------------------------

const TRAILER_LINE = /^\s*co-authored-by\s*:/i;
const TRAILER_VALUE = /^\s*co-authored-by\s*[:=]/i;
const TAG_SUBJECT = /^\s*\[claude\]/i;
const FOOTER_LINE = /^\s*(?:🤖\s*)?generated with \[?claude code/i;
const FOOTER_LINK = /generated with \[claude code\]\(/i;
// 메시지가 아니라 명령 원문(printf 인자 등)에서 찾을 때: 줄 시작·문자열 속 \n·따옴표 바로 뒤
const LOOSE = [
    /(?:^|\n|\\n|["'])[ \t]*co-authored-by\s*:/i,
    /(?:^|\n|\\n|["'])[ \t]*\[claude\]/i,
    /(?:^|\n|\\n|["'])[ \t]*(?:🤖\s*)?generated with \[?claude code/i,
    FOOTER_LINK,
];

function lines(text) {
    return text.split(/\r?\n|\\n/);
}

/** 메시지 본문(커밋 메시지, PR 본문). subject가 true면 첫 줄을 제목으로 보고 태그도 찾는다. */
function messageHasSignature(text, subject) {
    const all = lines(text);
    if (all.some(line => TRAILER_LINE.test(line) || FOOTER_LINE.test(line)) || FOOTER_LINK.test(text)) { return true; }
    if (subject) {
        const first = all.find(line => line.trim() !== '');
        if (first !== undefined && TAG_SUBJECT.test(first)) { return true; }
    }
    return false;
}

function looseHasSignature(text) {
    return LOOSE.some(re => re.test(text));
}

// ---------------------------------------------------------------------------
// 셸 문자열 나누기
// ---------------------------------------------------------------------------

/**
 * 명령 문자열을 최상위 명령 단위로 나눈다. 따옴표·$( ) 안의 구분자는 무시한다.
 * heredoc 본문은 그 heredoc을 연 명령의 heredocs에 붙인다. 따옴표나 $( ) 안에서 연 heredoc
 * (`-m "$(cat <<'EOF' … EOF)"`)은 본문을 그 낱말 안에 그대로 둔다. pipe는 앞 명령과의 관계를 남긴다.
 * 셸 문법을 모두 해석하지는 않는다.
 */
function splitCommands(src) {
    const commands = [];
    let current = '';
    let currentHeredocs = [];
    let quote = '';
    let depth = 0;
    let separator = '';
    const pending = [];
    const flush = next => {
        if (current.trim()) {
            commands.push({ text: current.trim(), heredocs: currentHeredocs, pipedFromPrevious: separator === '|' });
            currentHeredocs = [];
            separator = next;
        } else if (!(separator === '|' && next === '\n')) {
            // `a |` 다음 줄의 명령도 pipe로 이어진다.
            separator = next;
        }
        current = '';
    };
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        const heredocAllowed = (!quote && depth === 0) || (quote !== "'" && /\bcat\s*$/.test(src.slice(Math.max(0, i - 40), i)));
        if (heredocAllowed && ch === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
            const m = /^<<-?\s*(?:'([^']*)'|"([^"]*)"|\\?([A-Za-z_][\w.-]*))/.exec(src.slice(i));
            if (m) {
                pending.push({ delimiter: m[1] ?? m[2] ?? m[3], owner: commands.length, inline: quote !== '' || depth > 0 });
                current += m[0];
                i += m[0].length - 1;
                continue;
            }
        }
        if (ch === '\n' && pending.length > 0) {
            let rest = src.slice(i + 1);
            let consumed = 0;
            let raw = '';
            while (pending.length > 0) {
                const heredoc = pending.shift();
                const all = rest.split('\n');
                let n = 0;
                while (n < all.length && all[n].replace(/^\t+/, '') !== heredoc.delimiter) { n++; }
                const block = all.slice(0, Math.min(n + 1, all.length)).join('\n');
                const body = all.slice(0, n).join('\n');
                if (heredoc.inline) {
                    raw += '\n' + block;
                } else if (heredoc.owner < commands.length) {
                    commands[heredoc.owner].heredocs.push(body);
                } else {
                    currentHeredocs.push(body);
                }
                consumed += block.length + 1;
                rest = rest.slice(block.length + 1);
            }
            i += consumed;
            if (raw) { current += raw + '\n'; }
            if (!quote && depth === 0) { flush('\n'); }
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
            // 2>&1, &> 같은 리다이렉션의 &는 구분자가 아니다.
            if (ch === '&' && (src[i - 1] === '>' || src[i + 1] === '>')) { current += ch; continue; }
            if (ch === '|' && src[i + 1] === '&') { flush('|'); i++; continue; }
            if ((ch === '|' || ch === '&') && src[i + 1] === ch) { flush(ch + ch); i++; continue; }
            if (ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
                flush(ch);
                continue;
            }
        }
        current += ch;
    }
    flush('');
    return commands;
}

const ANSI_ESCAPES = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"' };

/** 명령 한 줄을 셸 낱말로 나눈다. 따옴표를 벗기고 $'…'의 이스케이프를 푼다. $( )·변수는 글자 그대로 둔다. */
function tokenize(text) {
    const words = [];
    let word = '';
    let has = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (/\s/.test(ch)) {
            if (has) { words.push(word); word = ''; has = false; }
            continue;
        }
        has = true;
        if (ch === '$' && text[i + 1] === "'") {
            i += 2;
            while (i < text.length && text[i] !== "'") {
                if (text[i] === '\\' && i + 1 < text.length) { word += ANSI_ESCAPES[text[i + 1]] ?? text[i + 1]; i += 2; continue; }
                word += text[i++];
            }
            continue;
        }
        if (ch === "'") {
            const end = text.indexOf("'", i + 1);
            const stop = end === -1 ? text.length : end;
            word += text.slice(i + 1, stop);
            i = stop;
            continue;
        }
        if (ch === '"') {
            i++;
            let level = 0;
            while (i < text.length && (text[i] !== '"' || level > 0)) {
                if (text[i] === '\\' && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) { word += text[i + 1]; i += 2; continue; }
                if (text[i] === '$' && text[i + 1] === '(') { level++; word += '$('; i += 2; continue; }
                if (text[i] === ')' && level > 0) { level--; }
                word += text[i++];
            }
            continue;
        }
        if (ch === '\\' && i + 1 < text.length) { word += text[++i]; continue; }
        word += ch;
    }
    if (has) { words.push(word); }
    return words;
}

// ---------------------------------------------------------------------------
// 명령 해석
// ---------------------------------------------------------------------------

const PREFIX_WORDS = new Set(['command', 'exec', 'env', 'sudo', 'nohup', 'time', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!']);
const GIT_OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);

/** 명령 앞의 접두어(env 대입, sudo, timeout N 등)를 건너뛴 위치 */
function skipPrefix(words) {
    let i = 0;
    while (i < words.length) {
        if (PREFIX_WORDS.has(words[i]) || /^[A-Za-z_]\w*=/.test(words[i])) { i++; continue; }
        if (words[i] === 'timeout') { i += 2; continue; }
        break;
    }
    return i;
}

function expandPath(word, cwd) {
    let unresolved = false;
    let value = word.replace(/\$\{(\w+)\}|\$(\w+)/g, (_, a, b) => {
        const v = process.env[a ?? b];
        if (v === undefined) { unresolved = true; return ''; }
        return v;
    });
    if (unresolved || value === '') { return undefined; }
    if (value === '~' || value.startsWith('~/')) { value = path.join(os.homedir(), value.slice(1)); }
    return path.resolve(cwd, value);
}

/** 명령이 쓰는 파일: > f, >> f, >f, tee f */
function writtenFiles(words, cwd) {
    const files = [];
    for (let i = 0; i < words.length; i++) {
        const m = /^\d*>>?(.*)$/.exec(words[i]);
        if (m) {
            const target = m[1] || words[i + 1];
            if (target && !target.startsWith('&')) { files.push(expandPath(target, cwd)); }
        }
    }
    const start = skipPrefix(words);
    if (words[start] === 'tee') {
        for (const w of words.slice(start + 1)) {
            if (!w.startsWith('-')) { files.push(expandPath(w, cwd)); }
        }
    }
    return files.filter(Boolean);
}

/**
 * 커밋·PR 명령이면 검사할 내용을 모은다. 아니면 undefined.
 * 결과: { subjects: 제목 후보 문자열, bodies: 본문 문자열, trailers, files: [낱말, 기준 폴더] }
 */
function parseTarget(words, cwd) {
    let i = skipPrefix(words);
    const result = { subjects: [], bodies: [], trailers: [], files: [], fileDir: cwd, inner: undefined };
    if (/^(?:ba|z|da)?sh$/.test(words[i] ?? '') && /^-\w*c$/.test(words[i + 1] ?? '') && words[i + 2] !== undefined) {
        result.inner = words[i + 2];
        return result;
    }
    if (words[i] === 'git') {
        i++;
        while (i < words.length && words[i].startsWith('-')) {
            const option = words[i].split('=')[0];
            if (GIT_OPTIONS_WITH_VALUE.has(option) && !words[i].includes('=')) {
                if (option === '-C' && words[i + 1] !== undefined) {
                    result.fileDir = expandPath(words[i + 1], result.fileDir) ?? result.fileDir;
                }
                i += 2;
                continue;
            }
            i++;
        }
        if (words[i] !== 'commit') { return undefined; }
        const messages = [];
        for (i++; i < words.length; i++) {
            const w = words[i];
            const long = /^--(message|file|trailer)(?:=(.*))?$/s.exec(w);
            if (long) {
                const value = long[2] ?? words[++i];
                if (value === undefined) { break; }
                if (long[1] === 'message') { messages.push(value); }
                if (long[1] === 'file') { result.files.push(value); }
                if (long[1] === 'trailer') { result.trailers.push(value); }
                continue;
            }
            if (/^-[A-Za-z]/.test(w)) {
                // 짧은 옵션 묶음: -am "msg", -m"msg", -Fmsg.txt
                for (let k = 1; k < w.length; k++) {
                    const flag = w[k];
                    if ('mFcCt'.includes(flag)) {
                        const value = k + 1 < w.length ? w.slice(k + 1) : words[++i];
                        if (value !== undefined && flag === 'm') { messages.push(value); }
                        if (value !== undefined && flag === 'F') { result.files.push(value); }
                        break;
                    }
                }
            }
        }
        if (messages.length > 0) { result.subjects.push(messages.join('\n\n')); }
        return result;
    }
    if (words[i] === 'gh' && words[i + 1] === 'pr' && ['create', 'edit', 'merge'].includes(words[i + 2] ?? '')) {
        for (i += 3; i < words.length; i++) {
            const w = words[i];
            const m = /^(--title|-t|--subject|--body|-b|--body-file|-F)(?:=(.*))?$/s.exec(w);
            const short = /^(-[tbF])(.+)$/s.exec(w);
            const flag = m ? m[1] : short ? short[1] : undefined;
            if (!flag) { continue; }
            const value = m ? (m[2] ?? words[++i]) : short[2];
            if (value === undefined) { break; }
            if (flag === '--title' || flag === '-t' || flag === '--subject') { result.subjects.push(value); }
            if (flag === '--body' || flag === '-b') { result.bodies.push(value); }
            if (flag === '--body-file' || flag === '-F') { result.files.push(value); }
        }
        return result;
    }
    return undefined;
}

/** 이 명령에 pipe로 이어진 앞 명령들 */
function pipedInto(commands, index) {
    const sources = [];
    for (let k = index; k > 0 && commands[k].pipedFromPrevious; k--) { sources.push(commands[k - 1]); }
    return sources;
}

/** 명령 하나가 내보내는 내용(heredoc 본문은 메시지로, 명령 원문과 pipe로 받은 원문은 느슨하게)에 서명이 있나 */
function producesSignature(commands, index, subject) {
    const command = commands[index];
    if (command.heredocs.some(body => messageHasSignature(body, subject))) { return true; }
    return [command, ...pipedInto(commands, index)].some(c => looseHasSignature(c.text)
        || c.heredocs.some(body => messageHasSignature(body, subject)));
}

function findAttribution(command, cwd) {
    const commands = splitCommands(command);
    const cwdAt = [];
    let dir = cwd;
    for (let i = 0; i < commands.length; i++) {
        cwdAt.push(dir);
        const words = tokenize(commands[i].text);
        if (words[skipPrefix(words)] === 'cd') {
            const target = words[skipPrefix(words) + 1];
            dir = target === undefined ? os.homedir() : (expandPath(target, dir) ?? dir);
            continue;
        }
        const target = parseTarget(words, dir);
        if (!target) { continue; }
        if (target.inner !== undefined) {
            const inner = findAttribution(target.inner, dir);
            if (inner) { return inner; }
            continue;
        }
        // 값이 $(cat <<'EOF' … EOF)면 heredoc 본문이 메시지다. $(cat f), $(<f)는 그 파일을 읽어 본다.
        const heredocValue = /\$\(\s*cat\s*<<-?\s*['"]?([\w.-]+)['"]?\n([\s\S]*?)\n[\t ]*\1\s*\)/g;
        target.subjects = target.subjects.map(text => text.replace(heredocValue, (_, __, body) => body));
        target.bodies = target.bodies.map(text => text.replace(heredocValue, (_, __, body) => body));
        const files = target.files.map(word => ({ word, subject: target.subjects.length === 0 }));
        for (const [list, subject] of [[target.subjects, true], [target.bodies, false]]) {
            for (const value of list) {
                for (const m of value.matchAll(/\$\(\s*(?:cat\s+|<\s*)([^\s)<]+)\s*\)/g)) { files.push({ word: m[1], subject }); }
            }
        }
        if (target.subjects.some(text => messageHasSignature(text, true))
            || target.bodies.some(text => messageHasSignature(text, false))
            || target.trailers.some(text => TRAILER_VALUE.test(text))) {
            return 'command';
        }
        for (const { word, subject } of files) {
            if (word === '-') {
                // 표준 입력: 이 명령의 heredoc 또는 pipe로 들어온 앞 명령
                if (commands[i].heredocs.some(body => messageHasSignature(body, subject))
                    || pipedInto(commands, i).some((_, n) => producesSignature(commands, i - 1 - n, subject))) {
                    return 'stdin';
                }
                continue;
            }
            const file = expandPath(word, target.fileDir);
            if (!file) { continue; }
            for (let k = 0; k < i; k++) {
                if (writtenFiles(tokenize(commands[k].text), cwdAt[k]).includes(file) && producesSignature(commands, k, subject)) {
                    return word;
                }
            }
            try {
                if (messageHasSignature(fs.readFileSync(file, 'utf8'), subject)) { return word; }
            } catch {
                // 아직 없거나 읽을 수 없는 파일은 git/gh가 직접 오류를 낸다.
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
    const where = found === 'command' ? '' : found === 'stdin' ? ' (표준 입력)' : ` (파일: ${found})`;
    process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'AI 도구 서명(Co-Authored-By trailer, 제목의 [claude] 태그, "Generated with Claude Code" 꼬리말)은 '
                + `커밋 메시지와 PR 제목·본문에 넣지 않는다 (CLAUDE.md "커밋 메시지"). 해당 줄을 지우고 다시 실행하라.${where}`,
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

module.exports = { splitCommands, tokenize, findAttribution, messageHasSignature };
