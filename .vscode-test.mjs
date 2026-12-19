import { defineConfig } from '@vscode/test-cli';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const version = process.env.TASKHUB_TEST_VERSION ?? '1.145.2';
const minimumCompatibility = version === '1.75.0';

function prepareProfile(userDataDir, extraArgs = []) {
    // 스케줄러 통합 테스트는 별도 컨트롤러를 만들고 직접 활성화한다.
    mkdirSync(join(userDataDir, 'User'), { recursive: true });
    writeFileSync(join(userDataDir, 'User', 'settings.json'), JSON.stringify({ 'taskhub.aiScheduler.enabled': false }));
    return [
        '--disable-extensions',
        // 실제 웹뷰 테스트가 다른 창에 가려져도 timer/RAF가 멈추지 않게 한다.
        // 제품의 HTML·스크립트·CSP는 바꾸지 않고 테스트 호스트에만 적용한다.
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        ...extraArgs,
        // test-cli가 뒤에 붙이는 workspace 경로를 미등록 Chromium 옵션의
        // 값으로 소비하지 않도록 VS Code가 아는 옵션을 마지막에 둔다.
        `--user-data-dir=${userDataDir}`,
    ];
}

const tests = [{
    label: 'extension',
    version,
    files: minimumCompatibility ? 'out/test/minimumCompatibility.test.js' : 'out/test/**/*.test.js',
    workspaceFolder: join(__dirname, 'schema'),
    launchArgs: prepareProfile(join(tmpdir(), `taskhub-user-data-${process.pid}`)),
}];

if (!minimumCompatibility) {
    // VS Code의 Unix 소켓 경로 길이를 줄이기 위해 프로필 경로에는 tmpdir()을 그대로 쓴다.
    const directory = mkdtempSync(join(tmpdir(), 'taskhub-pw-'));
    process.once('exit', () => rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const workspaceFolder = join(realpathSync(directory), 'preset-watch');
    const vscodeDir = join(workspaceFolder, '.vscode');
    const presetsDir = join(vscodeDir, 'presets');
    // VS Code가 재귀 감시를 시작하기 전에 폴더, 프리셋 파일, 선택 설정을 준비한다.
    mkdirSync(presetsDir, { recursive: true });
    writeFileSync(join(vscodeDir, 'settings.json'), JSON.stringify({ 'taskhub.preset.selected': 'preset-watch:watch-regression' }));
    writeFileSync(join(presetsDir, 'preset-watch-regression.json'), JSON.stringify([{
        id: 'presetWatch.old',
        title: 'Initial preset action',
        action: { description: 'Initial preset action', tasks: [{ id: 'run', type: 'shell', command: 'echo' }] },
    }]));
    const profileDir = join(directory, 'profile');
    tests.push({
        label: 'preset-watch',
        version,
        files: 'out/test/presetWatcher.integration.js',
        workspaceFolder,
        // 실패하면 테스트가 VS Code 파일 감시 로그(trace)를 읽어 이벤트가 끊긴 단계를 보고한다.
        launchArgs: prepareProfile(profileDir, ['--log=trace']),
        env: { TASKHUB_TEST_LOGS_DIR: join(profileDir, 'logs') },
    });
}

export default defineConfig(tests);
