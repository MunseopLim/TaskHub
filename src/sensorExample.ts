import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { ActionItem } from './schema';

/**
 * 센서 이미지 예제(Build → Verify → ZIP)를 설치본에서 워크스페이스로 들여오는 계획.
 *
 * 저장소의 `examples/sensor_pipeline/`가 단일 출처다. VSIX는 이 폴더의 파일을 그대로 싣고
 * (`.vscodeignore`), 명령은 같은 워크스페이스 상대 경로에 복사한다. 그래서 예제 README의
 * VS Code·CLI 절차가 저장소와 설치본 양쪽에 똑같이 맞는다.
 *
 * 이 모듈은 vscode에 의존하지 않는다. 사용자 파일을 덮어쓰지 않는 규칙(다른 내용의 파일이 있으면
 * 다음 폴더, 다른 액션이 쓰는 ID면 다음 ID)을 단위 테스트로 고정하기 위해서다.
 */

/** 확장 폴더 기준이자 워크스페이스에 복사할 기본 위치(posix). */
export const SENSOR_EXAMPLE_DIR = 'examples/sensor_pipeline';
/** 예제 액션 배열 파일. 워크스페이스에는 복사하지 않고 `.vscode/actions.json`에 병합한다. */
export const SENSOR_EXAMPLE_ACTIONS_FILE = 'actions.json';
/** 워크스페이스에 복사하는 파일. VSIX가 실어야 하는 파일이기도 하다(vsixPackaging.test.ts). */
export const SENSOR_EXAMPLE_FILES: readonly string[] = ['image_pipeline.py', '.gitignore'];
export const SENSOR_EXAMPLE_ACTION_ID = 'sensor.release';

export interface SensorExampleSource {
    /** 번들 actions.json의 최상위 액션(예제는 하나). */
    action: ActionItem;
    /** `SENSOR_EXAMPLE_FILES`의 이름 → 내용. */
    files: ReadonlyMap<string, string>;
}

export function readSensorExampleSource(extensionPath: string): SensorExampleSource {
    const dir = path.join(extensionPath, ...SENSOR_EXAMPLE_DIR.split('/'));
    const actions = JSON.parse(fs.readFileSync(path.join(dir, SENSOR_EXAMPLE_ACTIONS_FILE), 'utf8')) as ActionItem[];
    const action = Array.isArray(actions) ? actions.find(item => item?.id === SENSOR_EXAMPLE_ACTION_ID) : undefined;
    if (!action) {
        throw new Error(`${SENSOR_EXAMPLE_DIR}/${SENSOR_EXAMPLE_ACTIONS_FILE} has no '${SENSOR_EXAMPLE_ACTION_ID}' action`);
    }
    const files = new Map<string, string>();
    for (const name of SENSOR_EXAMPLE_FILES) {
        files.set(name, fs.readFileSync(path.join(dir, name), 'utf8'));
    }
    return { action, files };
}

/** 문자열 값 중 `examples/sensor_pipeline/`로 시작하는 경로만 새 폴더로 바꾼다. */
export function relocateSensorExampleAction(action: ActionItem, directory: string): ActionItem {
    const from = SENSOR_EXAMPLE_DIR + '/';
    const to = directory.replace(/\/+$/, '') + '/';
    const visit = (value: unknown): unknown => {
        if (typeof value === 'string') {
            return value.startsWith(from) ? to + value.slice(from.length) : value;
        }
        if (Array.isArray(value)) { return value.map(visit); }
        if (value && typeof value === 'object') {
            return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
        }
        return value;
    };
    return visit(action) as ActionItem;
}

export type SensorExampleFileState = 'missing' | 'same' | 'different';

export interface SensorExamplePlan {
    /** 워크스페이스 상대 폴더(posix). */
    directory: string;
    actionId: string;
    /** 병합할(또는 이미 있는) 액션. */
    action: ActionItem;
    /** 대상 폴더의 actions.json에 같은 내용의 액션이 이미 있다. actions.json을 쓰지 않는다. */
    actionAlreadyPresent: boolean;
    /** 새로 써야 하는 파일(워크스페이스 상대 posix 경로와 내용). 같은 내용으로 이미 있는 파일은 빠진다. */
    filesToWrite: { relativePath: string; content: string }[];
    /** 기존 액션 뒤에 예제를 붙인 배열. `actionAlreadyPresent`면 기존 배열 그대로다. */
    merged: ActionItem[];
}

export interface SensorExamplePlanInput {
    source: SensorExampleSource;
    /** 대상 워크스페이스 폴더의 `.vscode/actions.json` 내용(없으면 빈 배열). */
    workspaceActions: ActionItem[];
    /** 대상 폴더와 다른 모든 라이브 소스(프리셋·다른 폴더·번들)에서 이미 쓰는 ID. */
    takenIds: ReadonlySet<string>;
    /** 워크스페이스 상대 경로의 현재 파일 상태. */
    fileState(relativePath: string, content: string): SensorExampleFileState;
}

function withoutId(item: ActionItem): string {
    return JSON.stringify({ ...item, id: undefined });
}

function findEquivalent(items: ActionItem[], target: string): ActionItem | undefined {
    for (const item of items) {
        if (item.action && item.id && withoutId(item) === target) { return item; }
        const nested = item.children ? findEquivalent(item.children, target) : undefined;
        if (nested) { return nested; }
    }
    return undefined;
}

export function planSensorExampleInstall(input: SensorExamplePlanInput): SensorExamplePlan {
    let directory: string | undefined;
    let filesToWrite: SensorExamplePlan['filesToWrite'] = [];
    for (let index = 1; index <= 100 && !directory; index++) {
        const candidate = index === 1 ? SENSOR_EXAMPLE_DIR : `${SENSOR_EXAMPLE_DIR}-${index}`;
        const writes: SensorExamplePlan['filesToWrite'] = [];
        let blocked = false;
        for (const [name, content] of input.source.files) {
            const relativePath = `${candidate}/${name}`;
            const state = input.fileState(relativePath, content);
            if (state === 'different') { blocked = true; break; }
            if (state === 'missing') { writes.push({ relativePath, content }); }
        }
        if (!blocked) {
            directory = candidate;
            filesToWrite = writes;
        }
    }
    if (!directory) {
        throw new Error(`No free folder for the sensor example under ${SENSOR_EXAMPLE_DIR}`);
    }

    const relocated = relocateSensorExampleAction(input.source.action, directory);
    const existing = findEquivalent(input.workspaceActions, withoutId(relocated));
    if (existing?.id) {
        return {
            directory, actionId: existing.id, action: existing, actionAlreadyPresent: true,
            filesToWrite, merged: input.workspaceActions,
        };
    }

    const taken = new Set(input.takenIds);
    const collect = (items: ActionItem[]) => {
        for (const item of items) {
            if (item.id) { taken.add(item.id); }
            if (item.children) { collect(item.children); }
        }
    };
    collect(input.workspaceActions);
    let actionId = SENSOR_EXAMPLE_ACTION_ID;
    for (let index = 2; taken.has(actionId); index++) {
        actionId = `${SENSOR_EXAMPLE_ACTION_ID}-${index}`;
    }
    const action = { ...relocated, id: actionId };
    return {
        directory, actionId, action, actionAlreadyPresent: false,
        filesToWrite, merged: [...input.workspaceActions, action],
    };
}

/** 디스크의 실제 파일 상태. 줄바꿈 차이(git autocrlf)는 같은 내용으로 본다. */
export function sensorExampleFileStateOnDisk(workspaceFolder: string) {
    return (relativePath: string, content: string): SensorExampleFileState => {
        const filePath = path.join(workspaceFolder, ...relativePath.split('/'));
        let current: string;
        try {
            current = fs.readFileSync(filePath, 'utf8');
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            return code === 'ENOENT' ? 'missing' : 'different';
        }
        const normalize = (text: string) => text.replace(/\r\n/g, '\n');
        return normalize(current) === normalize(content) ? 'same' : 'different';
    };
}

/** 기존 파일의 들여쓰기를 따라 직렬화한다. 없거나 알 수 없으면 4칸. */
export function serializeActionsLike(existingContent: string | undefined, actions: ActionItem[]): string {
    const match = existingContent ? /^\[\s*\r?\n([ \t]+)\S/.exec(existingContent.replace(/^﻿/, '')) : null;
    const indent = match ? match[1] : '    ';
    const eol = existingContent?.includes('\r\n') ? '\r\n' : '\n';
    return JSON.stringify(actions, null, indent).replace(/\n/g, eol) + eol;
}

/** 예제의 Python 단계가 이 플랫폼에서 실행할 명령. */
export function sensorExamplePythonCommand(action: ActionItem, platform: NodeJS.Platform): string | undefined {
    const key = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
    for (const task of action.action?.tasks ?? []) {
        const script = Array.isArray(task.args) ? task.args[0] : undefined;
        if (task.type !== 'command' || typeof script !== 'string' || !script.endsWith('image_pipeline.py')) { continue; }
        const command = task.command as unknown;
        if (typeof command === 'string') { return command; }
        if (command && typeof command === 'object') {
            const value = (command as Record<string, unknown>)[key];
            if (typeof value === 'string') { return value; }
        }
    }
    return undefined;
}

export type PythonCheck =
    | { status: 'ok'; command: string; version: string }
    | { status: 'missing' | 'notPython3' | 'failed'; command: string; detail: string };

export interface VersionProbeResult {
    error?: NodeJS.ErrnoException & { killed?: boolean };
    stdout: string;
    stderr: string;
}

export type VersionProbe = (command: string) => Promise<VersionProbeResult>;

/**
 * `<command> --version`. Windows에서는 액션 실행처럼 셸을 거쳐 `.bat`/`.cmd` shim(pyenv-win 등)도
 * 찾는다. 명령은 번들 예제의 고정 문자열이므로 셸 해석에 사용자 입력이 섞이지 않는다.
 *
 * cmd.exe는 없는 명령도 종료 코드 1로 끝내므로 실행 결과만으로는 미설치를 가릴 수 없다. 그래서
 * Windows에서는 먼저 `where.exe`로 PATH·PATHEXT를 찾고, 못 찾으면(종료 코드 1) 미설치로 돌려준다.
 * `where.exe` 자체를 실행할 수 없으면 그 판단 없이 셸 실행으로 넘어간다.
 */
export const defaultVersionProbe: VersionProbe = command => new Promise(resolve => {
    const callback = (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => resolve({
        error: (error ?? undefined) as VersionProbeResult['error'],
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
    });
    const options = { timeout: 5000, windowsHide: true, encoding: 'utf8' as const };
    if (process.platform === 'win32') {
        execFile('where.exe', [command], options, whereError => {
            if (((whereError as NodeJS.ErrnoException | null)?.code as unknown) === 1) {
                resolve({
                    error: Object.assign(new Error(`${command} was not found on PATH`), { code: 'ENOENT' }),
                    stdout: '',
                    stderr: '',
                });
                return;
            }
            execFile(`${command} --version`, { ...options, shell: true }, callback);
        });
    } else {
        execFile(command, ['--version'], options, callback);
    }
});

export async function checkPython(command: string, probe: VersionProbe = defaultVersionProbe): Promise<PythonCheck> {
    const { error, stdout, stderr } = await probe(command);
    const output = `${stdout}\n${stderr}`.trim();
    const version = /Python\s+(\d+\.\d+(?:\.\d+)?\S*)/.exec(output);
    if (!error && version && version[1].startsWith('3.')) {
        return { status: 'ok', command, version: version[1] };
    }
    if (version && !version[1].startsWith('3.')) {
        return { status: 'notPython3', command, detail: `Python ${version[1]}` };
    }
    if (error?.code === 'ENOENT' || (process.platform === 'win32' && (error?.code as unknown) === 9009)
        || (process.platform !== 'win32' && (error?.code as unknown) === 127)) {
        return { status: 'missing', command, detail: output.split(/\r?\n/)[0] || 'not found' };
    }
    if (error) {
        const firstLine = output.split(/\r?\n/)[0];
        const reason = error.killed ? 'timed out' : firstLine || error.message;
        return { status: 'failed', command, detail: reason };
    }
    return { status: 'notPython3', command, detail: output.split(/\r?\n/)[0] || '(no output)' };
}
