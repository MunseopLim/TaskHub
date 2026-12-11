# TaskHub 아키텍처

이 문서는 TaskHub의 프로젝트 구조, 주요 컴포넌트, 데이터 구조를 설명합니다.

## 프로젝트 구조

```
TaskHub/
├── src/
│   ├── extension.ts                  # 메인 진입점 (activate/deactivate, 명령어 핸들러)
│   │                                  # - TreeDataProvider는 src/providers/에서 import
│   │                                  # - 액션 실행: executeAction(), executeSingleTask()
│   │                                  # - 재-export 범위는 제한적: 일부 pipelineUtils 헬퍼 +
│   │                                  #   MainViewProvider / Folder / Action 3개 심볼만 (기존 import 호환용)
│   │                                  #   상세는 §주요 컴포넌트 > 1. TreeDataProvider 참조
│   ├── actionCatalog.ts              # 공유 액션 스키마 검증·중복 검사·트리 순회
│   ├── standalone/                   # cli.ts와 mcp.mts(stdio)가 core.ts의 워크스페이스·실행 정책을 공유
│   │                                  # runner.ts 태스크 본문 실행(공용 엔진의 호스트)·실행 전 검사, inputs.ts 비대화형 입력과 preview 입력 점검, process.ts 플랫폼별 자식 실행
│   │                                  # runs.ts MCP 백그라운드 실행(서버 메모리에만 보관, 서버 종료 시 취소)
│   │                                  # errors.ts 종료 코드, language.ts 터미널 로케일
│   ├── language.ts                    # 호스트가 제공한 언어로 한국어·영어 선택
│   ├── taskValues.ts                  # 공용 문자열·경로·반복 결과와 파일 쓰기
│   ├── quickPickValues.ts             # 정적·동적 항목 해석과 선택 결과
│   ├── processTree.ts                 # POSIX 그룹·Windows 프로세스 트리 종료
│   ├── taskProcess.ts                 # 태스크 하위 프로세스 spawn·출력 수집·종료 registry
│   ├── providers/                     # TreeDataProvider 분리 모듈 (Phase 2 split)
│   │   ├── mainViewProvider.ts        # Actions 패널 (폴더 트리)
│   │   ├── linkViewProvider.ts        # 워크스페이스 링크 패널 (.vscode/links.json)
│   │   ├── favoriteViewProvider.ts    # 즐겨찾기 패널
│   │   ├── historyProvider.ts         # 액션 실행 히스토리 패널
│   │   ├── aiSchedulesProvider.ts     # AI 예약 목록·다음 시각·결과 표시
│   │   ├── actionStatus.ts            # 액션 실행 상태(actionStates) + 멀티 task 진행률(progress) 관리
│   │   └── normalization.ts           # tags / line 번호 정규화 헬퍼
│   ├── pipelineEngine.ts              # 확장·CLI·MCP 공용 태스크 그래프 실행 엔진 (vscode 의존 없음)
│   ├── profileCliInputs.ts            # 입력 프로필 → CLI 입력 파일 변환
│   ├── archiveTaskPaths.ts            # zip/unzip의 압축 파일·해제 위치 선택 규칙 (확장·CLI 공용)
│   ├── pipelineUtils.ts               # 순수 유틸리티 (vscode 의존 없음)
│   │                                  # - 변수 치환/sanitize, workspace 경로 검증
│   │                                  # - 쉘 토큰화 + POSIX/PowerShell/Windows native 인자 quoting
│   │                                  # - toWorkspaceRelativePath(): 절대경로 → ${workspaceFolder} 정규화
│   │                                  # - wouldExceedCaptureLimit(): 캡처 한도 off-by-one guard
│   ├── processEnvironment.ts          # 플랫폼별 환경 병합·Windows 시스템 셸 절대 경로
│   ├── builtinVariables.ts            # 실행 시작 시점의 에디터·환경 내장 변수 스냅샷
│   ├── executionFeedback.ts           # Actions 상태와 실행 알림의 호환·독립 제어 정책
│   ├── backgroundCompletion.ts        # 장시간 액션 완료 정책·750ms 묶음·표시 문구 순수 로직
│   ├── runLogStore.ts                 # 구조화 실행 로그 수집·상한·원자 저장·회전
│   ├── actionRunReport.ts             # 실행 로그 → 읽기 전용 보고서 HTML, 산출물 열기 전 검사
│   ├── notificationText.ts            # 외부 텍스트의 알림 링크·command URI 무력화
│   ├── previewRun.ts                  # Preview Run (Dry-run) 리포트 생성
│   ├── previewOpener.ts               # preview/browser 열기 명령 헬퍼
│   ├── browserTask.ts                 # browser 태스크 URI 해석·내장/기본 브라우저 실행
│   ├── linkInput.ts                   # 링크 추가의 클립보드 URL 제안·비동기 제목 입력
│   ├── linkTitle.ts                   # HTTP(S) 페이지 제목 조회·시간/크기/리다이렉트 한도
│   ├── pathIdentity.ts                # 플랫폼별 파일 경로 identity 키 정규화
│   ├── doctor.ts                      # actions.json 정적 분석(Doctor) 순수 모듈
│   ├── variableCompletions.ts         # actions.json 의 ${…} 참조 자동완성 (결과 키는 previewRun 과 같은 출처)
│   ├── dialogMemory.ts                # 파일/폴더 다이얼로그의 마지막 사용 위치 기억
│   ├── quickPickMemory.ts             # QuickPick의 workspace/action/task별 마지막 선택 기억
│   ├── pinnedActions.ts               # 워크스페이스별 액션·입력 프로필 고정 목록
│   ├── pinnedActionCommands.ts        # 고정 추가·해제·실행 명령과 최신 프로필 검증 연결
│   ├── diagnosticMatcher.ts           # shell 출력 → VS Code Diagnostic 매칭 순수 모듈
│   ├── jsonEditor.ts                  # JSON Editor WebView (시트/행 편집)
│   ├── jsonEditorUtils.ts             # JSON Editor 순수 로직 (host·webview 공용, vscode 비의존)
│   ├── webview/
│   │   └── jsonEditorLogic.ts         # 위 로직을 webview 번들로 내보내는 엔트리
│   ├── hexViewer.ts                   # Hex Viewer WebView (초기 file-offset 선택 포함)
│   ├── hexByteStore.ts                # HEX/SREC 페이지 저장소와 희소 저장 공간 제한
│   ├── fileAnalysis.ts                # 대용량 HEX/SREC·ELF·ARM Listing 분석 worker 호출·결과 복원
│   ├── fileAnalysisWorker.ts          # 확장 호스트 밖에서 파일 버퍼 파싱
│   ├── hexParser.ts                   # Intel HEX / SREC / Binary 파서
│   ├── hexConverter.ts                # Text ↔ Hex 실시간 변환 WebView와 패널 수명주기
│   ├── hexConverterUtils.ts           # Text/Hex 변환·숫자 해석 순수 로직
│   ├── hexClipboardText.ts            # 클립보드 Hex 텍스트(xxd·hexdump·메모리 창·C 배열) 해석 순수 로직
│   ├── developerCalculator.ts         # 주소·크기 정수 수식·정렬 순수 계산기
│   ├── hexBitwiseUtils.ts             # 고정 폭 정수 비트 수식 파서·계산 순수 로직
│   ├── featureLauncher.ts             # Status Bar 기능 런처·그룹형 Quick Pick·최근 사용
│   ├── retiredJenkinsCleanup.ts       # 제거된 Jenkins 기능의 API token·이력 정리 (활성화 시)
│   ├── aiScheduler/                   # AI CLI·Python 스크립트 예약 실행
│   │   ├── model.ts                   # 예약 검증·로컬 저장·시계·중복 방지·수명주기
│   │   ├── runner.ts                  # stdin 요청·스크립트 실행·폴더 잠금·결과 보고서
│   │   ├── reportDocument.ts          # 읽기 전용 보고서 가상 문서
│   │   ├── settings.ts                # 새 설정·이전 사용자 설정 호환 읽기
│   │   ├── compatibility.ts           # 이전 명령·저장 키·저장 경로 식별자 모음
│   │   └── controller.ts              # 설정 게이트·예약 편집 UI·명령·종료 연결
│   ├── githubUpdate.ts                # 공개 GitHub 릴리스 조회·VSIX 다운로드·무결성/호환성 검증
│   ├── updateService.ts               # 업데이트 확인 주기·알림/설치·설정과 명령 수명주기
│   ├── updateLock.ts                  # 여러 창의 업데이트 잠금·설치 완료 버전 원자 저장
│   ├── whatsNew.ts                    # 번들 변경 이력의 버전 범위 추출·업데이트 안내
│   ├── archiveUtils.ts                # zip/unzip 내장 엔진
│   ├── i18n.ts                        # 다국어 지원 (한국어/영어, vscode.env.language 기반)
│   ├── schema.ts                      # TypeScript 타입 정의
│   ├── numberBaseHoverProvider.ts     # Number Base / SFR Bit Field / Struct Size Hover
│   ├── preferredSourceRoot.ts         # workspace folder별 선호 소스 루트·빌드 복사본 루트 기억, 상태바, 원본/복사본 열기·비교
│   ├── sfrBitFieldParser.ts           # SFR 비트 필드 파서
│   ├── structSizeCalculator.ts        # 구조체 크기/레이아웃 계산
│   ├── registerDecoder.ts             # 레지스터 비트 필드 디코더
│   ├── macroExpander.ts               # C/C++ 매크로 전처리기 (4096자 ReDoS guard)
│   ├── regexBudget.ts                 # 사용자 설정 정규식의 vm timeout 실행 예산
│   ├── regexWorker.ts                 # 출력 캡처·진단 정규식을 호스트 밖에서 실행하는 worker (dist/regexWorker.js)
│   ├── regexWorkerClient.ts           # worker 풀·취소·watchdog, worker 누락 시 재설치 안내
│   ├── elfParser.ts                   # ELF32 파서와 가상 주소→파일 offset 변환
│   ├── dwarfLineParser.ts             # DWARF 2~5 .debug_line 상태 머신·주소→소스 범위·v5 MD5 보존
│   ├── linkerScriptParser.ts          # GNU/ARM 링커 스크립트 파서
│   ├── armLinkListParser.ts           # ARM Linker Listing 파서 (armlink --list)
│   ├── memoryMapViewer.ts             # Memory Map WebView 시각화
│   ├── sensorExample.ts               # Actions 빈 화면의 센서 예제 시작: 복사 위치·ID 충돌 계획, Python 3 확인 (예제 원본은 examples/sensor_pipeline, VSIX에 포함)
│   ├── mcpSetup.ts                    # MCP 설정 복사: 내장 Node로 확장의 CLI를 실행하는 고정 런처·클라이언트 설정
│   └── test/                          # Mocha + Node.js assert 테스트 (모듈별 *.test.ts)
│       └── presetWatcher.integration.ts # 별도 VS Code 호스트에서 프리셋 파일 감시 검증
├── schema/
│   ├── actions.schema.json       # actions.json 스키마 및 검증
│   ├── links.schema.json         # links.json 스키마 및 검증
│   ├── favorites.schema.json     # favorites.json 스키마 및 검증
│   └── taskhub_types.schema.json # taskhub_types.json 스키마 (커스텀 타입 설정)
├── media/
│   ├── h_icon.svg            # Activity Bar 컨테이너 아이콘
│   ├── m_icon.svg            # Actions 뷰 아이콘
│   ├── actions.json          # 기본 제공 액션 예제
│   └── *_example.json        # 각종 예제 파일들 (links_example.json 등)
├── presets/
│   └── preset-example.json   # 프리셋 예제 파일
├── docs/
│   ├── features.md           # 상세 기능 문서
│   ├── architecture.md       # 이 파일
│   ├── roadmap.md            # 미구현 기능 우선순위와 기술 부채
│   └── integration-tests.md  # IT-xxx 통합 테스트 대장
├── .vscode/
│   ├── actions.json          # 워크스페이스별 액션 (선택사항)
│   ├── links.json            # 워크스페이스별 링크 (선택사항)
│   ├── favorites.json        # 워크스페이스별 즐겨찾기 (선택사항)
│   └── taskhub_types.json    # 커스텀 타입 크기 설정 (선택사항)
├── package.json              # 확장 메타데이터, 설정, 명령어, 뷰 정의
├── CHANGELOG.md              # 변경 이력
├── CONTRIBUTING.md           # 개발 가이드
└── README.md                 # 사용자 안내
```

**빌드 출력:**
- `dist/extension.js`: esbuild, CommonJS, 초기 확장 호스트 번들 (Node)
- `dist/{jsonEditor,memoryMapViewer,hexViewer,hexConverter,actionRunReport}.js`: 해당 기능을 처음 호출할 때 로드하는 CommonJS 번들. Hex Custom Editor도 실제 문서 열기 전에는 구현을 로드하지 않는다.
- `dist/dialogMemory.js`: 초기 호스트와 기능 번들이 함께 사용하는 상태 모듈. 따로 복제하면 마지막 파일 열기 위치가 분리되므로 모든 번들이 같은 파일을 참조한다.
- `dist/actionsValidator.js`: 현재 `schema/actions.schema.json`에서 Ajv standalone으로 빌드한 검증기. 런타임에는 스키마 컴파일러가 필요 없다.
- `dist/regexWorker.js`: esbuild, CJS, Node 타깃. 사용자 정규식 worker (`src/regexWorker.ts`)
- `dist/cli.js`: Standalone CLI·stdio MCP 번들. CLI 배포 파일과 VSIX에 함께 들어간다. VSIX에서는 [mcpSetup.ts](../src/mcpSetup.ts)가 `globalStorage`에 만든 고정 런처가 이 번들을 불러온다. 런처는 확장 폴더 이름(`publisher.name-버전[-플랫폼]`)과 `.obsolete`로 설치본을 고른다. 동작은 [설치된 확장으로 사용](features.md#설치된-확장으로-사용) 참고.
- `dist/fileAnalysisWorker.js`: 대용량 HEX/SREC·ELF·ARM Listing 파싱 worker. 뷰어는 파일을 비동기로 읽고 512KB 이상 버퍼의 파싱을 worker에서 실행한다. HEX 페이지 저장소의 메서드는 결과 수신 뒤 복원하며 Listing의 빈 입력도 worker에서 판정한다. 고정된 실행 시간 제한 없이 완료·오류·worker 종료를 기다린다. 새 열기에 밀린 분석은 별도 결과로 구분해 Refresh 실패나 과거 파일 오류를 알리지 않는다.
- `dist/jsonEditorWebview.js`: esbuild, IIFE, 브라우저 타깃. JSON Editor webview 의 순수 로직 번들 (아래 참조)
- `out/`: tsc 컴파일 (테스트용). `out/build/*.meta.json`은 각 번들에 실제 포함된 패키지를 확인하는 esbuild 메타데이터다. 생성 검증기의 Ajv 도우미와 전이 의존성도 `npm audit --omit=dev` 범위에 들어가는지 검사하며 배포에는 포함하지 않는다.
- 외부 의존성: `vscode` (번들에서 제외)

**webview 스크립트의 두 층.** `jsonEditor.ts`의 템플릿 리터럴에는 DOM 어댑터만 두고,
타입 검사가 필요한 순수 로직은 `jsonEditorUtils.ts` 한 벌로 관리합니다.
`src/webview/jsonEditorLogic.ts`가 이를 IIFE 번들로 내보내면 webview는 전역
`TaskHubJsonEditorLogic`에서 사용하고 host 테스트는 원본 모듈을 직접 import합니다.
인라인 스크립트는 tsc/eslint 범위 밖이므로 별도 컴파일 테스트를 유지하며, 번들에서 꺼낸
이름과 같은 인라인 선언을 추가하지 않습니다.

## 주요 컴포넌트

### 1. TreeDataProvider (`src/providers/`)

각 패널은 `vscode.TreeDataProvider`를 구현하며, 독립 모듈로 분리되어 있습니다:

*   **MainViewProvider** ([providers/mainViewProvider.ts](../src/providers/mainViewProvider.ts)): 액션 버튼과 폴더 트리 관리
*   **LinkViewProvider** ([providers/linkViewProvider.ts](../src/providers/linkViewProvider.ts)): Workspace 링크 관리
*   **FavoriteViewProvider** ([providers/favoriteViewProvider.ts](../src/providers/favoriteViewProvider.ts)): 즐겨찾기 파일 관리
*   **HistoryProvider** ([providers/historyProvider.ts](../src/providers/historyProvider.ts)): 액션 실행 및 TaskHub 도구 열람 히스토리 관리 (`workspaceState` 백엔드)

Named Input Profile의 저장·상한·stale 판정은 VS Code 비의존 모듈
[inputProfiles.ts](../src/inputProfiles.ts)가 담당합니다. `extension.ts`는 History와 액션 메뉴 UI를 연결하고,
실행은 기존 `presetInputs` 및 `savedInputStillValid()` 경로를 그대로 사용합니다.

`extension.ts`는 위 모듈에서 클래스를 import해 `activate()`에서 인스턴스를 만듭니다. 기존 호출자(테스트 포함)의 호환성을 위해 `MainViewProvider`, `Folder`, `Action` 세 심볼만 `extension.ts`에서 re-export됩니다. `LinkViewProvider`, `FavoriteViewProvider`, `HistoryProvider` 및 각 엔트리/아이템 타입은 re-export되지 않으므로 **외부/테스트 코드는 `./providers/...`에서 직접 import** 해야 합니다.

### 2. 액션 실행 파이프라인

*   **executeAction()**: 메인 액션 실행 함수 (히스토리 추적 통합)
*   **executeSingleTask()**: 개별 태스크 실행
    *   지원 태스크 타입과 필드·결과는 [`actions.json` 작성 가이드의 태스크 선택표](./actions.md#2-태스크-선택표)를 참고합니다. 타입 정의의 원본은 [src/schema.ts](../src/schema.ts)입니다.
*   **VS Code Task 식별**: `Task` 생성자가 shell/process 정의를 명령·인자 기준으로 다시 만들므로, 생성 후 `definition.id`를 실행마다 고유하게 부여합니다. 같은 명령의 작업 폴더·환경변수가 달라도 독립 실행하며 표시 이름과 터미널 그룹은 유지합니다.
*   **변수 치환**: `${task_id.property}` 형식으로 파이프라인 간 데이터 전달
*   **Task DAG**: `dependsOn` 및 `${taskId.x}` 자동 추론 의존성으로 그래프를 구성하며, `parallel: true` 태스크는 sync barrier에서 빠져 동시 실행 풀에 들어간다. 상세 시맨틱은 [features.md §24 병렬 실행 / Task DAG](./features.md#24-병렬-실행--task-dag) 참조.
*   **장시간 완료 피드백**: `executeAction()`이 성공·실패·명시적 중지의 `durationMs`와 완료 시점 창 포커스를 확정하고, [executionFeedback.ts](../src/executionFeedback.ts)가 Actions 상태 표시와 실행 알림의 호환 정책을, [backgroundCompletion.ts](../src/backgroundCompletion.ts)가 임계값·대상 결과·알림 정책과 750ms 묶음을 판정합니다. 성공·중지 알림만 묶고 실패는 원인이 있는 기존 오류 알림을 개별 유지하며, 상태 표시줄은 모든 대상 결과를 요약합니다. `taskhub.executionNotifications`가 완료 피드백의 마스터 게이트이며 비밀번호 파생 실패의 민감 디버그 알림은 대체하지 않습니다.
*   **실행 로그·보고서**: `executeAction()`이 옵션으로 `ActionRunLogCollector`를 생성하고, 파이프라인이 태스크 전이·이미 마스킹된 명령·캡처 출력·진단 개수·확정된 파일 결과를 넣습니다. [runLogStore.ts](../src/runLogStore.ts)는 VS Code에 의존하지 않고 JSON 상한, 원자 쓰기와 워크스페이스별 직렬 회전을 담당합니다. 쓰기 성공 뒤 History에는 워크스페이스 URI와 상대 경로만 연결하며, [actionRunReport.ts](../src/actionRunReport.ts)는 액션 요약과 접힌 태스크 상세를 렌더링합니다. 열 수 있는 산출물(`.elf`·`.axf`·`.bin`·`.hex`)이 있을 때만 nonce 스크립트를 켜며, 웹뷰는 산출물의 목록 번호만 보내고 호스트가 경로를 찾아 워크스페이스 경계·존재 여부를 다시 검사한 뒤 Memory Map·Hex Viewer로 엽니다. 저장 실패는 실행 결과와 분리합니다. 파일 결과는 `directTaskArtifact()`·`runLogArtifactPath()` 한 곳에서 판정해 확장과 독립 실행기가 같은 경로·같은 마스킹을 씁니다. History는 신뢰한 워크스페이스의 `.taskhub/logs/`에서 출처가 `extension`이 아닌 로그를 읽어(`listActionRunHistory`, 크기·수정 시각 캐시) 저장된 항목과 합쳐 보여 주며, 이 행은 `workspaceState`에 저장하지 않습니다.
*   **파일 감시**: debounce({ run, cancel }) 패턴으로 JSON 변경 감지
*   **태스크 프로세스 실행·종료**: [taskProcess.ts](../src/taskProcess.ts)가 출력을 캡처하는 `shell`/`command` 실행(`runCapturedProcess`: POSIX 셸·Windows native argv·PowerShell 폴백 선택, 출력 상한 초과 시 트리 종료, 실패 시 `ShellCommandError`), 비밀번호 파생 one-shot의 무출력 백그라운드 실행(`launchDetachedProcess`), `itemsFromCommand` 목록 명령의 시간 제한·취소(`captureCommandLines`), 액션·태스크·실행 generation별 하위 프로세스 registry(`TaskProcessRegistry`)를 맡는다. registry는 *Stop Action*·`timeoutSeconds`·*Stop All*·확장 종료가 모두 거치는 종료 경로이며, 프로세스가 실제로 끝난 것을 확인한 뒤에만 추적을 해제한다. 무엇을 실행할지(보간·cwd·환경 병합·설정 읽기)와 액션 실행 문맥(취소 토큰·민감 데이터 표시)은 `extension.ts`가 정해 넘기고, 로그 채널과 트리 종료 함수([processTree.ts](../src/processTree.ts))도 주입한다 — 모듈이 자기 OutputChannel을 만들지 않으므로 `extension.ts`를 다시 불러오는 테스트가 verbose 로그를 가로챌 수 있다. `executeShellCommand`·`killProcessTree`·`ShellCommandError` 등 기존 export는 `extension.ts`에서 그대로 유지한다. 보간이 끝난 명령 태스크는 `PreparedCommandTask`(스키마 `Task` + 실행 문맥·가린 표시값)로 `handleCommand`·`executeStreamedTask`·`prepareTaskExecution`에 전달된다.
*   **공용 실행 엔진**: [pipelineEngine.ts](../src/pipelineEngine.ts)가 확장과 CLI·MCP의 태스크 그래프 실행을 맡는다. 의존 순서·동시 실행 수·`when` 조건과 건너뛴 태스크를 참조하는 태스크의 건너뛰기·`timeoutSeconds`·`continueOnError`·태스크별 실행 로그 전이·결과 총량 한도·실패 집계가 여기에 있다. 한 태스크가 실패하면 새 태스크를 시작하지 않고 실행 중인 태스크가 끝나기를 기다린다. 호스트는 태스크 본문 실행, 실패 설명(민감 정보 가리기·종료 코드), 실행 중 태스크 중지만 구현한다 — 확장은 `executeActionPipelineForRun()`에서 VS Code 터미널·대화상자·민감 디버그를, [standalone/runner.ts](../src/standalone/runner.ts)는 자식 프로세스와 미리 받은 입력을 쓴다. [executorParity.test.ts](../src/test/executorParity.test.ts)가 같은 액션을 두 호스트로 돌려 액션 결과·태스크 상태·캡처 출력·기록된 산출물 경로(민감 경로 마스킹 포함)·생성 파일을 비교한다. 확장의 동작을 기준으로 삼으며, 터미널 표시와 오류 문구처럼 호스트마다 다른 부분은 비교하지 않는다.

### 2.1. 동적 커맨드 등록 (`syncActionCommands`)

`actions.json`의 모든 액션은 `taskhub.runAction.<sanitized id>` 형태의 VS Code 커맨드로 노출되어, 사용자가 키바인딩을 직접 매핑할 수 있다 (자세한 사용자 흐름은 [features.md "액션에 단축키 할당"](./features.md#액션에-단축키-할당) 참조).

* **저장소**: `Map<commandId, vscode.Disposable>` (모듈 스코프 `actionCommandRegistrations`).
* **Diff sync**: 활성화 시 1회 + `actions.json` / preset / 워크스페이스 watcher 등 cache invalidation 지점마다 `refreshActionsAndCommands(context, mainViewProvider)`를 호출 → `loadAllActions` → 추가/제거된 항목만 register/dispose.
* **Parse error 시 동작**: `loadAllActions`가 throw하면 (mid-edit 저장 등) 기존 등록을 그대로 유지한다. 사용자 키바인딩이 일시적 invalid JSON 때문에 끊기는 것을 방지하기 위함.
* **Deactivate**: `disposeAllActionCommands()`가 `context.subscriptions`로 등록되어 있어 partial state와 무관하게 일괄 dispose된다.
* **Test seam**: `syncActionCommandsFromActions(actions, registry?)`는 `loadAllActions`를 거치지 않는 하위 함수로, 테스트가 격리된 registry를 넘겨 실제 활성화 등록과 충돌 없이 동작 검증할 수 있게 한다.

### 3. C/C++ Hover 모듈

`numberBaseHoverProvider.ts`가 진입점 (HoverProvider 구현)이며, 내부적으로 다음 모듈을 호출합니다:

| 모듈 | 역할 |
|------|------|
| `sfrBitFieldParser.ts` | SFR 비트 필드 주석 파싱 및 계층 구조 추출 |
| `structSizeCalculator.ts` | 설정 기반 구조체/클래스 레이아웃 추정, 미지원 선언·미해석 의존 타입 실패 전파 |
| `registerDecoder.ts` | 레지스터 비트 필드 값 추출 및 디코딩 |
| `macroExpander.ts` | C/C++ `#define` 매크로 확장과 수치 평가. 현재 활성 문서의 정의를 재귀 치환하며, 호버의 정수 평가에는 `evaluateToSafeInteger()`를 사용한다([보안 가드](#보안-가드) 참조). `#if`/`#else` 전처리나 include 체인 추적은 범위 밖. |

**LSP 통합:** `vscode.commands.executeCommand('vscode.executeDefinitionProvider', ...)` 사용
**캐시:** mtime 기반 캐시로 `taskhub_types.json` 설정 로드 최적화

## 데이터 구조

타입 정의를 문서에 복사하지 않습니다. 필드의 정본과 역할은 다음 소스에 있습니다.

| 구조 | 정본 | 핵심 규약 |
| --- | --- | --- |
| `HistoryEntry` | [providers/historyProvider.ts](../src/providers/historyProvider.ts) | 액션과 도구 열람을 함께 저장합니다. 상태는 `running`·`success`·`failure`·`cancelled`이며, 비밀번호 입력은 `inputs`에 기록하지 않습니다. 프로필의 타입 변경 판정을 위해 새 실행은 `inputTaskTypes`도 함께 기록하며, 실행 보고서는 큰 본문 대신 선택적 `runLog` 참조만 둡니다. 레거시 항목은 선택 필드가 없을 수 있습니다. |
| `NamedInputProfile` | [inputProfiles.ts](../src/inputProfiles.ts) | 액션 ID·이름·입력값과 저장 당시 task type 서명을 보관합니다. 현재 액션과 일치하는 값만 `presetInputs`로 전달합니다. |
| `ActionRunLog` | [runLogStore.ts](../src/runLogStore.ts) | 실행 출처(`source`, 선택 필드 — 없거나 모르는 값은 `unknown`), 액션 결과와 태스크별 상태·시간·명령·출력 가용성·진단 개수·파일 결과를 버전 1 JSON으로 저장합니다. 실행기가 마스킹 경계를 결정하고 저장소는 이미 마스킹된 값만 받습니다. TaskHub가 만든 사유는 `errorCode`로 남겨 읽는 시점에 지역화하고, 도구 원문은 `error`에 그대로 둡니다. |
| `LinkEntry` | [providers/linkViewProvider.ts](../src/providers/linkViewProvider.ts) | 표시용 정규화 값과 원본 `raw`를 함께 보존하여 알 수 없는 사용자 필드를 잃지 않습니다. |
| `FavoriteEntry` | [providers/favoriteViewProvider.ts](../src/providers/favoriteViewProvider.ts) | 링크와 같은 원본 보존 규약을 따르고 워크스페이스·줄 위치 메타데이터를 가집니다. |
| 액션·태스크 스키마 | [schema.ts](../src/schema.ts), [actions.schema.json](../schema/actions.schema.json) | TypeScript 실행 타입과 사용자 JSON 검증 스키마를 함께 갱신합니다. |

History의 사용자 동작과 저장 입력·명령·소요 시간은 [features.md §14](./features.md#14-액션-실행-히스토리)를 참조하세요.

## 활성화(Activation)

TaskHub 확장은 다음 상황에서 활성화된다:

* `package.json`의 `activationEvents`에 지정된 이벤트가 발생:
  * `onStartupFinished` — 워크벤치 복원이 끝난 시점(블로킹 없이). 동적으로 등록되는 `taskhub.runAction.<id>` 커맨드는 `contributes.commands`에 없어서 VS Code의 `onCommand:<id>` 자동 활성화가 작동하지 않으므로, 사용자가 `keybindings.json`에 매핑한 키를 fresh window에서도 작동시키려면 활성화가 워크벤치 시작 직후에 일어나야 한다.
  * `onLanguage:c` — C 소스 파일 열림
  * `onLanguage:cpp` — C++ 소스 파일 열림
* `contributes.views`의 `mainView.*` 트리가 보이게 됨 (H 아이콘 클릭) — 암시적 활성화.
* `contributes.commands`에 정의된 커맨드 호출 — 암시적 활성화.
* `contributes.customEditors`의 대상 파일(`*.hex`, `*.bin`, …) 열림 — 암시적 활성화.

C/C++ 파일을 열었을 때 hover가 동작하려면 확장이 활성화되어 `vscode.languages.registerHoverProvider(...)`가 실행되어야 하므로, 활성화 이벤트에 언어를 명시한다 (`onStartupFinished`도 같은 보장을 주지만, 명시 유지로 의도를 분명히 둔다).

### 활성화 비용 최적화

`activate()`는 가능한 한 가볍게 유지한다. 다음 두 가지 패턴이 반복 비용의 주범이므로 항상 캐싱한다:

1. **Ajv 스키마 검증기 (`getActionsValidator`)**
   * 스키마 컴파일은 `esbuild.js`에서 수행한다. watch 빌드도 스키마 변경을 감시해 검증기를 다시 만든다.
   * `getActionsValidator()`는 생성된 `dist/actionsValidator.js`를 첫 호출에 읽고 Node 모듈 캐시로 재사용한다. `inlineRefs: false`로 참조 검증 함수를 재사용한다. 검증 판정과 사용자 표시 오류(입력 경로·키워드·인자·메시지·순서)는 유지하며, 참조 내부의 `schemaPath`는 참조 스키마 기준 상대 경로가 될 수 있다.
   * 웹뷰 기능도 위의 별도 번들로 분리한다. 정적 import로 다시 연결하면 지연 로딩이 사라지므로 실제 배포 번들의 로드 경계를 테스트한다.

2. **`loadAllActions()` 결과 캐시**
   * 캐시 변수는 모듈 스코프(`cachedAllActions`).
   * `invalidateActionsCache()`로만 무효화:
     * `.vscode/actions.json` 파일 watcher 콜백.
     * 프리셋이 선택돼 있을 때 워크스페이스 `.vscode/presets/preset-*.json`·개인 프리셋 폴더의 watcher 콜백.
     * `taskhub.preset.selected`·`taskhub.builtinActions` 설정 변경 핸들러와 워크스페이스 폴더 목록 변경.
     * 입력 프로필 실행·민감 디버그 재실행의 확인 뒤 현재 정의 재검증.
     * 개발 모드의 번들 액션 watcher와 개인 프리셋 이관 완료.
     * 쓰기 동작(액션 생성 wizard, 프리셋 적용, import) 직후.
   * 트리 렌더링 때마다 JSON을 다시 파싱하지 않도록 해 UI 응답성을 유지.

또한 Provider 생성자에서 동기 JSON 로드를 수행하면 중복 로드 + activation 경로 가중이 발생하므로, 생성자는 **필드 초기화만** 수행한다. activate()에서도 `workspaceLinkViewProvider.refresh()` 등 초기 `refresh()`를 호출하지 않는다. 실제 로드는:

* 첫 `getChildren()` — 사이드바(H 아이콘)가 열리는 시점.
* 파일 watcher 콜백에서의 `refresh()` — `.vscode/links.json` 등 변경 시.
* 쓰기 동작 직후의 명시적 `refresh()` — 워크스페이스 쓰기 명령에서 호출.

이 때 각 Provider의 `loaded: boolean` 플래그가 "한 번도 로드하지 않음"과 "로드했지만 비어 있음"을 구분한다. `ensureCache()`는 `!this.loaded`일 때만 실제 JSON을 읽고, 첫 로드 직후 `updateTitle()`을 호출하여 뷰 타이틀의 "(N)" 카운트를 갱신한다.

번들된 `media/*.json`은 런타임에 바뀌지 않으므로 해당 FileSystemWatcher는 `context.extensionMode === ExtensionMode.Development`일 때만 등록한다.

## 저장소 (Persistence)

*   **workspaceState**: 히스토리·입력 프로필·고정 목록 저장 (VS Code API)
    *   키: `'taskhub.actionHistory'`
    *   값: `HistoryEntry[]` 배열 — 구조는 위 "데이터 구조" 섹션 참조.
    *   키: `'taskhub.inputProfiles.v1'`
    *   값: 버전 1 입력 프로필 배열 — 직렬화된 프로필 전체 기준 128KB, 최대 50개·총 2MB. 구조가
        잘못된 개별 항목과 알 수 없는 루트 필드는 후속 저장·삭제에서도 원본 그대로 보존하고,
        루트 구조나 버전 자체가 지원되지 않으면 기존 상태를 덮어쓰지 않는다.
    *   키: `'taskhub.pinnedActions.v1'`
    *   값: 버전 1 고정 목록 — 액션 ID와 선택적인 프로필 ID만 보관하며 최대 100개·전체 128KiB로 제한한다.
        한 저장소 인스턴스의 변경은 직렬화하고, 손상되거나 지원하지 않는 상태는 덮어쓰지 않는다.
*   **워크스페이스 파일**: 실행 로그 저장을 켰을 때 `.taskhub/logs/<sanitized-action-id+hash>/<timestamp>-<nonce>.log`에 `ActionRunLog` JSON을 저장합니다. 개별 8MB 상한을 넘으면 stdout/stderr를 줄이고 `truncated`를 남기며, 기간 → 개수 → 총 용량 순으로 오래된 파일을 회전합니다. 로그 루트의 `.gitignore`는 생성하되 기존 파일은 덮어쓰지 않습니다. History 보고서가 읽을 때도 상대 경로, 중간 symlink, 일반 파일 여부, 8MB 상한과 버전 1 스키마를 다시 검사합니다. 독립 CLI·MCP는 설정과 관계없이 같은 위치에 로그를 남깁니다.
*   **업데이트 상태**: `globalState`에 마지막 확인 시도 시각과 건너뛴 버전을 보관합니다. `globalStorageUri` 아래 `updates/`는 여러 창의 다운로드·설치를 직렬화하는 `proper-lockfile` 잠금과 설치 완료 버전 표식 `installed.json`을 보관합니다. 표식은 원자 저장하고 4KiB 이내의 유효한 SemVer만 읽어, 재시작 전 구버전 창의 중복 설치를 막습니다.

*   **새로운 기능 읽음 기록**: `globalStorageUri/whats-new/`에 빈 파일 `baseline-<x.y.z>`와
    `read-<x.y.z>`를 추가하는 방식으로 저장한다. 유효한 정식 버전의 일반 파일만 읽으며, 최초 실행이
    여러 창에서 겹치면 가장 낮은 기준 버전을 선택한다. 기존 기록을 덮어쓰지 않아 동시 읽음 저장을 보존한다.
*   **제거된 Jenkins 데이터**: 0.8.59 이전에 저장된 서버 목록(`globalState`)·요청 이력(`workspaceState`)·API token(`SecretStorage`)은
    활성화 때 [retiredJenkinsCleanup.ts](../src/retiredJenkinsCleanup.ts)가 지운다. 요청 이력은 해당 워크스페이스를 열 때 지우고, 서버 목록은 token 뒤에 지워 실패 시 다음 활성화에서 다시 시도한다.
    token은 서버 목록으로 키를 계산해 지우므로, 구버전에서 서버 삭제·주소 변경 도중 실패해 목록에 없는 token은 찾을 수 없다(`SecretStorage.keys()`는 최소 지원 엔진에 없음).

설정 정의의 정본은 [package.json](../package.json)의 `contributes.configuration`입니다. [features.md §21 설정 레퍼런스](./features.md#21-설정-레퍼런스)는 이를 사용자 관점에서 설명하며, 이 문서는 중복 목록 대신 해당 레퍼런스만 가리킵니다. 키·기본값·범위의 정합성은 `src/test/docConsistency.test.ts`가 검사합니다.

## 실험적 기능 패턴

새 실험적 기능 추가 시:

1. `package.json`에 `taskhub.experimental.<name>.enabled` 설정 추가 (default: false)
2. 필요 시 `views`에 `"when": "config.taskhub.experimental.<name>.enabled"` 조건부 뷰 추가
3. `activate()` 내에서 설정 확인 후 조건부 등록
4. `docs/features.md` 섹션 16에 문서화

현재 실험적 기능은 Bit Operation Hover입니다. 설정과 사용법은 [기능 레퍼런스](./features.md)의 실험적 기능 항목을 참조하세요.

> 실험적 기능의 상세 추가 가이드는 [CONTRIBUTING.md](../CONTRIBUTING.md)를 참조하세요.

## 개발 시 주의사항

- **History**: 액션과 도구 열람은 같은 `taskhub.actionHistory` 저장소를 사용합니다. 활성화 시 이전 세션의 `running`을 `cancelled`·`interrupted`로 복구한 뒤 새 실행을 받습니다. 종료 경로는 상태·`durationMs`·입력·실행 명령을 함께 확정하고, `password: true` 입력은 기록하지 않습니다. 회고 정보는 History에, 실행 중 진행률은 Actions에만 표시합니다.
- **Problem Matcher**: 문자열 매칭은 [diagnosticMatcher.ts](../src/diagnosticMatcher.ts), VS Code `DiagnosticCollection` 관리는 [extension.ts](../src/extension.ts)가 담당합니다. 컬렉션은 액션별로 격리하고 재실행 시 그 액션의 이전 진단만 지웁니다.
- **새 패널**: TreeDataProvider는 `src/providers/`에 두고 `activate()`에서는 생성·등록만 합니다. 컨텍스트 전용 명령은 Command Palette에서 숨깁니다.
- **새 명령**: `package.json` 선언, `activate()` 핸들러, 필요한 메뉴와 문서를 함께 갱신합니다.
- **스키마**: `schema/*.schema.json`, `src/schema.ts`, 검증·import 경로를 함께 확인합니다. 변경 유형별 전체 체크리스트는 [CONTRIBUTING.md](../CONTRIBUTING.md#변경-유형별-체크리스트)를 따릅니다.

## 디버깅

*   **F5** 키: Extension Development Host 실행
*   breakpoint 설정 가능
*   Console 로그: `Developer: Toggle Developer Tools`
*   Output 패널: "TaskHub" 채널에서 로그 확인

## 보안 가드

Standalone은 시작 인자로 워크스페이스와 신뢰 여부를 고정한다. CLI와 MCP의 파일·프로세스 실행은 동일한 Core에서 검사한다. 세부 정책은 [Standalone CLI](features.md#standalone-cli)를 참고한다.

TaskHub는 사용자가 JSON으로 정의한 임의 명령을 실행하므로, 위험한 입력에 대해 다음 방어 계층을 유지한다:

1.  **워크스페이스 신뢰와 Import 신뢰 결정**
    *   `package.json`의 `capabilities.untrustedWorkspaces.supported`는 `false`다. 워크스페이스의 `actions.json`이 임의 명령을 실행할 수 있으므로 VS Code Restricted Mode에서는 확장을 활성화하지 않는다.
    *   `capabilities.virtualWorkspaces.supported`도 `false`다. 설정 읽기·쓰기가 `workspaceFolder.uri.fsPath`와 Node `fs`를 쓰고 shell·장비 도구를 실행하므로, 비-`file` URI 가상 워크스페이스에서 설정이 없는 것처럼 보이거나 저장이 실패하는 대신 확장을 활성화하지 않는다.
    *   Import는 스키마·중복 검증 뒤 `collectImportTrustAdvisories()`로 **가져온 액션만** Doctor에 전달하지만, 결과 유무와 관계없이 대상 `actions.json`을 읽거나 쓰기 전에 trust modal을 표시한다. 액션 목록과 명령·argv·cwd·env·파일/아카이브 부작용을 보여 주며, 첫/default 버튼은 원본 열기, 두 번째 버튼만 명시적 import다. Cancel은 `isCloseAffordance` 하나로 두어 Escape·닫기도 쓰기 없이 끝낸다.
    *   Doctor range는 정규화해 재직렬화한 배열 기준이므로 finding의 `filePath`는 실제 원본이 아닌 `<import-review>` 합성 경로다. 현재 UI는 메시지만 사용하며, 이 구분은 나중에 실제 파일의 잘못된 줄로 진단을 게시하는 오용을 막는다.
    *   원본을 처음 읽은 문자열을 최종 동의 시점에 다시 읽은 값과 비교한다. 검토 중 파일이 수정·교체·삭제되면 가져오기를 취소해, 화면에서 확인한 내용과 실제 병합되는 in-memory 스냅샷이 갈라지지 않게 한다.
    *   손상된 기존 `actions.json`도 백업 동의 시점에 다시 읽는다. 검토 중 고쳐져 유효해졌다면 `parseAndValidateActionsContent()`로 그 스냅샷을 정상 병합하고, 여전히 유효하지 않다면 다시 읽은 최신 문자열만 `.bak`에 쓴다. 모달 전에 읽은 오래된 문자열을 백업하거나 최신 편집을 덮어쓰지 않는다.
    *   Import·프리셋 적용의 백업은 `nextActionsBackupPath()`가 `lstat`으로 고른 **아직 없는** 이름(`actions.json.bak`, `actions.json.1.bak`, …)에 `writeActionsBackupSync()`로 새 파일만 만든다. 이 함수는 실제 `actions.json` 폴더를 root로 `writeWorkspaceFileSync(..., { overwrite: false })`를 거치므로 기존 백업, 같은 이름의 파일·링크(끊어진 링크 포함), hardlink에 쓰지 않는다. 백업 내용은 손상된 `actions.json` 원문, 곧 저장소가 정한 문자열이므로 백업 이름에 심어 둔 링크를 따라가면 임의 파일을 그 내용으로 덮을 수 있다. `.vscode` 폴더 자체가 링크인 구성은 막지 않는다 — 본 저장도 같은 링크를 따르므로 백업만 막으면 보호는 늘지 않고 복구 흐름만 끊긴다.
    *   프리셋 적용은 교체/병합 선택을 기다리기 전에 읽은 `actions.json` 원문(없었다면 "없음")을 저장 직전에 `actionsFileUnchangedSince()`로 다시 대조한다. 그 사이 내용이 바뀌거나 파일이 생기거나 지워졌으면 저장하지 않고 알린다.
    *   Doctor 진단은 셸 보간 같은 작성·런타임 위험을 보조할 뿐, `curl … | sh` 같은 고정 악성 명령을 판별하지 못한다. 따라서 진단 0건도 안전 판정으로 표현하지 않으며 이 관문을 샌드박스로 설명하지 않는다.
2.  **변수 치환(`interpolatePipelineVariables`) 입력 정화**
    *   `sanitizeInterpolatedValue(value)`에서 null 바이트(`\0`)를 거부하고 32KB 길이 상한을 강제한다.
    *   object 값은 치환 대신 placeholder를 그대로 유지한다 (`${id.prop}` 원형). 배열은 각 항목을 같은 규칙으로 정화한 뒤 공백으로 합치며, `args` 원소 전체가 배열 참조이면 `expandArgTemplate()`이 항목별 argv로 펼친다.
3.  **파일 경로 검증(`resolveWithinWorkspace`)**
    *   Task output mode가 `file`일 때, 그리고 `writeFile` / `appendFile`의 `path`와 즐겨찾기 항목 경로에 대해, 치환 경로와 실제 경로를 워크스페이스 루트와 대조한다. 존재하는 조상은 `lstat`로 찾으므로 끊어진 심볼릭 링크도 검사하며, 실제 경로를 확인할 수 없으면 거부한다.
    *   세 파일 쓰기 경로는 `writeWorkspaceFileSync()`를 공유한다. 정상적인 내부 링크는 확인한 실제 대상으로 쓰고, 일반 파일이 아닌 대상과 hardlink를 거부한다. 최종 파일을 truncate 없이 열고 POSIX `O_NOFOLLOW` 및 열린 fd의 파일 종류·링크 수·device/inode 재검증 뒤에 내용을 쓴다. `overwrite: false`는 exclusive open으로 검사한다. 부모 디렉터리가 동시에 교체되는 모든 OS 경합을 원자적으로 격리하는 샌드박스는 아니다.
    *   상대 경로(`"report.txt"`, `"build/out.log"` 등)는 `process.cwd()`가 아니라 실행 중인 액션의 워크스페이스 폴더(`defaultWorkspace`) 기준으로 resolve한다. 이를 위해 `resolveWithinWorkspace(targetPath, roots, baseDir)` 시그니처의 3번째 인자로 액션 워크스페이스를 전달한다.
    *   **`zip` / `unzip`은 이 격리에서 의도적으로 제외된다.** 두 태스크는 `fileDialog` / `folderDialog` / `pathDialog`로 사용자가 **런타임에 고른** 위치를 그대로 다루는 것이 설계이고(번들 예제 `media/actions_example.json`의 zip 액션이 고른 폴더를 그 자리에서 압축한다), 워크스페이스로 묶으면 그 흐름 자체가 성립하지 않는다. 대신 다른 층으로 방어한다 — 추출은 zip-slip·심볼릭/하드 링크·크기/개수 상한(`archiveUtils.ts`)으로, 생성은 소스 루트 밖을 가리키는 링크 제외로 막는다.
    *   내장 ZIP 생성은 파일·디렉터리의 정규화된 엔트리 이름 충돌을 쓰기 전에 검사한다. 출력은 경로·실제 경로·device/inode로 식별하여 source 탐색에서 제외한다. 추출은 Unix/Darwin 생성 메타데이터의 `rwx`만 사용하고 `umask`와 기존 대상 권한의 교집합을 적용하며, ZIP의 소유자·setuid/setgid/sticky 비트는 복원하지 않는다. 기존 디렉터리의 특수 비트는 파일시스템의 현재 값만 보존하여 sticky 삭제 보호와 setgid 그룹 상속을 유지한다. 새 하위 디렉터리는 작업 중 `0700`으로 유지하고, 모든 파일을 배치한 뒤 열린 fd의 identity를 확인하여 자식부터 최종 권한을 적용한다. 추출 실패 시 새 하위 디렉터리는 제한된 권한으로 남을 수 있다. 사용자 경로·권한 동작은 [ZIP 작성 가이드](actions.md#zip)와 [압축 해제 가이드](actions.md#unzip)를 참고한다.
    *   **상대 경로 기준점**: `resolveTaskWorkingDirectory()`가 공통 cwd를 해석하고, `resolveArchiveTaskPath(targetPath, baseDir)`가 이를 기준으로 아카이브 대상 경로를 만든다. 내장·외부 엔진과 Preview가 이 헬퍼를 공유하며 `${zip.archivePath}` / `${unzip.outputDir}`는 해석된 절대 경로를 반환한다. 경로 격리는 적용하지 않으며, 사용자 설정 규칙은 [액션 작성 가이드](actions.md#command)를 따른다.
    *   실행 로그는 사용자가 별도 경로를 지정할 수 없고 고정된 `.taskhub/logs/`에만 쓴다. 중간 디렉터리가 심볼릭 링크이거나 실제 경로가 워크스페이스 밖으로 나가면 쓰기를 거부한다. 파일은 exclusive 임시 파일에 먼저 쓰고 `fsync` 후 rename하며, 쓰기·회전 오류는 액션 결과를 바꾸지 않는다.
4.  **쉘 인자 이스케이프 / 실행 경로 선택**
    *   POSIX `command`·캡처 경로: `buildPosixCommandLine`이 `quotePosixArgument`로 각 인자를 싱글쿼트로 감싸고(내부 싱글쿼트는 `'\''`) `sh -c`로 실행.
    *   POSIX 터미널의 raw `shell`+`args`는 `resolveRawTaskShellOptions()`가 실제 automation/default profile을 해석하고 인터프리터와 실행 인자를 고정한다. `buildRawShellCommandLine()`은 그 인터프리터의 인용 문법만 사용하며 모르는 셸에는 인자를 붙이지 않는다. 지원 셸과 사용자 동작은 [shell.args 계약](actions.md#shellargs는-본문-맨-뒤에-붙는다)을 참조한다.
    *   Windows — **실행 경로 판별**: `resolveWindowsDirectExecutable(command, args, { env, cwd })`가 셸 없이 띄울 실제 `.exe`/`.com` 경로를 반환하고, `resolveWindowsTaskSpawn`은 전략과 이 절대 경로를 함께 보존한다. 확장자 없는 이름과 `node.exe` 같은 bare 이름은 `PATH`에서 찾고, 상대 명령 경로와 상대 PATH 항목은 task의 실제 cwd를 기준으로 해석한다. `.cmd`/`.bat`/`.ps1`/`.js` 같은 스크립트·shim(`npm`/`npx`/`pnpm`/`yarn` 등, 실제로는 `*.cmd`), 셸 빌트인/별칭(`echo`, `dir`, `cd`, …)은 제외한다. PATH 해석과 실제 실행은 `mergeProcessEnvironment`가 상속 환경에 task 재정의를 적용한 같은 env를 쓴다. Windows에서는 이름의 대소문자를 무시해 기존 키를 제거한 뒤 재정의한다.
    *   Windows — **인프라 셸 경로**: `powershell.exe`와 `cmd.exe`는 호스트 환경의 `SystemRoot`·절대 `ComSpec`에서 시스템 경로를 구성한다. 태스크의 `env`·`cwd`로 셸 자체를 선택하지 않는다. `pwsh`도 PATH 조회에서 확인한 절대 경로를 보존해 작업 폴더의 같은 이름 실행 파일을 암묵적으로 실행하지 않는다.
    *   Windows — **native 경로**(계획 결과가 `native`일 때): `executeShellCommand`와 비밀번호 입력을 쓰는 민감 one-shot은 `spawn(file, argvArray)`, VS Code Task 경로는 `vscode.ProcessExecution`, 일반 one-shot은 `ProcessStartInfo`(`UseShellExecute=$false`)를 사용하며 모두 계획에 보존한 같은 절대 경로를 실행한다. 인자를 argv 배열 또는 `quoteWindowsCommandLineArgument`로 escape한 문자열로 직접 넘겨 **Windows PowerShell 5.1의 native-command 인자 큐오팅 버그**(`"` 가 사라지는 문제)를 우회한다. 판정 뒤 파일이 사라지거나 실행이 거부되면 원래 bare 이름을 PowerShell로 재해석하지 않고 시작 실패를 반환한다.
    *   Windows — **배치 파일 인자 차단**: PowerShell 인용은 PowerShell 파서에만 유효하고 `.cmd`/`.bat`은 `cmd.exe`가 명령줄을 다시 해석한다(BatBadBut). `resolveWindowsTaskSpawn`은 native가 아닌 계획을 돌려주기 전에 `assertWindowsBatchArgumentsSafe`로 대상이 배치 파일인지(`resolveWindowsBatchTarget`: 명시 확장자 또는 PATHEXT 순서의 PATH 탐색) 확인하고, 인자에 `& | < > ^ % ! "`·개행이 있으면 `WindowsBatchArgumentError`로 실행을 거부한다. `command` 타입은 보간된 토큰을 포함한 모든 인자를, `shell` 타입은 명시적 `args`만 검사한다(본문은 작성자의 셸 문법). PowerShell `&` 호출은 같은 폴더의 `.ps1`(`npm.ps1`)을 `.cmd`보다 먼저 실행하므로 그때는 배치로 보지 않고, PATHEXT만 따르는 비-raw one-shot의 `Start-Process`에서는 이 예외를 쓰지 않는다. `Start-Process`는 PowerShell 별칭을 호출하지 않으므로 `echo` 같은 이름도 PATH에서 배치 파일로 풀리면 검사한다. 모든 Windows 실행 경로가 이 계획 함수를 거치므로 검사도 한 곳이다. 복합 raw 본문은 따옴표 밖의 명령 연결·파이프·블록·동적 호출을 먼저 확인한다. 해당 문법이 있고 위험한 `args`가 있으면 첫 명령의 종류와 관계없이 거부하여 뒤쪽 배치 호출을 통한 우회를 막는다.
    *   Windows — **PowerShell 경로**(계획 결과가 `powershell`/`raw-shell`일 때): `buildPowerShellInvocation`이 `quotePowerShellArgument`로 ASCII·스마트 작은따옴표를 모두 escape하고 각 인자를 싱글쿼트로 감싸 PowerShell `-EncodedCommand`로 전달한다. 일반 one-shot은 `Start-Process -FilePath … -ArgumentList …`를 사용해 PATHEXT/파일 연결을 셸처럼 해석한다. `ArgumentList`는 배열 대신 자식 프로세스용 인용을 포함한 단일 문자열로 전달해 공백·빈 인자를 유지하며, 배치 파일과 파일 연결 모두 Windows argv 인용을 적용해 `%*`로 native 프로그램에 다시 전달하는 shim에서도 끝 역슬래시를 보존한다. `%~N`으로 직접 읽는 배치는 인용된 인자 끝의 역슬래시가 두 배로 남을 수 있으나, Windows 경로로 정규화하면 같은 경로다. 비밀번호 입력을 쓰는 민감 one-shot은 PowerShell 자체를 `stdio: 'ignore'`로 띄우므로 콘솔 출력 인코딩을 바꿀 대상이 없다. 이 경로에서는 `[Console]::OutputEncoding`을 설정하지 않으며, raw 명령의 `>`·`>>`에 필요한 `Out-File:Encoding` 기본값만 유지한다. **이 경로만 `detached`를 쓰지 않는다** — `powershell.exe`를 `DETACHED_PROCESS`로 띄우면 스크립트를 실행하지 않고 exit 0으로 끝나(Windows CI 실측) 작업과 실패 신호를 함께 잃는다. native·POSIX 경로는 그대로 `detached`를 쓰며, 확장 호스트를 붙잡지 않는 `unref()`는 모든 경로에 공통이다.
    *   password·환경변수·클립보드·선택 텍스트 파생값을 **파일로 남기는 것**은 태스크의 `allowSecretContent` 선언이 있을 때만 수행한다. `editor`·`terminal`은 사용자가 위치를 고르지 않은 암묵적 영속화라 계속 전면 차단이고, `writeFile`·`appendFile`·`output.mode: 'file'`은 사용자가 적은 경로이므로 선언을 요구하는 쪽을 택한다 — 기능을 없애면 같은 일이 `shell`의 리다이렉션으로 내려가 마스킹·권한·기록이 모두 사라지기 때문이다. 선언된 쓰기는 POSIX에서 내용을 쓰기 전 열린 fd에 `0600`을 적용하며, 권한 설정 실패 시 내용을 쓰지 않는다. Windows에서는 같은 POSIX 권한 격리를 보장하지 않으며 저장 안내에도 소유자 전용이라고 표시하지 않는다. 사용자 관점 설명은 [`actions.json` 작성 가이드의 민감한 입력](./actions.md#민감한-입력) 참조.
    *   민감한 값의 마스킹 범위와 운영체제의 프로세스 조회에 대한 한계는 [민감한 입력](actions.md#민감한-입력)을 참조한다.
    *   `browser` 태스크는 URI 변환과 명령 조회가 끝난 뒤, 실제 브라우저 열기를 전달하기 직전에 소유 실행의 세대·timeout·Stop 상태를 다시 확인한다. 이미 전달한 열기 요청은 취소할 수 없지만, 늦게 끝난 준비가 중단된 실행의 탭을 새로 열지는 않는다.
5.  **알림·WebView 보안**
    *   액션·원샷 실패, ZIP 제외 파일명, Hex Viewer·Memory Map 알림의 외부 오류·심볼·경로는 `plainNotificationText()`로 링크 문법과 command URI를 무력화한 뒤 VS Code 알림에 전달한다. 원본 로그·분석 데이터·웹뷰 HTML은 변경하지 않는다.
    *   스크립트를 쓰는 WebView(Hex Viewer, Hex/Text Converter, JSON Editor, Memory Map)는 `Content-Security-Policy` 메타 태그를 포함하고, `script-src`는 패널마다 새로 생성되는 16바이트 nonce만 허용한다. nonce는 `crypto.randomBytes(16).toString('base64')`(CSPRNG)로 생성하며 허용할 스크립트에 부여한다.
    *   외부 로컬 리소스가 필요 없는 Hex Viewer(standalone·Custom Editor), Hex/Text Converter·개발 계산기, Memory Map은 `localResourceRoots: []`로 웹뷰의 직접 파일 접근을 막는다. 파일 내용은 기존 host 검증과 메시지 전달 경로로만 보낸다.
    *   실행 보고서와 민감 디버그 출력처럼 스크립트가 필요 없는 패널은 `enableScripts: false`와 `default-src 'none'`을 사용한다.
    *   CSP가 HTML의 인라인 이벤트 핸들러를 차단하므로 `onclick="..."` 같은 속성을 쓰지 않는다. 이벤트는 nonce가 붙은 스크립트에서 컨트롤에 직접 연결하거나 `data-action` 기반 위임 리스너로 처리한다.
    *   Memory Map의 Hex 진입점은 웹뷰에 실제 ELF file offset을 싣지 않고 opaque target ID만 보낸다. extension host가 렌더 시점에 보관한 `sh_offset`/`p_offset` 변환 결과를 다시 찾으며, ELF의 크기나 수정 시각이 달라졌으면 오래된 target을 사용하지 않는다.
    *   DWARF 소스 경로·줄·선택적 MD5도 같은 opaque target ID 뒤의 extension host에만 둔다. 웹뷰에는 컴파일 머신의 경로와 checksum을 노출하지 않으며, 열기 직전에 ELF 변경 여부와 대상 ID를 다시 검증한다. MD5는 보안 검증이 아니라 이미 찾은 소스 후보와 빌드 기록의 내용 일치 여부를 보조하는 데만 쓴다. DWARF에 기록된 UNC·장치 경로(`\\host\share`, `//host/share`, `\\?\`, `\\.\`)는 직접 후보로 존재를 확인하지 않고 워크스페이스 suffix 매칭으로만 찾는다 — 받은 ELF가 공격자 호스트를 가리키면 Windows의 파일 존재 확인만으로 SMB 접속과 NTLM 인증이 일어날 수 있기 때문이다. 후보 비교 결과는 열린 패널에만 두고 크기·mtime·ctime이 모두 같을 때 재사용하며 Refresh와 stale ELF 감지 시 폐기한다.
    *   JSON Editor는 열기 요청 세대와 복구본 identity를 재확인해 오래된 안내가 최신 편집·복구본을 바꾸지 않게 한다. 웹뷰가 보내는 메시지에는 세션과 입력 세대가 붙는다. 다시 읽을 데이터는 입력 세대가 같은 웹뷰에만 적용하며, 호스트는 `loadId`별 `loadAck` 성공 후 디스크 기준·루트 형태를 반영하고 복구본을 정리한다. 거절된 응답은 새 편집과 덮어쓰기 승인 기준을 유지하며, 더 최근 저장·적용을 되돌리지 않는 범위에서 복구본의 파일 메타데이터만 갱신한다.
    *   JSON Editor의 초기 데이터와 복구 baseline은 이스케이프한 JSON 문자열을 `JSON.parse`로 복원한다. JavaScript 객체 리터럴로 넣지 않아 `__proto__` 같은 키의 의미를 보존한다. 숫자 원문 검사는 `parseJsonEditorText()`로 파일·셀 입력에 공통 적용하고, 파싱된 복구 데이터·저장 메시지도 `assertSupportedJsonNumbers()`로 확인한다. 사용자에게 허용하는 숫자 범위와 오류 동작은 [JSON Editor 데이터 보호](features.md#데이터-보호)를 참조한다.
    *   JSON Editor 저장은 링크·권한을 유지하려고 같은 inode에 쓰지만 먼저 truncate하지 않는다. `writeJsonWithFingerprint()`는 원본을 `pread`로 읽고 그 바이트의 SHA-256을 마지막 로드·저장 또는 명시적으로 덮어쓰기를 승인한 버전과 비교한다. 일치할 때만 앞에서부터 덮어쓰고 마지막에 길이를 맞추며, 쓰기나 길이 조정이 실패하면 원본이 쓰던 블록에 원래 바이트를 다시 써서 원래 길이로 되돌린다. 복원까지 실패하면 `JsonSaveRestoreError`로 파일 손상 가능성을 따로 알린다. 원자적 교체나 프로세스 간 잠금은 아니므로 비교 직후의 동시 쓰기나 쓰기 도중 강제 종료까지 보호하지는 않는다.
    *   JSON 저장 전 숫자 검사는 마지막 직접 저장의 파일 식별자·크기·고해상도 수정/변경 시각이 같을 때 생략한다. Windows에서는 이 메타데이터가 외부 쓰기 전후에 같을 수 있어, 1MiB 고정 버퍼로 비동기로 나누어 읽은 원문의 SHA-256이 직접 저장한 내용과 같은지도 확인한다. 확인 중 확장 호스트를 막지 않으므로 같은 세션의 저장은 순서대로 처리하고, 확인이 끝났을 때 세션이 바뀌었으면 쓰지 않는다. 캐시는 쓴 fd의 상태와 현재 경로의 상태를 비교해 등록하며, 시각만 달라진 경우에도 내용 검사 없이 재사용하지 않는다. 외부 변경을 반영하는 saved baseline과는 분리한다. 이 검사는 동시 쓰기를 잠그거나 원자적 저장을 보장하지 않는다. 검사 크기 한도와 실패 시 동작은 [JSON Editor 데이터 보호](features.md#데이터-보호)를 참조한다. 정상 디스크 파일의 복구본은 먼저 신선도를 판정하고 복구 대상에만 숫자 검사를 적용하며, 지원 불가 데이터를 사용자 선택 없이 삭제하지 않는다.
    *   에러/정보 HTML 출력은 `escapeHtml` 경유를 강제한다.
6.  **파서 입력 한도**
    *   AI 예약 보고서: 요청문과 출력의 UTF-8 변환을 포함할 수 있도록 일반 파일·최대 16MiB만 읽는다. 열린 파일의 종류·크기를 확인하고 실제 읽은 바이트도 제한해 읽는 중 커진 파일을 거부한다.
    *   개발 계산기: `evaluateDeveloperExpression()`은 4096자·256토큰·중첩 32단계와 부호를 제외한 256비트 크기 한도를 적용한다. 연산자·함수 이름을 허용 목록으로 직접 파싱하고, 0 나눗셈·shift·정렬 인자를 검증한다. 복사 요청도 호스트에서 같은 모드로 재평가하며, 선택 영역은 읽기 전에 4096자 한도를 확인한다.
    *   Hex/Text 비트 계산: `evaluateHexBitwiseExpression()`은 수식을 4096자·256토큰·괄호와 `~`의 합산 중첩 32단계로 제한한다. 허용된 숫자·비트 연산자만 직접 파싱하며, `BigInt` 계산 전에 리터럴 범위와 shift 횟수를 검사한다. 동적 코드 실행은 사용하지 않는다.
    *   GNU 링커 상수식: `parseLinkerConstantExpression()`은 식당 4096자·256토큰으로 제한하고 안전한 정수 범위를 검사한다. 허용된 토큰을 직접 해석하며 `eval`이나 동적 코드 실행을 사용하지 않는다.
    *   링커 파싱 진단은 `incomplete`(영역 누락·주소 불확정)와 `note`(영역 추출에 영향 없는 사후 검사)를 구분한다. Memory Map은 `incomplete`가 있는 결과를 사용하지 않고, `ScatterAssert`의 `note`만 있으면 안내 후 영역을 사용한다. 기존 `warnings`는 불완전 진단 메시지와의 호환용으로 유지한다. GNU 주석은 `/* */`만 제거하며 따옴표 안의 파일명을 먼저 분리해 주석·영역 선언으로 오인하지 않는다.
    *   ELF32: 헤더 최소 크기/섹션 테이블/string table 범위를 선검증하고 `sh_offset`·`p_offset`을 보존한다. 심볼은 소속 섹션 범위 안에서만 `sh_offset`으로 변환하며, 섹션 정보가 없는 주소만 `PT_LOAD`의 file-backed 구간에 한해 `p_offset`으로 변환한다. NOBITS·zero-fill·파일 밖 범위는 다른 위치로 fallback하지 않는다.
    *   DWARF `.debug_line`: DWARF 2~5의 32-bit unit을 상태 머신으로 확장하고, v5의 0-based directory/file table, 선택적 `DW_LNCT_MD5` 및 `.debug_line_str`·`.debug_str` 참조를 함께 검증한다. 섹션 32MB, unit 1만 개, 행 50만 개, 파일 20만 개, 디렉터리 10만 개, 문자열 하나 4KB·누적 디코딩 경로 32MB, v5 entry format 64개·decoded field 200만 개 상한을 둔다. 소스 열기의 MD5 비교는 이미 찾은 후보만 파일당 8MB·요청당 총 32MB까지 취소 가능하게 읽고, 미저장 편집과 확인 실패가 섞인 다중 후보를 자동 선택하지 않는다. 손상된 unit은 소스 이동만 비활성화하고, DWARF64 unit은 길이를 검증한 뒤 건너뛴다. `SHF_COMPRESSED` `.debug_line`은 상태 머신에 넘기기 전에 감지하고, 실제 참조한 압축 문자열 section, `.debug_str_offsets`가 필요한 `strx*` 경로와 supplementary object가 필요한 `strp_sup` 경로도 구조화된 미지원 결과로 분리해 파서 손상 경고와 구분한다.
    *   Intel HEX/SREC: 포맷 감지와 실제 파서가 자릿수·레코드별 길이·체크섬 검증 함수를 공유한다. 레코드당 최대 255바이트, 누적 `HEX_MAX_BYTE_ENTRIES`(32Mi 바이트) 초과 시 throw. `HexByteStore`는 256개 주소의 데이터 256바이트와 존재 여부 비트맵 32바이트를 하나의 `Uint8Array` 페이지에 저장한다. 중복 주소는 마지막 값을 유지하며 0과 255도 빈 주소와 구분한다. 밀집 데이터의 배열 저장 공간은 바이트 수의 1.125배이고, 희소 페이지의 배열 저장 공간도 `HEX_MAX_STORAGE_BYTES`(64MiB)로 제한한다. 이 상한은 Map·객체와 입력 텍스트를 포함한 전체 프로세스 메모리 상한은 아니다. 입력은 줄 배열을 통째로 만들지 않고 한 줄씩 순회한다. 손상 레코드·입력 줄은 `invalidRecordCount`, Intel 주소 확장으로 식별 가능한 손상 레코드 이후 주소를 확정하지 못한 데이터는 `unaddressedRecordCount`로 구분한다. 후자는 다음 정상 주소 확장 전까지 이전 기준 주소를 재사용하지 않는다. 접두사·타입까지 손상된 입력은 주소 확장 여부를 추정하지 않는다.
    *   Hex Viewer 렌더링: `HEX_VIEWER_MAX_SPAN = 128 MB`. 주소 범위가 이를 초과하면(sparse 파일) 렌더링 거부. 한도 안에서는 `buildHexViewerPayload()`가 HEX/SREC의 바이트 배열과 gap 비트맵을 실제 데이터 항목 한 번 순회로 채우고, `toFlatArray()`도 항목 수가 요청 길이보다 적으면 항목만 순회한다. 준비 비용이 빈 구간 크기가 아니라 데이터 양에 비례한다. 파싱 결과는 위의 페이지 저장소를 사용한다. Custom Editor의 분할 패널은 같은 `CustomDocument`와 파일 메타데이터(device/inode·크기·mtime·ctime)에 대해 파싱 결과를 공유하며, 문서 dispose 때 캐시를 해제한다. 새 패널에서 파일 교체·수정을 감지하면 다시 읽고, 웹뷰 메시지·재전송 상태는 패널별로 유지한다.
    *   사용자 설정 정규식(`output.capture[].regex`, `when.matches`, `output.diagnostics`, inputBox `extractPattern`/`validatePattern`)은 `runWithRegexBudget()`(`regexBudget.ts`) 안에서 실행한다. 같은 스레드의 타이머로는 실행 중인 정규식을 끊지 못하므로 `vm` timeout의 watchdog으로 중단한다. 입력이 큰 출력 캡처·진단은 `regexWorkerClient.ts`가 `dist/regexWorker.js` worker에서 같은 순수 함수를 실행한다. worker 안의 예산은 3초에 입력 1MiB마다 1초를 더하며(긴 줄에서 줄 길이에 제곱으로 도는 비앵커 `(.+)` 같은 흔한 패턴이 큰 빌드 로그에서 끊기지 않을 만큼 넉넉하게), 그동안 확장 호스트는 응답한다. worker는 최대 2개의 풀에서 재사용하고(넘치는 작업은 대기열, 쉬는 worker는 30초 뒤 종료) 비활성화 때 정리한다. 태스크 취소 토큰이 오면 그 worker를 즉시 종료하며, 대기 중이던 작업은 worker를 받지 않고 끝난다. worker 안에서는 캡처 규칙마다 예산이 따로 붙으므로 호스트 watchdog은 worker를 받은 때부터 `정규식 캡처 규칙 수 × 예산 + 5초`(진단은 `예산 + 5초`) 안에 답이 없으면 그 worker를 종료한다. 결과를 돌려준 worker(정상, worker 안 예산 초과, 설정 오류)는 입력이 1Mi 문자 이하일 때만 다시 쓰고, watchdog 초과·취소·worker 오류·비정상 종료가 난 worker는 버린다. 종료가 끝날 때까지 그 자리를 비우지 않아 동시에 사는 worker가 풀 크기를 넘지 않는다. worker를 만들지 못하면 그 작업만 오류로 끝내고 대기열은 계속 처리한다. 대기열은 최대 128개 및 출력 문자열의 UTF-16 환산 64MiB로 제한하고 초과 요청은 `RegexQueueFullError`로 실패시킨다. 실행 중인 최대 두 작업과 호출자가 보관한 출력·규칙·결과는 이 용량에 포함되지 않는다. 취소·시작·오류·정리 시 대기 용량을 반환한다. 비활성화 때 대기·실행 중인 작업은 취소로 끝나며, 이후 새 요청도 거부한다. 명시적 재활성화에서만 풀을 다시 연다. worker 파일이 없으면 설치 손상으로 보고 호스트에서 대신 실행하지 않은 채 재설치를 안내하는 오류로 끝낸다. 호스트 스레드에 남는 `when.matches`·inputBox 경로는 길이가 보간 상한 안인 값이므로 입력 길이와 관계없는 1초 절대 상한(`USER_REGEX_HOST_THREAD_MAX_MS`)만 준다. capture·조건·진단은 `RegexTimeoutError`로 태스크를 실패시키고(조건 시간 초과를 "맞지 않음"으로 삼키지 않는다. Preview는 오류로 알린다), inputBox 추출은 출력 채널에 이유를 남기고 빈 값으로 시작하며, 입력 검증은 시간 초과 안내를 오류로 표시하고 같은 입력란에서는 그 패턴을 다시 실행하지 않는다. 저장된 입력의 재사용 판정은 다시 묻는 쪽으로 처리한다. 진단 매처는 줄마다가 아니라 전체 순회를 한 예산으로 묶는다.
    *   SFR 주석과 선언은 비트 범위·폭을 검증한 뒤 마스크 계산·문자열 패딩에 사용한다. 디코더에 직접 전달된 필드도 같은 검증을 거치며, 정밀도를 잃은 숫자 입력은 디코딩하지 않는다. 지원 범위는 [SFR Bit Field Hover](features.md#152-sfr-bit-field-hover)를 참조한다.
    *   Macro 전처리: shift 카운트 0–63 clamp, 수식 길이 4KB 제한.
7.  **Hover 텍스트·복사 입력과 비동기 처리**
    *   복사 아이콘을 제공하는 `MarkdownString`은 `isTrusted.enabledCommands`에 `taskhub.copyHoverValue`만 허용한다. 소스에서 온 주석·이름·경로·표현식은 테마 아이콘을 지원하는 `appendText`로 이스케이프하고, 표 구분자 `|`와 개행도 처리해 링크·아이콘·표를 위조하지 못하게 한다. 정의 파일 링크는 라벨과 URI 목적지를 각각 이스케이프한다.
    *   복사 링크 포매터와 명령 핸들러는 같은 숫자 리터럴 검증을 적용한다. 선택적 음수 부호와 16진수·10진수·2진수 숫자만 허용하며, 공백·명령 문자열·빈 문자열·문자열이 아닌 입력은 거부한다. 복사 길이 상한은 `Math.max(64 * 1024, NumberBaseHoverProvider.MAX_LINE_LENGTH * 4 + 3)`으로 입력 줄 상한에 연동해, 허용된 16진수의 2진수 확장과 접두사·부호를 수용한다.
    *   진법 변환은 `Number.isSafeInteger()`를 통과한 `number` 또는 정확히 파싱한 `BigInt`만 사용한다. 매크로의 `evaluateToSafeInteger()`는 4096자 이내 수식을 반복형 스택으로 파싱하고 리터럴·중간값을 검사한다. enum은 문서 버전별로 주석을 제거한 줄을 WeakMap에 보관하며 필요한 줄까지만 확장한다. 여러 줄 raw 문자열·백슬래시로 이어진 문자열의 상태를 유지해 문자열 안의 주석 기호를 구분한다. 각 줄을 읽기 전과 반환 시 요청 시간·취소·문서 버전을 확인하며, 앞선 원본 줄이 10,000자를 넘으면 해당 버전의 그 줄 이후 값 해석을 보류한다. 초기화 식은 쉼표·닫는 중괄호까지 이어 읽고, 속성의 괄호·대괄호와 문자열 내부 구분자는 항목 경계로 읽지 않으며, 완성 여부와 관계없이 열거자가 10,000자를 넘으면 값을 제공하지 않는다. 불확정 값 이후의 암시적 증가와 참조도 보류하며, 비트 연산은 피연산자의 정밀도까지 확인한다. 정밀도를 잃은 `number`를 `BigInt`로 변환해 복구한 것처럼 표시하지 않으며, 숫자 입력의 해석과 사용자 안내는 [C/C++ Hover 값 복사](features.md#15-cc-hover-기능)의 규칙을 따른다.
    *   `withLspTimeout()`은 지연 호출과 취소 토큰을 받으며, 요청별 공유 deadline이 LSP와 문서 열기에 남은 시간을 전달한다. 활성 호버와 진행 중인 LSP 호버의 위치를 추적해 동일 위치의 재귀 조회를 막고, 조회 종료·취소·시간 초과 시 추적 상태를 해제한다. 로컬 매크로를 표시할 때는 불필요한 숫자 조회를 시작하지 않는다. 정의·선언 후보 합의와 응답성 한도의 사용자 동작은 [C/C++ Hover](features.md#15-cc-hover-기능)를 참조한다.
    *   `taskhub_types.json` 로드는 `fs.promises.*`(stat/readFile/realpath) 기반이다. 느린 스토리지에서도 extension host 이벤트 루프를 블로킹하지 않는다.
    *   구조체는 선언의 종료 세미콜론까지만 읽는다. 레이아웃의 바이트 단위 곱·누적·정렬은 `checkedSize()`로 검증하고, 비트필드 내부 위치는 `BigInt`로 유지한 뒤 바이트 결과를 검증해 변환한다. 소스 packing 상태는 URI·문서 버전별 불변 줄 배열을 키로 `WeakMap`에 한 번 전처리해 공유한다. 직접 전달된 가변 배열은 캐시하지 않으며, 비동기 설정 읽기 중 문서가 바뀌면 해당 Hover 계산을 중단한다.

8.  **링크 제목 조회**
    *   링크 추가에서 사용자가 URL을 확정한 뒤에만 HTTP(S) 페이지를 조회한다. 클립보드 제안은 일반 텍스트의 URL만 읽으며 그 자체로 네트워크 요청을 시작하지 않는다.
    *   최초 요청과 매 리다이렉트마다 IP 리터럴 또는 모든 DNS 응답을 검사한다. loopback·사설·link-local·예약 주소와 IPv4-mapped/전환용 IPv6 주소를 거부하고, 실제 연결의 lookup에는 검증한 응답을 고정해 DNS 재조회에 의한 주소 변경을 막는다. DNS 대기 중 취소·기한 초과가 발생하면 뒤늦게 응답해도 연결하지 않는다.
    *   조회는 총 2초·응답 256KiB·리다이렉트 3회로 제한하고, 제목 입력을 확정하거나 취소하면 요청을 중단한다. 제목이 완성되면 본문 수신도 중단하며 자동 제안 제목은 최대 200자로 정리한다. 인증 정보가 포함된 URL·HTML이 아닌 응답·압축 응답은 조회 실패로 처리하며 쿠키를 전달하거나 페이지 스크립트를 실행하지 않는다. 조회 실패는 수동 제목 입력을 막지 않는다.

9.  **GitHub 업데이트 다운로드·설치**
    *   릴리스 메타데이터는 고정된 `api.github.com/repos/MunseopLim/TaskHub/releases/latest`에서 HTTPS로 조회한다. draft·prerelease를 제외하고 SemVer를 검증하며, VSIX 최초 URL은 같은 저장소의 `releases/download/{tag}/taskhub-{version}.vsix`와 정확히 일치해야 한다. 리다이렉트는 최초 URL 또는 `release-assets.githubusercontent.com`의 HTTPS 주소로 최대 3회만 허용한다.
    *   메타데이터는 1MiB·15초, VSIX는 128MiB·다운로드와 검증 전체 120초로 제한한다. 릴리스 메타데이터의 SHA-256 digest가 없으면 거부하며, 실제 다운로드 길이와 해시가 일치해야 한다. ZIP을 디스크에 풀지 않고 엔트리 1만 개·`extension/package.json` 1MiB 상한 아래에서 확장 ID `Munseop.taskhub`, 릴리스 버전, `engines.vscode` 호환성을 확인한다. 실패·취소 시 생성한 파일을 정리한다.
    *   `updateLock.ts`는 갱신되는 파일 잠금으로 다운로드·설치의 중복 실행을 막고, 잠금을 잃으면 취소 신호로 설치 전 작업을 중단한다. 업데이트 동작과 진입점은 [features.md §7](./features.md#github-릴리스-업데이트)에서 설명한다.

보안 관련 변경 시 관련 유닛 테스트(`src/test/extension.test.ts`의 `sanitizeInterpolatedValue`, `resolveWithinWorkspace`, 파서별 `defensive` suite)를 함께 갱신한다.

## AI 예약 실행

[aiScheduler/settings.ts](../src/aiScheduler/settings.ts)는 예약 설정을 실행기와 기능 런처에 연결하며 이전 실험적 사용자 설정을 호환합니다. [aiScheduler/controller.ts](../src/aiScheduler/controller.ts)는 신뢰된 워크스페이스에서 활성화 설정에 따라 뷰·명령·타이머를 등록합니다. 패널 표시 설정은 manifest의 뷰 조건으로만 적용하며 실행기의 수명주기를 바꾸지 않습니다. [model.ts](../src/aiScheduler/model.ts)는 workspaceState에 예약 정의와 다음 시각·최종 결과를 저장하고, 슬롯을 저장한 뒤 대기열에서 순차 실행합니다. 예약 상태 저장 실패는 자동 실행을 중단합니다. [runner.ts](../src/aiScheduler/runner.ts)는 쉘 없이 CLI를 시작하고 stdin으로 요청문을 전달합니다. 스크립트 예약(`kind: 'script'`)은 같은 프로세스 관리·한도·잠금을 거쳐 사용자 설정의 Python 인터프리터로 스크립트를 실행하고 종료 코드로 결과를 판정합니다. `kind`가 없는 이전 예약은 요청문 예약으로 읽습니다. 폴더 realpath 기반 임대 잠금과 슬롯 기록은 창 간 동시 수정·동일 시각 재실행을 막습니다. 임대가 손상되면 실행을 취소하며 CLI가 닫힐 때까지 잠금을 유지합니다. [reportDocument.ts](../src/aiScheduler/reportDocument.ts)는 명시적으로 연 보고서만 가상 문서로 제공합니다.

요청문 예제 생성은 부모 폴더의 realpath가 선택한 워크스페이스 안인지 확인하고 배타적 파일 생성으로 기존 파일·심볼릭 링크 덮어쓰기를 막습니다.

결과·잠금은 globalStorageUri 아래에 저장합니다. 실행기의 보고서 저장·정리 오류는 `AiRunResult.detail`로 반환하여 스케줄러 상태 저장 예외와 구분합니다. 보고서의 실행 정보는 설정에서 재구성하지 않고 실제 spawn 인자와 stdin 기록 시점에 수집합니다. 정상 비활성화는 프로세스 트리 취소와 저장 완료를 기다리고, 강제 종료로 남은 실행 중 상태는 재시작 시 추적 중단·일시 정지로 복구합니다. CLI 실행 정책·사용법·한계는 [features.md §26](./features.md#26-ai-예약-실행)에서 관리합니다.

[compatibility.ts](../src/aiScheduler/compatibility.ts)는 이전 식별자를 호환 경계에 모읍니다. 예약은 새 workspaceState 키에 저장하며 새 값이 없을 때만 이전 값을 읽고 검증한 뒤 저장합니다. 새 보고서와 손상 데이터 백업은 `ai-scheduler`에 쓰며, 이전 보고서는 기존 위치에서 읽고 전체 보관 한도에 함께 포함합니다. 폴더 임대와 실행 슬롯 기록은 이전 잠금 경로를 유지해 업그레이드 전 창과 동시에 실행되는 것을 막습니다.
