import * as assert from 'assert';
import {
    NumberBaseHoverProvider,
    BitOperation,
    BitOperationType,
    detectBitOperation,
    calculateBitOperation,
    formatBitOperationResult,
    formatCopyableHoverValue,
    registerHoverCopyCommand,
    MAX_HOVER_COPY_LENGTH,
    MAX_HOVER_DEFINITION_CANDIDATES
} from '../numberBaseHoverProvider';
import * as vscode from 'vscode';
import { CompleteBitFieldInfo, extractBitFieldInfo } from '../sfrBitFieldParser';
import { RegisterDecoder } from '../registerDecoder';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

function visibleMarkdownText(markdown: vscode.MarkdownString): string {
    return markdown.value.replace(/&nbsp;/g, ' ').replace(/\\([\\`*_{}\[\]()#+\-.!|$>])/g, '$1');
}

function copyValues(markdown: vscode.MarkdownString): string[] {
    // Escaped source text can contain the command name without becoming a link.
    return [...markdown.value.matchAll(/(?<!\\)\[\$\(copy\)\]\(command:taskhub\.copyHoverValue\?([^\s)]+)(?:\s+"[^"]*")?\)/g)].map(match => {
        const args: unknown = JSON.parse(decodeURIComponent(match[1]));
        assert.ok(Array.isArray(args));
        assert.strictEqual(args.length, 1, '복사는 값 한 개만 전달해야 한다');
        assert.strictEqual(typeof args[0], 'string');
        return args[0];
    });
}

suite('NumberBaseHoverProvider Test Suite', () => {
    let provider: NumberBaseHoverProvider;

    setup(() => {
        provider = new NumberBaseHoverProvider();
    });

    suite('Review regressions: exact SFR and bit-operation hover', () => {
        test('connected constant fragments own operator and operand hovers without copying', async () => {
            const originalConfig = vscode.workspace.getConfiguration;
            const originalExecuteCommand = vscode.commands.executeCommand;
            const cancellation = new vscode.CancellationTokenSource();
            try {
                (vscode.workspace as any).getConfiguration = (section: string) => ({
                    get: (key: string, fallback: unknown) => section === 'taskhub.experimental' && key === 'bitOperationHover.enabled' ? true : fallback,
                });
                (vscode.commands as any).executeCommand = async () => [];
                for (const expression of [
                    '~1U | 2U', '!1U | 2U', '1U | 2U + 4U', '1U & 2U | 4U',
                    '(1U | 2U) & 4U', '1U | 2U == 4U', '3U == 1U | 2U',
                    '3U != 1U | 2U', '3U <= 1U | 2U', '3U >= 1U | 2U',
                    '(uint8_t)0xFFFFU | 2U', 'sizeof 1U | 2U',
                ]) {
                    const prefix = 'auto value = ';
                    const document = await vscode.workspace.openTextDocument({ language: 'cpp', content: `${prefix}${expression};` });
                    for (const position of expression.matchAll(/[&|]|\b(?:0x[\da-fA-F]+|\d+)U\b/g)) {
                        const hover = await provider.provideHover(document, new vscode.Position(0, prefix.length + position.index!), cancellation.token);
                        assert.ok(hover, `${expression} at ${position.index}`);
                        const markdown = hover.contents[0] as vscode.MarkdownString;
                        assert.deepStrictEqual(copyValues(markdown), [], `${expression} at ${position.index}`);
                        assert.match(visibleMarkdownText(markdown), /surrounding operators|주변 연산자/);
                    }
                }
                const compound = await vscode.workspace.openTextDocument({ language: 'cpp', content: 'flags &= 1U | 2U;' });
                for (const character of [9, 12, 14]) {
                    const hover = await provider.provideHover(compound, new vscode.Position(0, character), cancellation.token);
                    assert.ok(hover);
                    assert.deepStrictEqual(copyValues(hover.contents[0] as vscode.MarkdownString), []);
                }
                for (const line of ['1U | 2U', 'return 1U | 2U;', 'auto value = 1U | 2U;', 'auto value = (1U | 2U);', 'return ((1U | 2U));']) {
                    const document = await vscode.workspace.openTextDocument({ language: 'cpp', content: line });
                    const hover = await provider.provideHover(document, new vscode.Position(0, line.indexOf('|')), cancellation.token);
                    assert.ok(hover, line);
                    assert.ok(copyValues(hover.contents[0] as vscode.MarkdownString).includes('3'), line);
                }
                assert.strictEqual(detectBitOperation('1U | 2U;', 7), undefined, 'the semicolon is outside the half-open match range');
            } finally {
                vscode.workspace.getConfiguration = originalConfig;
                vscode.commands.executeCommand = originalExecuteCommand;
                cancellation.dispose();
            }
        });

        test('a 64-bit SFR reset and copied mask retain all bits in the actual hover', async () => {
            const document = await vscode.workspace.openTextDocument({ language: 'cpp', content: [
                'struct REG {',
                '    uint64_t all : 64; // [63:0][RW][0xFFFFFFFFFFFFFFFF] Full register',
                '};',
            ].join('\n') });
            const cancellation = new vscode.CancellationTokenSource();
            try {
                const hover = await provider.provideHover(document, new vscode.Position(1, 15), cancellation.token);
                assert.ok(hover);
                const markdown = hover.contents[0] as vscode.MarkdownString;
                const text = visibleMarkdownText(markdown);
                assert.match(text, /Dec: 18446744073709551615/);
                assert.ok(text.includes('Bin: 0b' + '1'.repeat(64)));
                assert.doesNotMatch(text, /18446744073709552000/);
                assert.deepStrictEqual(copyValues(markdown), ['0xFFFFFFFFFFFFFFFF']);
            } finally { cancellation.dispose(); }
        });

        test('an oversized SFR comment falls back to a bounded exact literal hover', async () => {
            const document = await vscode.workspace.openTextDocument({ language: 'cpp', content: [
                'struct REG {',
                '    unsigned flag : 1; // [63999999:0][RW][0x0] Oversized annotation',
                '};',
                'REG reg = 1;',
            ].join('\n') });
            const cancellation = new vscode.CancellationTokenSource();
            try {
                const hover = await provider.provideHover(document, new vscode.Position(3, 10), cancellation.token);
                assert.ok(hover);
                const markdown = hover.contents[0] as vscode.MarkdownString;
                assert.ok(markdown.value.length < 20_000);
                assert.doesNotMatch(markdown.value, /Decoded Bit Fields/);
                assert.deepStrictEqual(copyValues(markdown), ['0x1', '1', '0b1']);
            } finally { cancellation.dispose(); }
        });

        test('experimental constant hover copies exact unsigned and 64-bit results', async () => {
            const originalConfig = vscode.workspace.getConfiguration;
            const cancellation = new vscode.CancellationTokenSource();
            try {
                (vscode.workspace as any).getConfiguration = (section: string) => ({
                    get: (key: string, fallback: unknown) => section === 'taskhub.experimental' && key === 'bitOperationHover.enabled' ? true : fallback,
                });
                for (const [expression, expectedHex, expectedDecimal] of [
                    ['0x100000000ULL | 1ULL', '0x100000001', '4294967297'],
                    ['0xFFFFFFFFU | 0U', '0xFFFFFFFF', '4294967295'],
                    ["0x1'0000'0000ULL | 1ULL", '0x100000001', '4294967297'],
                ]) {
                    const line = `unsigned long long value = ${expression};`;
                    const document = await vscode.workspace.openTextDocument({ language: 'cpp', content: line });
                    const hover = await provider.provideHover(document, new vscode.Position(0, line.indexOf('|')), cancellation.token);
                    assert.ok(hover, expression);
                    const values = copyValues(hover.contents[0] as vscode.MarkdownString);
                    assert.ok(values.includes(expectedHex), expression);
                    assert.ok(values.includes(expectedDecimal), expression);
                    assert.ok(!values.includes('-1'), expression);
                }
                for (const expression of ['1 << 31', '1UL << 40', '1ULL << 64', '-1U | 0U', '- 1U | 0U', '1.0 | 2', '1 | 2.0', '0x1.p2 | 2']) {
                    const line = `auto value = ${expression};`;
                    const document = await vscode.workspace.openTextDocument({ language: 'cpp', content: line });
                    const operator = line.search(/<<|\|/);
                    const hover = await provider.provideHover(document, new vscode.Position(0, operator), cancellation.token);
                    assert.deepStrictEqual(hover ? copyValues(hover.contents[0] as vscode.MarkdownString) : [], [], expression);
                }
                const variable = await vscode.workspace.openTextDocument({ language: 'cpp', content: 'uint32_t value = 0x80000000;\n~value;' });
                const hover = await (provider as any).tryBitOperationHover(variable, new vscode.Position(1, 0));
                assert.ok(hover);
                assert.deepStrictEqual(copyValues(hover.contents[0]), []);
                assert.match(visibleMarkdownText(hover.contents[0]), /C\/C\+\+.*(?:cannot be determined|확정할 수 없어)/);
                assert.match((hover.contents[0] as vscode.MarkdownString).value, /\|\n\n(?:The(?: |&nbsp;)variable|변수의)/,
                    '불확정 안내가 결과 표의 첫 칸으로 렌더링되지 않도록 문단을 분리한다');
            } finally {
                vscode.workspace.getConfiguration = originalConfig;
                cancellation.dispose();
            }
        });
    });

    test('처음에는 없던 taskhub_types.json을 세션 중 생성하면 다음 조회에서 읽는다', async () => {
        const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'taskhub-hover-config-'));
        try {
            const workspaceFolder: vscode.WorkspaceFolder = {
                uri: vscode.Uri.file(workspacePath),
                name: 'hover-config',
                index: 0,
            };
            const testProvider = new NumberBaseHoverProvider(() => workspaceFolder);
            const document = { uri: vscode.Uri.file(path.join(workspacePath, 'main.c')) } as vscode.TextDocument;

            assert.strictEqual(await (testProvider as any).loadTypeConfig(document), undefined);

            fs.mkdirSync(path.join(workspacePath, '.vscode'), { recursive: true });
            fs.writeFileSync(path.join(workspacePath, '.vscode', 'taskhub_types.json'), JSON.stringify({
                types: { HANDLE: { size: 8, alignment: 8 } },
            }));

            const loaded = await (testProvider as any).loadTypeConfig(document);
            assert.strictEqual(loaded.types.HANDLE.size, 8);
        } finally {
            fs.rmSync(workspacePath, { recursive: true, force: true });
        }
    });

    suite('Struct size hover accuracy and guidance', () => {
        test('GCC packed 정의의 이름과 키워드는 추정값 대신 계산 불가 안내를 표시한다', async () => {
            const content = 'struct __attribute__((packed)) packet { char a; uint32_t b; };';
            const document = await vscode.workspace.openTextDocument({ language: 'cpp', content });
            const cancellation = new vscode.CancellationTokenSource();
            try {
                for (const character of [content.indexOf('packet') + 1, 1]) {
                    const hover = await new NumberBaseHoverProvider(() => undefined).provideHover(document, new vscode.Position(0, character), cancellation.token);
                    assert.ok(hover);
                    const markdown = visibleMarkdownText(hover.contents[0] as vscode.MarkdownString);
                    assert.match(markdown, /Cannot calculate|계산할 수 없습니다/);
                    assert.ok(!/Estimated Size|추정 크기/.test(markdown));
                }
            } finally { cancellation.dispose(); }
        });
        for (const content of [
            'struct Packet { struct Header *hdr; uint8_t len; };\nstruct Header { uint32_t words[3]; };\nstruct Outer { struct Header h; };',
            '/* struct Header { char wrong; }; */\nstruct Header *hdr;\nstruct Packet { char a; };\nstruct Header\n{ uint32_t words[3]; };\nstruct Outer { Header h; };',
            'struct A { char a; }; struct Header { uint32_t words[3]; };\nstruct Outer { Header h; };',
            'struct Packet { union Header *hdr; uint8_t len; };\nunion Header { uint32_t words[3]; uint8_t byte; };\nstruct Outer { union Header h; };',
        ]) {
            test(`문서의 실제 정의를 등록해 Outer를 12바이트로 표시한다: ${content}`, async () => {
                const document = await vscode.workspace.openTextDocument({ language: 'cpp', content });
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    const lines = content.split('\n');
                    const lastLine = lines.length - 1;
                    const hover = await new NumberBaseHoverProvider(() => undefined).provideHover(document,
                        new vscode.Position(lastLine, lines[lastLine].indexOf('Outer') + 1), cancellation.token);
                    assert.ok(hover);
                    const markdown = visibleMarkdownText(hover.contents[0] as vscode.MarkdownString);
                    assert.match(markdown, /Struct: Outer/);
                    assert.match(markdown, /(?:Estimated Size|추정 크기).*12 bytes/);
                } finally { cancellation.dispose(); }
            });
        }
        for (const kind of ['struct', 'union']) {
            test(`한 줄에 있는 두 번째 ${kind} 타입 이름과 키워드도 해당 정의의 hover를 표시한다`, async () => {
                const content = `struct A { char a; }; ${kind} B { uint32_t b[3]; };`;
                const document = await vscode.workspace.openTextDocument({ language: 'cpp', content });
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    for (const character of [content.indexOf('B {'), content.lastIndexOf(kind) + 1]) {
                        const hover = await new NumberBaseHoverProvider(() => undefined).provideHover(document, new vscode.Position(0, character), cancellation.token);
                        assert.ok(hover);
                        const markdown = visibleMarkdownText(hover.contents[0] as vscode.MarkdownString);
                        assert.match(markdown, /Struct: B/);
                        assert.match(markdown, /(?:Estimated Size|추정 크기).*12 bytes/);
                    }
                } finally { cancellation.dispose(); }
            });
        }
        test('supported declarations show a configured estimate rather than a compiler result', async () => {
            const document = await vscode.workspace.openTextDocument({
                language: 'cpp', content: 'struct Sample { int x{}; char y; };'
            });
            const hover = await (new NumberBaseHoverProvider(() => undefined) as any).tryStructSizeInfo(document, new vscode.Position(0, 8));
            assert.ok(hover);
            const markdown = (hover.contents[0] as vscode.MarkdownString).value;
            assert.match(markdown, /Estimated Size|추정 크기/);
            assert.match(markdown, /8 bytes/);
            assert.match(markdown, /sizeof/);
            assert.match(markdown, /#include/);
        });

        for (const content of [
            'struct Sample { alignas(16) int x; char y; };',
            'struct alignas(16) Sample { int x; char y; };',
            'struct UnknownInner { UnknownType value; };\nstruct Sample { UnknownInner value; char y; };',
        ]) {
            test(`unsupported definitions show guidance without a successful size: ${content}`, async () => {
                const document = await vscode.workspace.openTextDocument({ language: 'cpp', content });
                const lines = content.split('\n');
                const lineIndex = lines.length - 1;
                const position = new vscode.Position(lineIndex, lines[lineIndex].indexOf('Sample') + 1);
                const hover = await (new NumberBaseHoverProvider(() => undefined) as any).tryStructSizeInfo(document, position);
                assert.ok(hover);
                const markdown = (hover.contents[0] as vscode.MarkdownString).value.replace(/&nbsp;/g, ' ');
                assert.match(markdown, /Cannot calculate|계산할 수 없습니다/);
                assert.match(markdown, /sizeof/);
                assert.doesNotMatch(markdown, /Estimated Size|Total Size|추정 크기/);
            });
        }
    });

    suite('Struct source snapshot freshness', () => {
        test('cached lines are immutable within a version and replaced after editing', () => {
            let content = '#pragma pack(1)\nstruct Sample { char first; int last; };';
            const document = {
                uri: vscode.Uri.parse('untitled:struct-cache'),
                version: 1,
                getText: () => content,
            };
            const first = (provider as any).getDocumentLines(document) as string[];
            assert.ok(Object.isFrozen(first));
            assert.strictEqual((provider as any).getDocumentLines(document), first);
            content = '#pragma pack()\nstruct Sample { char first; int last; };';
            document.version++;
            const next = (provider as any).getDocumentLines(document) as string[];
            assert.notStrictEqual(next, first);
            assert.ok(Object.isFrozen(next));
            assert.strictEqual(next[0], '#pragma pack()');
            assert.strictEqual(first[0], '#pragma pack(1)');
        });

        test('an edit while type configuration loads cannot return a stale struct hover', async () => {
            const document = {
                uri: vscode.Uri.parse('untitled:struct-pending'),
                version: 1,
                lineAt: () => ({ text: 'struct Sample { int value; };' }),
                getWordRangeAtPosition: () => new vscode.Range(0, 7, 0, 13),
                getText: (range?: vscode.Range) => range ? 'Sample' : 'struct Sample { int value; };',
            };
            (provider as any).loadTypeConfig = async () => {
                document.version++;
                return undefined;
            };
            const hover = await (provider as any).tryStructSizeInfo(document, new vscode.Position(0, 8));
            assert.strictEqual(hover, null);
        });
    });

    suite('LSP definition agreement and request lifetime', () => {
        function sourceDocument(filePath: string, text: string): vscode.TextDocument {
            const lines = text.split('\n');
            return {
                uri: vscode.Uri.file(filePath), version: 1, lineCount: lines.length,
                lineAt: (line: number) => ({ text: lines[line], range: new vscode.Range(line, 0, line, lines[line].length) }),
                getText: (range?: vscode.Range) => range
                    ? lines[range.start.line].slice(range.start.character, range.end.character) : text,
                getWordRangeAtPosition: (position: vscode.Position) => {
                    for (const match of lines[position.line].matchAll(/\b[A-Za-z_]\w*\b/g)) {
                        if (position.character >= match.index! && position.character < match.index! + match[0].length) {
                            return new vscode.Range(position.line, match.index!, position.line, match.index! + match[0].length);
                        }
                    }
                    return undefined;
                },
            } as unknown as vscode.TextDocument;
        }

        const location = (document: vscode.TextDocument, line = 0): vscode.Location =>
            new vscode.Location(document.uri, new vscode.Position(line, 0));
        const markdownText = (hover: vscode.Hover | null | undefined): string => {
            assert.ok(hover, 'the hover must explain its result');
            return visibleMarkdownText(new vscode.MarkdownString(hover.contents
                .map(content => typeof content === 'string' ? content : content.value).join('\n'))).replace(/\\/g, '/');
        };

        async function withLsp<T>(documents: vscode.TextDocument[], execute: (command: string, uri: vscode.Uri, position: vscode.Position) => unknown, run: () => Promise<T>): Promise<T> {
            const originalExecute = vscode.commands.executeCommand;
            const originalOpen = vscode.workspace.openTextDocument;
            try {
                (vscode.commands as any).executeCommand = async (command: string, uri: vscode.Uri, position: vscode.Position) => execute(command, uri, position);
                (vscode.workspace as any).openTextDocument = async (uri: vscode.Uri) => {
                    const document = documents.find(entry => entry.uri.toString() === uri.toString());
                    if (!document) { throw new Error('Missing definition fixture'); }
                    return document;
                };
                return await run();
            } finally {
                vscode.commands.executeCommand = originalExecute;
                vscode.workspace.openTextDocument = originalOpen;
            }
        }

        for (const [symbol, declaration] of [
            ['work', 'void work();'],
            ['count', 'extern int count;'],
        ]) {
            test(`ordinary nonnumeric identifiers do not show definition ambiguity: ${symbol}`, async () => {
                const source = sourceDocument('/hover/source.c', `${symbol};`);
                const target = sourceDocument('/hover/ordinary.h', declaration);
                await withLsp([target], command => command === 'vscode.executeDefinitionProvider'
                    ? [location(target)] : [], async () => {
                    const cancellation = new vscode.CancellationTokenSource();
                    try {
                        assert.strictEqual(await provider.provideHover(source, new vscode.Position(0, 1), cancellation.token), undefined);
                    } finally { cancellation.dispose(); }
                });
            });
        }

        for (const result of ['unavailable', 'timeout']) {
            test(`identifier lookups without numeric evidence stay silent: ${result}`, async () => {
                const source = sourceDocument('/hover/source.c', 'work();');
                const bounded = new NumberBaseHoverProvider(() => undefined, { timeoutMs: 25, maxCandidates: 16 });
                const commands: string[] = [];
                await withLsp([], command => {
                    commands.push(command);
                    return result === 'timeout' ? new Promise(() => {}) : undefined;
                }, async () => {
                    const cancellation = new vscode.CancellationTokenSource();
                    try {
                        assert.strictEqual(await bounded.provideHover(source, new vscode.Position(0, 1), cancellation.token), undefined);
                        if (result === 'timeout') {
                            assert.deepStrictEqual(commands.sort(), ['vscode.executeDeclarationProvider', 'vscode.executeDefinitionProvider']);
                        }
                    } finally { cancellation.dispose(); }
                });
            });
        }

        test('conflicting numeric hover values at one definition still show ambiguity', async () => {
            const source = sourceDocument('/hover/source.c', 'VALUE');
            const target = sourceDocument('/hover/external.h', 'extern int VALUE;');
            await withLsp([target], command => command === 'vscode.executeDefinitionProvider'
                ? [location(target)] : command === 'vscode.executeHoverProvider'
                    ? [new vscode.Hover('VALUE = 1'), new vscode.Hover('VALUE = 8')] : [], async () => {
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    const text = markdownText(await provider.provideHover(source, new vscode.Position(0, 1), cancellation.token));
                    assert.match(text, /cannot be determined|확정할 수 없습니다/);
                    assert.doesNotMatch(text, /command:taskhub.copyHoverValue/);
                } finally { cancellation.dispose(); }
            });
        });

        for (const declarationFirst of [true, false]) {
            for (const timeout of [false, true]) {
                test(`valueless declarations do not hide a numeric definition: declarationFirst=${declarationFirst}, timeout=${timeout}`, async () => {
                    const source = sourceDocument('/hover/source.c', 'X;');
                    const declaration = sourceDocument(`/hover/${declarationFirst ? 'a' : 'z'}-declaration.h`, 'extern const int X;');
                    const definition = sourceDocument(`/hover/${declarationFirst ? 'z' : 'a'}-definition.c`, 'const int X = 5;');
                    const bounded = new NumberBaseHoverProvider(() => undefined, { timeoutMs: 25, maxCandidates: 16 });
                    await withLsp([declaration, definition], command => command === 'vscode.executeDefinitionProvider'
                        ? (declarationFirst ? [location(declaration), location(definition)] : [location(definition), location(declaration)])
                        : command === 'vscode.executeHoverProvider' && timeout ? new Promise(() => {}) : [], async () => {
                        assert.strictEqual(await (bounded as any).getIdentifierValue(source, new vscode.Position(0, 0)), 5);
                        const cancellation = new vscode.CancellationTokenSource();
                        try {
                            const hover = await bounded.provideHover(source, new vscode.Position(0, 0), cancellation.token);
                            const text = markdownText(hover);
                            assert.ok(copyValues(hover!.contents[0] as vscode.MarkdownString).includes('5'));
                            assert.doesNotMatch(text, /cannot be determined|확정할 수 없습니다|declaration.h|Unresolved|해석하지 못함/);
                        } finally { cancellation.dispose(); }
                    });
                });
            }
        }

        test('a declaration provider timeout keeps an available numeric definition but warns that lookup was incomplete', async () => {
            const source = sourceDocument('/hover/source.c', 'X;');
            const definition = sourceDocument('/hover/definition.c', 'const int X = 5;');
            const bounded = new NumberBaseHoverProvider(() => undefined, { timeoutMs: 25, maxCandidates: 16 });
            const commands: string[] = [];
            await withLsp([definition], command => {
                commands.push(command);
                return command === 'vscode.executeDefinitionProvider' ? [location(definition)] : new Promise(() => {});
            }, async () => {
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    const hover = await bounded.provideHover(source, new vscode.Position(0, 0), cancellation.token);
                    const text = markdownText(hover);
                    assert.ok(copyValues(hover!.contents[0] as vscode.MarkdownString).includes('5'));
                    assert.doesNotMatch(text, /cannot be determined|확정할 수 없습니다/);
                    assert.match(text, /could not be checked|확인하지 못한 후보/);
                    assert.deepStrictEqual(commands.sort(), ['vscode.executeDeclarationProvider', 'vscode.executeDefinitionProvider']);
                } finally { cancellation.dispose(); }
            });
        });

        test('an unreadable alternative definition is listed as not checked instead of silently dropped', async () => {
            const source = sourceDocument('/hover/source.c', 'X;');
            const first = sourceDocument('/hover/a.h', 'const int X = 1;');
            const second = sourceDocument('/hover/b.h', 'const int X = 2;');
            const bounded = new NumberBaseHoverProvider(() => undefined, { timeoutMs: 25, maxCandidates: 16 });
            await withLsp([first], command => command === 'vscode.executeDefinitionProvider'
                ? [location(first), location(second)] : [], async () => {
                const open = vscode.workspace.openTextDocument;
                (vscode.workspace as any).openTextDocument = (uri: vscode.Uri) => uri.toString() === second.uri.toString()
                    ? new Promise(() => {}) : open(uri);
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    const text = markdownText(await bounded.provideHover(source, new vscode.Position(0, 0), cancellation.token));
                    assert.ok(text.includes('b.h'));
                    assert.match(text, /Not checked|확인하지 못함/);
                    assert.match(text, /could not be checked|확인하지 못한 후보/);
                } finally {
                    (vscode.workspace as any).openTextDocument = open;
                    cancellation.dispose();
                }
            });
        });

        test('a hover lookup timeout for a definition without a source value is not treated as valueless', async () => {
            const source = sourceDocument('/hover/source.c', 'X;');
            const known = sourceDocument('/hover/a.c', 'const int X = 1;');
            const computed = sourceDocument('/hover/b.c', 'const int X = other();');
            const bounded = new NumberBaseHoverProvider(() => undefined, { timeoutMs: 25, maxCandidates: 16 });
            await withLsp([known, computed], command => command === 'vscode.executeDefinitionProvider'
                ? [location(known), location(computed)]
                : command === 'vscode.executeHoverProvider' ? new Promise(() => {}) : [], async () => {
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    const text = markdownText(await bounded.provideHover(source, new vscode.Position(0, 0), cancellation.token));
                    assert.ok(text.includes('b.c'));
                    assert.match(text, /Not checked|확인하지 못함/);
                    assert.match(text, /could not be checked|확인하지 못한 후보/);
                } finally { cancellation.dispose(); }
            });
        });

        test('a declaration document timeout does not block reading another numeric definition', async () => {
            const source = sourceDocument('/hover/source.c', 'X;');
            const declaration = sourceDocument('/hover/a-declaration.h', 'extern const int X;');
            const definition = sourceDocument('/hover/z-definition.c', 'const int X = 5;');
            const bounded = new NumberBaseHoverProvider(() => undefined, { timeoutMs: 25, maxCandidates: 16 });
            await withLsp([definition], command => command === 'vscode.executeDefinitionProvider'
                ? [location(declaration), location(definition)] : [], async () => {
                const open = vscode.workspace.openTextDocument;
                (vscode.workspace as any).openTextDocument = (uri: vscode.Uri) => uri.toString() === declaration.uri.toString()
                    ? new Promise(() => {}) : open(uri);
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    const hover = await bounded.provideHover(source, new vscode.Position(0, 0), cancellation.token);
                    assert.ok(hover);
                    assert.ok(copyValues(hover.contents[0] as vscode.MarkdownString).includes('5'));
                    assert.doesNotMatch(markdownText(hover), /cannot be determined|확정할 수 없습니다/);
                } finally { cancellation.dispose(); }
            });
        });

        test('numeric conflicts within one hover location cannot be dropped beside a resolved definition', async () => {
            const source = sourceDocument('/hover/source.c', 'X;');
            const declaration = sourceDocument('/hover/declaration.h', 'extern const int X;');
            const definition = sourceDocument('/hover/definition.c', 'const int X = 5;');
            await withLsp([declaration, definition], command => command === 'vscode.executeDefinitionProvider'
                ? [location(declaration), location(definition)] : command === 'vscode.executeHoverProvider'
                    ? [new vscode.Hover('X = 1'), new vscode.Hover('X = 8')] : [], async () => {
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    const text = markdownText(await provider.provideHover(source, new vscode.Position(0, 0), cancellation.token));
                    assert.match(text, /cannot be determined|확정할 수 없습니다/);
                    assert.doesNotMatch(text, /command:taskhub.copyHoverValue/);
                    assert.ok(text.includes('declaration.h'));
                } finally { cancellation.dispose(); }
            });
        });

        test('conflicting numbers in one hover content remain conflicting candidates', async () => {
            const source = sourceDocument('/hover/source.c', 'X;');
            const declaration = sourceDocument('/hover/declaration.h', 'extern const int X;');
            await withLsp([declaration], command => command === 'vscode.executeDefinitionProvider'
                ? [location(declaration)] : command === 'vscode.executeHoverProvider'
                    ? [new vscode.Hover('X = 1\nX = 8')] : [], async () => {
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    const text = markdownText(await provider.provideHover(source, new vscode.Position(0, 0), cancellation.token));
                    assert.match(text, /cannot be determined|확정할 수 없습니다/);
                    assert.doesNotMatch(text, /command:taskhub.copyHoverValue/);
                } finally { cancellation.dispose(); }
            });
        });

        test('a valueless declaration timeout cannot hide conflicting numeric definitions', async () => {
            const source = sourceDocument('/hover/source.c', 'X;');
            const declaration = sourceDocument('/hover/a-declaration.h', 'extern const int X;');
            const first = sourceDocument('/hover/b-definition.c', 'const int X = 1;');
            const second = sourceDocument('/hover/c-definition.c', 'const int X = 8;');
            const bounded = new NumberBaseHoverProvider(() => undefined, { timeoutMs: 25, maxCandidates: 16 });
            await withLsp([declaration, first, second], command => command === 'vscode.executeDefinitionProvider'
                ? [location(declaration), location(first), location(second)] : command === 'vscode.executeHoverProvider'
                    ? new Promise(() => {}) : [], async () => {
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    const text = markdownText(await bounded.provideHover(source, new vscode.Position(0, 0), cancellation.token));
                    assert.match(text, /cannot be determined|확정할 수 없습니다/);
                    assert.ok(text.includes('b-definition.c'));
                    assert.ok(text.includes('c-definition.c'));
                    assert.doesNotMatch(text, /command:taskhub.copyHoverValue|a-declaration.h/);
                } finally { cancellation.dispose(); }
            });
        });

        for (const slowProvider of [false, true]) {
            for (const sourceValue of [undefined, 8]) {
                test(`numeric hover fallbacks start before unrelated lookups time out: slowProvider=${slowProvider}, sourceValue=${sourceValue}`, async () => {
                    const source = sourceDocument('/hover/source.c', 'X;');
                    const declaration = sourceDocument('/hover/a-declaration.h', 'extern const int X;');
                    const fallback = sourceDocument('/hover/z-definition.c', 'const int X = other();');
                    const known = sourceDocument('/hover/known.c', `const int X = ${sourceValue};`);
                    const bounded = new NumberBaseHoverProvider(() => undefined, { timeoutMs: 25, maxCandidates: 16 });
                    const requestedHovers: string[] = [];
                    await withLsp([declaration, fallback, known], (command, uri) => {
                        if (command === 'vscode.executeDefinitionProvider') {
                            return [location(declaration), location(fallback), ...(sourceValue === undefined ? [] : [location(known)])];
                        }
                        if (command === 'vscode.executeDeclarationProvider') { return slowProvider ? new Promise(() => {}) : []; }
                        if (command === 'vscode.executeHoverProvider') {
                            requestedHovers.push(uri.toString());
                            return uri.toString() === fallback.uri.toString() ? [new vscode.Hover('X = 5')] : new Promise(() => {});
                        }
                        return [];
                    }, async () => {
                        const cancellation = new vscode.CancellationTokenSource();
                        try {
                            const hover = await bounded.provideHover(source, new vscode.Position(0, 0), cancellation.token);
                            const text = markdownText(hover);
                            assert.ok(requestedHovers.includes(fallback.uri.toString()));
                            if (sourceValue === undefined) {
                                assert.ok(copyValues(hover!.contents[0] as vscode.MarkdownString).includes('5'));
                                assert.doesNotMatch(text, /cannot be determined|확정할 수 없습니다/);
                            } else {
                                assert.match(text, /cannot be determined|확정할 수 없습니다/);
                                assert.doesNotMatch(text, /command:taskhub.copyHoverValue/);
                                assert.ok(text.includes('z-definition.c'));
                                assert.ok(text.includes('known.c'));
                            }
                        } finally { cancellation.dispose(); }
                    });
                });
            }
        }

        test('an edited numeric definition is not reused after waiting for a valueless declaration', async () => {
            const source = sourceDocument('/hover/source.c', 'X;');
            const declaration = sourceDocument('/hover/a-declaration.h', 'extern const int X;');
            const definition = sourceDocument('/hover/z-definition.c', 'const int X = 5;');
            let started!: () => void;
            const lookupStarted = new Promise<void>(resolve => { started = resolve; });
            const bounded = new NumberBaseHoverProvider(() => undefined, { timeoutMs: 25, maxCandidates: 16 });
            await withLsp([declaration, definition], command => {
                if (command === 'vscode.executeDefinitionProvider') { return [location(declaration), location(definition)]; }
                if (command === 'vscode.executeHoverProvider') { started(); return new Promise(() => {}); }
                return [];
            }, async () => {
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    const pending = bounded.provideHover(source, new vscode.Position(0, 0), cancellation.token);
                    await lookupStarted;
                    (definition as any).version++;
                    assert.strictEqual(await pending, undefined);
                } finally { cancellation.dispose(); }
            });
        });

        test('a local macro result does not start a delayed self-hover chain', async () => {
            const source = sourceDocument('/hover/local-macro.h', '#define F (1)');
            const position = new vscode.Position(0, 8);
            const pending: Array<{ run: () => Promise<void>; finish: () => void }> = [];
            let hoverCalls = 0;
            const cancellation = new vscode.CancellationTokenSource();
            await withLsp([source], command => {
                if (command === 'vscode.executeDefinitionProvider') { return [new vscode.Location(source.uri, position)]; }
                if (command === 'vscode.executeHoverProvider') {
                    hoverCalls++;
                    return new Promise<vscode.Hover[]>(resolve => {
                        pending.push({
                            run: async () => {
                                const hover = await provider.provideHover(source, position, cancellation.token);
                                resolve(hover ? [hover] : []);
                            },
                            finish: () => resolve([]),
                        });
                    });
                }
                return [];
            }, async () => {
                try {
                    assert.match(markdownText(await provider.provideHover(source, position, cancellation.token)), /Macro: F/);
                    // Deliver callbacks only after the original local hover returned.
                    // Stop the broken implementation after three callbacks so the fixture terminates.
                    for (let index = 0; pending.length > 0 && index < 3; index++) { await pending.shift()!.run(); }
                    assert.strictEqual(hoverCalls, 0, 'a complete local macro result needs no numeric hover fallback');
                } finally {
                    cancellation.cancel();
                    for (const callback of pending) { callback.finish(); }
                    cancellation.dispose();
                }
            });
        });

        test('rejected numeric macros cannot fall back to copying their first literal', async () => {
            for (const expression of ['0xFFFFFFFFU + 1U', '9007199254740993 & 1', '-1U', '08', '09U', '0755 | 08ULL']) {
                const source = sourceDocument(`/hover/rejected-${encodeURIComponent(expression)}.h`, `#define BAD ${expression}`);
                const position = new vscode.Position(0, 9);
                const cancellation = new vscode.CancellationTokenSource();
                await withLsp([source], command => command === 'vscode.executeDefinitionProvider'
                    ? [new vscode.Location(source.uri, position)] : [], async () => {
                    try {
                        const text = markdownText(await provider.provideHover(source, position, cancellation.token));
                        assert.match(text, /Macro: BAD/, expression);
                        assert.doesNotMatch(text, /command:taskhub.copyHoverValue/, expression);
                    } finally { cancellation.dispose(); }
                });
            }
        });

        test('floating tokens never fall back to integer copies or identifier lookup at any position', async () => {
            const literals = [
                '0755.0', '09.5', '0755e3', '0755E+3', '0.755e-2f', '.5F', '1.', '1.e+3L',
                '0x1.fp3', '0X1.P-2', '0x1p+4', '0x1.2p+3f', "1'234.5'6e+2",
            ];
            let lookups = 0;
            await withLsp([], () => { lookups++; return []; }, async () => {
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    for (const literal of literals) {
                        const prefix = 'double value = ';
                        const source = sourceDocument(`/hover/float-${encodeURIComponent(literal)}.c`, `${prefix}${literal};`);
                        for (let offset = 0; offset < literal.length; offset++) {
                            const position = new vscode.Position(0, prefix.length + offset);
                            assert.strictEqual(await provider.provideHover(source, position, cancellation.token), undefined,
                                `${literal}: character ${offset} must not offer an integer hover`);
                        }
                    }
                    assert.strictEqual(lookups, 0, 'an exponent or suffix must not trigger identifier fallback');
                } finally { cancellation.dispose(); }
            });
        });

        for (const route of ['definition', 'LSP hover'] as const) {
            test(`floating values from another file never become partial integer copies through ${route}`, async () => {
                for (const literal of ['0755.0', '09.5', '0755e3', '0755E+3', '.5F', '1.', '0x1.fp+4', '0x1p2', '-0755.0']) {
                    const source = sourceDocument(`/hover/float-use-${encodeURIComponent(literal)}.c`, 'X;');
                    const target = sourceDocument(`/hover/float-definition-${encodeURIComponent(literal)}.h`,
                        route === 'definition' ? `#define X ${literal}` : 'extern double X;');
                    await withLsp([target], command => command === 'vscode.executeDefinitionProvider'
                        ? [location(target)] : command === 'vscode.executeHoverProvider' && route === 'LSP hover'
                            ? [new vscode.Hover(`X = ${literal}`)] : [], async () => {
                        const cancellation = new vscode.CancellationTokenSource();
                        try {
                            const hover = await provider.provideHover(source, new vscode.Position(0, 0), cancellation.token);
                            assert.strictEqual(hover, undefined, `${route}: ${literal}`);
                        } finally { cancellation.dispose(); }
                    });
                }
            });
        }

        test('a macro defined as an expression in another file shows its evaluated value, not its first literal', async () => {
            const source = sourceDocument('/hover/expr-use.c', 'BUF_SIZE;');
            const target = sourceDocument('/hover/expr-definition.h', '#define BUF_SIZE 16 * 4');
            await withLsp([target], command => command === 'vscode.executeDefinitionProvider' ? [location(target)] : [], async () => {
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    const text = markdownText(await provider.provideHover(source, new vscode.Position(0, 2), cancellation.token));
                    assert.match(text, /\b64\b/);
                    assert.doesNotMatch(text, /0x10\b/, 'the first literal 16 must not be shown as the value');
                } finally { cancellation.dispose(); }
            });
        });

        test('hovering a suffixed hex literal shows its value instead of 0', async () => {
            const source = sourceDocument('/hover/suffix.c', 'uint32_t mask = 0xFFU;');
            await withLsp([], () => [], async () => {
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    for (const character of [16, 18, 20]) {
                        const text = markdownText(await provider.provideHover(source, new vscode.Position(0, character), cancellation.token));
                        assert.match(text, /\b255\b/, `character ${character}`);
                    }
                } finally { cancellation.dispose(); }
            });
        });

        test('an LSP fallback callback at its definition cannot start another lookup chain', async () => {
            const source = sourceDocument('/hover/source.c', 'X;');
            const definition = sourceDocument('/hover/definition.c', 'const int X = other();');
            const position = new vscode.Position(0, 10);
            let hoverCalls = 0;
            const cancellation = new vscode.CancellationTokenSource();
            await withLsp([definition], async command => {
                if (command === 'vscode.executeDefinitionProvider') { return [new vscode.Location(definition.uri, position)]; }
                if (command === 'vscode.executeHoverProvider') {
                    hoverCalls++;
                    await new Promise<void>(resolve => setImmediate(resolve));
                    await provider.provideHover(definition, position, cancellation.token);
                    return [new vscode.Hover('X = 5')];
                }
                return [];
            }, async () => {
                try {
                    const hover = await provider.provideHover(source, new vscode.Position(0, 0), cancellation.token);
                    assert.ok(hover);
                    assert.ok(copyValues(hover.contents[0] as vscode.MarkdownString).includes('5'));
                    assert.strictEqual(hoverCalls, 1, 'only the original numeric fallback queries LSP');
                } finally { cancellation.dispose(); }
            });
        });

        test('overlapping LSP fallbacks keep their target guarded until both bounded waits finish', async () => {
            const source = sourceDocument('/hover/overlap.c', 'const int X = other();');
            const position = new vscode.Position(0, 10);
            const finish: Array<(hovers: vscode.Hover[]) => void> = [];
            let hoverCalls = 0;
            const cancellation = new vscode.CancellationTokenSource();
            await withLsp([source], command => {
                if (command === 'vscode.executeDefinitionProvider') { return [new vscode.Location(source.uri, position)]; }
                if (command === 'vscode.executeHoverProvider') {
                    hoverCalls++;
                    return hoverCalls <= 2 ? new Promise<vscode.Hover[]>(resolve => { finish.push(resolve); })
                        : [new vscode.Hover('X = 5')];
                }
                return [];
            }, async () => {
                try {
                    const first = (provider as any).requestLspHovers(source.uri, position, (provider as any).createRequest(cancellation.token));
                    const second = (provider as any).requestLspHovers(source.uri, position, (provider as any).createRequest(cancellation.token));
                    finish[0]([]);
                    await first;
                    assert.strictEqual(await provider.provideHover(source, position, cancellation.token), undefined);
                    assert.strictEqual(hoverCalls, 2, 'one completed request must not unlock another pending callback');
                    finish[1]([]);
                    await second;
                    const recovered = await provider.provideHover(source, position, cancellation.token);
                    assert.ok(recovered);
                    assert.ok(copyValues(recovered.contents[0] as vscode.MarkdownString).includes('5'));
                    assert.strictEqual(hoverCalls, 3);
                } finally {
                    for (const resolve of finish) { resolve([]); }
                    cancellation.dispose();
                }
            });
        });

        for (const failure of ['timeout', 'cancellation', 'rejection']) {
            test(`a later user hover can retry a numeric lookup after ${failure}`, async () => {
                const source = sourceDocument('/hover/retry.c', 'const int X = other();');
                const position = new vscode.Position(0, 10);
                const bounded = new NumberBaseHoverProvider(() => undefined, { timeoutMs: 25, maxCandidates: 16 });
                const firstCancellation = new vscode.CancellationTokenSource();
                const nextCancellation = new vscode.CancellationTokenSource();
                let started!: () => void;
                const lookupStarted = new Promise<void>(resolve => { started = resolve; });
                let hoverCalls = 0;
                await withLsp([source], command => {
                    if (command === 'vscode.executeDefinitionProvider') { return [new vscode.Location(source.uri, position)]; }
                    if (command === 'vscode.executeHoverProvider') {
                        hoverCalls++;
                        if (hoverCalls === 1) {
                            started();
                            if (failure === 'rejection') { throw new Error('Language server unavailable'); }
                            return new Promise(() => {});
                        }
                        return [new vscode.Hover('X = 5')];
                    }
                    return [];
                }, async () => {
                    try {
                        const first = bounded.provideHover(source, position, firstCancellation.token);
                        await lookupStarted;
                        if (failure === 'cancellation') { firstCancellation.cancel(); }
                        assert.strictEqual(await first, undefined);
                        const next = await bounded.provideHover(source, position, nextCancellation.token);
                        assert.ok(next, 'a hung or failed raw command must not permanently suppress this position');
                        assert.ok(copyValues(next.contents[0] as vscode.MarkdownString).includes('5'));
                        assert.strictEqual(hoverCalls, 2);
                    } finally {
                        firstCancellation.dispose();
                        nextCancellation.dispose();
                    }
                });
            });
        }

        test('conflicting numeric definitions never select the first LSP result', async () => {
            const source = sourceDocument('/hover/source.c', 'VALUE');
            const first = sourceDocument('/hover/project-a/config.h', '#define VALUE 1');
            const second = sourceDocument('/hover/project-b/config.h', '#define VALUE 8');
            for (const definitions of [[location(first), location(second)], [location(second), location(first)]]) {
                await withLsp([first, second], command => command === 'vscode.executeDefinitionProvider' ? definitions : [], async () => {
                    assert.strictEqual(await (provider as any).getIdentifierValue(source, new vscode.Position(0, 1)), null);
                    const cancellation = new vscode.CancellationTokenSource();
                    try {
                        const text = markdownText(await provider.provideHover(source, new vscode.Position(0, 1), cancellation.token));
                        assert.match(text, /cannot be determined|확정할 수 없습니다/);
                        assert.ok(text.includes('project-a/config.h'));
                        assert.ok(text.includes('project-b/config.h'));
                        assert.doesNotMatch(text, /command:taskhub.copyHoverValue/);
                    } finally { cancellation.dispose(); }
                });
            }
        });

        test('single and equivalent numeric candidates retain exact conversion and show both workspace names', async () => {
            const source = sourceDocument('/hover/source.c', 'VALUE');
            const first = sourceDocument('/hover/a/config.h', '#define VALUE 8');
            const second = sourceDocument('/hover/b/config.h', '#define VALUE 8');
            const folderProvider = new NumberBaseHoverProvider(uri => ({
                name: uri.fsPath.includes(`${path.sep}a${path.sep}`) ? 'Project A' : 'Project B',
                uri: vscode.Uri.file(path.dirname(uri.fsPath)), index: 0,
            }));
            for (const definitions of [[location(first)], [location(first), location(second)]]) {
                await withLsp([first, second], command => command === 'vscode.executeDefinitionProvider' ? definitions : [], async () => {
                    assert.strictEqual(await (folderProvider as any).getIdentifierValue(source, new vscode.Position(0, 1)), 8);
                    const cancellation = new vscode.CancellationTokenSource();
                    try {
                        const text = markdownText(await folderProvider.provideHover(source, new vscode.Position(0, 1), cancellation.token));
                        assert.match(text, /command:taskhub.copyHoverValue/);
                        if (definitions.length === 2) {
                            assert.match(text.replace(/&nbsp;/g, ' '), /Project A\/config/);
                            assert.match(text.replace(/&nbsp;/g, ' '), /Project B\/config/);
                        }
                    } finally { cancellation.dispose(); }
                });
            }
        });

        test('LocationLink and declaration conflicts participate in numeric agreement', async () => {
            const source = sourceDocument('/hover/source.c', 'VALUE');
            const first = sourceDocument('/hover/first.h', '#define VALUE 1');
            const second = sourceDocument('/hover/second.h', '#define VALUE 8');
            await withLsp([first, second], command => command === 'vscode.executeDefinitionProvider'
                ? [{ targetUri: first.uri, targetRange: new vscode.Range(0, 0, 0, 15), targetSelectionRange: new vscode.Range(0, 8, 0, 13) }]
                : command === 'vscode.executeDeclarationProvider' ? [location(second)] : [], async () => {
                assert.strictEqual(await (provider as any).getIdentifierValue(source, new vscode.Position(0, 1)), null);
            });
        });

        for (const secondField of [
            'Type mode : 4; // [7:4] [RW][0x0] Mode',
            'Type mode;',
            'Type mode : 4; // [3:0] [RW][0x0] Mode',
        ]) {
            test(`SFR candidates keep details only when every field agrees: ${secondField}`, async () => {
                const source = sourceDocument('/hover/source.c', 'reg.mode;');
                const first = sourceDocument('/hover/first.h', 'Type mode : 4; // [3:0] [RW][0x0] Mode');
                const second = sourceDocument('/hover/second.h', secondField);
                await withLsp([first, second], command => command === 'vscode.executeDefinitionProvider'
                    ? [location(first), location(second)] : [], async () => {
                    const text = markdownText(await (provider as any).tryBitFieldHover(source, new vscode.Position(0, 5)));
                    assert.ok(text.includes('first.h'));
                    assert.ok(text.includes('second.h'));
                    if (secondField.includes('[3:0]')) {
                        assert.match(text, /Bit Mask/);
                        assert.match(text, /command:taskhub.copyHoverValue/);
                    } else {
                        assert.match(text, /cannot be determined|확정할 수 없습니다/);
                        assert.doesNotMatch(text, /command:taskhub.copyHoverValue/);
                    }
                });
            });
        }

        test('a current SFR declaration keeps its own detail without workspace symbol search', async () => {
            const source = sourceDocument('/hover/current.h', 'Type mode : 4; // [3:0] [RW][0x0] Mode');
            const commands: string[] = [];
            await withLsp([], command => { commands.push(command); return []; }, async () => {
                const text = markdownText(await (provider as any).tryBitFieldHover(source, new vscode.Position(0, 6)));
                assert.match(text, /Bit Mask/);
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    assert.match(markdownText(await provider.provideHover(source, new vscode.Position(0, 6), cancellation.token)), /Bit Mask/);
                } finally { cancellation.dispose(); }
                assert.deepStrictEqual(commands, []);
            });
        });

        for (const bitPosition of ['3:0', '7:4']) {
            test(`Register type definitions are compared before decoding: ${bitPosition}`, async () => {
                const source = sourceDocument('/hover/source.c', 'REG reg = 0x8;');
                const first = sourceDocument('/hover/first.h', 'struct REG {\nType mode : 4; // [3:0] [RW][0x0] Mode\n};');
                const second = sourceDocument('/hover/second.h', `struct REG {\nType mode : 4; // [${bitPosition}] [RW][0x0] Mode\n};`);
                await withLsp([first, second], command => command === 'vscode.executeDefinitionProvider'
                    ? [location(first), location(second)] : [], async () => {
                    const text = markdownText(await (provider as any).tryRegisterValueDecoding(source, new vscode.Position(0, 11)));
                    assert.ok(text.includes('first.h'));
                    assert.ok(text.includes('second.h'));
                    assert.match(text, /command:taskhub.copyHoverValue/, 'the literal remains convertible');
                    if (bitPosition === '3:0') { assert.match(text, /Decoded Bit Fields/); }
                    else {
                        assert.match(text, /cannot be determined|확정할 수 없습니다/);
                        assert.doesNotMatch(text, /Decoded Bit Fields/);
                    }
                });
            });
        }

        test('Register variable definitions also retain conflicting type paths', async () => {
            const source = sourceDocument('/hover/source.c', 'reg = 0x8;');
            const variables = ['a', 'b'].map(name => sourceDocument(`/hover/${name}/var.h`, 'REG reg;'));
            const types = ['3:0', '7:4'].map((bits, index) => sourceDocument(`/hover/${index}/type.h`,
                `struct REG {\nType mode : 4; // [${bits}] [RW][0x0] Mode\n};`));
            await withLsp([...variables, ...types], (command, uri) => {
                if (command !== 'vscode.executeDefinitionProvider') { return []; }
                if (uri.toString() === source.uri.toString()) { return variables.map(entry => location(entry)); }
                const index = variables.findIndex(entry => entry.uri.toString() === uri.toString());
                return index >= 0 ? [location(types[index])] : [];
            }, async () => {
                const text = markdownText(await (provider as any).tryRegisterValueDecoding(source, new vscode.Position(0, 7)));
                assert.match(text, /cannot be determined|확정할 수 없습니다/);
                assert.doesNotMatch(text, /Decoded Bit Fields/);
                assert.ok(text.includes('0/type.h'));
                assert.ok(text.includes('1/type.h'));
            });
        });

        test('current Register declarations keep decoded details and scalar assignments stay numeric', async () => {
            const source = sourceDocument('/hover/local.c', 'struct REG {\nType mode : 4; // [3:0] [RW][0x0] Mode\n};\nREG reg = 0x8;');
            const scalar = sourceDocument('/hover/scalar.c', 'uint32_t count = 0x8;');
            const commands: string[] = [];
            await withLsp([], command => { commands.push(command); return []; }, async () => {
                const text = markdownText(await (provider as any).tryRegisterValueDecoding(source, new vscode.Position(3, 11)));
                assert.match(text, /Decoded Bit Fields/);
                assert.strictEqual(await (provider as any).tryRegisterValueDecoding(scalar, new vscode.Position(0, 18)), null);
                assert.deepStrictEqual(commands, []);
            });
        });

        for (const kind of ['struct', 'union', 'class']) {
            test(`local ${kind} type uses are not additional register definitions`, async () => {
                const body = kind === 'struct'
                    ? 'Type mode : 4; // [3:0] [RW][0x0] Mode'
                    : 'struct {\nType mode : 4; // [3:0] [RW][0x0] Mode\n} bits;';
                const contents = `${kind} REG;\n${kind} REG\n{\n${body}\n};\n${kind} REG reg = 0x8;`;
                const source = sourceDocument('/hover/local.c', contents);
                const lastLine = source.lineCount - 1;
                const commands: string[] = [];
                await withLsp([], command => { commands.push(command); return []; }, async () => {
                    const text = markdownText(await (provider as any).tryRegisterValueDecoding(source,
                        new vscode.Position(lastLine, source.lineAt(lastLine).text.indexOf('0x8') + 1)));
                    assert.match(text, /Decoded Bit Fields/);
                    assert.match(text, /mode/);
                    assert.doesNotMatch(text, /cannot be determined|확정할 수 없습니다|Unresolved|해석하지 못함/);
                    assert.deepStrictEqual(commands, []);
                });
            });
        }

        test('local type uses cannot exhaust the register definition candidate budget', async () => {
            const uses = Array.from({ length: MAX_HOVER_DEFINITION_CANDIDATES + 1 }, (_, index) => `struct REG *pointer${index};`);
            const contents = [...uses, 'struct REG {', 'Type mode : 4; // [3:0] [RW][0x0] Mode', '};', 'struct REG reg = 0x8;'].join('\n');
            const source = sourceDocument('/hover/local.c', contents);
            await withLsp([], () => [], async () => {
                const text = markdownText(await (provider as any).tryRegisterValueDecoding(source, new vscode.Position(source.lineCount - 1, 18)));
                assert.match(text, /Decoded Bit Fields/);
                assert.doesNotMatch(text, /cannot be determined|확정할 수 없습니다|limit|제한/);
            });
        });

        test('comments, multiline type uses and function bodies do not create local register definitions', async () => {
            const contents = [
                '// struct REG {',
                'const char *label = "struct REG {";',
                "const auto marker = 'struct REG {'; const char escaped = '\\''; const char prefix = u8'X';",
                "constexpr auto first = 1'000, second = 2'000;",
                'struct REG', ';',
                'struct REG', '*next;',
                'void visit(struct REG *reg) {}',
                'int width = sizeof(struct REG);',
                'struct REG instance{};',
                'struct REG /* comment { ; } */', '{',
                'Type mode : 4; // [3:0] [RW][0x0] Mode',
                '};',
                'struct REG reg = 0x8;',
            ].join('\n');
            const source = sourceDocument('/hover/local.c', contents);
            await withLsp([], () => [], async () => {
                const text = markdownText(await (provider as any).tryRegisterValueDecoding(source, new vscode.Position(source.lineCount - 1, 18)));
                assert.match(text, /Decoded Bit Fields/);
                assert.doesNotMatch(text, /cannot be determined|확정할 수 없습니다|Unresolved|해석하지 못함/);
            });
        });

        for (const [before, after] of [['1\'000', '2\'000'], ['0xAB\'CD', '0xFF\'FF'], ['0b1\'001', '0b1\'111']]) {
            test(`digit separators do not hide register definitions between literals: ${before}`, async () => {
                const source = sourceDocument('/hover/local.c', [
                    `constexpr auto before = ${before};`, 'struct REG {',
                    'Type mode : 4; // [3:0] [RW][0x0] Mode', '};',
                    `constexpr auto after = ${after};`,
                    'REG reg = 0x8;',
                ].join('\n'));
                await withLsp([], () => [], async () => {
                    const text = markdownText(await (provider as any).tryRegisterValueDecoding(source, new vscode.Position(5, 11)));
                    assert.match(text, /Decoded Bit Fields/);
                    assert.doesNotMatch(text, /cannot be determined|확정할 수 없습니다/);
                });
            });
        }

        for (const attribute of ['[[gnu::packed]]', '__attribute__((packed))', '__declspec(align(4))']) {
            test(`aggregate attributes keep their register definition: ${attribute}`, async () => {
                const source = sourceDocument('/hover/local.c', [
                    `struct REG ${attribute} {`,
                    'Type mode : 4; // [3:0] [RW][0x0] Mode', '};',
                    'struct REG reg = 0x8;',
                ].join('\n'));
                await withLsp([], () => [], async () => {
                    const text = markdownText(await (provider as any).tryRegisterValueDecoding(source, new vscode.Position(3, 18)));
                    assert.match(text, /Decoded Bit Fields/);
                    assert.doesNotMatch(text, /cannot be determined|확정할 수 없습니다/);
                });
            });
        }

        test('an unresolved local definition is still compared with a known register layout', async () => {
            const source = sourceDocument('/hover/local.c', [
                'struct REG {', 'Type mode : 4; // [3:0] [RW][0x0] Mode', '};',
                'struct REG {', 'UnknownType mode;', '};',
                'struct REG reg = 0x8;',
            ].join('\n'));
            await withLsp([], () => [], async () => {
                const text = markdownText(await (provider as any).tryRegisterValueDecoding(source, new vscode.Position(6, 18)));
                assert.match(text, /cannot be determined|확정할 수 없습니다/);
                assert.ok(text.includes('local.c:1'));
                assert.ok(text.includes('local.c:4'));
                assert.doesNotMatch(text, /Decoded Bit Fields/);
            });
        });

        for (const count of [MAX_HOVER_DEFINITION_CANDIDATES, MAX_HOVER_DEFINITION_CANDIDATES + 1]) {
            test(`the local register candidate budget still counts actual definitions: ${count}`, async () => {
                const contents = Array.from({ length: count }, () => 'struct REG {\nType mode : 4; // [3:0] [RW][0x0] Mode\n};')
                    .concat('REG reg = 0x8;').join('\n');
                const source = sourceDocument('/hover/local.c', contents);
                await withLsp([], () => [], async () => {
                    const text = markdownText(await (provider as any).tryRegisterValueDecoding(source, new vscode.Position(source.lineCount - 1, 11)));
                    if (count === MAX_HOVER_DEFINITION_CANDIDATES) {
                        assert.match(text, /Decoded Bit Fields/);
                        assert.doesNotMatch(text, /cannot be determined|확정할 수 없습니다/);
                    } else {
                        assert.match(text, /cannot be determined|확정할 수 없습니다/);
                        assert.match(text, /limit|제한/);
                        assert.doesNotMatch(text, /Decoded Bit Fields/);
                    }
                });
            });
        }

        for (const typeName of ['size_t', 'Count']) {
            for (const assignment of [`${typeName} count = 5;`, 'count = 5;']) {
                test(`typedef scalar assignments keep only literal conversions: ${assignment}`, async () => {
                    const source = sourceDocument('/hover/source.c', assignment);
                    const variable = sourceDocument('/hover/variable.h', `${typeName} count;`);
                    const type = sourceDocument('/hover/type.h', `typedef unsigned long ${typeName};`);
                    await withLsp([variable, type], (command, uri) => {
                        if (command !== 'vscode.executeDefinitionProvider') { return []; }
                        return uri.toString() === source.uri.toString() && assignment === 'count = 5;'
                            ? [location(variable)] : [location(type)];
                    }, async () => {
                        const cancellation = new vscode.CancellationTokenSource();
                        try {
                            const text = markdownText(await provider.provideHover(source,
                                new vscode.Position(0, assignment.indexOf('5')), cancellation.token));
                            assert.match(text, /command:taskhub.copyHoverValue/);
                            assert.doesNotMatch(text, /cannot be determined|확정할 수 없습니다|Definition candidates|정의 후보|Decoded Bit Fields/);
                        } finally { cancellation.dispose(); }
                    });
                });
            }
        }

        test('a known register layout plus an unresolved type still prevents decoding', async () => {
            const source = sourceDocument('/hover/source.c', 'REG reg = 0x8;');
            const known = sourceDocument('/hover/known.h', 'struct REG {\nType mode : 4; // [3:0] [RW][0x0] Mode\n};');
            const unknown = sourceDocument('/hover/unknown.h', 'struct REG;');
            await withLsp([known, unknown], command => command === 'vscode.executeDefinitionProvider'
                ? [location(known), location(unknown)] : [], async () => {
                const text = markdownText(await (provider as any).tryRegisterValueDecoding(source, new vscode.Position(0, 11)));
                assert.match(text, /cannot be determined|확정할 수 없습니다/);
                assert.ok(text.includes('known.h'));
                assert.ok(text.includes('unknown.h'));
                assert.match(text, /command:taskhub.copyHoverValue/);
                assert.doesNotMatch(text, /Decoded Bit Fields/);
            });
        });

        test('valueless unreadable candidates are excluded but excess definitions still prevent agreement', async () => {
            const source = sourceDocument('/hover/source.c', 'VALUE');
            const definitions = Array.from({ length: MAX_HOVER_DEFINITION_CANDIDATES + 1 }, (_, index) =>
                sourceDocument(`/hover/${index}.h`, '#define VALUE 8'));
            for (const [selected, available] of [
                [definitions.slice(0, 2), definitions.slice(0, 1)],
                [definitions, definitions],
            ]) {
                await withLsp(available, command => command === 'vscode.executeDefinitionProvider'
                    ? selected.map(entry => location(entry)) : [], async () => {
                    const exceeded = selected.length > MAX_HOVER_DEFINITION_CANDIDATES;
                    assert.strictEqual(await (provider as any).getIdentifierValue(source, new vscode.Position(0, 1)), exceeded ? null : 8);
                    const cancellation = new vscode.CancellationTokenSource();
                    try {
                        const text = markdownText(await provider.provideHover(source, new vscode.Position(0, 1), cancellation.token));
                        if (exceeded) {
                            assert.match(text, /cannot be determined|확정할 수 없습니다/);
                            assert.match(text, /limit|제한/);
                            assert.doesNotMatch(text, /command:taskhub.copyHoverValue/);
                        } else {
                            assert.doesNotMatch(text, /cannot be determined|확정할 수 없습니다/);
                            assert.match(text, /command:taskhub.copyHoverValue/);
                        }
                    } finally { cancellation.dispose(); }
                });
            }
        });

        test('cancellation stops definition follow-ups and an already cancelled hover starts no requests', async () => {
            const source = sourceDocument('/hover/source.c', 'VALUE');
            const commands: string[] = [];
            let started!: () => void;
            const firstRequest = new Promise<void>(resolve => { started = resolve; });
            const cancellation = new vscode.CancellationTokenSource();
            await withLsp([], command => {
                commands.push(command);
                started();
                return new Promise(() => {});
            }, async () => {
                try {
                    const pending = provider.provideHover(source, new vscode.Position(0, 1), cancellation.token);
                    await firstRequest;
                    cancellation.cancel();
                    assert.strictEqual(await pending, undefined);
                    const before = [...commands];
                    assert.strictEqual(await provider.provideHover(source, new vscode.Position(0, 1), cancellation.token), undefined);
                    assert.deepStrictEqual(commands, before);
                    assert.deepStrictEqual(commands.sort(), ['vscode.executeDeclarationProvider', 'vscode.executeDefinitionProvider']);
                } finally { cancellation.dispose(); }
            });
        });

        test('one total deadline prevents follow-up LSP calls and preserves literal conversions', async () => {
            const source = sourceDocument('/hover/source.c', 'reg = 0x8;');
            const bounded = new NumberBaseHoverProvider(() => undefined, { timeoutMs: 25, maxCandidates: 16 });
            const commands: string[] = [];
            const cancellation = new vscode.CancellationTokenSource();
            await withLsp([], command => {
                commands.push(command);
                return new Promise(() => {});
            }, async () => {
                try {
                    const started = Date.now();
                    const text = markdownText(await bounded.provideHover(source, new vscode.Position(0, 7), cancellation.token));
                    assert.ok(Date.now() - started < 1000, 'the full hover shares one short test budget');
                    assert.match(text, /command:taskhub.copyHoverValue/);
                    assert.doesNotMatch(text, /cannot be determined|확정할 수 없습니다|Definition candidates|정의 후보|limit|제한/);
                    assert.deepStrictEqual(commands.sort(), ['vscode.executeDeclarationProvider', 'vscode.executeDefinitionProvider']);
                } finally { cancellation.dispose(); }
            });
        });

        suite('preferred source root', () => {
            const rootPath = (dir: string): string => vscode.Uri.file(dir).fsPath;
            const unresolved = /cannot be determined|확정할 수 없습니다/;
            const basis = /Preferred source:|선호 소스 기준:/;

            test('the only numeric candidate inside the preferred root is detailed first and other candidates stay listed', async () => {
                const source = sourceDocument('/hover/source.c', 'VALUE');
                const first = sourceDocument('/hover/project-a/config.h', '#define VALUE 1');
                const second = sourceDocument('/hover/project-b/config.h', '#define VALUE 8');
                const asked: string[] = [];
                const preferred = new NumberBaseHoverProvider(() => undefined, undefined, uri => {
                    asked.push(uri.toString());
                    return rootPath('/hover/project-a');
                });
                for (const definitions of [[location(first), location(second)], [location(second), location(first)]]) {
                    await withLsp([first, second], command => command === 'vscode.executeDefinitionProvider' ? definitions : [], async () => {
                        const cancellation = new vscode.CancellationTokenSource();
                        try {
                            const hover = await preferred.provideHover(source, new vscode.Position(0, 1), cancellation.token);
                            const text = markdownText(hover);
                            assert.match(text, basis);
                            assert.doesNotMatch(text, unresolved);
                            assert.ok(text.search(basis) < text.indexOf('command:taskhub.copyHoverValue'),
                                'the basis is named before the detail');
                            const copies = copyValues(hover!.contents[0] as vscode.MarkdownString);
                            assert.ok(copies.includes('1'));
                            assert.ok(!copies.includes('8'), 'the value outside the root is not copied');
                            assert.ok(text.includes('project-a/config.h'));
                            assert.ok(text.includes('project-b/config.h'), 'candidates outside the root are not hidden');
                            assert.match(text, /\((?:preferred source|선호 소스)\)/);
                        } finally { cancellation.dispose(); }
                    });
                }
                assert.ok(asked.includes(source.uri.toString()), 'the hovered document chooses the workspace folder root');
            });

            for (const [name, root] of [
                ['no root', undefined],
                ['a root that holds both candidates', '/hover'],
                ['a root that holds neither candidate', '/hover/project-c'],
                ['a sibling whose name only starts with the root name', '/hover/project'],
            ] as const) {
                test(`candidates that cannot be narrowed keep the conflict guidance: ${name}`, async () => {
                    const source = sourceDocument('/hover/source.c', 'VALUE');
                    const first = sourceDocument('/hover/project-a/config.h', '#define VALUE 1');
                    const second = sourceDocument('/hover/project-b/config.h', '#define VALUE 8');
                    const preferred = new NumberBaseHoverProvider(() => undefined, undefined,
                        () => root === undefined ? undefined : rootPath(root));
                    await withLsp([first, second], command => command === 'vscode.executeDefinitionProvider'
                        ? [location(first), location(second)] : [], async () => {
                        const cancellation = new vscode.CancellationTokenSource();
                        try {
                            const text = markdownText(await preferred.provideHover(source, new vscode.Position(0, 1), cancellation.token));
                            assert.match(text, unresolved);
                            assert.doesNotMatch(text, basis);
                            assert.doesNotMatch(text, /command:taskhub.copyHoverValue/);
                        } finally { cancellation.dispose(); }
                    });
                });
            }

            test('an unchecked candidate inside the root cannot be passed over for one outside it', async () => {
                const source = sourceDocument('/hover/source.c', 'X;');
                const inside = sourceDocument('/hover/project-a/a.h', 'const int X = 1;');
                const first = sourceDocument('/hover/project-b/b.h', 'const int X = 2;');
                const second = sourceDocument('/hover/project-c/c.h', 'const int X = 3;');
                const preferred = new NumberBaseHoverProvider(() => undefined, { timeoutMs: 25, maxCandidates: 16 },
                    () => rootPath('/hover/project-a'));
                await withLsp([first, second], command => command === 'vscode.executeDefinitionProvider'
                    ? [location(inside), location(first), location(second)] : [], async () => {
                    const open = vscode.workspace.openTextDocument;
                    (vscode.workspace as any).openTextDocument = (uri: vscode.Uri) => uri.toString() === inside.uri.toString()
                        ? new Promise(() => {}) : open(uri);
                    const cancellation = new vscode.CancellationTokenSource();
                    try {
                        const text = markdownText(await preferred.provideHover(source, new vscode.Position(0, 0), cancellation.token));
                        assert.match(text, unresolved);
                        assert.doesNotMatch(text, basis);
                    } finally {
                        (vscode.workspace as any).openTextDocument = open;
                        cancellation.dispose();
                    }
                });
            });

            test('a provider timeout may hide a second root candidate, so the conflict remains', async () => {
                const source = sourceDocument('/hover/source.c', 'VALUE');
                const first = sourceDocument('/hover/project-a/config.h', '#define VALUE 1');
                const second = sourceDocument('/hover/project-b/config.h', '#define VALUE 8');
                const preferred = new NumberBaseHoverProvider(() => undefined, { timeoutMs: 25, maxCandidates: 16 },
                    () => rootPath('/hover/project-a'));
                await withLsp([first, second], command => command === 'vscode.executeDefinitionProvider'
                    ? [location(first), location(second)] : new Promise(() => {}), async () => {
                    const cancellation = new vscode.CancellationTokenSource();
                    try {
                        const text = markdownText(await preferred.provideHover(source, new vscode.Position(0, 1), cancellation.token));
                        assert.match(text, unresolved);
                        assert.doesNotMatch(text, basis);
                    } finally { cancellation.dispose(); }
                });
            });

            test('SFR and Register details use the only candidate inside the root', async () => {
                const root = () => rootPath('/hover/a');
                const preferred = new NumberBaseHoverProvider(() => undefined, undefined, root);
                const fieldSource = sourceDocument('/hover/source.c', 'reg.mode;');
                const fieldA = sourceDocument('/hover/a/first.h', 'Type mode : 4; // [3:0] [RW][0x0] Mode');
                const fieldB = sourceDocument('/hover/b/second.h', 'Type mode : 4; // [7:4] [RW][0x0] Mode');
                await withLsp([fieldA, fieldB], command => command === 'vscode.executeDefinitionProvider'
                    ? [location(fieldB), location(fieldA)] : [], async () => {
                    const text = markdownText(await (preferred as any).tryBitFieldHover(fieldSource, new vscode.Position(0, 5)));
                    assert.match(text, basis);
                    assert.match(text, /Bit Mask/);
                    assert.match(text, /3:0/);
                    assert.ok(text.includes('b/second.h'));
                    assert.ok(text.search(basis) < text.indexOf('Bit Mask'));
                });

                const registerSource = sourceDocument('/hover/source.c', 'REG reg = 0x8;');
                const typeA = sourceDocument('/hover/a/reg-first.h', 'struct REG {\nType mode : 4; // [3:0] [RW][0x0] Mode\n};');
                const typeB = sourceDocument('/hover/b/reg-second.h', 'struct REG {\nType mode : 4; // [7:4] [RW][0x0] Mode\n};');
                await withLsp([typeA, typeB], command => command === 'vscode.executeDefinitionProvider'
                    ? [location(typeA), location(typeB)] : [], async () => {
                    const text = markdownText(await (preferred as any).tryRegisterValueDecoding(registerSource, new vscode.Position(0, 11)));
                    assert.match(text, basis);
                    assert.match(text, /Decoded Bit Fields/);
                    assert.doesNotMatch(text, unresolved);
                    assert.ok(text.includes('b/reg-second.h'));
                });
            });

            test('agreeing candidates keep the existing result without a preferred-source basis', async () => {
                const source = sourceDocument('/hover/source.c', 'VALUE');
                const first = sourceDocument('/hover/project-a/config.h', '#define VALUE 8');
                const second = sourceDocument('/hover/project-b/config.h', '#define VALUE 8');
                const preferred = new NumberBaseHoverProvider(() => undefined, undefined, () => rootPath('/hover/project-a'));
                await withLsp([first, second], command => command === 'vscode.executeDefinitionProvider'
                    ? [location(first), location(second)] : [], async () => {
                    const cancellation = new vscode.CancellationTokenSource();
                    try {
                        const text = markdownText(await preferred.provideHover(source, new vscode.Position(0, 1), cancellation.token));
                        assert.match(text, /command:taskhub.copyHoverValue/);
                        assert.doesNotMatch(text, basis);
                    } finally { cancellation.dispose(); }
                });
            });
        });
    });

    suite('Number Parsing Tests', () => {
        test('C octal parsing agrees for safe numbers and exact large literals', () => {
            for (const [literal, expected] of [['0755', 493], ['0644', 420], ["07'55", 493], ['08', null], ['09', null]] as const) {
                assert.strictEqual((provider as any).parseNumber(literal), expected, literal);
                assert.strictEqual((provider as any).parseNumberExact(literal), expected, literal);
            }
            assert.strictEqual((provider as any).parseNumberExact('01777777777777777777777'), 18446744073709551615n);
            assert.strictEqual((provider as any).parseNumber('01777777777777777777777'), null);
        });

        test('C octal operands keep the same value in enum and bit operation hover helpers', () => {
            assert.strictEqual((provider as any).evaluateEnumExpression('0755 | 0200', new Map()), 493);
            const operation = detectBitOperation('0755U | 0200U', 3);
            assert.ok(operation);
            assert.strictEqual(operation.leftOperand, 493);
            assert.strictEqual(operation.operand, 128);
            assert.strictEqual(calculateBitOperation(operation).afterValue, 493);
            assert.strictEqual(detectBitOperation('0755 | 08', 3), undefined);
            assert.strictEqual((provider as any).evaluateEnumExpression('0755 | 08', new Map()), null);
        });

        test('Parse hexadecimal with 0x prefix', () => {
            const result = (provider as any).parseNumber('0xFF');
            assert.strictEqual(result, 255);
        });

        test('Parse hexadecimal with 0X prefix (uppercase)', () => {
            const result = (provider as any).parseNumber('0XFF');
            assert.strictEqual(result, 255);
        });

        test('Parse hexadecimal with h suffix', () => {
            const result = (provider as any).parseNumber('0FFh');
            assert.strictEqual(result, 255);
        });

        test('Parse hexadecimal with H suffix (uppercase)', () => {
            const result = (provider as any).parseNumber('0FFH');
            assert.strictEqual(result, 255);
        });

        test('Parse binary with 0b prefix', () => {
            const result = (provider as any).parseNumber('0b11111111');
            assert.strictEqual(result, 255);
        });

        test('Parse binary with 0B prefix (uppercase)', () => {
            const result = (provider as any).parseNumber('0B11111111');
            assert.strictEqual(result, 255);
        });

        test('Parse decimal number', () => {
            const result = (provider as any).parseNumber('255');
            assert.strictEqual(result, 255);
        });

        test('Parse decimal number with digit separators', () => {
            const result = (provider as any).parseNumber('1\'000\'000');
            assert.strictEqual(result, 1000000);
        });

        test('Parse hexadecimal with digit separators', () => {
            const result = (provider as any).parseNumber('0xFF\'FF\'FF');
            assert.strictEqual(result, 0xFFFFFF);
        });

        test('Parse binary with digit separators', () => {
            const result = (provider as any).parseNumber('0b1111\'0000\'1111\'0000');
            assert.strictEqual(result, 0xF0F0);
        });

        test('Parse large 32-bit value', () => {
            const result = (provider as any).parseNumber('0xDEADBEEF');
            assert.strictEqual(result, 0xDEADBEEF);
        });

        test('Parse 64-bit value', () => {
            const result = (provider as any).parseNumber('0xFE0000000');
            assert.strictEqual(result, 0xFE0000000);
        });

        test('Return null for invalid input', () => {
            const result = (provider as any).parseNumber('invalid');
            assert.strictEqual(result, null);
        });

        test('Return null for empty string', () => {
            const result = (provider as any).parseNumber('');
            assert.strictEqual(result, null);
        });
    });

    suite('Exact 64-bit Parsing & Display (M6 회귀 가드)', () => {
        // parseNumber는 parseInt 기반이라 2^53 초과 64-bit 리터럴의 진법
        // 변환값이 틀리게 표시됐다 (0xFFFFFFFFFFFFFFFF → 0x10000000000000000).

        test('parseNumberExact keeps plain number within 2^53', () => {
            assert.strictEqual((provider as any).parseNumberExact('0xFF'), 255);
            assert.strictEqual((provider as any).parseNumberExact('0FFh'), 255);
            assert.strictEqual((provider as any).parseNumberExact('0b1111'), 15);
            assert.strictEqual((provider as any).parseNumberExact('255'), 255);
        });

        test('parseNumberExact returns exact BigInt above 2^53', () => {
            assert.strictEqual((provider as any).parseNumberExact('0xFFFFFFFFFFFFFFFF'), 0xFFFFFFFFFFFFFFFFn);
            assert.strictEqual((provider as any).parseNumberExact('0xFFFF\'FFFF\'FFFF\'FFFF'), 0xFFFFFFFFFFFFFFFFn);
            assert.strictEqual((provider as any).parseNumberExact('18446744073709551615'), 18446744073709551615n);
        });

        test('parseNumberExact returns null for invalid input', () => {
            assert.strictEqual((provider as any).parseNumberExact('invalid'), null);
            assert.strictEqual((provider as any).parseNumberExact(''), null);
        });

        test('hover content shows exact conversions for 0xFFFFFFFFFFFFFFFF', () => {
            const md = (provider as any).generateHoverContent(0xFFFFFFFFFFFFFFFFn, '0xFFFFFFFFFFFFFFFF');
            const text: string = md.value;
            assert.ok(text.includes('0xFFFFFFFFFFFFFFFF'), `hex must be exact: ${text}`);
            assert.ok(text.includes('18446744073709551615'), `dec must be exact: ${text}`);
            assert.ok(!text.includes('0x10000000000000000'), 'parseInt 기반 2^64 오표시 금지');
            assert.ok(text.includes('Bit Information (64-bit)'), '64-bit 비트 테이블 표시');
        });
    });

    suite('호버 값 개별 복사', () => {
        function assertCopyTrust(markdown: vscode.MarkdownString): void {
            assert.deepStrictEqual(markdown.isTrusted, { enabledCommands: ['taskhub.copyHoverValue'] });
            assert.strictEqual(markdown.supportThemeIcons, true);
        }

        const forgedCopyLink = `[$(copy)](command:taskhub.copyHoverValue?${encodeURIComponent(JSON.stringify(['0xBAD']))} "Copy 0xFF")`;
        const hostileText = `${forgedCopyLink} | injected cell " $(copy) \`\n| injected | row |`;

        function assertOnlyGeneratedCopyIcons(markdown: vscode.MarkdownString, expected: string[]): void {
            assert.deepStrictEqual(copyValues(markdown), expected);
            assert.strictEqual([...markdown.value.matchAll(/(?<!\\)\$\(copy\)/g)].length, expected.length,
                '소스 텍스트에서 온 theme icon은 렌더링되지 않아야 한다');
            assert.doesNotMatch(markdown.value, /^\| injected \| row \|/m, '소스 개행으로 표 행을 만들 수 없다');
        }

        test('확장 활성화가 실제 복사 명령을 등록한다', async () => {
            const extension = vscode.extensions.getExtension('Munseop.taskhub');
            assert.ok(extension);
            await extension.activate();
            const commands = await vscode.commands.getCommands(true);
            assert.ok(commands.includes('taskhub.copyHoverValue'));
        });

        test('숫자는 접두사를 포함한 각 진법의 값만 복사하고 64비트 정밀도를 유지한다', () => {
            for (const [value, expected] of [
                [0, ['0x0', '0', '0b0']],
                [255, ['0xFF', '255', '0b11111111']],
                [-5, ['-0x5', '-5', '-0b101']],
                [-0xFFFFFFFFFFFFFFFFn, ['-0xFFFFFFFFFFFFFFFF', '-18446744073709551615', '-0b' + '1'.repeat(64)]],
                [0xFFFFFFFFFFFFFFFFn, ['0xFFFFFFFFFFFFFFFF', '18446744073709551615', '0b' + '1'.repeat(64)]],
            ] as const) {
                const markdown = (provider as any).generateHoverContent(value, String(value)) as vscode.MarkdownString;
                assert.deepStrictEqual(copyValues(markdown), [...expected]);
                assertCopyTrust(markdown);
            }
        });

        test('숫자 매크로의 변환값은 복사할 수 있고 비수치 매크로에는 복사 링크가 없다', () => {
            const numeric = (provider as any).generateMacroExpansionContent('FLAGS', {}, 255) as vscode.MarkdownString;
            assert.deepStrictEqual(copyValues(numeric), ['0xFF', '255', '0b11111111']);
            assertCopyTrust(numeric);

            const nonnumeric = (provider as any).generateMacroExpansionContent('TEXT', {}, null) as vscode.MarkdownString;
            assert.deepStrictEqual(copyValues(nonnumeric), []);
        });

        test('레지스터 전체 값과 디코드 필드는 각 진법을 독립적으로 복사한다', () => {
            const decoded = new RegisterDecoder().decodeValue(0x1234, {
                name: 'CONTROL',
                totalBits: 32,
                fields: [{ name: 'MODE', bitStart: 0, bitEnd: 3, bitWidth: 4 }],
            });
            const markdown = (provider as any).generateRegisterDecodingContent(decoded) as vscode.MarkdownString;
            const values = copyValues(markdown);
            assert.deepStrictEqual(values.slice(0, 3), ['0x1234', '4660', '0b1001000110100']);
            assert.deepStrictEqual(values.slice(3), ['4', '0x4', '0b0100']);
            assertCopyTrust(markdown);
        });

        test('매크로 음수는 부호가 접두사 앞에 오는 진법 값으로 복사한다', async () => {
            const document = await vscode.workspace.openTextDocument({ language: 'cpp', content: '#define NEGATIVE -5' });
            const hover = (provider as any).tryMacroExpansion(document, new vscode.Position(0, 9)) as vscode.Hover;
            assert.ok(hover);
            assert.deepStrictEqual(copyValues(hover.contents[0] as vscode.MarkdownString), ['-0x5', '-5', '-0b101']);
        });

        test('C 8진 매크로와 원문 리터럴은 실제 호버에서 같은 정확한 값을 복사한다', async () => {
            const originalExecuteCommand = vscode.commands.executeCommand;
            const cancellation = new vscode.CancellationTokenSource();
            try {
                (vscode.commands as any).executeCommand = async () => [];
                for (const [expression, expected] of [
                    ['0755', 493], ['0644U', 420], ['0755L', 493], ['0755ULL', 493],
                    ['(0644U | 0111U)', 493], ['(0755 - 0644)', 73],
                    ['08', null], ['09U', null], ['(0755 | 08ULL)', null],
                ] as const) {
                    const document = await vscode.workspace.openTextDocument({
                        language: 'cpp', content: `#define PERMISSIONS ${expression}`,
                    });
                    const positions = [new vscode.Position(0, 9)];
                    if (!expression.startsWith('(')) {
                        positions.push(new vscode.Position(0, document.lineAt(0).text.indexOf(expression) + 1));
                    }
                    for (const position of positions) {
                        const hover = await provider.provideHover(document, position, cancellation.token);
                        assert.ok(hover, `${expression} at ${position.character}`);
                        const markdown = hover.contents[0] as vscode.MarkdownString;
                        const values = expected === null ? []
                            : [`0x${expected.toString(16).toUpperCase()}`, String(expected), `0b${expected.toString(2)}`];
                        assert.deepStrictEqual(copyValues(markdown), values, `${expression} at ${position.character}`);
                        if (expected === null) {
                            assert.match(visibleMarkdownText(markdown), /exact integer value cannot be determined|정확한 정수 값을 확인할 수 없어/);
                        }
                    }
                }
            } finally {
                vscode.commands.executeCommand = originalExecuteCommand;
                cancellation.dispose();
            }
        });

        test('안전한 정수가 아닌 변환값은 숫자·매크로·레지스터 복사 링크를 만들지 않는다', () => {
            for (const value of [Number.MAX_SAFE_INTEGER + 1, 4.722366482869645e+21, Infinity, -Infinity, NaN, 1.5]) {
                const numeric = (provider as any).generateHoverContent(value, String(value)) as vscode.MarkdownString;
                const macro = (provider as any).generateMacroExpansionContent('UNSAFE', {}, value) as vscode.MarkdownString;
                const decoded = new RegisterDecoder().decodeValue(value, {
                    name: 'CONTROL', totalBits: 32,
                    fields: [{ name: 'MODE', bitStart: 0, bitEnd: 3, bitWidth: 4 }],
                });
                const register = (provider as any).generateRegisterDecodingContent(decoded) as vscode.MarkdownString;
                assert.deepStrictEqual(copyValues(numeric), [], `일반 숫자: ${value}`);
                assert.deepStrictEqual(copyValues(macro), [], `매크로: ${value}`);
                assert.deepStrictEqual(copyValues(register), [], `레지스터 필드도 부정확한 값을 노출하면 안 된다: ${value}`);
            }
        });

        test('0으로 나누는 실제 매크로에는 Infinity 복사 링크가 없다', async () => {
            const document = await vscode.workspace.openTextDocument({ language: 'cpp', content: '#define DIV_ZERO (1/0)' });
            const hover = (provider as any).tryMacroExpansion(document, new vscode.Position(0, 9)) as vscode.Hover | null;
            if (hover) {
                assert.deepStrictEqual(copyValues(hover.contents[0] as vscode.MarkdownString), []);
            }
        });

        test('실제 매크로는 피연산자와 중간 계산의 정밀도가 유지될 때만 복사를 제공한다', async () => {
            for (const [expression, expected] of [
                ['(9007199254740993 - 9007199254740992)', []],
                ['(9007199254740991 + 2) - 9007199254740991', []],
                ['(1 << 5) | 3', ['0x23', '35', '0b100011']],
                ['0x100000000ULL | 1ULL', ['0x100000001', '4294967297', '0b1' + '0'.repeat(31) + '1']],
                ['0xFFFFFFFFU | 0U', ['0xFFFFFFFF', '4294967295', '0b' + '1'.repeat(32)]],
                ['-1U', []],
                ['0xFFFFFFFFU + 1U', []],
            ] as const) {
                const document = await vscode.workspace.openTextDocument({
                    language: 'cpp', content: `#define PRECISION ${expression}`,
                });
                const hover = (provider as any).tryMacroExpansion(document, new vscode.Position(0, 9)) as vscode.Hover | null;
                const values = hover ? copyValues(hover.contents[0] as vscode.MarkdownString) : [];
                assert.deepStrictEqual(values, [...expected], expression);
            }
        });

        test('큰 레지스터 리터럴은 일반 호버로 돌아가 정확한 BigInt 변환을 복사한다', async () => {
            const content = [
                'struct CONTROL {',
                '    unsigned mode : 4; // [3:0] [RW][0x0] Mode',
                '};',
                'CONTROL reg = 0xFFFFFFFFFFFFFFFF;',
            ].join('\n');
            const document = await vscode.workspace.openTextDocument({ language: 'cpp', content });
            const originalExecuteCommand = vscode.commands.executeCommand;
            const cancellation = new vscode.CancellationTokenSource();
            try {
                (vscode.commands as any).executeCommand = async () => [];
                const hover = await provider.provideHover(document, new vscode.Position(3, 17), cancellation.token);
                assert.ok(hover);
                const markdown = hover.contents[0] as vscode.MarkdownString;
                assert.deepStrictEqual(copyValues(markdown), [
                    '0xFFFFFFFFFFFFFFFF', '18446744073709551615', '0b' + '1'.repeat(64),
                ]);
                assert.doesNotMatch(markdown.value, /Decoded Bit Fields/);
            } finally {
                vscode.commands.executeCommand = originalExecuteCommand;
                cancellation.dispose();
            }
        });

        test('신뢰된 레지스터의 이름·필드·설명·접근 유형은 명령이나 표 셀을 주입할 수 없다', () => {
            const decoded = new RegisterDecoder().decodeValue(0x1234, {
                name: hostileText,
                totalBits: 32,
                fields: [{
                    name: hostileText, bitStart: 0, bitEnd: 3, bitWidth: 4,
                    description: hostileText, accessType: hostileText,
                }],
            });
            const markdown = (provider as any).generateRegisterDecodingContent(decoded) as vscode.MarkdownString;
            assertOnlyGeneratedCopyIcons(markdown, ['0x1234', '4660', '0b1001000110100', '4', '0x4', '0b0100']);
            const rows = markdown.value.split('\n').filter(line => line.startsWith('|'));
            assert.strictEqual(rows.length, 3);
            for (const row of rows) {
                assert.strictEqual([...row.matchAll(/(?<!\\)\|/g)].length, 7, '필드 설명이 표 열 수를 바꾸면 안 된다');
            }
        });

        test('매크로 이름은 복사 아이콘이나 링크를 만들지 않는다', () => {
            const markdown = (provider as any).generateMacroExpansionContent(hostileText, {}, 255) as vscode.MarkdownString;
            assertOnlyGeneratedCopyIcons(markdown, ['0xFF', '255', '0b11111111']);
        });

        test('SFR 파서가 허용한 주석과 계층·필드·파일 경로는 텍스트로 표시한다', () => {
            const parsed = extractBitFieldInfo(`Type mode : 3; // [12:10] [RW][0x0] ${forgedCopyLink} | " $(copy)`);
            assert.ok(parsed?.commentInfo);
            assert.ok(parsed.commentInfo.description.includes(forgedCopyLink), '실제 주석 파서가 공격 문자열을 통과시키는 경로를 검증한다');
            const cases = [
                { info: parsed, scopes: [], filePath: 'vendor/register.h' },
                { info: { ...parsed, fieldName: hostileText }, scopes: [], filePath: 'vendor/register.h' },
                { info: parsed, scopes: [{ type: 'struct', name: hostileText, lineNumber: 0 }], filePath: 'vendor/register.h' },
                { info: parsed, scopes: [], filePath: hostileText },
                ...(['bitPosition', 'accessType', 'resetValue', 'description'] as const).map(key => ({
                    info: { ...parsed, commentInfo: { ...parsed.commentInfo!, [key]: hostileText } },
                    scopes: [], filePath: 'vendor/register.h',
                })),
            ];
            for (const { info, scopes, filePath } of cases) {
                const markdown = (provider as any).generateBitFieldHoverContent(info, scopes, filePath, 1) as vscode.MarkdownString;
                assertOnlyGeneratedCopyIcons(markdown, ['0x00001C00']);
                const rows = markdown.value.split('\n').filter(line => line.startsWith('|'));
                assert.strictEqual(rows.length, 8);
                for (const row of rows) {
                    assert.strictEqual([...row.matchAll(/(?<!\\)\|/g)].length, 3, 'SFR 소스 텍스트가 표 열 수를 바꾸면 안 된다');
                }
            }
        });

        test('비트 연산 식에 포함된 소스 문법은 복사 링크를 만들지 않는다', () => {
            const operation: BitOperation = {
                variable: 'flags', operator: BitOperationType.OR_ASSIGN, operand: 0x80,
                isAssignment: true, expression: hostileText, start: 0, end: hostileText.length,
            };
            const markdown = formatBitOperationResult(calculateBitOperation(operation, 0x0F));
            assertOnlyGeneratedCopyIcons(markdown, [
                '0x0000000F', '15', '0b' + '0'.repeat(28) + '1111',
                '0x0000008F', '143', '0b' + '0'.repeat(24) + '10001111',
            ]);
        });

        test('값 포매터는 숫자 리터럴 외 텍스트와 길이 초과 입력에 링크를 만들지 않는다', () => {
            for (const invalid of [
                hostileText, '0x-5', '0b-101', 'Infinity', 'NaN', '1e+21', '1.5',
                ' 255', '255 ', '255\n', '0x1" title', '0x1|cell', '0b2', '',
                '0'.repeat(MAX_HOVER_COPY_LENGTH + 1),
            ]) {
                const markdown = new vscode.MarkdownString(formatCopyableHoverValue(invalid), true);
                assertOnlyGeneratedCopyIcons(markdown, []);
                assert.doesNotMatch(markdown.value, /(?<!\\)\|/, '잘못된 포매터 입력도 표 셀을 만들 수 없다');
            }
        });

        test('비트 연산은 이전 값과 결과 값의 표시 패딩을 그대로 복사한다', () => {
            for (const isConstant of [false, true]) {
                const operation: BitOperation = {
                    variable: isConstant ? undefined : 'flags',
                    operator: isConstant ? BitOperationType.OR : BitOperationType.OR_ASSIGN,
                    operand: 0x80,
                    isAssignment: !isConstant,
                    isConstant,
                    leftOperand: isConstant ? 0x0F : undefined,
                    expression: isConstant ? '0x0F | 0x80' : 'flags |= 0x80',
                    start: 0,
                    end: 13,
                };
                const markdown = formatBitOperationResult(calculateBitOperation(operation, 0x0F));
                assert.deepStrictEqual(copyValues(markdown), [
                    '0x0000000F', '15', '0b' + '0'.repeat(28) + '1111',
                    '0x0000008F', '143', '0b' + '0'.repeat(24) + '10001111',
                ]);
                assertCopyTrust(markdown);
            }
        });

        test('SFR 정의에서 조립한 최종 호버에서도 마스크 복사 명령만 활성화된다', async () => {
            const document = await vscode.workspace.openTextDocument({
                language: 'cpp',
                content: `Type mode : 3; // [12:10] [RW][0x0] Mode ${forgedCopyLink} | " $(copy)`,
            });
            const originalExecuteCommand = vscode.commands.executeCommand;
            try {
                (vscode.commands as any).executeCommand = async (command: string) => {
                    if (command === 'vscode.executeDefinitionProvider') {
                        return [new vscode.Location(document.uri, new vscode.Range(0, 5, 0, 9))];
                    }
                    return [];
                };
                const hover = await (provider as any).tryBitFieldHover(document, new vscode.Position(0, 6)) as vscode.Hover;
                assert.ok(hover);
                const markdown = hover.contents[0] as vscode.MarkdownString;
                assertOnlyGeneratedCopyIcons(markdown, ['0x00001C00']);
                assertCopyTrust(markdown);
            } finally {
                vscode.commands.executeCommand = originalExecuteCommand;
            }
        });

        test('SFR 추가 정의의 파일 라벨과 URI는 가짜 복사 링크를 만들지 않는다', async () => {
            const document = await vscode.workspace.openTextDocument({
                language: 'cpp', content: 'Type mode : 3; // [12:10] [RW][0x0] Mode',
            });
            const usage = await vscode.workspace.openTextDocument({ language: 'cpp', content: 'reg.mode;' });
            const originalExecuteCommand = vscode.commands.executeCommand;
            const originalOpenTextDocument = vscode.workspace.openTextDocument;
            try {
                for (const uri of [
                    vscode.Uri.from({ scheme: 'file', path: `/virtual/vendor (SDK)/${forgedCopyLink}.h` }),
                    vscode.Uri.from({ scheme: 'command', path: 'taskhub.copyHoverValue', query: JSON.stringify(['0xBAD']) }),
                ]) {
                    const secondDocument = {
                        uri,
                        lineCount: document.lineCount,
                        lineAt: (line: number) => document.lineAt(line),
                        getText: (range?: vscode.Range) => document.getText(range),
                    } as vscode.TextDocument;
                    (vscode.workspace as any).openTextDocument = async (target: vscode.Uri) => {
                        if (target.toString() === uri.toString()) {
                            return secondDocument;
                        }
                        return originalOpenTextDocument(target);
                    };
                    (vscode.commands as any).executeCommand = async (command: string) => {
                        if (command === 'vscode.executeDefinitionProvider') {
                            return [
                                new vscode.Location(document.uri, new vscode.Range(0, 5, 0, 9)),
                                new vscode.Location(uri, new vscode.Range(0, 5, 0, 9)),
                            ];
                        }
                        return [];
                    };
                    const hover = await (provider as any).tryBitFieldHover(usage, new vscode.Position(0, 5)) as vscode.Hover;
                    assert.ok(hover);
                    const markdown = hover.contents[0] as vscode.MarkdownString;
                    assertOnlyGeneratedCopyIcons(markdown, ['0x00001C00']);
                    const additional = markdown.value.split(/\*\*(?:Definition candidates|정의 후보):\*\*\n\n/)[1];
                    assert.ok(additional, '두 번째 정의의 파일 링크 경로를 검증한다');
                    const expectedFileLabel = `${uri.fsPath}:1`;
                    const candidateLine = additional.split('\n').find(line => {
                        const raw = uri.scheme === 'command'
                            ? line.slice(2, line.indexOf(' — '))
                            : line.match(/^- \[((?:\\.|[^\\\]])*)\]\(/)?.[1];
                        return raw && visibleMarkdownText(new vscode.MarkdownString(raw))
                            .replace(/\\(\$\([A-Za-z0-9~-]+\))/g, '$1') === expectedFileLabel;
                    });
                    assert.ok(candidateLine, '정의 후보 목록에서 정확한 두 번째 정의를 찾는다');
                    const rawFileLabel = uri.scheme === 'command'
                        ? candidateLine.slice(2, candidateLine.indexOf(' — '))
                        : candidateLine.match(/^- \[((?:\\.|[^\\\]])*)\]\(/)?.[1];
                    assert.ok(rawFileLabel, '추가 정의에서 파일 라벨을 분리한다');
                    // appendText escapes icons before Markdown escaping; the icon renderer
                    // consumes the remaining backslash after Markdown has been decoded.
                    const visibleFileLabel = visibleMarkdownText(new vscode.MarkdownString(rawFileLabel))
                        .replace(/\\(\$\([A-Za-z0-9~-]+\))/g, '$1');
                    assert.strictEqual(visibleFileLabel, expectedFileLabel, '이스케이프 후에도 파일 라벨의 텍스트를 보존한다');
                    const targets = [...candidateLine.matchAll(/(?<!\\)\]\(([^()\s]+)\)/g)].map(match => match[1]);
                    if (uri.scheme === 'command') {
                        assert.deepStrictEqual(targets, [], 'command 스킴의 정의 위치는 클릭 링크가 될 수 없다');
                    } else {
                        assert.strictEqual(targets.length, 1, '추가 정의에는 실제 파일 링크 한 개만 존재한다');
                        assert.match(targets[0], /%28/);
                        assert.match(targets[0], /%29/);
                        assert.match(targets[0], /%20/);
                        assert.doesNotMatch(targets[0], /[()\s]/);
                        const targetUri = vscode.Uri.parse(targets[0]);
                        assert.strictEqual(targetUri.scheme, 'file');
                        assert.strictEqual(targetUri.path, uri.path);
                        assert.strictEqual(targetUri.fragment, '1');
                    }
                }
            } finally {
                vscode.commands.executeCommand = originalExecuteCommand;
                vscode.workspace.openTextDocument = originalOpenTextDocument;
            }
        });

        test('비트 NOT의 음수 결과는 부호와 패딩이 올바른 값으로 복사된다', () => {
            const operation = detectBitOperation('~flags', 1);
            assert.ok(operation);
            const result = calculateBitOperation(operation, 0xFF);
            assert.strictEqual(result.afterValue, -256);
            const markdown = formatBitOperationResult(result);
            assert.deepStrictEqual(copyValues(markdown), [
                '0x000000FF', '255', '0b' + '0'.repeat(24) + '11111111',
                '-0x00000100', '-256', '-0b' + '0'.repeat(23) + '100000000',
            ]);
            assert.doesNotMatch(markdown.value, /0x0+-|0b0+-/);
        });

        test('비트 연산은 부정확한 입력을 계산하거나 복사 가능한 값으로 취급하지 않는다', () => {
            const operation: BitOperation = {
                variable: 'flags', operator: BitOperationType.AND, operand: 0xFF,
                isAssignment: false, expression: 'flags & 0xFF', start: 0, end: 12,
            };
            for (const [input, beforeValue] of [
                [{ ...operation, operand: Number.MAX_SAFE_INTEGER + 1 }, 15],
                [operation, Infinity],
                [{ ...operation, isConstant: true, leftOperand: Number.MAX_SAFE_INTEGER + 1 }, undefined],
            ] as const) {
                const result = calculateBitOperation(input, beforeValue);
                assert.ok(Number.isNaN(result.afterValue));
                assert.deepStrictEqual(copyValues(formatBitOperationResult(result)), []);
            }
        });

        test('허용된 최장 16진수 리터럴의 2진수 링크를 실제 복사 명령이 처리한다', async () => {
            const extension = vscode.extensions.getExtension('Munseop.taskhub');
            assert.ok(extension);
            await extension.activate();
            const literal = '0x' + 'F'.repeat(NumberBaseHoverProvider.MAX_LINE_LENGTH - 2);
            assert.strictEqual(NumberBaseHoverProvider.isLineTooLongForHover(literal), false);
            const document = await vscode.workspace.openTextDocument({ language: 'cpp', content: literal });
            const originalClipboard = Object.getOwnPropertyDescriptor(vscode.env, 'clipboard');
            assert.ok(originalClipboard);
            const copied: string[] = [];
            const cancellation = new vscode.CancellationTokenSource();
            try {
                Object.defineProperty(vscode.env, 'clipboard', {
                    configurable: true,
                    value: { writeText: async (value: string) => { copied.push(value); } },
                });
                const hover = await provider.provideHover(document, new vscode.Position(0, 2), cancellation.token);
                assert.ok(hover);
                const values = copyValues(hover.contents[0] as vscode.MarkdownString);
                assert.strictEqual(values.length, 3);
                const binary = '0b' + '1'.repeat((literal.length - 2) * 4);
                assert.strictEqual(values[2], binary);
                assert.ok(binary.length <= MAX_HOVER_COPY_LENGTH);
                await vscode.commands.executeCommand('taskhub.copyHoverValue', values[2]);
                assert.deepStrictEqual(copied, [binary]);
            } finally {
                Object.defineProperty(vscode.env, 'clipboard', originalClipboard);
                cancellation.dispose();
            }
        });

        test('복사 명령은 문자열을 그대로 쓰고 잘못된 인자와 클립보드 실패를 처리한다', async () => {
            const originalRegisterCommand = vscode.commands.registerCommand;
            const originalClipboard = Object.getOwnPropertyDescriptor(vscode.env, 'clipboard');
            const originalShowErrorMessage = vscode.window.showErrorMessage;
            assert.ok(originalClipboard);
            const copied: string[] = [];
            const errors: string[] = [];
            let clipboardFails = false;
            let handler: ((value: unknown) => Promise<void>) | undefined;
            let registration: vscode.Disposable | undefined;
            try {
                (vscode.commands as any).registerCommand = (id: string, callback: typeof handler) => {
                    assert.strictEqual(id, 'taskhub.copyHoverValue');
                    handler = callback;
                    return new vscode.Disposable(() => {});
                };
                Object.defineProperty(vscode.env, 'clipboard', {
                    configurable: true,
                    value: { writeText: async (value: string) => {
                        if (clipboardFails) { throw new Error('clipboard unavailable'); }
                        copied.push(value);
                    } },
                });
                (vscode.window as any).showErrorMessage = async (message: string) => { errors.push(message); };
                registration = registerHoverCopyCommand();
                assert.ok(handler);

                const values = ['0x000000FF', '18446744073709551615', '-0x5', '-5', '-0b101', '0'.repeat(MAX_HOVER_COPY_LENGTH)];
                for (const value of values) {
                    await handler(value);
                }
                assert.deepStrictEqual(copied, values, '값을 다시 파싱하거나 패딩을 없애지 않는다');

                for (const invalid of [
                    undefined, null, 255, 255n, {}, ['0xFF'], '', '0'.repeat(MAX_HOVER_COPY_LENGTH + 1),
                    'arbitrary shell command', hostileText, '0x-5', 'Infinity', 'NaN', '1e+21',
                    '1.5', ' 255', '255 ', '255\n', '0x1" title', '0x1|cell', '0b2',
                ]) {
                    await handler(invalid);
                }
                assert.deepStrictEqual(copied, values, '잘못된 인자는 클립보드를 변경하지 않는다');

                errors.length = 0;
                clipboardFails = true;
                await assert.doesNotReject(() => handler!('0xFF'));
                assert.strictEqual(errors.length, 1);
                assert.match(errors[0], /클립보드|clipboard/i);
                assert.deepStrictEqual(copied, values);
            } finally {
                registration?.dispose();
                vscode.commands.registerCommand = originalRegisterCommand;
                Object.defineProperty(vscode.env, 'clipboard', originalClipboard);
                vscode.window.showErrorMessage = originalShowErrorMessage;
            }
        });
    });

    suite('Number Detection Tests', () => {
        test('floating tokens contain no standalone integer match, including exponent and hex digits', () => {
            for (const literal of ['0755.0', '09.5', '0755e3', '.5', '1.e-3F', '0x1.fp+4', '0x1p2']) {
                const line = `double value = ${literal};`;
                const start = line.indexOf(literal);
                for (let offset = 0; offset < literal.length; offset++) {
                    assert.strictEqual((provider as any).findNumberAtPosition(line, start + offset), null,
                        `${literal}: character ${offset}`);
                }
            }
        });

        test('integer tokens beside floating tokens retain octal, suffix, hex, binary and h-suffix conversion', () => {
            for (const [literal, expected] of [
                ['0755', 493], ['0644U', 420], ['0xFE', 254], ['0xBEEF', 48879],
                ['0b1011', 11], ['0DEADh', 57005],
            ] as const) {
                const line = `double other = 0755e3; int value = ${literal};`;
                const start = line.indexOf(literal, line.indexOf('int value'));
                const result = (provider as any).findNumberAtPosition(line, start + 1);
                assert.ok(result, literal);
                assert.strictEqual((provider as any).parseNumberExact(result.text), expected, literal);
            }
        });

        test('Find hex number at position', () => {
            const result = (provider as any).findNumberAtPosition('int x = 0xFF;', 8);
            assert.notStrictEqual(result, null);
            assert.strictEqual(result.text, '0xFF');
            assert.strictEqual(result.start, 8);
            assert.strictEqual(result.end, 12);
        });

        test('Find decimal number at position', () => {
            const result = (provider as any).findNumberAtPosition('int x = 255;', 8);
            assert.notStrictEqual(result, null);
            assert.strictEqual(result.text, '255');
            assert.strictEqual(result.start, 8);
            assert.strictEqual(result.end, 11);
        });

        test('Find binary number at position', () => {
            const result = (provider as any).findNumberAtPosition('int x = 0b11111111;', 8);
            assert.notStrictEqual(result, null);
            assert.strictEqual(result.text, '0b11111111');
            assert.strictEqual(result.start, 8);
            assert.strictEqual(result.end, 18);
        });

        test('Return null when no number at position', () => {
            const result = (provider as any).findNumberAtPosition('int x = value;', 8);
            assert.strictEqual(result, null);
        });

        test('does not match h-suffix digits inside an identifier (M8 회귀 가드)', () => {
            // 이전 h-suffix 정규식은 \b가 없어 `Foo123h`의 `123h`에 매치됐다.
            const result = (provider as any).findNumberAtPosition('int Foo123h = 1;', 8);
            assert.strictEqual(result, null);
        });

        test('does not partially match invalid hex literal (M8 회귀 가드)', () => {
            // `0x12g3`에서 `0x12`까지 부분 매치되던 문제 — (?!\w) lookahead로 거부.
            const result = (provider as any).findNumberAtPosition('int x = 0x12g3;', 10);
            assert.strictEqual(result, null);
        });

        test('does not partially match invalid binary literal (M8 회귀 가드)', () => {
            // `0b12`에서 `0b1`까지 부분 매치되던 문제.
            const result = (provider as any).findNumberAtPosition('int b = 0b12;', 9);
            assert.strictEqual(result, null);
        });

        test('hex and binary literals with C integer suffixes are parsed as a whole at every character', () => {
            for (const [literal, expected] of [['0xFFU', 255], ['0x1FUL', 31], ['0b101u', 5], ['0xFFull', 255], ['0x10LU', 16]] as const) {
                const line = `uint32_t mask = ${literal};`;
                const start = line.indexOf(literal);
                for (let offset = 0; offset < literal.length; offset++) {
                    const result = (provider as any).findNumberAtPosition(line, start + offset);
                    assert.ok(result, `${literal}: character ${offset}`);
                    assert.strictEqual(result.start, start, literal);
                    assert.strictEqual(result.end, start + literal.length, `${literal}: hover range covers the suffix`);
                    assert.strictEqual((provider as any).parseNumberExact(result.text), expected, literal);
                }
            }
        });

        test('h-suffix hex must start with a digit so identifiers like ch/each stay identifiers', () => {
            assert.strictEqual((provider as any).findNumberAtPosition('char ch = getc(f);', 5), null);
            assert.strictEqual((provider as any).findNumberAtPosition('int each = 0;', 4), null);
            assert.strictEqual((provider as any).parseNumber('ch'), null);
            assert.strictEqual((provider as any).parseNumber('FFh'), null);
            assert.strictEqual((provider as any).extractValueFromLine('int y = each;'), null);
        });

        test('still matches a valid h-suffix literal at word boundaries', () => {
            const result = (provider as any).findNumberAtPosition('mov a, 0FFh;', 8);
            assert.notStrictEqual(result, null);
            assert.strictEqual(result.text, '0FFh');
        });
    });

    suite('Bit Position Tests', () => {
        test('Generate correct bit info for 0xFF', () => {
            const result = (provider as any).generateBitPositionDisplay(0xFF);
            assert.ok(result.includes('Set bits:'), 'Should contain "Set bits:"');
            // Check that all bits 0-7 are mentioned
            for (let i = 0; i <= 7; i++) {
                assert.ok(result.includes(i.toString()), `Should mention bit ${i}`);
            }
        });

        test('Generate correct bit info for 0x00', () => {
            const result = (provider as any).generateBitPositionDisplay(0x00);
            assert.ok(result.includes('Set bits:'), 'Should contain "Set bits:"');
            assert.ok(result.includes('none') || result.includes('value is 0'), 'Should indicate no bits are set');
        });

        test('Generate correct bit info for 0x80000000', () => {
            const result = (provider as any).generateBitPositionDisplay(0x80000000);
            assert.ok(result.includes('Set bits:'), 'Should contain "Set bits:"');
            assert.ok(result.includes('31'), 'Should mention bit 31');
        });

        test('Generate 32-bit display for values <= 0xFFFFFFFF', () => {
            const result = (provider as any).generateBitPositionDisplay(0xFFFFFFFF);
            assert.ok(result.includes('32-bit'));
        });

        test('Generate 64-bit display for values > 0xFFFFFFFF', () => {
            const result = (provider as any).generateBitPositionDisplay(0x100000000);
            assert.ok(result.includes('64-bit'));
        });
    });

    suite('Value Extraction Tests', () => {
        test('floating macro definitions cannot expose an integer prefix with or without a symbol filter', () => {
            for (const literal of ['0755.0', '09.5', '0755e3', '0x1.fp+4']) {
                const line = `#define VALUE ${literal}`;
                assert.strictEqual((provider as any).extractValueFromLine(line, 'VALUE'), null, literal);
                assert.strictEqual((provider as any).extractValueFromLine(line), null, literal);
            }
            assert.strictEqual((provider as any).extractValueFromLine('#define VALUE 0755', 'VALUE'), 493);
            assert.strictEqual((provider as any).extractValueFromLine('#define VALUE 0755'), 493);
        });

        test('#define values evaluate the whole replacement list instead of the first literal', () => {
            const cases: Array<[string, number | null]> = [
                ['#define BUF_SIZE 16 * 4', 64],
                ['#define BUF_SIZE 0x10 + 1 // comment', 17],
                ['#define BUF_SIZE (1U << 3) /* bits */', 8],
                ['#define BUF_SIZE 0xFFU', 255],
                ['#define BUF_SIZE 0FFh', 255],
                ['#define BUF_SIZE OTHER + 1', null],
                ['#define BUF_SIZE 16 + other()', null],
                ['#define BUF_SIZE(x) 16', null],
            ];
            for (const [line, expected] of cases) {
                assert.strictEqual((provider as any).extractValueFromLine(line, 'BUF_SIZE'), expected, line);
                assert.strictEqual((provider as any).extractValueFromLine(line), expected, `${line} (no symbol filter)`);
            }
        });

        test('Extract value from const declaration', () => {
            const result = (provider as any).extractValueFromLine('const int MASK = 0xFF;');
            assert.strictEqual(result, 255);
        });

        test('Extract value from variable assignment', () => {
            const result = (provider as any).extractValueFromLine('int value = 0x100;');
            assert.strictEqual(result, 256);
        });

        test('Extract value from enum with comma', () => {
            const result = (provider as any).extractValueFromLine('    FLAG_A = 0x01,');
            assert.strictEqual(result, 1);
        });

        test('Extract value from #define', () => {
            const result = (provider as any).extractValueFromLine('#define MAX_SIZE 0x1000');
            assert.strictEqual(result, 4096);
        });

        test('Extract binary value from #define', () => {
            const result = (provider as any).extractValueFromLine('#define BIT_MASK 0b11110000');
            assert.strictEqual(result, 240);
        });

        test('Extract decimal value', () => {
            const result = (provider as any).extractValueFromLine('const int COUNT = 255;');
            assert.strictEqual(result, 255);
        });

        test('Return null for line without value', () => {
            const result = (provider as any).extractValueFromLine('int someVariable;');
            assert.strictEqual(result, null);
        });

        test('Return null for empty line', () => {
            const result = (provider as any).extractValueFromLine('');
            assert.strictEqual(result, null);
        });
    });

    suite('Enum Expression Evaluation Tests', () => {
        test('Numeric literal', () => {
            const map = new Map<string, number>();
            const result = (provider as any).evaluateEnumExpression('42', map);
            assert.strictEqual(result, 42);
        });

        test('Hex literal', () => {
            const map = new Map<string, number>();
            const result = (provider as any).evaluateEnumExpression('0xFF', map);
            assert.strictEqual(result, 255);
        });

        test('Identifier reference resolves from map', () => {
            const map = new Map<string, number>([['MAX', 290]]);
            const result = (provider as any).evaluateEnumExpression('MAX', map);
            assert.strictEqual(result, 290);
        });

        test('Identifier reference returns null when unresolved', () => {
            const map = new Map<string, number>();
            const result = (provider as any).evaluateEnumExpression('UNKNOWN', map);
            assert.strictEqual(result, null);
        });

        test('Binary subtraction with identifier', () => {
            const map = new Map<string, number>([['MAX', 290]]);
            const result = (provider as any).evaluateEnumExpression('MAX - 1', map);
            assert.strictEqual(result, 289);
        });

        test('Binary addition with identifier', () => {
            const map = new Map<string, number>([['BASE', 10]]);
            const result = (provider as any).evaluateEnumExpression('BASE + 5', map);
            assert.strictEqual(result, 15);
        });

        test('Bitwise shift left', () => {
            const map = new Map<string, number>();
            const result = (provider as any).evaluateEnumExpression('1 << 4', map);
            assert.strictEqual(result, 16);
        });

        test('Parenthesized expression', () => {
            const map = new Map<string, number>([['X', 5]]);
            const result = (provider as any).evaluateEnumExpression('(X + 3)', map);
            assert.strictEqual(result, 8);
        });
    });

    suite('Enum Value Extraction Tests', () => {
        test('여러 줄 주석의 가짜 enum·열거자·중괄호를 제외한 값을 실제 호버에서 복사한다', async () => {
            const lines = [
                'enum Values {',
                '    First = 7,',
                '    /* documentation',
                '    enum Pretend { Example,',
                '    };',
                '    */',
                '    Last,',
                '};',
                'Values current = Last;',
            ];
            const document = await vscode.workspace.openTextDocument({ language: 'cpp', content: lines.join('\n') });
            const execute = vscode.commands.executeCommand;
            const cancellation = new vscode.CancellationTokenSource();
            vscode.commands.executeCommand = (async (command: string) => {
                if (command === 'vscode.executeDefinitionProvider' || command === 'vscode.executeDeclarationProvider') {
                    return [new vscode.Location(document.uri, new vscode.Range(6, 4, 6, 8))];
                }
                return [];
            }) as typeof execute;
            try {
                const hover = await provider.provideHover(document, new vscode.Position(8, lines[8].indexOf('Last')), cancellation.token);
                assert.ok(hover);
                const values = hover.contents.flatMap(content => content instanceof vscode.MarkdownString ? copyValues(content) : []);
                assert.ok(values.includes('8'), JSON.stringify(values));
                assert.ok(values.includes('0x8'), JSON.stringify(values));
                assert.ok(!values.includes('9'), JSON.stringify(values));
            } finally { vscode.commands.executeCommand = execute; cancellation.dispose(); }
        });

        test('32비트 밖 enum 값도 실제 호버와 복사 링크에 정확히 표시한다', async () => {
            const document = await vscode.workspace.openTextDocument({ language: 'cpp', content: [
                'enum class Flags : unsigned long long {',
                '    Base = 0x100000000,',
                '    Combined = Base | 1,',
                '};',
                'Flags flag = Flags::Combined;',
            ].join('\n') });
            const execute = vscode.commands.executeCommand;
            const cancellation = new vscode.CancellationTokenSource();
            vscode.commands.executeCommand = (async (command: string) => {
                if (command === 'vscode.executeDefinitionProvider' || command === 'vscode.executeDeclarationProvider') {
                    return [new vscode.Location(document.uri, new vscode.Range(2, 4, 2, 12))];
                }
                return [];
            }) as typeof execute;
            try {
                const hover = await provider.provideHover(document, new vscode.Position(4, 22), cancellation.token);
                assert.ok(hover);
                const values = hover.contents.flatMap(content => content instanceof vscode.MarkdownString ? copyValues(content) : []);
                assert.ok(values.includes('4294967297'), JSON.stringify(values));
                assert.ok(values.includes('0x100000001'), JSON.stringify(values));
            } finally { vscode.commands.executeCommand = execute; cancellation.dispose(); }
        });

        function makeDoc(lines: string[]): vscode.TextDocument {
            return {
                lineCount: lines.length,
                lineAt: (i: number) => ({ text: lines[i] })
            } as any as vscode.TextDocument;
        }

        test('enum 본문의 전처리 지시문과 이어진 지시문은 열거자 자동 증가에 섞이지 않는다', async () => {
            const doc = makeDoc([
                'enum Values {',
                '    A,',
                '    #ifdef X',
                '    B,',
                '    #endif',
                '    #define IGNORED \\',
                '        Fake, }',
                '    C,',
                '};',
            ]);
            for (const [name, expected] of [['A', 0], ['B', 1], ['C', 2], ['Fake', null]] as const) {
                assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, name), expected, name);
            }
        });

        test('enum의 표준·GNU 속성은 암시 값·명시 값과 후속 참조를 유지한다', async () => {
            for (const attribute of [
                '[[deprecated]]',
                '[[deprecated("old, use ]} New"), maybe_unused]]',
                '[[deprecated("old = New, use ]} New")]]',
                '__attribute__((deprecated))',
                '__attribute__ ((deprecated("old, use New"), unused))',
                '[[deprecated]] __attribute__((unused))',
                '[[deprecated(R"tag(old, \" ]} New)tag")]]',
                '[[deprecated(\n"old, use New")]]',
            ]) {
                const doc = makeDoc([
                    'enum Values {',
                    '    A,',
                    `    B ${attribute},`,
                    '    C,',
                    `    D ${attribute} = 7,`,
                    '    E = D + 1,',
                    '};',
                ].flatMap(line => line.split('\n')));
                for (const [name, expected] of [['B', 1], ['C', 2], ['D', 7], ['E', 8]] as const) {
                    assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, name), expected, `${attribute}: ${name}`);
                }
            }
        });

        test('속성 이외의 enum 이름 뒤 문법은 확정 값으로 인정하지 않는다', async () => {
            for (const declaration of ['B unrelated', 'B [[deprecated]] unrelated', 'B __attribute__((unused)) unrelated']) {
                const doc = makeDoc(['enum Values { A,', declaration + ',', 'C, Reset = 7, Last };']);
                for (const [name, expected] of [['B', null], ['C', null], ['Reset', 7], ['Last', 8]] as const) {
                    assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, name), expected, `${declaration}: ${name}`);
                }
            }
        });

        test('긴 raw 문자열 속성도 열거자 상한 안에서만 로컬 값을 제공한다', async () => {
            for (const [length, expected] of [[9000, 1], [NumberBaseHoverProvider.MAX_LINE_LENGTH - 40, null]] as const) {
                const doc = makeDoc([
                    'enum Values { A [[deprecated(R"tag(',
                    'x'.repeat(length),
                    'y'.repeat(100) + ')tag")]], B };',
                ]);
                assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, 'B'), expected);
            }
        });

        test('지시문·속성이 붙은 enum도 실제 호버에서 로컬 증가값을 복사한다', async () => {
            for (const declaration of [
                ['#ifdef X', 'B,', '#endif'],
                ['B [[deprecated("old, use New")]],'],
                ['B __attribute__((deprecated)),'],
            ]) {
                const lines = ['enum Values {', 'A,', ...declaration, 'C,', '};', 'Values value = B;', 'Values next = C;'];
                const document = await vscode.workspace.openTextDocument({ language: 'cpp', content: lines.join('\n') });
                const execute = vscode.commands.executeCommand;
                const cancellation = new vscode.CancellationTokenSource();
                try {
                    for (const [name, value, referenceLine] of [['B', 1, lines.length - 2], ['C', 2, lines.length - 1]] as const) {
                        const definitionLine = lines.findIndex(line => line.startsWith(name));
                        vscode.commands.executeCommand = (async (command: string) => {
                            if (command === 'vscode.executeDefinitionProvider' || command === 'vscode.executeDeclarationProvider') {
                                return [new vscode.Location(document.uri, new vscode.Range(definitionLine, 0, definitionLine, 1))];
                            }
                            return [];
                        }) as typeof execute;
                        const hover = await provider.provideHover(document, new vscode.Position(referenceLine, lines[referenceLine].lastIndexOf(name)), cancellation.token);
                        assert.ok(hover, `${declaration}: ${name}`);
                        const values = hover.contents.flatMap(content => content instanceof vscode.MarkdownString ? copyValues(content) : []);
                        assert.ok(values.includes(String(value)), `${declaration}: ${name}: ${JSON.stringify(values)}`);
                    }
                } finally { vscode.commands.executeCommand = execute; cancellation.dispose(); }
            }
        });

        test('raw 문자열의 주석 문자와 가짜 종료 구분자가 뒤 enum을 숨기지 않는다', async () => {
            for (const [prefix, delimiter] of [['R', ''], ['u8R', 'tag'], ['uR', 'tag'], ['UR', 'tag'], ['LR', 'tag']]) {
                const literalLines = [
                    `const auto banner = ${prefix}"${delimiter}(`,
                    '/* raw text, } // "',
                    ')other"; /* still raw text',
                    'enum Pretend { Fake = 99 };',
                    `)${delimiter}";`,
                ];
                for (const comments of [[], ['/* actual comment', 'enum Hidden { HiddenValue = 123 };', '*/']]) {
                    const lines = [...literalLines, ...comments, 'enum Values { First = 7, Last };'];
                    assert.strictEqual(await (provider as any).extractValueFromDefinitionContext(makeDoc(lines), lines.length - 1, 'Last'), 8, prefix);
                }
            }
        });

        test('백슬래시로 이어진 일반 문자열 안의 주석 문자도 뒤 enum을 숨기지 않는다', async () => {
            for (const backslashes of ['\\', '\\\\']) {
                const literalLines = [
                    'const char* banner = "first' + backslashes,
                    (backslashes.length === 2 ? '"' : '') + '/* continued literal' + '\\',
                    'last";',
                ];
                for (const comments of [[], ['/* actual comment', 'enum Hidden { HiddenValue = 123 };', '*/']]) {
                    const lines = [...literalLines, ...comments, 'enum Values { First = 7, Last };'];
                    assert.strictEqual(await (provider as any).extractValueFromDefinitionContext(makeDoc(lines), lines.length - 1, 'Last'), 8, backslashes);
                }
            }
        });

        test('주석 제거는 같은 줄과 여러 줄 raw 문자열의 본문을 보존한다', () => {
            const literal = 'R"tag(/* literal // " text)tag"';
            const source = `const char* banner = ${literal}; /* removed */ const int Flag = 7;`;
            assert.strictEqual((provider as any).stripInlineComments(source), source.replace('/* removed */', ' '));
            const lines = ['const char* banner = R"tag(', '/* literal // " text', 'body)tag"; // removed', 'const int Flag = 7;'];
            assert.deepStrictEqual((provider as any).getLinesWithoutComments(makeDoc(lines), 3), [
                lines[0], lines[1], 'body)tag"; ', lines[3],
            ]);
        });

        test('백슬래시로 이어진 줄 주석의 가짜 정의를 제외한다', async () => {
            const doc = makeDoc(['// documentation' + '\\', 'const int Hidden = 99;', 'const int Flag = 7;']);
            assert.strictEqual(await (provider as any).extractValueFromDefinitionContext(doc, 1, 'Hidden'), null);
            assert.strictEqual(await (provider as any).extractValueFromDefinitionContext(doc, 2, 'Flag'), 7);
        });

        test('짧은 상수 정의는 필요한 prefix만 읽고 캐시를 확장하며 버전 변경을 반영한다', async () => {
            const lines = ['const int First = 7;', '/* actual comment', 'const int Hidden = 99;', '*/ const int Second = 8;'];
            const reads: number[] = [];
            const doc = {
                version: 1, lineCount: 100_000,
                lineAt: (index: number) => {
                    reads.push(index);
                    assert.ok(index < lines.length, '정의 뒤의 거대한 문서 영역은 읽지 않아야 한다');
                    return { text: lines[index] };
                },
            };
            assert.strictEqual(await (provider as any).extractValueFromDefinitionContext(doc, 0, 'First'), 7);
            assert.deepStrictEqual(reads, [0]);
            assert.strictEqual(await (provider as any).extractValueFromDefinitionContext(doc, 0, 'First'), 7);
            assert.deepStrictEqual(reads, [0]);
            assert.strictEqual(await (provider as any).extractValueFromDefinitionContext(doc, 3, 'Second'), 8);
            assert.deepStrictEqual(reads, [0, 1, 2, 3]);
            lines[0] = 'const int First = 9;';
            doc.version++;
            assert.strictEqual(await (provider as any).extractValueFromDefinitionContext(doc, 0, 'First'), 9);
            assert.deepStrictEqual(reads, [0, 1, 2, 3, 0]);
        });

        test('enum 값이나 닫는 중괄호를 찾으면 뒤 문서를 선스캔하지 않는다', async () => {
            const reads: number[] = [];
            const doc = {
                version: 1, lineCount: 100_000,
                lineAt: (index: number) => {
                    reads.push(index);
                    assert.strictEqual(index, 0, 'enum 뒤 문서는 읽지 않아야 한다');
                    return { text: 'enum Values { First = 7, Last };' };
                },
            };
            assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, 'Last'), 8);
            assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, 'Missing'), null);
            assert.deepStrictEqual(reads, [0]);
        });

        test('정의 앞 주석도 기존 줄 길이 상한을 적용하고 버전 변경 뒤 복구한다', async () => {
            const max = NumberBaseHoverProvider.MAX_LINE_LENGTH;
            const lines = ['/*' + 'x'.repeat(max - 1), '*/ const int Flag = 7;'];
            const reads: number[] = [];
            const doc = {
                version: 1, lineCount: lines.length,
                lineAt: (index: number) => { reads.push(index); return { text: lines[index] }; },
            };
            assert.strictEqual(await (provider as any).extractValueFromDefinitionContext(doc, 1, 'Flag'), null);
            assert.deepStrictEqual(reads, [0]);
            assert.strictEqual(await (provider as any).extractValueFromDefinitionContext(doc, 1, 'Flag'), null);
            assert.deepStrictEqual(reads, [0], '같은 버전의 거대한 줄은 다시 읽지 않아야 한다');
            lines[0] = '/*' + 'x'.repeat(max - 2);
            doc.version++;
            assert.strictEqual(await (provider as any).extractValueFromDefinitionContext(doc, 1, 'Flag'), 7);
            assert.deepStrictEqual(reads, [0, 0, 1]);
        });

        test('주석 prefix 탐색은 공유 deadline과 취소를 따르고 새 요청에서 이어 읽는다', async () => {
            for (const stop of ['deadline', 'cancel'] as const) {
                const token = { isCancellationRequested: false };
                const request = (provider as any).createRequest(token);
                const reads: number[] = [];
                const doc = {
                    version: 1, lineCount: 3,
                    lineAt: (index: number) => {
                        reads.push(index);
                        if (index === 0) {
                            if (stop === 'deadline') { request.deadline = 0; }
                            else { token.isCancellationRequested = true; }
                        }
                        return { text: ['/* actual comment', '*/', 'const int Flag = 7;'][index] };
                    },
                };
                assert.strictEqual(await (provider as any).extractValueFromDefinitionContext(doc, 2, 'Flag', request), null, stop);
                assert.deepStrictEqual(reads, [0], stop);
                assert.strictEqual(await (provider as any).extractValueFromDefinitionContext(doc, 2, 'Flag', (provider as any).createRequest()), 7, stop);
                assert.deepStrictEqual(reads, [0, 1, 2], stop);
            }
        });

        test('빈 주석 줄은 초기화 식 한도를 소모하지 않고 긴 미완성 식은 중단한다', async () => {
            const max = NumberBaseHoverProvider.MAX_LINE_LENGTH;
            const blankComment = makeDoc(['enum Values { First = 7, /*', ...Array<string>(max + 1).fill(' * documentation'), '*/ Last };']);
            assert.strictEqual(await (provider as any).extractEnumValue(blankComment, 0, 'Last'), 8);
            const longInitializer = makeDoc(['enum Values { First =', '1'.repeat(max), ', Last };']);
            assert.strictEqual(await (provider as any).extractEnumValue(longInitializer, 0, 'Last'), null);
        });

        test('주석이 나눈 초기화 식을 이어 읽고 주석 종료 뒤 자동 증가를 유지한다', async () => {
            const doc = makeDoc([
                'enum Values {',
                '    First = 1 /* ignored, } //',
                '    Fake = 99,',
                '    */ + 2,',
                "    Mask = 0x1'000 /* inline */ | 1, // no extra enumerator",
                '    Last',
                '};',
            ]);
            for (const [name, expected] of [['First', 3], ['Mask', 4097], ['Last', 4098], ['Fake', null]] as const) {
                assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, name), expected, name);
            }
        });

        test('주석 제거 캐시는 문서 버전이 바뀌면 다시 계산하며 닫히지 않은 주석은 값을 만들지 않는다', async () => {
            const lines = ['enum Values { First = 7,', '/* Last,', '*/ Last };'];
            const doc = { ...makeDoc(lines), version: 1 };
            assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, 'Last'), 8);
            lines[0] = 'enum Values { First = 10,';
            doc.version++;
            assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, 'Last'), 11);
            lines[2] = 'Last };';
            doc.version++;
            assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, 'Last'), null);
        });

        test('enum 비트 연산은 bit 31과 32 이상을 보존하고 참조와 자동 증가에도 반영한다', async () => {
            const doc = makeDoc([
                'enum class Flags : unsigned long long {',
                '    Base = 0x100000000, Combined = Base | 1,',
                '    Next, Masked = Combined & Base, Flipped = Combined ^ Base,',
                '    High = 0x80000000 | 1, Maximum = 0x1FFFFFFFFFFFFF & 0x1FFFFFFFFFFFFF,',
                '};',
            ]);
            for (const [name, expected] of [
                ['Combined', 4294967297], ['Next', 4294967298], ['Masked', 4294967296],
                ['Flipped', 1], ['High', 2147483649], ['Maximum', Number.MAX_SAFE_INTEGER],
            ] as const) {
                assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, name), expected, name);
            }
        });

        for (const lines of [
            ['enum Numbers { First = 8,', 'Second, Last = Second | 16 };', 'enum Other { Outside = 99 };'],
            ['enum Numbers { First = 8, Second, Last = Second | 16 };', 'enum Other { Outside = 99 };'],
            ['enum Numbers', '{ First = 8, /* initial */ Second,', 'Last = Second | 16 } ;', 'enum Other { Outside = 99 };'],
        ]) {
            test(`enum 중괄호와 같은 줄의 항목도 계산하고 본문 밖은 읽지 않는다: ${lines.join(' / ')}`, async () => {
                const doc = makeDoc(lines);
                for (const [name, expected] of [['First', 8], ['Second', 9], ['Last', 25], ['Outside', null]] as const) {
                    assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, name), expected, name);
                }
            });
        }

        test('부정확한 enum 리터럴의 참조와 자동 증가를 전파하지 않고 명시 값에서 복구한다', async () => {
            const doc = makeDoc([
                'enum Precision', '{',
                '    A = 9007199254740993,',
                '    B = A & 1,',
                '    C,',
                '    D = 7,',
                '    E,',
                '};',
            ]);
            for (const [name, expected] of [['A', null], ['B', null], ['C', null], ['D', 7], ['E', 8]] as const) {
                assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, name), expected, name);
            }
        });

        test('enum 자동 증가가 안전한 정수 범위를 넘으면 후속 참조도 복사할 값을 얻지 못한다', async () => {
            const doc = makeDoc([
                'enum Precision', '{',
                '    A = 9007199254740991,',
                '    B,',
                '    C = B & 1,',
                '    D,',
                '    E = 7,',
                '    F,',
                '};',
            ]);
            for (const [name, expected] of [
                ['A', Number.MAX_SAFE_INTEGER], ['B', null], ['C', null], ['D', null], ['E', 7], ['F', 8],
            ] as const) {
                assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, name), expected, name);
            }
        });

        test('enum 중간 연산이 범위를 넘은 뒤 다시 작은 값이 되어도 정밀도 손실을 숨기지 않는다', async () => {
            const doc = makeDoc([
                'enum Precision', '{',
                '    A = 9007199254740991,',
                '    B = A + 2,',
                '    C = B - A,',
                '    D,',
                '    E = 7,',
                '    F,',
                '};',
            ]);
            for (const [name, expected] of [
                ['A', Number.MAX_SAFE_INTEGER], ['B', null], ['C', null], ['D', null], ['E', 7], ['F', 8],
            ] as const) {
                assert.strictEqual(await (provider as any).extractEnumValue(doc, 0, name), expected, name);
            }
        });

        test('Implicit values with first = 0', async () => {
            const doc = makeDoc([
                'enum Test',
                '{',
                '    A = 0,',
                '    B,',
                '    C,',
                '};'
            ]);
            const result = await (provider as any).extractEnumValue(doc, 0, 'C');
            assert.strictEqual(result, 2);
        });

        test('Handles 200+ implicit entries', async () => {
            const lines = ['enum Big', '{', 'E_0 = 0,'];
            for (let i = 1; i <= 250; i++) {
                lines.push(`E_${i},`);
            }
            lines.push('};');
            const doc = makeDoc(lines);
            const result = await (provider as any).extractEnumValue(doc, 0, 'E_200');
            assert.strictEqual(result, 200);
        });

        test('Identifier assignment: NAME = OTHER', async () => {
            const doc = makeDoc([
                'enum Test',
                '{',
                '    Test_0 = 0,',
                '    Test_Max,',
                '    Test_Invalid = Test_Max,',
                '};'
            ]);
            const result = await (provider as any).extractEnumValue(doc, 0, 'Test_Invalid');
            assert.strictEqual(result, 1);
        });

        test('Expression assignment: NAME = OTHER - 1', async () => {
            const doc = makeDoc([
                'enum Test',
                '{',
                '    Test_0 = 0,',
                '    Test_A,',
                '    Test_Max,',
                '    Test_Dummy = Test_Max - 1,',
                '};'
            ]);
            const result = await (provider as any).extractEnumValue(doc, 0, 'Test_Dummy');
            assert.strictEqual(result, 1);
        });

        test('Inline line comment is ignored', async () => {
            const doc = makeDoc([
                'enum Test',
                '{',
                '    Test_0 = 0, // start',
                '    Test_Max,   // 290th',
                '    Test_Invalid = Test_Max, // alias',
                '};'
            ]);
            const result = await (provider as any).extractEnumValue(doc, 0, 'Test_Invalid');
            assert.strictEqual(result, 1);
        });

        test('Implicit value after explicit identifier assignment increments properly', async () => {
            const doc = makeDoc([
                'enum Test',
                '{',
                '    A = 10,',
                '    B = A,',
                '    C,',
                '};'
            ]);
            const resultB = await (provider as any).extractEnumValue(doc, 0, 'B');
            const resultC = await (provider as any).extractEnumValue(doc, 0, 'C');
            assert.strictEqual(resultB, 10);
            assert.strictEqual(resultC, 11);
        });
    });

    suite('SFR Bit Field Hover Tests', () => {
        test('Generate hover content for single bit field', () => {
            const bitFieldInfo: CompleteBitFieldInfo = {
                fieldName: 'int0_set',
                declaredWidth: 1,
                commentInfo: {
                    bitPosition: '0',
                    bitStart: 0,
                    bitEnd: 0,
                    bitWidth: 1,
                    accessType: 'RW1C',
                    resetValue: '0x0',
                    resetValueNumeric: 0,
                    description: 'Test interrupt 1'
                }
            };

            const scopes = [
                { type: 'class' as const, name: 'RegTestInt', lineNumber: 5 },
                { type: 'union' as const, name: 'IntRegSts', lineNumber: 9 }
            ];

            const result = (provider as any).generateBitFieldHoverContent(
                bitFieldInfo,
                scopes,
                'h1/test.h',
                36
            );

            assert.ok(visibleMarkdownText(result).includes('RegTestInt::IntRegSts::int0_set'), 'Should include hierarchy name');
            assert.ok(visibleMarkdownText(result).includes('0'), 'Should include bit position');
            assert.ok(visibleMarkdownText(result).includes('RW1C'), 'Should include access type');
            assert.ok(visibleMarkdownText(result).includes('0x0'), 'Should include reset value');
            assert.ok(visibleMarkdownText(result).includes('Test interrupt 1'), 'Should include description');
            assert.ok(visibleMarkdownText(result).includes('h1/test.h:36'), 'Should include file location');
        });

        test('Generate hover content for multi-bit field with conversions', () => {
            const bitFieldInfo: CompleteBitFieldInfo = {
                fieldName: 'int_field_0',
                declaredWidth: 3,
                commentInfo: {
                    bitPosition: '12:10',
                    bitStart: 10,
                    bitEnd: 12,
                    bitWidth: 3,
                    accessType: 'RW1C',
                    resetValue: '0x7',
                    resetValueNumeric: 7,
                    description: 'Test field 0'
                }
            };

            const scopes = [
                { type: 'class' as const, name: 'RegTestInt', lineNumber: 5 },
                { type: 'union' as const, name: 'IntRegSts', lineNumber: 9 }
            ];

            const result = (provider as any).generateBitFieldHoverContent(
                bitFieldInfo,
                scopes,
                'h1/test.h',
                47
            );

            assert.ok(visibleMarkdownText(result).includes('12:10'), 'Should include bit position range');
            assert.ok(visibleMarkdownText(result).includes('3 bits'), 'Should include bit width');
            assert.ok(visibleMarkdownText(result).includes('Dec: 7'), 'Should include decimal conversion');
            assert.ok(visibleMarkdownText(result).includes('Bin: 0b111'), 'Should include binary conversion');
            assert.ok(visibleMarkdownText(result).includes('0x00001C00'), 'Should include bit mask');
        });

        test('Verify different bit positions produce different content', () => {
            // First definition: 3 bits at [12:10]
            const bitFieldInfo1: CompleteBitFieldInfo = {
                fieldName: 'int_field_0',
                declaredWidth: 3,
                commentInfo: {
                    bitPosition: '12:10',
                    bitStart: 10,
                    bitEnd: 12,
                    bitWidth: 3,
                    accessType: 'RW1C',
                    resetValue: '0x7',
                    resetValueNumeric: 7,
                    description: 'Test field 0'
                }
            };

            // Second definition: 2 bits at [11:10]
            const bitFieldInfo2: CompleteBitFieldInfo = {
                fieldName: 'int_field_0',
                declaredWidth: 2,
                commentInfo: {
                    bitPosition: '11:10',
                    bitStart: 10,
                    bitEnd: 11,
                    bitWidth: 2,
                    accessType: 'RW1C',
                    resetValue: '0x3',
                    resetValueNumeric: 3,
                    description: 'Test field 0'
                }
            };

            const scopes = [
                { type: 'class' as const, name: 'RegTestInt', lineNumber: 5 },
                { type: 'union' as const, name: 'IntRegSts', lineNumber: 9 }
            ];

            const result1 = (provider as any).generateBitFieldHoverContent(
                bitFieldInfo1,
                scopes,
                'h1/test.h',
                47
            );

            const result2 = (provider as any).generateBitFieldHoverContent(
                bitFieldInfo2,
                scopes,
                'h2/test.h',
                47
            );

            // Verify first definition has correct info
            assert.ok(visibleMarkdownText(result1).includes('12:10'), 'First definition should show [12:10]');
            assert.ok(visibleMarkdownText(result1).includes('3 bits'), 'First definition should show 3 bits');
            assert.ok(visibleMarkdownText(result1).includes('0x7'), 'First definition should show reset value 0x7');
            assert.ok(visibleMarkdownText(result1).includes('0x00001C00'), 'First definition should show bit mask 0x00001C00');

            // Verify second definition has DIFFERENT info
            assert.ok(visibleMarkdownText(result2).includes('11:10'), 'Second definition should show [11:10]');
            assert.ok(visibleMarkdownText(result2).includes('2 bits'), 'Second definition should show 2 bits');
            assert.ok(visibleMarkdownText(result2).includes('0x3'), 'Second definition should show reset value 0x3');
            assert.ok(visibleMarkdownText(result2).includes('0x00000C00'), 'Second definition should show bit mask 0x00000C00');

            // Verify they are actually different
            assert.notStrictEqual(result1.value, result2.value, 'Different bit field definitions should produce different hover content');
        });

        test('Bit mask calculation for different bit positions', () => {
            // Test bit mask for [0] - single bit
            const bitFieldInfo1: CompleteBitFieldInfo = {
                fieldName: 'bit0',
                declaredWidth: 1,
                commentInfo: {
                    bitPosition: '0',
                    bitStart: 0,
                    bitEnd: 0,
                    bitWidth: 1,
                    accessType: 'RW1C',
                    resetValue: '0x0',
                    resetValueNumeric: 0,
                    description: 'Bit 0'
                }
            };

            const result1 = (provider as any).generateBitFieldHoverContent(
                bitFieldInfo1,
                [],
                'test.h',
                1
            );
            assert.ok(visibleMarkdownText(result1).includes('0x00000001'), 'Bit [0] should have mask 0x00000001');

            // Test bit mask for [12:10] - 3 bits
            const bitFieldInfo2: CompleteBitFieldInfo = {
                fieldName: 'bits_12_10',
                declaredWidth: 3,
                commentInfo: {
                    bitPosition: '12:10',
                    bitStart: 10,
                    bitEnd: 12,
                    bitWidth: 3,
                    accessType: 'RW1C',
                    resetValue: '0x7',
                    resetValueNumeric: 7,
                    description: 'Bits 12:10'
                }
            };

            const result2 = (provider as any).generateBitFieldHoverContent(
                bitFieldInfo2,
                [],
                'test.h',
                1
            );
            assert.ok(visibleMarkdownText(result2).includes('0x00001C00'), 'Bits [12:10] should have mask 0x00001C00');

            // Test bit mask for [11:10] - 2 bits
            const bitFieldInfo3: CompleteBitFieldInfo = {
                fieldName: 'bits_11_10',
                declaredWidth: 2,
                commentInfo: {
                    bitPosition: '11:10',
                    bitStart: 10,
                    bitEnd: 11,
                    bitWidth: 2,
                    accessType: 'RW1C',
                    resetValue: '0x3',
                    resetValueNumeric: 3,
                    description: 'Bits 11:10'
                }
            };

            const result3 = (provider as any).generateBitFieldHoverContent(
                bitFieldInfo3,
                [],
                'test.h',
                1
            );
            assert.ok(visibleMarkdownText(result3).includes('0x00000C00'), 'Bits [11:10] should have mask 0x00000C00');
        });
    });

    // ========================================================================
    // Bit Operation Tests (Experimental Feature)
    // ========================================================================
    suite('Bit Operation Detection', () => {
        test('should detect AND operation', () => {
            const line = '    value &= 0xFF;';
            const operation = detectBitOperation(line, 10); // Cursor on '&='

            assert.ok(operation, 'Should detect operation');
            assert.strictEqual(operation.variable, 'value');
            assert.strictEqual(operation.operator, BitOperationType.AND_ASSIGN);
            assert.strictEqual(operation.operand, 0xFF);
            assert.strictEqual(operation.isAssignment, true);
        });

        test('should detect OR operation', () => {
            const line = '    reg |= 0x80;';
            const operation = detectBitOperation(line, 10);

            assert.ok(operation);
            assert.strictEqual(operation.variable, 'reg');
            assert.strictEqual(operation.operator, BitOperationType.OR_ASSIGN);
            assert.strictEqual(operation.operand, 0x80);
            assert.strictEqual(operation.isAssignment, true);
        });

        test('should detect XOR operation', () => {
            const line = '    mask ^= 0b10101010;';
            const operation = detectBitOperation(line, 10);

            assert.ok(operation);
            assert.strictEqual(operation.variable, 'mask');
            assert.strictEqual(operation.operator, BitOperationType.XOR_ASSIGN);
            assert.strictEqual(operation.operand, 0b10101010);
        });

        test('should detect left shift operation', () => {
            const line = '    value <<= 4;';
            const operation = detectBitOperation(line, 10);

            assert.ok(operation);
            assert.strictEqual(operation.variable, 'value');
            assert.strictEqual(operation.operator, BitOperationType.LEFT_SHIFT_ASSIGN);
            assert.strictEqual(operation.operand, 4);
        });

        test('should detect right shift operation', () => {
            const line = '    value >>= 2;';
            const operation = detectBitOperation(line, 10);

            assert.ok(operation);
            assert.strictEqual(operation.variable, 'value');
            assert.strictEqual(operation.operator, BitOperationType.RIGHT_SHIFT_ASSIGN);
            assert.strictEqual(operation.operand, 2);
        });

        test('should detect non-assignment AND', () => {
            const line = '    result = value & 0xFF;';
            const operation = detectBitOperation(line, 20); // Cursor on '&'

            assert.ok(operation);
            assert.strictEqual(operation.variable, 'value');
            assert.strictEqual(operation.operator, BitOperationType.AND);
            assert.strictEqual(operation.operand, 0xFF);
            assert.strictEqual(operation.isAssignment, false);
        });

        test('should detect NOT operation', () => {
            const line = '    result = ~value;';
            const operation = detectBitOperation(line, 14); // Cursor on '~'

            assert.ok(operation);
            assert.strictEqual(operation.variable, 'value');
            assert.strictEqual(operation.operator, BitOperationType.NOT);
        });

        test('should return undefined when no operation found', () => {
            const line = '    int value = 10;';
            const operation = detectBitOperation(line, 10);

            assert.strictEqual(operation, undefined);
        });

        test('should handle hex operands', () => {
            const line = '    value &= 0xABCD;';
            const operation = detectBitOperation(line, 10);

            assert.ok(operation);
            assert.strictEqual(operation.operand, 0xABCD);
        });

        test('should handle binary operands', () => {
            const line = '    value |= 0b11110000;';
            const operation = detectBitOperation(line, 10);

            assert.ok(operation);
            assert.strictEqual(operation.operand, 0b11110000);
        });

        test('should handle decimal operands', () => {
            const line = '    value <<= 8;';
            const operation = detectBitOperation(line, 10);

            assert.ok(operation);
            assert.strictEqual(operation.operand, 8);
        });

        test('should NOT detect NOT on constant like ~0x00FF0000', () => {
            const line = '    config &= ~0x00FF0000;';
            const operation = detectBitOperation(line, 15); // Cursor on '~'

            // '~0x00FF0000' is a constant expression, should not be detected by NOT pattern
            assert.strictEqual(operation, undefined);
        });

        test('should NOT detect variable XOR variable (a ^ b)', () => {
            const line = '    uint8_t result = a ^ b;';
            const operation = detectBitOperation(line, 24); // Cursor on '^'

            // 'a ^ b' pattern is NOT supported (variable & variable)
            assert.strictEqual(operation, undefined);
        });

        test('should NOT detect variable AND variable (data & mask)', () => {
            const line = '    uint8_t output = data & mask;';
            const operation = detectBitOperation(line, 27); // Cursor on '&'

            // 'data & mask' pattern is NOT supported (variable & variable)
            assert.strictEqual(operation, undefined);
        });

        test('should NOT detect variable OR variable (flags | status)', () => {
            const line = '    result = flags | status;';
            const operation = detectBitOperation(line, 19); // Cursor on '|'

            // 'flags | status' pattern is NOT supported (variable & variable)
            assert.strictEqual(operation, undefined);
        });

        test('should NOT detect left shift with variable operand (1 << shift)', () => {
            const line = '    uint8_t mask = 1 << shift;';
            const operation = detectBitOperation(line, 23); // Cursor on '<<'

            // '1 << shift' pattern is NOT supported (right operand is variable)
            assert.strictEqual(operation, undefined);
        });

        test('should handle variable names starting with underscore', () => {
            const line = '    _value |= 0x80;';
            const operation = detectBitOperation(line, 11);

            assert.ok(operation);
            assert.strictEqual(operation.variable, '_value');
            assert.strictEqual(operation.operator, BitOperationType.OR_ASSIGN);
        });

        test('should handle variable names with digits (but not starting with digit)', () => {
            const line = '    value123 &= 0xFF;';
            const operation = detectBitOperation(line, 13);

            assert.ok(operation);
            assert.strictEqual(operation.variable, 'value123');
            assert.strictEqual(operation.operator, BitOperationType.AND_ASSIGN);
        });
    });

    suite('Constant Expression Detection', () => {
        test('should detect constant left shift: 1U << 5', () => {
            const line = '    #define MASK (1U << 5)';
            const operation = detectBitOperation(line, 23); // Cursor on '<<'

            assert.ok(operation, 'Should detect constant expression');
            assert.strictEqual(operation.isConstant, true);
            assert.strictEqual(operation.operator, BitOperationType.LEFT_SHIFT);
            assert.strictEqual(operation.leftOperand, 1);
            assert.strictEqual(operation.operand, 5);
            assert.strictEqual(operation.isAssignment, false);
        });

        test('should detect constant left shift without parentheses: 1U << 12', () => {
            const line = '    #define BIT12 1U << 12';
            const operation = detectBitOperation(line, 23); // Cursor on '<<'

            assert.ok(operation);
            assert.strictEqual(operation.isConstant, true);
            assert.strictEqual(operation.leftOperand, 1);
            assert.strictEqual(operation.operand, 12);
        });

        test('should detect constant AND: 0xFF & 0x0F', () => {
            const line = '    result = 0xFF & 0x0F;';
            const operation = detectBitOperation(line, 18); // Cursor on '&'

            assert.ok(operation);
            assert.strictEqual(operation.isConstant, true);
            assert.strictEqual(operation.operator, BitOperationType.AND);
            assert.strictEqual(operation.leftOperand, 0xFF);
            assert.strictEqual(operation.operand, 0x0F);
        });

        test('should detect constant OR: 0x80 | 0x40', () => {
            const line = '    #define FLAGS (0x80 | 0x40)';
            const operation = detectBitOperation(line, 27); // Cursor on '|'

            assert.ok(operation);
            assert.strictEqual(operation.isConstant, true);
            assert.strictEqual(operation.operator, BitOperationType.OR);
            assert.strictEqual(operation.leftOperand, 0x80);
            assert.strictEqual(operation.operand, 0x40);
        });

        test('should detect constant XOR: 0xAA ^ 0x55', () => {
            const line = '    temp = 0xAA ^ 0x55;';
            const operation = detectBitOperation(line, 16); // Cursor on '^'

            assert.ok(operation);
            assert.strictEqual(operation.isConstant, true);
            assert.strictEqual(operation.operator, BitOperationType.XOR);
            assert.strictEqual(operation.leftOperand, 0xAA);
            assert.strictEqual(operation.operand, 0x55);
        });

        test('should detect constant right shift: 256 >> 4', () => {
            const line = '    value = 256 >> 4;';
            const operation = detectBitOperation(line, 16); // Cursor on '>>'

            assert.ok(operation);
            assert.strictEqual(operation.isConstant, true);
            assert.strictEqual(operation.operator, BitOperationType.RIGHT_SHIFT);
            assert.strictEqual(operation.leftOperand, 256);
            assert.strictEqual(operation.operand, 4);
        });

        test('should detect constant with binary literals: 0b1111 & 0b1010', () => {
            const line = '    mask = 0b1111 & 0b1010;';
            const operation = detectBitOperation(line, 19); // Cursor on '&'

            assert.ok(operation);
            assert.strictEqual(operation.isConstant, true);
            assert.strictEqual(operation.leftOperand, 0b1111);
            assert.strictEqual(operation.operand, 0b1010);
        });

        test('should handle constant with L suffix: 1L << 16', () => {
            const line = '    #define BIT (1L << 16)';
            const operation = detectBitOperation(line, 23); // Cursor on '<<'

            assert.ok(operation);
            assert.strictEqual(operation.isConstant, true);
            assert.strictEqual(operation.leftOperand, 1);
            assert.strictEqual(operation.operand, 16);
        });

        test('should handle constant with UL suffix: 1UL << 20', () => {
            const line = '    value = 1UL << 20;';
            const operation = detectBitOperation(line, 16); // Cursor on '<<'

            assert.ok(operation);
            assert.strictEqual(operation.isConstant, true);
            assert.strictEqual(operation.leftOperand, 1);
            assert.strictEqual(operation.operand, 20);
        });

        test('should detect constant expression with spaces: 0xFF  &  0x0F', () => {
            const line = '    result = 0xFF  &  0x0F;';
            const operation = detectBitOperation(line, 19); // Cursor on '&'

            assert.ok(operation);
            assert.strictEqual(operation.isConstant, true);
            assert.strictEqual(operation.leftOperand, 0xFF);
            assert.strictEqual(operation.operand, 0x0F);
        });

        test('should detect multi-bit shift: 3U << 5', () => {
            const line = '    #define MASK 3U << 5';
            const operation = detectBitOperation(line, 20); // Cursor on '<<'

            assert.ok(operation);
            assert.strictEqual(operation.isConstant, true);
            assert.strictEqual(operation.leftOperand, 3);
            assert.strictEqual(operation.operand, 5);
        });

        test('should prioritize variable pattern over constant when variable is present', () => {
            const line = '    value &= 0xFF;';
            const operation = detectBitOperation(line, 10); // Cursor on '&='

            // Should detect as variable operation, NOT constant expression
            assert.ok(operation);
            assert.strictEqual(operation.isConstant, undefined); // Not a constant expression
            assert.strictEqual(operation.variable, 'value');
            assert.strictEqual(operation.operator, BitOperationType.AND_ASSIGN);
        });
    });

    suite('Bit Operation Calculation', () => {
        test('should calculate AND result', () => {
            const operation: BitOperation = {
                variable: 'value',
                operator: BitOperationType.AND_ASSIGN,
                operand: 0xFF,
                isAssignment: true,
                expression: 'value &= 0xFF',
                start: 0,
                end: 15
            };

            const result = calculateBitOperation(operation, 0x1234);

            assert.strictEqual(result.beforeValue, 0x1234);
            assert.strictEqual(result.afterValue, 0x34);
            assert.ok(result.changedBits.length > 0);
        });

        test('should calculate OR result', () => {
            const operation: BitOperation = {
                variable: 'value',
                operator: BitOperationType.OR_ASSIGN,
                operand: 0x80,
                isAssignment: true,
                expression: 'value |= 0x80',
                start: 0,
                end: 14
            };

            const result = calculateBitOperation(operation, 0x0F);

            assert.strictEqual(result.beforeValue, 0x0F);
            assert.strictEqual(result.afterValue, 0x8F);
            assert.ok(result.setBits.includes(7)); // Bit 7 should be set
        });

        test('should calculate XOR result', () => {
            const operation: BitOperation = {
                variable: 'value',
                operator: BitOperationType.XOR_ASSIGN,
                operand: 0xFF,
                isAssignment: true,
                expression: 'value ^= 0xFF',
                start: 0,
                end: 14
            };

            const result = calculateBitOperation(operation, 0x00);

            assert.strictEqual(result.beforeValue, 0x00);
            assert.strictEqual(result.afterValue, 0xFF);
            assert.strictEqual(result.setBits.length, 8); // 8 bits set
        });

        test('should calculate left shift result', () => {
            const operation: BitOperation = {
                variable: 'value',
                operator: BitOperationType.LEFT_SHIFT_ASSIGN,
                operand: 4,
                isAssignment: true,
                expression: 'value <<= 4',
                start: 0,
                end: 13
            };

            const result = calculateBitOperation(operation, 0x01);

            assert.strictEqual(result.beforeValue, 0x01);
            assert.strictEqual(result.afterValue, 0x10);
        });

        test('should calculate right shift result', () => {
            const operation: BitOperation = {
                variable: 'value',
                operator: BitOperationType.RIGHT_SHIFT_ASSIGN,
                operand: 4,
                isAssignment: true,
                expression: 'value >>= 4',
                start: 0,
                end: 13
            };

            const result = calculateBitOperation(operation, 0xF0);

            assert.strictEqual(result.beforeValue, 0xF0);
            assert.strictEqual(result.afterValue, 0x0F);
        });

        test('should calculate NOT result', () => {
            const operation: BitOperation = {
                variable: 'value',
                operator: BitOperationType.NOT,
                operand: 0,
                isAssignment: false,
                expression: '~value',
                start: 0,
                end: 6
            };

            const result = calculateBitOperation(operation, 0xFF);

            assert.strictEqual(result.beforeValue, 0xFF);
            assert.strictEqual(result.afterValue, ~0xFF);
        });

        test('should identify set and cleared bits', () => {
            const operation: BitOperation = {
                variable: 'value',
                operator: BitOperationType.OR_ASSIGN,
                operand: 0x81, // Bits 0 and 7
                isAssignment: true,
                expression: 'value |= 0x81',
                start: 0,
                end: 14
            };

            const result = calculateBitOperation(operation, 0x00);

            assert.strictEqual(result.setBits.length, 2);
            assert.ok(result.setBits.includes(0));
            assert.ok(result.setBits.includes(7));
            assert.strictEqual(result.clearedBits.length, 0);
        });
    });

    suite('Constant Expression Calculation', () => {
        test('should calculate constant left shift: 1 << 5', () => {
            const operation: BitOperation = {
                operator: BitOperationType.LEFT_SHIFT,
                operand: 5,
                leftOperand: 1,
                isAssignment: false,
                isConstant: true,
                expression: '1 << 5',
                start: 0,
                end: 6
            };

            const result = calculateBitOperation(operation);

            assert.strictEqual(result.beforeValue, 1); // Left operand
            assert.strictEqual(result.afterValue, 32); // 1 << 5 = 32
        });

        test('should calculate constant left shift: 1U << 12', () => {
            const operation: BitOperation = {
                operator: BitOperationType.LEFT_SHIFT,
                operand: 12,
                leftOperand: 1,
                isAssignment: false,
                isConstant: true,
                expression: '1U << 12',
                start: 0,
                end: 8
            };

            const result = calculateBitOperation(operation);

            assert.strictEqual(result.beforeValue, 1);
            assert.strictEqual(result.afterValue, 4096); // 1 << 12 = 0x1000
        });

        test('should calculate large shifts without JavaScript mod-32 wrapping', () => {
            const operation: BitOperation = {
                operator: BitOperationType.LEFT_SHIFT,
                operand: 40,
                leftOperand: 1,
                isAssignment: false,
                isConstant: true,
                expression: '1ULL << 40',
                start: 0,
                end: 7
            };

            const result = calculateBitOperation(operation);

            assert.strictEqual(result.beforeValue, 1);
            assert.strictEqual(result.afterValue, Math.pow(2, 40));
        });

        test('should calculate constant AND: 0xFF & 0x0F', () => {
            const operation: BitOperation = {
                operator: BitOperationType.AND,
                operand: 0x0F,
                leftOperand: 0xFF,
                isAssignment: false,
                isConstant: true,
                expression: '0xFF & 0x0F',
                start: 0,
                end: 11
            };

            const result = calculateBitOperation(operation);

            assert.strictEqual(result.beforeValue, 0xFF);
            assert.strictEqual(result.afterValue, 0x0F); // 0xFF & 0x0F = 0x0F
        });

        test('should calculate constant OR: 0x80 | 0x40', () => {
            const operation: BitOperation = {
                operator: BitOperationType.OR,
                operand: 0x40,
                leftOperand: 0x80,
                isAssignment: false,
                isConstant: true,
                expression: '0x80 | 0x40',
                start: 0,
                end: 11
            };

            const result = calculateBitOperation(operation);

            assert.strictEqual(result.beforeValue, 0x80);
            assert.strictEqual(result.afterValue, 0xC0); // 0x80 | 0x40 = 0xC0
        });

        test('should calculate constant XOR: 0xAA ^ 0x55', () => {
            const operation: BitOperation = {
                operator: BitOperationType.XOR,
                operand: 0x55,
                leftOperand: 0xAA,
                isAssignment: false,
                isConstant: true,
                expression: '0xAA ^ 0x55',
                start: 0,
                end: 11
            };

            const result = calculateBitOperation(operation);

            assert.strictEqual(result.beforeValue, 0xAA);
            assert.strictEqual(result.afterValue, 0xFF); // 0xAA ^ 0x55 = 0xFF
        });

        test('should calculate constant right shift: 256 >> 4', () => {
            const operation: BitOperation = {
                operator: BitOperationType.RIGHT_SHIFT,
                operand: 4,
                leftOperand: 256,
                isAssignment: false,
                isConstant: true,
                expression: '256 >> 4',
                start: 0,
                end: 8
            };

            const result = calculateBitOperation(operation);

            assert.strictEqual(result.beforeValue, 256);
            assert.strictEqual(result.afterValue, 16); // 256 >> 4 = 16
        });
    });

    suite('Bit Operation Formatting', () => {
        test('should format operation result with before value', () => {
            const operation: BitOperation = {
                variable: 'value',
                operator: BitOperationType.OR_ASSIGN,
                operand: 0x80,
                isAssignment: true,
                expression: 'value |= 0x80',
                start: 0,
                end: 14
            };

            const result = calculateBitOperation(operation, 0x0F);
            const markdown = formatBitOperationResult(result);

            assert.ok(visibleMarkdownText(markdown).includes('Bit Operation Result'));
            assert.ok(visibleMarkdownText(markdown).includes('value |= 0x80'));
            assert.ok(visibleMarkdownText(markdown).includes('Before'));
            assert.ok(visibleMarkdownText(markdown).includes('After'));
            assert.ok(visibleMarkdownText(markdown).includes('0x0000008F')); // Hex values are 8-digit padded
        });

        test('an unknown before value does not become a zero-based result or copy link', () => {
            const operation: BitOperation = {
                variable: 'value',
                operator: BitOperationType.OR_ASSIGN,
                operand: 0x80,
                isAssignment: true,
                expression: 'value |= 0x80',
                start: 0,
                end: 14
            };

            const result = calculateBitOperation(operation); // No before value
            const markdown = formatBitOperationResult(result);

            assert.ok(visibleMarkdownText(markdown).includes('Bit Operation Result'));
            assert.ok(visibleMarkdownText(markdown).includes('After'));
            assert.ok(Number.isNaN(result.afterValue));
            assert.deepStrictEqual(copyValues(markdown), []);
            assert.match(visibleMarkdownText(markdown), /Exact integer unavailable|정확한 정수 값 없음/);
        });
    });

    suite('MAX_LINE_LENGTH guard — boundary (pure predicate)', () => {
        // provideHover() bails out with `lineText.length > MAX_LINE_LENGTH`.
        // The check is isolated in NumberBaseHoverProvider.isLineTooLongForHover()
        // so that the inclusive-ceiling boundary can be pinned without mocking
        // the full vscode.TextDocument surface (getWordRangeAtPosition, getText,
        // LSP commands) that the downstream hover pipeline touches.
        const MAX = NumberBaseHoverProvider.MAX_LINE_LENGTH;

        test('MAX_LINE_LENGTH is the documented 10_000-character cap', () => {
            assert.strictEqual(MAX, 10_000);
        });

        test('line length = MAX_LINE_LENGTH - 1 is allowed (below the limit)', () => {
            const line = 'a'.repeat(MAX - 1);
            assert.strictEqual(NumberBaseHoverProvider.isLineTooLongForHover(line), false);
        });

        test('line length exactly at MAX_LINE_LENGTH is allowed (inclusive ceiling)', () => {
            const line = 'a'.repeat(MAX);
            assert.strictEqual(NumberBaseHoverProvider.isLineTooLongForHover(line), false);
        });

        test('line length = MAX_LINE_LENGTH + 1 is rejected (one char over the limit)', () => {
            const line = 'a'.repeat(MAX + 1);
            assert.strictEqual(NumberBaseHoverProvider.isLineTooLongForHover(line), true);
        });

        test('empty line is allowed', () => {
            assert.strictEqual(NumberBaseHoverProvider.isLineTooLongForHover(''), false);
        });
    });
});
