/**
 * 클립보드 텍스트를 바이트로 읽는다. Hex Viewer의 "클립보드에서 Hex 열기"가 쓴다.
 *
 * 사용자가 실제로 복사해 오는 텍스트는 순수 Hex가 아니라 주소 열과 ASCII 열이 붙은
 * dump인 경우가 많다. ASCII 열을 무시하지 않고 그대로 토큰으로 읽으면 `cafe` 같은
 * 글자가 Hex 숫자로 섞여 조용히 다른 바이트가 되므로, 형식을 먼저 알아본 뒤 각 형식의
 * 구조로 Hex 영역만 잘라 낸다.
 *
 * 여러 바이트를 묶은 토큰(`20000008`)은 적힌 순서인지 Little Endian 값인지 텍스트만으로
 * 알 수 없다. 이 모듈은 적힌 순서와 토큰 크기만 돌려주고, 해석은 호출부가 사용자에게 묻는다.
 * 예외로 xxd는 ASCII 열이 파일 순서를 보여 주므로, 그것으로 `xxd -e`임을 확인하면 파일 순서로 바꿔 돌려준다.
 * vscode API에 의존하지 않는 순수 모듈이라 단위 테스트에서 바로 검사한다.
 */

/** `xxdLittleEndian`은 `xxd -e`처럼 묶음을 Little Endian 값으로 적은 xxd다. 돌려주는 바이트는 파일 순서로 바꿔 둔다. */
export type HexClipboardFormat = 'hex' | 'xxd' | 'xxdLittleEndian' | 'hexdump' | 'memory' | 'cArray';

export type HexClipboardErrorReason = 'empty' | 'invalid-character' | 'odd-digits' | 'missing-byte' | 'too-large' | 'bad-repeat';

export type HexClipboardParseResult =
    | {
        ok: true;
        format: HexClipboardFormat;
        /** 텍스트에 적힌 순서 그대로의 바이트. `xxdLittleEndian`만 묶음마다 뒤집어 파일 순서로 바꿔 둔다. */
        bytes: Uint8Array;
        /** 토큰별 바이트 수. 합은 `bytes.length`와 같다. */
        tokenSizes: number[];
        /**
         * 바이트 순서를 사용자가 고를 필요가 없는지. hexdump처럼 형식이 바이트 순서를 정하거나,
         * xxd의 ASCII 열로 묶음의 순서를 확인했거나, 모든 토큰이 1바이트이거나, 값으로 볼 수 없는
         * 긴 토큰이 있으면 true다.
         */
        orderFixed: boolean;
    }
    | { ok: false; reason: HexClipboardErrorReason; line?: number; column?: number };

/** 한 토큰을 값으로 볼 수 있는 최대 크기. Hex Viewer 표시 단위의 최댓값과 같다. */
const MAX_VALUE_TOKEN_BYTES = 8;

// 묶음 사이는 한 칸이다. `xxd -e`의 짧은 첫 묶음만 오른쪽으로 맞춰져 콜론 뒤에 공백이 여러 칸 온다.
const XXD_LINE = /^\s*[0-9a-f]{4,16}: +[0-9a-f]{2,}(?: [0-9a-f]{2,})*/i;
// hexdump -C 줄: 콜론 없는 주소 뒤 두 칸, 그리고 끝의 `|…|` ASCII 열. xxd의 ASCII 열에 `  |…|`가
// 우연히 나와도 hexdump로 보지 않도록 주소 모양까지 본다.
const HEXDUMP_LINE = /^\s*[0-9a-f]{4,16} {2}[0-9a-f]{2}(?= )/i;
const HEXDUMP_ASCII = / {2}\|[^\n]*\|\s*$/;
const COLON_ADDRESS = /^\s*(?:0x([0-9a-f]+)|([0-9a-f]{4,}))(?:\s*<[^>\n]*>)?:/i;

/** 문자열 위치를 1부터 세는 줄·글자 번호로 바꾼다. */
function positionAt(text: string, index: number): { line: number; column: number } {
    let line = 1;
    let lineStart = 0;
    for (let i = 0; i < index; i++) {
        if (text[i] === '\n') {
            line++;
            lineStart = i + 1;
        }
    }
    return { line, column: index - lineStart + 1 };
}

/** 위치를 유지하도록 글자를 같은 길이의 공백(줄바꿈은 유지)으로 바꾼다. */
function blankText(text: string): string {
    return text.replace(/[^\n]/g, ' ');
}

/**
 * C 주석을 한 번 훑어 같은 길이의 공백으로 지운다. 주석마다 전체 문자열을 다시 만들거나,
 * 닫히지 않은 `/*`마다 끝까지 다시 찾으면 주석이 많은 입력에서 확장 호스트가 멈춘다.
 * 닫히지 않은 `/*`는 주석으로 보지 않고 그대로 둬 그 자리를 오류로 알린다.
 */
function stripComments(text: string): string {
    const pattern = /\/\*|\/\/[^\n]*/g;
    const parts: string[] = [];
    let last = 0;
    let unclosed = false;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
        let end = match.index + match[0].length;
        if (match[0] === '/*') {
            // 한 번 닫는 `*/`가 없으면 뒤의 `/*`도 닫히지 않으므로 다시 찾지 않는다.
            const close = unclosed ? -1 : text.indexOf('*/', match.index + 2);
            if (close < 0) {
                unclosed = true;
                pattern.lastIndex = match.index + 1;
                continue;
            }
            end = close + 2;
        }
        parts.push(text.slice(last, match.index), blankText(text.slice(match.index, end)));
        last = end;
        pattern.lastIndex = end;
    }
    parts.push(text.slice(last));
    return parts.join('');
}

/** 글자마다 정규식을 돌리면 큰 dump에서 느려 문자 코드로 가린다. */
function isHexCode(code: number): boolean {
    return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function isBlankCode(code: number): boolean {
    return code === 0x20 || code === 0x09;
}

/**
 * xxd 줄을 Hex 영역과 ASCII 열로 나눈다. `ascii`는 묶음 순서 판정에 믿고 쓸 수 있을 때만 돌려준다.
 *
 * xxd는 모든 줄의 ASCII 열을 같은 칸에서 시작하므로, 다른 줄에서 그 칸(`asciiColumn`)을 알면 그 칸
 * 두 칸 앞에서 자른다. 줄 끝 공백이 잘린 ASCII도 비교할 때 양쪽 끝 공백을 지우면 그대로 쓸 수 있다.
 *
 * 칸을 모르면 두 칸 이상의 공백마다 그 앞의 Hex 숫자로 바이트 수를 세어, 줄 끝의 그만큼이 ASCII 열이
 * 되는 첫 자리를 고른다(`xxd -e`는 짧은 마지막 묶음을 오른쪽으로 맞춰 Hex 영역 안에도 두 칸 공백이
 * 생긴다). 그렇게 고른 ASCII가 공백으로 시작하는데 줄은 공백으로 끝나지 않으면, 줄 끝 공백이 잘려
 * 자리가 밀렸을 수 있으므로 판정에 쓰지 않는다. 맞는 자리가 없으면 첫 두 칸 공백에서 자른다.
 * 한 번 훑으며 숫자를 세므로 줄 길이에 비례한다.
 */
function splitXxdLine(line: string, start: number, asciiColumn?: number, budget?: { attempts: number }): { end: number; ascii?: string; asciiStart?: number } {
    const isHexOrSpace = (from: number, to: number) => {
        for (let i = from; i < to; i++) {
            const code = line.charCodeAt(i);
            if (!isHexCode(code) && !isBlankCode(code)) { return false; }
        }
        return true;
    };
    if (asciiColumn !== undefined && asciiColumn - 2 >= start) {
        if (line.length <= asciiColumn - 2 && isHexOrSpace(start, line.length)) {
            return { end: line.length, ascii: '' };
        }
        if (line.length >= asciiColumn && line.slice(asciiColumn - 2, asciiColumn) === '  ' && isHexOrSpace(start, asciiColumn - 2)) {
            // 다른 줄과 칸이 어긋난 줄(손으로 고친 입력, 너비가 다른 dump를 이어 붙인 경우)의 글자는
            // 앞 바이트를 그린 모양과 맞을 때만 순서 판정에 쓴다.
            const ascii = line.slice(asciiColumn);
            return rendersAs(line.slice(start, asciiColumn - 2), ascii, true)
                ? { end: asciiColumn - 2, ascii, asciiStart: asciiColumn }
                : { end: asciiColumn - 2 };
        }
    }
    const firstValue = line.slice(start).search(/\S/);
    if (firstValue < 0) { return { end: line.length }; }
    const gaps = / {2,}/g;
    gaps.lastIndex = start + firstValue;
    let first: number | undefined;
    let counted = start;
    let digitsBefore = 0;
    for (let gap = gaps.exec(line); gap; gap = gaps.exec(line)) {
        for (; counted < gap.index; counted++) {
            const code = line.charCodeAt(counted);
            if (isHexCode(code)) {
                digitsBefore++;
            } else if (!isBlankCode(code)) {
                return { end: (budget && trimmedAsciiEnd(line, start, budget)) ?? first ?? line.length };
            }
        }
        first ??= gap.index;
        const runEnd = gap.index + gap[0].length;
        const asciiStart = line.length - digitsBefore / 2;
        // 공백 구간 안(또는 바로 뒤)에서 ASCII 열이 시작해야 그 사이가 모두 공백이다.
        // 그 자리의 글자가 앞 바이트를 어느 한 순서로 그린 모양과 같아야 ASCII 열이다. Hex처럼 보이는
        // ASCII(`20  ..`)를 ASCII 열 앞의 묶음으로 착각하지 않게 한다. 이 조건은 줄마다 한두 자리만 통과한다.
        if (digitsBefore % 2 === 0 && asciiStart >= gap.index + 2 && asciiStart <= runEnd
            && rendersAs(line.slice(start, gap.index), line.slice(asciiStart), false)) {
            const ascii = line.slice(asciiStart);
            const shifted = ascii.startsWith(' ') && !line.endsWith(' ');
            return shifted ? { end: (budget && trimmedAsciiEnd(line, start, budget)) ?? gap.index } : { end: gap.index, ascii, asciiStart };
        }
    }
    return { end: (budget && trimmedAsciiEnd(line, start, budget)) ?? first ?? line.length };
}

/** xxd가 한 줄에 쓰는 최대 길이(`-c 256`)보다 넉넉한 값. 아래 대조는 이보다 긴 줄에서 하지 않는다. */
const MAX_XXD_LINE = 4096;
/** ASCII 열 칸을 정할 때 살펴보는 앞쪽 주소 줄 수. */
const ASCII_COLUMN_SAMPLE_LINES = 256;
/** 한 번 읽을 때 아래 대조를 하는 최대 횟수. 다른 줄에서 ASCII 열 칸을 알면 대조는 필요 없다. */
const MAX_TRIMMED_ASCII_ATTEMPTS = 64;

/**
 * 줄 끝 공백이 잘려 ASCII 열 자리를 셀 수 없을 때, 두 칸 이상의 공백 뒤의 글자가 그 앞 Hex 바이트를
 * (적힌 순서든 묶음마다 뒤집은 순서든) ASCII로 그린 것과 같아지는 첫 자리를 Hex 영역의 끝으로 본다.
 * `xxd -e`의 오른쪽으로 맞춘 짧은 묶음을 첫 공백에서 잘라 버리지 않기 위해서다. 이렇게 찾은 줄은
 * 순서 판정에 쓰지 않는다.
 */
function trimmedAsciiEnd(line: string, start: number, budget: { attempts: number }): number | undefined {
    if (line.length > MAX_XXD_LINE || budget.attempts <= 0) { return undefined; }
    const gaps = / {2,}/g;
    gaps.lastIndex = start + Math.max(0, line.slice(start).search(/\S/));
    let counted = start;
    let digitsBefore = 0;
    let attempts = 0;
    for (let gap = gaps.exec(line); gap; gap = gaps.exec(line)) {
        for (; counted < gap.index; counted++) {
            const code = line.charCodeAt(counted);
            if (isHexCode(code)) {
                digitsBefore++;
            } else if (!isBlankCode(code)) {
                return undefined;
            }
        }
        const runEnd = gap.index + gap[0].length;
        // 잘린 ASCII 열은 바이트 수보다 길 수 없다. 이 조건은 실제 경계 바로 앞의 몇 자리만 통과하므로,
        // 글자를 그려 비교하는 일은 줄마다 몇 번으로 끝난다.
        if (digitsBefore % 2 !== 0 || line.length - runEnd > digitsBefore / 2 || line.length === runEnd) { continue; }
        if (++attempts > 2 || --budget.attempts < 0) { return undefined; }
        const shown = line.slice(runEnd).trim();
        if (shown && rendersAs(line.slice(start, gap.index), shown, true)) { return gap.index; }
    }
    // 바이트가 모두 공백(0x20)이면 ASCII 열 전체가 잘려 줄이 Hex로 끝난다. 그때는 줄 끝까지 Hex 영역이다.
    const rest = line.slice(start).trim();
    if (rest && !/[^0-9a-f\s]/i.test(rest) && --budget.attempts >= 0) {
        const tokens = rest.split(/\s+/);
        if (tokens.every(token => token.length % 2 === 0 && /^(?:20)+$/.test(token))) { return line.length; }
    }
    return undefined;
}

/**
 * Hex 영역(공백으로 나눈 묶음)의 바이트를 적힌 순서 또는 묶음마다 뒤집은 순서로 ASCII 열처럼 그렸을 때
 * `shown`과 같은지. `trimmed`면 줄 끝 공백이 잘렸을 수 있어 양쪽 끝 공백을 지우고 비교한다.
 */
function rendersAs(hexPart: string, shown: string, trimmed: boolean): boolean {
    const tokens = hexPart.trim().split(/\s+/);
    if (tokens.some(token => token.length === 0 || token.length % 2 !== 0)) { return false; }
    const pairs = tokens.map(token => token.match(/../g)!.map(pair => Number.parseInt(pair, 16)));
    const normalize = (text: string) => trimmed ? text.trim() : text;
    const target = normalize(shown);
    return normalize(xxdAscii(pairs.flat())) === target || normalize(xxdAscii(pairs.flatMap(group => [...group].reverse()))) === target;
}

/** xxd가 ASCII 열에 쓰는 모양: 출력할 수 있는 ASCII는 그 글자, 나머지는 `.`. */
function xxdAscii(bytes: readonly number[]): string {
    return bytes.map(byte => byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.').join('');
}

/** C 주석을 지우고, 중괄호가 있으면 첫 `{`와 마지막 `}` 사이만 남긴다. */
function stripCSyntax(text: string): { text: string; cArray: boolean } {
    const result = stripComments(text);
    const open = result.indexOf('{');
    const close = result.lastIndexOf('}');
    if (open < 0 || close <= open) { return { text: result, cArray: false }; }
    return { text: blankText(result.slice(0, open + 1)) + result.slice(open + 1, close) + blankText(result.slice(close)), cArray: true };
}

export function parseHexClipboardText(input: string, maxBytes: number): HexClipboardParseResult {
    // dump 형식은 바이트당 4~5글자를 쓴다. 바이트로 환산하기 전에도 입력 길이를 제한한다.
    if (input.length > maxBytes * 8) { return { ok: false, reason: 'too-large' }; }
    const normalized = input.replace(/\r\n?/g, '\n');
    // dump의 ASCII 열에는 `{`·`}`·`/*`·`//`가 나올 수 있다. 주소가 붙은 dump 줄이 있으면 C 문법으로
    // 보지 않아야 그 글자를 배열·주석으로 오인해 Hex 영역을 지우지 않는다.
    // 원본 줄이 dump 모양이고 그 줄의 주소가 주석에 덮이지 않았을 때만 dump로 본다. C 배열의 블록 주석
    // 안에 `0010: header`처럼 주소 모양의 줄이 있어도 dump가 아니고, 반대로 ASCII 열의 `//`가 줄 끝을
    // 주석처럼 덮어도 주소로 시작하는 dump 줄은 그대로 dump다.
    const rawLines = normalized.split('\n');
    const commentFree = stripComments(normalized).split('\n');
    const addressKept = (index: number) => {
        const address = /^\s*(?:0x)?[0-9a-f]+/i.exec(rawLines[index]);
        return !!address && commentFree[index].startsWith(address[0]);
    };
    const dump = rawLines.some((line, index) => addressKept(index) && (
        (HEXDUMP_LINE.test(line) && HEXDUMP_ASCII.test(line))
        || XXD_LINE.test(line)
        || (COLON_ADDRESS.test(line) && !/[{}]|\/[*/]/.test(line.slice(0, line.indexOf(':'))))));
    const { text, cArray } = dump ? { text: normalized, cArray: false } : stripCSyntax(normalized);
    const lines = text.split('\n');

    // 한 줄이라도 형식의 표지가 있으면 텍스트 전체를 그 형식으로 읽는다. hexdump -C의
    // 마지막 줄은 주소만 있어 줄마다 따로 판단하면 그 주소를 데이터로 읽게 된다.
    let format: HexClipboardFormat = cArray ? 'cArray' : 'hex';
    if (!cArray) {
        if (lines.some(line => HEXDUMP_LINE.test(line) && HEXDUMP_ASCII.test(line))) {
            format = 'hexdump';
        } else if (lines.some(line => XXD_LINE.test(line) && / {2}\S/.test(line.replace(XXD_LINE, '')))) {
            format = 'xxd';
        } else if (lines.some(line => COLON_ADDRESS.test(line))) {
            format = 'memory';
        }
    }

    const tokenSizes: number[] = [];
    const digits: string[] = [];
    let digitCount = 0;
    let lineStart = 0;
    // `hexdump -C`와 `xxd -a`는 앞 줄과 같은 줄들을 `*` 한 줄로 줄인다. 다음 주소 줄을 보고
    // 몇 줄을 줄였는지 계산해 앞 줄을 그만큼 되풀이한다.
    // 주소는 16자리까지 오므로 Number의 정밀도를 넘을 수 있어 BigInt로 계산한다.
    let previousLine: { address: bigint; firstToken: number; tokenCount: number; byteCount: number } | undefined;
    let repeatAt: number | undefined;
    const badRepeat = (at: number): HexClipboardParseResult => ({ ok: false, reason: 'bad-repeat', ...positionAt(normalized, at) });
    // xxd 줄의 ASCII 열. 파일 순서의 바이트를 보여 주므로 묶음이 적힌 순서인지 `xxd -e`의 값인지 가린다.
    const asciiColumns: Array<{ firstToken: number; tokenCount: number; ascii: string }> = [];
    // 줄마다 따로 찾은 ASCII 열 시작 칸 중 가장 많은 것을 dump 전체의 칸으로 쓴다. 공백으로 시작하는
    // ASCII는 줄 끝이 잘려 밀렸을 수도 있어 세지 않는다.
    let asciiColumn: number | undefined;
    const trimmedBudget = { attempts: MAX_TRIMMED_ASCII_ATTEMPTS };
    if (format === 'xxd') {
        // xxd는 모든 줄의 ASCII 열이 같은 칸이므로 앞쪽 줄만 세어도 된다.
        const counts = new Map<number, number>();
        let sampled = 0;
        for (const line of lines) {
            const addressMatch = COLON_ADDRESS.exec(line);
            if (!addressMatch) { continue; }
            if (++sampled > ASCII_COLUMN_SAMPLE_LINES) { break; }
            const found = splitXxdLine(line, addressMatch[0].length);
            if (found.asciiStart !== undefined && found.ascii && !found.ascii.startsWith(' ')) {
                counts.set(found.asciiStart, (counts.get(found.asciiStart) ?? 0) + 1);
            }
        }
        let best = 0;
        for (const [column, count] of counts) {
            if (count > best) { best = count; asciiColumn = column; }
        }
    }
    for (const line of lines) {
        let start = 0;
        let end = line.length;
        let address: bigint | undefined;
        let ascii: string | undefined;
        if ((format === 'hexdump' || format === 'xxd') && line.trim() === '*') {
            const at = lineStart + line.indexOf('*');
            if (!previousLine || repeatAt !== undefined) { return badRepeat(at); }
            repeatAt = at;
            lineStart += line.length + 1;
            continue;
        }
        if (format === 'hexdump') {
            const ascii = HEXDUMP_ASCII.exec(line);
            if (ascii) { end = ascii.index; }
            // 줄 첫 토큰은 주소다. 마지막 줄처럼 주소만 있는 줄은 건너뛴다.
            const addressMatch = /^\s*([0-9a-f]+)/i.exec(line);
            if (addressMatch) {
                start = addressMatch[0].length;
                address = BigInt(`0x${addressMatch[1]}`);
            }
        } else if (format === 'xxd' || format === 'memory') {
            const addressMatch = COLON_ADDRESS.exec(line);
            if (addressMatch) {
                start = addressMatch[0].length;
                if (format === 'xxd') { address = BigInt(`0x${addressMatch[1] ?? addressMatch[2]}`); }
                // 주소가 붙은 줄의 ASCII 열은 두 칸 이상의 공백 뒤에 온다. xxd는 구조가
                // 정해져 있어 항상 자른다. 다른 메모리 창은 열을 두 칸으로 띄우기도 하므로,
                // 그 뒤에 Hex로 읽을 수 없는 글자가 있을 때만 ASCII 열로 보고 자른다.
                // gdb처럼 탭으로 값을 나누는 형식은 영향받지 않는다.
                if (format === 'xxd') {
                    ({ end, ascii } = splitXxdLine(line, start, asciiColumn, trimmedBudget));
                } else {
                    const rest = line.slice(start);
                    const firstValue = rest.search(/\S/);
                    if (firstValue >= 0) {
                        const gap = rest.slice(firstValue).search(/ {2,}/);
                        const gapAt = start + firstValue + gap;
                        if (gap >= 0 && /[^0-9a-fx\s,;]/i.test(line.slice(gapAt))) {
                            end = gapAt;
                        }
                    }
                }
            }
        }

        if (repeatAt !== undefined && address !== undefined && previousLine) {
            const skipped = address - (previousLine.address + BigInt(previousLine.byteCount));
            // 도구는 한 줄 이상을 줄일 때만 `*`를 쓴다. 0줄이거나 줄 단위가 아니면 앞뒤 줄이 맞지 않는다.
            if (skipped <= 0n || skipped % BigInt(previousLine.byteCount) !== 0n) { return badRepeat(repeatAt); }
            if (skipped > BigInt(maxBytes) || digitCount + Number(skipped) * 2 > maxBytes * 2) { return { ok: false, reason: 'too-large' }; }
            const gap = Number(skipped);
            const tokens = digits.slice(previousLine.firstToken, previousLine.firstToken + previousLine.tokenCount);
            const sizes = tokenSizes.slice(previousLine.firstToken, previousLine.firstToken + previousLine.tokenCount);
            for (let copy = 0; copy < gap / previousLine.byteCount; copy++) {
                digits.push(...tokens);
                tokenSizes.push(...sizes);
            }
            digitCount += gap * 2;
            repeatAt = undefined;
        }
        const lineFirstToken = digits.length;
        const lineDigits = digitCount;

        const area = line.slice(start, end);
        let index = 0;
        while (index < area.length) {
            const ch = area[index];
            if (/[\s,;]/.test(ch) || (format !== 'hexdump' && /[\-_:]/.test(ch))) {
                index++;
                continue;
            }
            const tokenStart = index;
            const prefixed = ch === '0' && (area[index + 1] === 'x' || area[index + 1] === 'X');
            if (prefixed) { index += 2; }
            const digitsStart = index;
            while (index < area.length && /[0-9a-f]/i.test(area[index])) { index++; }
            let token = area.slice(digitsStart, index);
            // C 정수 접미사(`0x08u`, `0xFFUL`)는 0x로 시작한 값에만 허용한다.
            if (prefixed) {
                while (index < area.length && /[ul]/i.test(area[index])) { index++; }
            }
            const next = area[index];
            const errorAt = (reason: HexClipboardErrorReason, at: number): HexClipboardParseResult => ({
                ok: false, reason, ...positionAt(normalized, lineStart + start + at),
            });
            if (next !== undefined && !/[\s,;]/.test(next) && !(format !== 'hexdump' && /[\-_:]/.test(next))) {
                return errorAt('invalid-character', index);
            }
            if (token.length === 0) {
                return errorAt(prefixed ? 'missing-byte' : 'invalid-character', tokenStart);
            }
            if (token.length % 2 !== 0) {
                if (!prefixed) { return errorAt('odd-digits', tokenStart); }
                token = `0${token}`;
            }
            digitCount += token.length;
            if (digitCount > maxBytes * 2) { return { ok: false, reason: 'too-large' }; }
            digits.push(token);
            tokenSizes.push(token.length / 2);
        }
        // `*` 다음에는 주소 줄이 와야 한다. 일부만 잘라 복사해 주소 없는 줄이 끼면 위치를 알 수 없다.
        if (repeatAt !== undefined && digits.length > lineFirstToken) { return badRepeat(repeatAt); }
        if (ascii !== undefined && digits.length > lineFirstToken) {
            asciiColumns.push({ firstToken: lineFirstToken, tokenCount: digits.length - lineFirstToken, ascii });
        }
        if (address !== undefined && digits.length > lineFirstToken) {
            previousLine = {
                address, firstToken: lineFirstToken, tokenCount: digits.length - lineFirstToken,
                byteCount: (digitCount - lineDigits) / 2,
            };
        }
        lineStart += line.length + 1;
    }
    // 끝 주소 줄 없이 `*`로 끝나면 줄인 바이트 수를 알 수 없다.
    if (repeatAt !== undefined) { return badRepeat(repeatAt); }

    if (digitCount === 0) { return { ok: false, reason: 'empty' }; }
    const bytes = new Uint8Array(digitCount / 2);
    let offset = 0;
    for (const token of digits) {
        for (let i = 0; i < token.length; i += 2) {
            bytes[offset++] = Number.parseInt(token.slice(i, i + 2), 16);
        }
    }
    const singleBytes = tokenSizes.every(size => size === 1);
    const genericFixed = singleBytes || tokenSizes.some(size => size > MAX_VALUE_TOKEN_BYTES);
    // xxd는 묶음 크기와 관계없이 판정한다(`xxd -e -g 16`도 있다). 잘린 줄 끝 공백은 양쪽에서 지우고 비교한다.
    if (format === 'xxd' && !singleBytes) {
        // 줄마다 ASCII 열이 적힌 순서와 맞는지, 묶음마다 뒤집은 순서와 맞는지 본다. 한쪽만 맞는
        // 줄이 있고 반대쪽만 맞는 줄이 없으면 그 순서로 정한다. 모두 `.`처럼 가릴 수 없으면 묻는다.
        let written = 0;
        let little = 0;
        let offset = 0;
        let token = 0;
        for (const column of asciiColumns) {
            for (; token < column.firstToken; token++) { offset += tokenSizes[token]; }
            const sizes = tokenSizes.slice(column.firstToken, column.firstToken + column.tokenCount);
            const length = sizes.reduce((sum, size) => sum + size, 0);
            const lineBytes = bytes.subarray(offset, offset + length);
            const shown = column.ascii.replace(/ +$/, '');
            const asWritten = xxdAscii(Array.from(lineBytes)).replace(/ +$/, '') === shown;
            const reversed = xxdAscii(Array.from(toLittleEndianTokens(lineBytes, sizes))).replace(/ +$/, '') === shown;
            if (asWritten && !reversed) { written++; }
            if (reversed && !asWritten) { little++; }
        }
        if (little > 0 && written === 0) {
            return { ok: true, format: 'xxdLittleEndian', bytes: toLittleEndianTokens(bytes, tokenSizes), tokenSizes, orderFixed: true };
        }
        return { ok: true, format, bytes, tokenSizes, orderFixed: written > 0 && little === 0 };
    }
    const orderFixed = format === 'xxd' || format === 'hexdump' || genericFixed;
    return { ok: true, format, bytes, tokenSizes, orderFixed };
}

/** 각 토큰을 Little Endian 값으로 보고 토큰 안의 바이트 순서를 뒤집는다. */
export function toLittleEndianTokens(bytes: Uint8Array, tokenSizes: readonly number[]): Uint8Array {
    const result = new Uint8Array(bytes.length);
    let offset = 0;
    for (const size of tokenSizes) {
        for (let i = 0; i < size; i++) {
            result[offset + i] = bytes[offset + size - 1 - i];
        }
        offset += size;
    }
    return result;
}

/**
 * 붙여넣은 글자와 같은 모양으로 보이는 표시 단위. 모든 토큰이 같은 크기(마지막 토큰만
 * 짧을 수 있다)이고 Hex Viewer 단위(2·4·8)면 그 크기, 아니면 1이다.
 */
export function uniformTokenUnit(tokenSizes: readonly number[]): 1 | 2 | 4 | 8 {
    const first = tokenSizes[0];
    if (first !== 2 && first !== 4 && first !== 8) { return 1; }
    const lastIndex = tokenSizes.length - 1;
    const uniform = tokenSizes.every((size, index) => size === first || (index === lastIndex && size < first));
    return uniform ? first : 1;
}
