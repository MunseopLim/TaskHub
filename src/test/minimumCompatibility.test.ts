import * as assert from 'assert';
import * as vscode from 'vscode';

suite('최소 지원 VS Code 호환성', () => {
    test('IT-308: 실제 배포 번들이 활성화되고 핵심 명령과 예제 문서를 제공한다', async function () {
        this.timeout(30000);
        const extension = vscode.extensions.getExtension('Munseop.taskhub');
        assert.ok(extension, 'TaskHub must be installed in the test host');
        await extension.activate();
        assert.strictEqual(extension.isActive, true);
        const commands = await vscode.commands.getCommands(true);
        for (const command of ['taskhub.stopAllActions', 'taskhub.showExampleJson', 'taskhub.openJsonEditor',
            'taskhub.showMemoryMap', 'taskhub.showHexViewer', 'taskhub.showWhatsNew']) {
            assert.ok(commands.includes(command), `Missing command: ${command}`);
        }
        await vscode.commands.executeCommand('taskhub.stopAllActions');
        await vscode.commands.executeCommand('taskhub.showExampleJson', 'actions');
        const document = vscode.window.activeTextEditor?.document;
        assert.ok(document, 'The example command must open a real document');
        assert.ok(document.getText().includes('tasks'), 'The document must contain the bundled action example');
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    });

    test('IT-318: 내장 Node가 22 미만이면 MCP 설정 복사는 필요한 VS Code 버전과 대안을 알리고 폴더 선택과 클립보드로 넘어가지 않는다', async function () {
        this.timeout(30000);
        // The full run on current VS Code also loads this file; only the minimum-version host has an old Node.
        // mcpSetup.test.ts covers the same message there by passing an old version.
        if (Number.parseInt(process.versions.node, 10) >= 22) { this.skip(); }
        const extension = vscode.extensions.getExtension('Munseop.taskhub');
        assert.ok(extension);
        await extension.activate();
        const window = vscode.window as unknown as Record<string, unknown>;
        const original = { pick: window.showQuickPick, warning: window.showWarningMessage };
        const warnings: unknown[][] = [];
        let picked = false;
        try {
            window.showQuickPick = async () => { picked = true; return undefined; };
            window.showWarningMessage = async (...args: unknown[]) => { warnings.push(args); return undefined; };
            await vscode.env.clipboard.writeText('unchanged');
            await vscode.commands.executeCommand('taskhub.copyMcpConfiguration');
        } finally {
            window.showQuickPick = original.pick;
            window.showWarningMessage = original.warning;
        }
        assert.strictEqual(warnings.length, 1);
        assert.strictEqual(warnings[0].length, 1, 'a plain notification, not a launcher confirmation');
        const message = String(warnings[0][0]);
        assert.ok(message.includes(process.versions.node) && message.includes('1.101') && message.includes('tgz'), message);
        assert.strictEqual(picked, false);
        assert.strictEqual(await vscode.env.clipboard.readText(), 'unchanged');
    });
});
