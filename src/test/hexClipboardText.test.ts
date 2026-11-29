import * as assert from 'assert';
import { spawnSync } from 'child_process';
import { parseHexClipboardText, toLittleEndianTokens, uniformTokenUnit } from '../hexClipboardText';

const MAX = 1024;

function hex(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('hex').toUpperCase();
}

function parseOk(text: string) {
    const result = parseHexClipboardText(text, MAX);
    assert.ok(result.ok, `${JSON.stringify(text)} → ${JSON.stringify(result)}`);
    return result;
}

suite('클립보드 텍스트를 바이트로 읽기', () => {
    test('TaskHub 표시값처럼 여러 바이트로 묶인 값은 적힌 순서와 토큰 크기를 돌려주고 순서를 고르게 한다', () => {
        const result = parseOk('20000008 08000101');
        assert.strictEqual(result.format, 'hex');
        assert.strictEqual(hex(result.bytes), '2000000808000101');
        assert.deepStrictEqual(result.tokenSizes, [4, 4]);
        assert.strictEqual(result.orderFixed, false);
        assert.strictEqual(hex(toLittleEndianTokens(result.bytes, result.tokenSizes)), '0800002001010008');
        assert.strictEqual(uniformTokenUnit(result.tokenSizes), 4);

        // 선택이 단위 중간에서 끝나 마지막 값만 짧아도 같은 단위로 본다.
        const partial = parseOk('14131211 15');
        assert.strictEqual(hex(toLittleEndianTokens(partial.bytes, partial.tokenSizes)), '1112131415');
        assert.strictEqual(uniformTokenUnit(partial.tokenSizes), 4);
        assert.strictEqual(uniformTokenUnit(parseOk('1211 13121110').tokenSizes), 1);
    });

    test('바이트 목록·구분자·C 배열은 적힌 순서로 읽고 순서를 묻지 않는다', () => {
        for (const text of [
            '08 00 00 20',
            '08,00,00,20',
            '08:00:00:20',
            '08-00-00-20',
            '0x08, 0x00, 0x0, 0x20',
            'static const uint8_t data[] = {\n    0x08, 0x00, // SP\n    0x00u, 0x20 /* top */\n};',
        ]) {
            const result = parseOk(text);
            assert.strictEqual(hex(result.bytes), '08000020', text);
            assert.strictEqual(result.orderFixed, true, text);
        }
        assert.strictEqual(parseOk('{ 0x08, 0x20 };').format, 'cArray');
        // 값으로 볼 수 없는 긴 연속 Hex는 바이트열이다.
        assert.strictEqual(parseOk('080000200101000801').orderFixed, true);
    });

    test('xxd는 주소와 ASCII 열을 걸러 내고, ASCII 열의 Hex처럼 보이는 글자를 바이트로 읽지 않는다', () => {
        const result = parseOk([
            '00000000: 0800 0020 0101 0008 0102 0008 0103 0008  ... ............',
            '00000010: 0001 0203 0405 0607 0809 0a0b 0c0d 0e0f  ................',
            '00000020: 5461 736b 4875 6220 4865 7820 436f 7079  TaskHub Hex Copy',
            '00000030: cafe babe                                cafe',
        ].join('\n'));
        assert.strictEqual(result.format, 'xxd');
        assert.strictEqual(result.bytes.length, 52);
        assert.strictEqual(hex(result.bytes.subarray(0, 4)), '08000020');
        assert.strictEqual(hex(result.bytes.subarray(32, 36)), '5461736B');
        assert.strictEqual(hex(result.bytes.subarray(48)), 'CAFEBABE');
        assert.strictEqual(result.orderFixed, true, 'xxd의 묶음은 값이 아니라 적힌 바이트 순서다');
    });

    test('xxd -e의 Little Endian 묶음은 ASCII 열로 알아보고 파일 순서의 바이트로 바꾼다', () => {
        const file = '0800002001010008' + Buffer.from('TaskHub!ABCDEFGHxyz').toString('hex').toUpperCase();
        // xxd -e: 4-byte groups as little-endian values; the short last group is right-aligned.
        const groups4 = parseOk([
            '00000000: 20000008 08000101 6b736154 21627548  ... ....TaskHub!',
            '00000010: 44434241 48474645   7a7978           ABCDEFGHxyz',
        ].join('\n'));
        assert.strictEqual(groups4.format, 'xxdLittleEndian');
        assert.strictEqual(groups4.orderFixed, true);
        assert.strictEqual(hex(groups4.bytes), file);
        assert.deepStrictEqual(groups4.tokenSizes, [4, 4, 4, 4, 4, 4, 3]);
        // -e -g 2 and -e -g 8.
        assert.strictEqual(hex(parseOk([
            '00000000: 0008 2000 0101 0800 6154 6b73 7548 2162  ... ....TaskHub!',
            '00000010: 4241 4443 4645 4847 7978   7a            ABCDEFGHxyz',
        ].join('\n')).bytes), file);
        assert.strictEqual(hex(parseOk([
            '00000000: 0800010120000008 216275486b736154  ... ....TaskHub!',
            '00000010: 4847464544434241           7a7978  ABCDEFGHxyz',
        ].join('\n')).bytes), file);
        // A plain xxd line of the same bytes stays as written.
        const plain = parseOk('00000000: 0800 0020 0101 0008 5461 736b 4875 6221  ... ....TaskHub!');
        assert.strictEqual(plain.format, 'xxd');
        assert.strictEqual(plain.orderFixed, true);
        assert.strictEqual(hex(plain.bytes), file.slice(0, 32));

        // When the ASCII column cannot tell (all dots, or trimmed away), multi-byte groups ask for the order.
        const unknown = parseOk('00000000: 00000102 00000304  ........');
        assert.strictEqual(unknown.format, 'xxd');
        assert.strictEqual(unknown.orderFixed, false);
        assert.strictEqual(hex(unknown.bytes), '0000010200000304');
        assert.strictEqual(parseOk('00000000: 0001 0203  ....').orderFixed, false);
        // Single-byte groups (xxd -g 1) have no order to choose.
        assert.strictEqual(parseOk('00000000: 01 02 03 04  ....').orderFixed, true);
    });

    test('xxd의 줄 끝 공백이 잘려도 xxd -e로 잘못 보지 않고, 다른 줄의 ASCII 열 칸으로 짧은 묶음을 살린다', () => {
        // printf 'A ' | xxd, with the trailing space of the ASCII column trimmed: never guessed as xxd -e.
        const trimmed = parseOk('00000000: 4120' + ' '.repeat(37) + 'A');
        assert.strictEqual(trimmed.format, 'xxd');
        assert.strictEqual(hex(trimmed.bytes), '4120');
        assert.strictEqual(parseOk('00000000: 8020 8020' + ' '.repeat(32) + '. .').format, 'xxd');
        // With a full line above, its ASCII column position settles a trimmed last line too.
        const twoLines = parseOk([
            '00000000: 5461 736b 4875 6221 4142 4344 4546 4748  TaskHub!ABCDEFGH',
            '00000010: 4120                                     A',
        ].join('\n'));
        assert.strictEqual(twoLines.format, 'xxd');
        assert.strictEqual(twoLines.orderFixed, true);
        assert.strictEqual(hex(twoLines.bytes.subarray(16)), '4120');
        // xxd -e: the right-aligned short group survives a trimmed ASCII column.
        const eTrimmed = parseOk([
            '00000000: 6b736154 21627548 44434241 48474645  TaskHub!ABCDEFGH',
            '00000010: 41000080       20                    ...A',
        ].join('\n'));
        assert.strictEqual(eTrimmed.format, 'xxdLittleEndian');
        assert.strictEqual(hex(eTrimmed.bytes.subarray(16)), '8000004120');
    });

    test('xxd의 줄마다 판정이 엇갈리면 묻고, xxd -e -g 16과 xxd -a -e의 반복 줄도 파일 순서로 읽는다', () => {
        const mixed = parseOk([
            '00000000: 5461 736b 4875 6221 4142 4344 4546 4748  TaskHub!ABCDEFGH',
            '00000010: 6154 6b73 7548 2162 4241 4443 4645 4847  TaskHub!ABCDEFGH',
        ].join('\n'));
        assert.strictEqual(mixed.format, 'xxd');
        assert.strictEqual(mixed.orderFixed, false);

        const g16 = parseOk('00000000: 4847464544434241216275486b736154  TaskHub!ABCDEFGH');
        assert.strictEqual(g16.format, 'xxdLittleEndian');
        assert.strictEqual(Buffer.from(g16.bytes).toString('latin1'), 'TaskHub!ABCDEFGH');

        // xxd -a -e output, fixed here so systems without xxd (Windows CI) check it too.
        const repeated = parseOk([
            '00000000: 41414141 41414141 6b736154 00627548  AAAAAAAATaskHub.',
            '00000010: 00000000 00000000 00000000 00000000  ................',
            '*',
            '00000040: 00000000 03020100                    ........',
        ].join('\n'));
        assert.strictEqual(repeated.format, 'xxdLittleEndian');
        assert.strictEqual(hex(repeated.bytes),
            '41'.repeat(8) + Buffer.from('TaskHub').toString('hex').toUpperCase() + '00' + '00'.repeat(48) + '0000000000010203');
    });

    test('dump의 ASCII 열에 나온 중괄호·주석·| 기호는 C 배열이나 다른 dump 형식으로 오인하지 않는다', () => {
        const braces = parseOk([
            '00000000: 7b30 7820 2f2a 2a2f 7d2f 2f41 4142 4344  {0x /**/}//AABCD',
            '00000010: 0102                                     ..',
        ].join('\n'));
        assert.strictEqual(braces.format, 'xxd');
        assert.strictEqual(hex(braces.bytes), '7B3078202F2A2A2F7D2F2F41414243440102');
        const pipes = parseOk('00000000: 2020 7c41 7c41 4142 4344 4546 4748 494a  ""|A|AABCDEFGHIJ'.replace('""', '  '));
        assert.strictEqual(pipes.format, 'xxd');
        assert.strictEqual(pipes.bytes.length, 16);
        const hexdump = parseOk('00000000  7b 7d 2f 2a 2a 2f 2f 2f  41 42 43 44 45 46 47 48  |{}/**///ABCDEFGH|\n00000010');
        assert.strictEqual(hexdump.format, 'hexdump');
        assert.strictEqual(Buffer.from(hexdump.bytes).toString('latin1'), '{}/**///ABCDEFGH');
    });

    test('ASCII 열 끝이 잘린 한 줄 xxd -e도 오른쪽으로 맞춘 짧은 묶음을 잃지 않는다', () => {
        // printf 'AB' | xxd -e: the only group is right-aligned after the colon.
        const single = parseOk('00000000:     4241                             AB');
        assert.strictEqual(single.format, 'xxdLittleEndian');
        assert.strictEqual(hex(single.bytes), '4142');
        // Trailing spaces trimmed from every line, so no ASCII column position is known.
        const trimmed = parseOk('00000000: 20207e41 20004100 7e800080     2020  A~  .A. ...~');
        assert.strictEqual(trimmed.bytes.length, 14);
        assert.strictEqual(hex(trimmed.bytes.subarray(12)), '2020');
        // Every byte a space: the whole ASCII column was trimmed.
        assert.strictEqual(parseOk('00000000: 20202020       20').bytes.length, 5);
    });

    test('리뷰 재현: 같은 글자가 되는 xxd -e와 xxd -g4는 순서를 묻고, ASCII 열의 {ab}는 C 배열로 읽지 않는다', () => {
        // xxd -e of 01 02 03 04 and xxd -g4 of 04 03 02 01 print the same text, so neither order may be assumed.
        const same = '00000000: 04030201                             ....';
        const ambiguous = parseOk(same);
        assert.strictEqual(ambiguous.format, 'xxd');
        assert.strictEqual(ambiguous.orderFixed, false);
        assert.strictEqual(hex(ambiguous.bytes), '04030201');
        assert.strictEqual(hex(toLittleEndianTokens(ambiguous.bytes, ambiguous.tokenSizes)), '01020304');
        // A 4-byte file `{ab}`: its ASCII column must not turn the dump into a C array.
        const xxdBraces = '00000000: 7b61 627d                                {ab}';
        const hexdumpBraces = '00000000  7b 61 62 7d                                       |{ab}|\n00000004';
        assert.deepStrictEqual([parseOk(xxdBraces).format, hex(parseOk(xxdBraces).bytes)], ['xxd', '7B61627D']);
        assert.deepStrictEqual([parseOk(hexdumpBraces).format, hex(parseOk(hexdumpBraces).bytes)], ['hexdump', '7B61627D']);

        // The same with the installed tools, so the fixed strings above stay faithful to them.
        const run = (tool: string, args: string[], input: Buffer) => {
            const result = spawnSync(tool, args, { input, encoding: 'utf8' });
            return result.error || result.status !== 0 ? undefined : result.stdout;
        };
        const fromE = run('xxd', ['-e'], Buffer.from([1, 2, 3, 4]));
        const fromG4 = run('xxd', ['-g4'], Buffer.from([4, 3, 2, 1]));
        if (fromE !== undefined && fromG4 !== undefined) {
            assert.strictEqual(fromE, fromG4);
            assert.strictEqual(fromE.trimEnd(), same);
            assert.strictEqual(parseOk(fromE).orderFixed, false);
        }
        const xxdReal = run('xxd', [], Buffer.from('{ab}'));
        if (xxdReal !== undefined) { assert.strictEqual(hex(parseOk(xxdReal).bytes), '7B61627D'); }
        const hexdumpReal = run('hexdump', ['-C'], Buffer.from('{ab}'));
        if (hexdumpReal !== undefined) { assert.strictEqual(hex(parseOk(hexdumpReal).bytes), '7B61627D'); }
    });

    test('C 배열의 블록 주석 안에 있는 주소 모양의 줄은 dump로 보지 않고, 칸이 어긋난 xxd 줄은 순서 판정에 쓰지 않는다', () => {
        const header = parseOk('/*\n   0010: header table\n */\nconst uint8_t a[] = { 0x01, 0x02 };');
        assert.deepStrictEqual([header.format, hex(header.bytes)], ['cArray', '0102']);
        const layout = parseOk('/* layout\n0x0800: vector table\n*/\nuint8_t a[] = { 0xde, 0xad };');
        assert.deepStrictEqual([layout.format, hex(layout.bytes)], ['cArray', 'DEAD']);
        // A dump that really has /* … */ in its ASCII column still reads as a dump.
        const commented = parseOk([
            '00000000: 2f2a 4142 4344 4546 4748 494a 4b4c 4d4e  /*ABCDEFGHIJKLMN',
            '00000010: 2a2f 0102                                */..',
        ].join('\n'));
        assert.deepStrictEqual([commented.format, hex(commented.bytes)],
            ['xxd', '2F2A4142434445464748494A4B4C4D4E2A2F0102']);
        // A line shifted by one column against the others: ` A` matches the reversed `41 20` only by accident.
        const shifted = parseOk([
            '00000000: 5461 736b 4875 6221 4142 4344 4546 4748  TaskHub!ABCDEFGH',
            '00000010: 4120                                      A',
        ].join('\n'));
        assert.strictEqual(shifted.format, 'xxd');
        assert.strictEqual(hex(shifted.bytes.subarray(16)), '4120');
    });

    test('아주 긴 xxd 한 줄도 길이에 비례하는 시간에 읽는다', function () {
        this.timeout(10_000);
        const started = Date.now();
        const result = parseHexClipboardText('00000000: ' + '00  '.repeat(200_000) + 'x', 1024 * 1024);
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 1500, `took ${elapsed} ms: ${JSON.stringify(result).slice(0, 100)}`);
        // Many xxd-width lines that never show an ASCII column position: the trimmed-column fallback stays bounded.
        const line = '00000000: ' + '00 00  '.repeat(570) + 'x';
        const many = Array.from({ length: Math.floor(8 * 1024 * 1024 / line.length) }, () => line).join('\n');
        const manyStarted = Date.now();
        parseHexClipboardText(many, 1024 * 1024);
        assert.ok(Date.now() - manyStarted < 3000, `took ${Date.now() - manyStarted} ms`);
    });

    test('hexdump -C는 가운데 두 칸 공백을 지나 읽고, ASCII 열과 주소만 있는 마지막 줄은 건너뛴다', () => {
        const result = parseOk([
            '00000000  08 00 00 20 01 01 00 08  01 02 00 08 01 03 00 08  |... ............|',
            '00000010  00 01 02 03 04 05 06 07  08 09 0a 0b 0c 0d 0e 0f  |................|',
            '00000020  54 61 73 6b 48 75 62 20                           |TaskHub |',
            '00000028',
        ].join('\r\n'));
        assert.strictEqual(result.format, 'hexdump');
        assert.strictEqual(result.bytes.length, 40);
        assert.strictEqual(hex(result.bytes.subarray(8, 12)), '01020008');
        assert.strictEqual(hex(result.bytes.subarray(32)), '5461736B48756220');
    });

    test('hexdump -C와 xxd -a가 *로 줄인 반복 줄은 앞뒤 주소로 몇 줄인지 계산해 되살린다', () => {
        const repeated = parseOk([
            '00000000  41 41 41 41 41 41 41 41  41 41 41 41 41 41 41 41  |AAAAAAAAAAAAAAAA|',
            '*',
            '00000030  62 63 64                                          |bcd|',
            '00000033',
        ].join('\n'));
        assert.strictEqual(hex(repeated.bytes), '41'.repeat(48) + '626364');
        assert.strictEqual(repeated.tokenSizes.length, 51);
        // A run that reaches the end: only the final address tells how long it was.
        assert.strictEqual(hex(parseOk('00000000  00 00 00 00 00 00 00 00  00 00 00 00 00 00 00 00  |................|\n*\n00000040').bytes),
            '00'.repeat(64));
        const xxd = parseOk([
            '00000000: 0000 0000 0000 0000 0000 0000 0000 0000  ................',
            '*',
            '00000030: 0000 0000 0000 0000 0000 0000 0000 cafe  ................',
        ].join('\n'));
        assert.strictEqual(hex(xxd.bytes), '00'.repeat(62) + 'CAFE');
        // An all-dot ASCII column cannot tell plain xxd from xxd -e -g 2, so the order is asked.
        assert.strictEqual(xxd.orderFixed, false);
        // 16-digit addresses (xxd -o) exceed Number precision; the skipped row count must still be exact.
        const high = parseOk([
            'ffffffff80000000: 4142 4344 4546 4748 494a 4b4c 4d4e 4f50  ABCDEFGHIJKLMNOP',
            'ffffffff80000010: 0000 0000 0000 0000 0000 0000 0000 0000  ................',
            '*',
            'ffffffff80000050: 0102 03                                  ...',
        ].join('\n'));
        assert.strictEqual(hex(high.bytes), '4142434445464748494A4B4C4D4E4F50' + '00'.repeat(64) + '010203');
        // xxd -c 8: the repeated row is the previous row's width, not 16.
        assert.strictEqual(hex(parseOk('00000000: 0000 0000 0000 0000  ........\n*\n00000018: ff                   .').bytes),
            '00'.repeat(24) + 'FF');

        // The tools themselves, where installed (macOS, most Linux): compare with the bytes they were given.
        const input = Buffer.concat([Buffer.alloc(40, 0x41), Buffer.from('TaskHub'), Buffer.alloc(70), Buffer.from([1, 2, 3])]);
        for (const [tool, args] of [['hexdump', ['-C']], ['xxd', ['-a']], ['xxd', ['-a', '-e']], ['xxd', ['-a', '-e', '-g', '2']],
            ['xxd', ['-a', '-e', '-g', '8']]] as const) {
            const run = spawnSync(tool, [...args], { input, encoding: 'utf8' });
            if (run.error || run.status !== 0) { continue; }
            const label = `${tool} ${args.join(' ')}`;
            assert.ok(run.stdout.includes('\n*\n'), `${label} collapsed a run:\n${run.stdout}`);
            const parsed = parseOk(run.stdout);
            assert.strictEqual(hex(parsed.bytes), input.toString('hex').toUpperCase(), label);
            assert.strictEqual(parsed.format, (args as readonly string[]).includes('-e') ? 'xxdLittleEndian' : tool === 'xxd' ? 'xxd' : 'hexdump', label);
        }
    });

    test('줄인 바이트 수를 알 수 없는 반복 줄은 그 줄 위치와 함께 거부한다', () => {
        const row = '00000000  41 41 41 41 41 41 41 41  41 41 41 41 41 41 41 41  |AAAAAAAAAAAAAAAA|';
        for (const [text, line] of [
            [`${row}\n*`, 2],                                  // no closing address
            [`*\n${row}\n00000010`, 1],                        // nothing to repeat
            [`${row}\n*\n00000018`, 2],                        // not a whole number of rows
            [`${row}\n*\n*\n00000030`, 3],                    // a second * without an address between
            [`00000010  41  |A|\n*\n00000000`, 2],            // address goes backwards
            [`${row}\n*\n00000010  42  |B|`, 2],               // a * standing for zero rows
            [`${row}\n*\n42 42\n00000030`, 2],                // a data line without an address before the next address
        ] as const) {
            assert.deepStrictEqual(parseHexClipboardText(text, MAX), { ok: false, reason: 'bad-repeat', line, column: 1 }, text);
        }
        assert.deepStrictEqual(parseHexClipboardText(`${row}\n*\n00100000`, MAX), { ok: false, reason: 'too-large' });
        assert.deepStrictEqual(parseHexClipboardText(`${row}\n*\nffffffffffffff00`, MAX), { ok: false, reason: 'too-large' });
        // Outside dumps a * stays an invalid character.
        assert.strictEqual((parseHexClipboardText('08 00\n*\n20', MAX) as { reason: string }).reason, 'invalid-character');
    });

    test('주석이 많은 C 배열도 입력 길이에 비례하는 시간에 읽는다', function () {
        this.timeout(10_000);
        const lines = 60_000;
        const text = 'const uint8_t data[] = {\n' + Array.from({ length: lines }, (_, i) => `0x${(i & 0xff).toString(16).padStart(2, '0')}, // byte ${i}`).join('\n') + '\n};';
        const started = Date.now();
        const result = parseHexClipboardText(text, 1024 * 1024);
        const elapsed = Date.now() - started;
        assert.ok(result.ok && result.format === 'cArray' && result.bytes.length === lines, JSON.stringify(result).slice(0, 200));
        assert.ok(elapsed < 1500, `${lines} commented lines took ${elapsed} ms`);
        // Unclosed /* are left in place (and reported), without rescanning to the end for each one.
        const unclosed = '{ ' + '/* 0x01, '.repeat(100_000);
        const unclosedStarted = Date.now();
        assert.strictEqual((parseHexClipboardText(unclosed, 1024 * 1024) as { reason: string }).reason, 'invalid-character');
        assert.ok(Date.now() - unclosedStarted < 1500, `unclosed comments took ${Date.now() - unclosedStarted} ms`);
        assert.strictEqual(hex(parseOk('{ 0x01, /* 0x02 */ 0x03 // 0x04\n, 0x05 } /* trailing').bytes), '010305');
        // Comments and the text outside the braces still keep error positions on the original line and column.
        assert.deepStrictEqual(parseHexClipboardText('/* a */ x = { 0x08, /* b */ 0xZZ };', MAX),
            { ok: false, reason: 'invalid-character', line: 1, column: 31 });
    });

    test('디버거·gdb 메모리 창은 주소를 걸러 내고 ASCII 열이 있을 때만 자른다', () => {
        const gdb = parseOk('0x20000000 <buffer>:\t0x20000008\t0x08000101\n0x20000008 <buffer+8>:\t0x08000201\t0x08000301');
        assert.strictEqual(gdb.format, 'memory');
        assert.deepStrictEqual(gdb.tokenSizes, [4, 4, 4, 4]);
        assert.strictEqual(gdb.orderFixed, false);
        assert.strictEqual(hex(toLittleEndianTokens(gdb.bytes, gdb.tokenSizes)).slice(0, 16), '0800002001010008');

        assert.strictEqual(hex(parseOk('0x20000000: 08 00 00 20  01 01 00 08').bytes), '0800002001010008',
            '두 칸으로 띄운 Hex 열을 ASCII로 잘못 잘라 버리지 않는다');
        assert.strictEqual(hex(parseOk('0x20000000: 08 00 00 20 54 61  ... Ta').bytes), '080000205461');
    });

    test('읽을 수 없는 입력은 줄·글자 위치와 이유를 알려 준다', () => {
        assert.deepStrictEqual(parseHexClipboardText('08 00 G0', MAX), { ok: false, reason: 'invalid-character', line: 1, column: 7 });
        assert.deepStrictEqual(parseHexClipboardText('08 00\n00 2', MAX), { ok: false, reason: 'odd-digits', line: 2, column: 4 });
        assert.deepStrictEqual(parseHexClipboardText('08 0x', MAX), { ok: false, reason: 'missing-byte', line: 1, column: 4 });
        // 다른 프로그램에서 Hex와 ASCII 열을 함께 드래그해 복사한 텍스트
        assert.deepStrictEqual(parseHexClipboardText('08\t00\t.\t.', MAX), { ok: false, reason: 'invalid-character', line: 1, column: 7 });
        assert.deepStrictEqual(parseHexClipboardText('  \n ', MAX), { ok: false, reason: 'empty' });
        assert.deepStrictEqual(parseHexClipboardText('00'.repeat(MAX + 1), MAX), { ok: false, reason: 'too-large' });
        assert.deepStrictEqual(parseHexClipboardText(' '.repeat(MAX * 8 + 1), MAX), { ok: false, reason: 'too-large' });
    });
});
