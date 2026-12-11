import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import { setTimeout } from 'timers/promises';
import * as vscode from 'vscode';
import { buildActionCommandId } from '../extension';
import type { ActionItem } from '../schema';

async function waitForCommands(expected: Record<string, boolean>): Promise<void> {
    const states = Object.entries(expected);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        const commands = await vscode.commands.getCommands(true);
        if (states.every(([id, present]) => commands.includes(id) === present)) { return; }
        await setTimeout(200);
    }
    assert.fail(`시간 내에 프리셋 명령 상태를 반영하지 못했다 (${states.map(([id, present]) => `${id} ${present ? '등록' : '해제'}`).join(', ')})`);
}

/** .vscode-test.mjs가 미리 준비한 작업 폴더에서 실제 확장의 파일 감시를 검증한다 (R05). */
suite('선택한 프리셋 파일 감시', function () {
    this.timeout(60000);

    test('선택한 워크스페이스 프리셋의 내용 변경과 삭제를 반영한다', async () => {
        const folder = vscode.workspace.workspaceFolders?.[0];
        assert.ok(folder, '프리셋 감시 테스트용 워크스페이스가 필요하다');
        const presetPath = path.join(folder.uri.fsPath, '.vscode', 'presets', 'preset-watch-regression.json');
        const initialPreset = await fs.readFile(presetPath, 'utf8');
        const [initialAction]: ActionItem[] = JSON.parse(initialPreset);
        assert.ok(initialAction?.id, '초기 프리셋에 액션 ID가 필요하다');
        const extension = vscode.extensions.getExtension('Munseop.taskhub');
        assert.ok(extension, 'TaskHub 확장을 찾을 수 없다');
        await extension.activate();

        const oldCommand = buildActionCommandId(initialAction.id);
        const newId = 'presetWatch.new';
        const newCommand = buildActionCommandId(newId);
        await waitForCommands({ [oldCommand]: true, [newCommand]: false });

        try {
            await fs.writeFile(presetPath, JSON.stringify([{ ...initialAction, id: newId }]));
            await waitForCommands({ [oldCommand]: false, [newCommand]: true });

            await fs.unlink(presetPath);
            await waitForCommands({ [oldCommand]: false, [newCommand]: false });
        } finally {
            // 테스트 CLI의 watch 모드에서는 다음 실행도 같은 워크스페이스를 연다.
            await fs.writeFile(presetPath, initialPreset);
        }
    });
});
