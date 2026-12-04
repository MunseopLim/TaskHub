import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Ajv from 'ajv';
import { Workspace } from '../standalone/core';
import type { ActionItem, Task } from '../schema';

// Tests compile to out/test/*.test.js, so the repo root is two levels up.
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const cli = process.env.TASKHUB_TEST_CLI ?? path.join(REPO_ROOT, 'bin/taskhub.cjs');
const PATH_FILE = path.join(REPO_ROOT, 'examples/arm_toolchain/actions.json');
const ABSOLUTE_FILE = path.join(REPO_ROOT, 'examples/arm_toolchain/actions.absolute.json');
const TOOLS = ['arm-none-eabi-size', 'arm-none-eabi-nm', 'arm-none-eabi-addr2line', 'arm-none-eabi-objdump'];

function readActions(file: string): ActionItem[] {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as ActionItem[];
}

function commandTask(item: ActionItem): Task {
    const tasks = item.action!.tasks.filter(task => task.type === 'command');
    assert.equal(tasks.length, 1, `${item.id} runs exactly one toolchain command`);
    return tasks[0];
}

/** Every `actions*.json` under examples/, so a new example folder is checked without editing this list. */
function exampleActionFiles(dir = path.join(REPO_ROOT, 'examples')): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { return exampleActionFiles(full); }
        return /^actions.*\.json$/.test(entry.name) ? [full] : [];
    });
}

suite('examples/ actions files', () => {
    test('every examples/**/actions*.json passes schema/actions.schema.json', () => {
        const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'schema/actions.schema.json'), 'utf8'));
        const validate = new Ajv({ allErrors: true }).compile(schema);
        const files = exampleActionFiles();
        assert.ok(files.includes(PATH_FILE) && files.includes(ABSOLUTE_FILE), files.join('\n'));
        for (const file of files) {
            assert.ok(validate(JSON.parse(fs.readFileSync(file, 'utf8'))),
                `${path.relative(REPO_ROOT, file)}: ${JSON.stringify(validate.errors, null, 2)}`);
        }
    });
});

suite('ARM toolchain action examples', function () {
    this.timeout(30_000);

    test('Doctor reports nothing and the standalone runner accepts every action', () => {
        for (const file of [PATH_FILE, ABSOLUTE_FILE]) {
            const workspace = new Workspace(REPO_ROOT, { actionsFile: file });
            assert.deepEqual(workspace.doctor().map(f => `${f.severity} ${f.message}`), [], path.basename(file));
            for (const { id } of workspace.list()) {
                const { valid, findings, issues } = workspace.validate(id);
                assert.ok(valid, `${id}: ${JSON.stringify({ findings, issues })}`);
            }
        }
    });

    test('the PATH form and the absolute-path form run the same tools with the same arguments', () => {
        const byPath = readActions(PATH_FILE);
        const absolute = readActions(ABSOLUTE_FILE);
        assert.deepEqual(byPath.map(item => commandTask(item).command), TOOLS);
        assert.deepEqual(absolute.map(item => item.id), byPath.map(item => item.id.replace(/^arm\./, 'arm.abs.')),
            'IDs differ so both files can be merged into one .vscode/actions.json');
        absolute.forEach((item, index) => {
            const tool = TOOLS[index];
            const task = commandTask(item);
            assert.deepEqual(task.args, commandTask(byPath[index]).args, item.id);
            assert.deepEqual(item.action!.tasks.filter(t => t.type !== 'command'),
                byPath[index].action!.tasks.filter(t => t.type !== 'command'), `${item.id} asks for the same inputs`);
            const command = task.command as unknown as Record<string, string>;
            assert.deepEqual(Object.keys(command).sort(), ['linux', 'macos', 'windows']);
            // The Windows path contains spaces, so the whole executable is one quoted token.
            const windows = /^"(.+)"$/.exec(command.windows)?.[1];
            assert.ok(windows && path.win32.isAbsolute(windows) && path.win32.basename(windows) === `${tool}.exe`, command.windows);
            for (const posix of [command.macos, command.linux]) {
                assert.ok(path.posix.isAbsolute(posix) && path.posix.basename(posix) === tool && !/\s/.test(posix), posix);
            }
        });
    });

    test('the PATH form passes ELF paths with spaces and addresses to the toolchain unchanged', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'taskhub arm '));
        try {
            const bin = path.join(root, 'fake toolchain');
            const log = path.join(root, 'argv.log');
            const elf = path.join(root, 'build output', 'app firmware.elf');
            fs.mkdirSync(bin);
            fs.mkdirSync(path.dirname(elf));
            fs.writeFileSync(elf, '');
            fs.writeFileSync(path.join(bin, 'probe.cjs'), [
                "const fs = require('fs');",
                'const [tool, ...argv] = process.argv.slice(2);',
                "fs.appendFileSync(process.env.ARM_PROBE_LOG, JSON.stringify({ tool, argv }) + '\\n');",
            ].join('\n'));
            for (const tool of TOOLS) {
                if (process.platform === 'win32') {
                    fs.writeFileSync(path.join(bin, `${tool}.cmd`), `@node "%~dp0probe.cjs" ${tool} %*\r\n`);
                } else {
                    const script = path.join(bin, tool);
                    fs.writeFileSync(script, `#!/bin/sh\nexec node "$(dirname "$0")/probe.cjs" ${tool} "$@"\n`);
                    fs.chmodSync(script, 0o755);
                }
            }
            // Windows spells the variable `Path`; drop every spelling so the child sees exactly one.
            const env: NodeJS.ProcessEnv = { LC_ALL: 'en', ARM_PROBE_LOG: log };
            for (const [key, value] of Object.entries(process.env)) {
                if (key.toUpperCase() !== 'PATH' && !(key in env)) { env[key] = value; }
            }
            const inherited = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
            env.PATH = [bin, inherited].join(path.delimiter);

            const values: Record<string, string> = { elf, address: '0x08001235', start: '0x08001200', stop: '0x08001300' };
            for (const { id, action } of readActions(PATH_FILE)) {
                // Each action is given only its own inputs; the runner rejects IDs it does not ask for.
                const inputs = Object.fromEntries(action!.tasks.filter(task => task.id in values).map(task => [task.id, values[task.id]]));
                const result = spawnSync('node', [cli, 'run', id, '--actions', PATH_FILE, '--workspace', root,
                    '--trust', '--inputs-file', '-', '--json'],
                    { encoding: 'utf8', input: JSON.stringify(inputs), timeout: 15_000, env });
                assert.ifError(result.error);
                assert.equal(result.status, 0, `${id}: ${result.stdout}${result.stderr}`);
                assert.equal(JSON.parse(result.stdout).outcome, 'success', id);
            }
            const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
            assert.deepEqual(calls, [
                { tool: 'arm-none-eabi-size', argv: ['--format=berkeley', elf] },
                { tool: 'arm-none-eabi-nm', argv: ['--print-size', '--size-sort', '--reverse-sort', '--demangle', elf] },
                { tool: 'arm-none-eabi-addr2line',
                    argv: ['-e', elf, '--functions', '--demangle', '--inlines', '--pretty-print', '0x08001235'] },
                { tool: 'arm-none-eabi-objdump', argv: ['--disassemble', '--demangle', '--line-numbers',
                    '--start-address=0x08001200', '--stop-address=0x08001300', elf] },
            ]);
        } finally {
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
    });

    test('address inputs reject values the toolchain would misread', () => {
        const tasks = readActions(PATH_FILE).flatMap(item => item.action!.tasks);
        const pattern = (id: string) => new RegExp(tasks.find(task => task.id === id)!.validatePattern!);
        assert.ok(pattern('address').test('0x08001234') && pattern('address').test('8001234'));
        assert.ok(!pattern('address').test('0x0800 1234') && !pattern('address').test('main'));
        // objdump reads --start-address without a 0x prefix as decimal (or octal with a leading 0).
        for (const id of ['start', 'stop']) {
            assert.ok(pattern(id).test('0x08001200'), id);
            assert.ok(!pattern(id).test('08001200') && !pattern(id).test('0x'), id);
        }
    });
});
