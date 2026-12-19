# Contributing to TaskHub

이 문서는 TaskHub에 기여할 때의 **개발자 워크플로우**(환경 셋업·빌드/테스트·로컬 실행·실험적 기능 추가·PR·npm overrides)를 다룹니다.

프로젝트 구조·주요 컴포넌트·데이터 구조·활성화·보안은 [docs/architecture.md](docs/architecture.md)에, 코딩 컨벤션·i18n 규칙·커밋 메시지 형식은 [CLAUDE.md](CLAUDE.md)에 있습니다. 중복 서술 대신 해당 문서를 참조하세요.

## 개발 환경 셋업

### 요구사항
- Node.js 22 이상 (`nvm` 사용 시 저장소의 `.nvmrc`로 버전 선택)
- npm
- Visual Studio Code

### 설치
```bash
nvm use    # nvm을 사용하는 경우
npm ci
```

## 빌드 & 테스트

```bash
npm run compile          # 타입 체크 + 린트 + esbuild 번들링
npm run package:cli      # 프로덕션 빌드와 레지스트리 의존성 없는 dist/taskhub-cli-<버전>.tgz 생성
npm run package          # 프로덕션 빌드 (minify 포함)
npm run check-version    # 버전 동기화와 변경 범위에 따른 버전 증가 검사
npm run check-types      # TypeScript 타입 체크만
npm run lint             # ESLint 검사 (src/)
npm run test             # 유닛·통합·웹뷰 테스트 실행 (vscode-test)
npm run watch            # 개발 시 watch 모드 (esbuild + tsc 병렬)
```

esbuild는 초기 확장·기능별 지연 로딩·공유 상태·사전 생성 검증기·웹뷰·정규식 worker 번들을 함께 만든다.
출력 파일과 역할은 [빌드 출력](docs/architecture.md#프로젝트-구조)을 참고한다. `dist/` 전체가 배포 단위이며
`extension.js`만 복사하면 기능을 사용할 수 없다. `actions.schema.json` 변경은 watch 빌드에서도 검증기에 반영된다.
테스트를 직접 돌릴 때(`npm test`는 `pretest`가 빌드한다)는 `node esbuild.js`를 먼저 실행한다.
검증기는 런타임 컴파일과의 판정·사용자 표시 오류 동등성을 검사하고, 기능 분리는 실제 배포 번들의 로드 경계로 검사한다.

### CI 워크플로와 커밋 전 검증

[`.github/workflows/`](.github/workflows/)의 전체 워크플로는 다음과 같다. 실행 조건과 명령의
원본은 각 YAML이며, 워크플로를 추가하거나 검사·환경을 바꾸면 이 표도 함께 갱신한다.

| 워크플로 / 정의 원본 | 실행 조건 | 환경·설치 | 검사·산출물 | 원격 변경 |
| --- | --- | --- | --- | --- |
| **CI** — [ci.yml](.github/workflows/ci.yml) | `main` 브랜치 push, `pull_request`, 수동 `workflow_dispatch` | `ubuntu-latest`·`windows-latest`, Node.js `22`, `npm ci`, Git 전체 이력 | 두 OS에서 고정 VS Code `1.145.2` 전체 테스트·최소 `1.75.0` 스모크 테스트, Linux에서 최신 stable 전체 테스트. 별도 잡에서 두 OS의 standalone 배포 패키지 검사. 버전 비교 기준은 PR의 base SHA 또는 push 직전 SHA | 없음 (`contents: read`) |
| **Release** — [release.yml](.github/workflows/release.yml) | `v*.*.*` 패턴의 태그 push | 빌드: `ubuntu-latest`·`windows-latest`, Node.js `22`, `npm ci`, Git 전체 이력. 게시: 별도 `ubuntu-latest` 잡 | 두 OS에서 태그·패키지 버전 일치, 고정 버전 전체 테스트 및 standalone 배포 패키지 검사. 두 OS가 모두 통과하면 Linux에서 생성한 VSIX와 검사한 CLI tarball 게시 | 빌드·테스트는 `contents: read`, 게시 잡만 `contents: write`로 GitHub Release·릴리스 노트·VSIX·CLI tarball 게시 |
| **Standalone CLI and stdio MCP** — [standalone.yml](.github/workflows/standalone.yml) | CI와 Release에서 `workflow_call` | `ubuntu-latest`·`windows-latest`, Node.js `22`, `npm ci`. Linux 패키지 잡은 Git 전체 이력으로 `npm run package`의 버전 검사를 수행하며, 비교 기준은 CI가 전달한 `version-base`(Release는 직전 커밋) | Linux에서 한 번 생성한 CLI tarball을 두 OS에서 오프라인 설치하고 VS Code 없이 검사. Windows 잡은 `TASKHUB_REQUIRE_UNC`로 subst 드라이브와 UNC 경로(`\\localhost\C$`) 워크스페이스 검사를 건너뛰지 못하게 한다. Release는 검사를 통과한 같은 파일을 게시 | 워크플로 아티팩트에 CLI tarball 보관 (`contents: read`) |
| **Dependency Audit** — [security-audit.yml](.github/workflows/security-audit.yml) | 매주 월요일 `03:23` UTC (`23 3 * * 1`), 수동 `workflow_dispatch` | `ubuntu-latest`, Node.js `22`, `npm ci` | `npm audit --omit=dev --audit-level=high`로 운영 의존성의 high 이상 취약점 검사 | 없음 (`contents: read`) |
| **Weekly review auto-merge** — [weekly-review-auto-merge.yml](.github/workflows/weekly-review-auto-merge.yml) | `claude/weekly-review/*` 브랜치에서 같은 저장소의 `main`으로 연 PR의 `pull_request_target`(opened·synchronize·reopened·ready_for_review) | `ubuntu-latest`, `gh`, base 커밋을 checkout해 [판정 스크립트](.github/scripts/weekly-review-gate.cjs) 실행. base 브랜치의 워크플로로 실행되며 PR head를 checkout·실행하지 않는다 | 바뀐 파일(이름 변경은 원래 경로 포함)이 모두 `docs/**`·`src/test/**`·루트 `*.md`(`CHANGELOG.md`·`CLAUDE.md`·`AGENTS.md`·`CONTRIBUTING.md` 제외)이고 초안이 아니면 auto-merge(squash)를 켠다. 하나라도 벗어나거나 판정이 실패하면 auto-merge를 끈다. 판정 규칙은 [회귀 테스트](src/test/weeklyReviewGate.test.ts)가 고정하고, 병합 시점은 ruleset의 필수 체크가 정한다 | PR의 auto-merge 설정 (`contents: write`, `pull-requests: write`) |

`npm test`는 `pretest`에서 버전 검사·타입 검사를 포함한 테스트 컴파일·린트·확장과 웹뷰 번들 빌드를 각각 한 번 수행한 뒤
VS Code Extension Host에서 테스트한다. 별도로 요구하는 `npm run package`도 버전 검사 후 프로덕션 빌드를 수행하며,
VSIX 생성은 [VSIX 패키지 빌드 및 설치](#vsix-패키지-빌드-및-설치)를 참고한다. Release의 로컬
재현에는 lockfile에 고정한 개발 의존성 `@vscode/vsce`와 표의 패키징 명령을 사용한다. 모든 외부 액션은
커밋 SHA로 고정하고 checkout은 자격 증명을 남기지 않는다. 게시 잡은 checkout·npm 설치·제품 코드를 실행하지 않는다. Dependency Audit는 일반 push/PR에서
자동으로 실행되지 않으므로, 의존성 변경의 검증을 CI 테스트 결과로 대신하지 않는다.

Standalone 배포 패키지 검사는 빈 npm 캐시와 임시 설치 경로에서 tarball을 오프라인 설치한다.
설치한 `taskhub` 명령(Windows는 `taskhub.cmd`)으로 액션 목록 조회와 MCP `initialize` 응답을 확인하고, 같은 설치본을 대상으로
CLI와 Stdio MCP 통합 테스트를 Node.js에서 실행한다. 로컬에서는 `npm ci` 후 다음 순서로 재현한다.

```sh
npm run compile-tests
npm run package:cli
npm run test:cli-package
```

테스트 호스트의 기본 버전은 `.vscode-test.mjs`에 고정한다. PowerShell에서는
`$env:TASKHUB_TEST_VERSION='1.75.0'; npm test`로 최소 버전 스모크 테스트(배포 번들 활성화·핵심 명령 등록·
예제 문서 열기)를 실행하고, `stable`이면 최신 버전 전체 테스트를 실행한다. 실행 후
`Remove-Item Env:TASKHUB_TEST_VERSION`으로 기본값을 복원한다. POSIX에서는 `TASKHUB_TEST_VERSION=1.75.0 npm test`를 사용한다.

#### 커밋 전 체크리스트

**매 커밋 전, 현재 변경사항이 모든 워크플로에서 통과할 수 있는지 검토한다.** 로컬에서 실행할
수 있는 검사는 실제로 통과시킨 뒤 커밋하며, 실행할 수 없는 환경의 검토 결과와 한계도 남긴다.

1. **전체 워크플로 영향 확인**: 위 표와 `.github/workflows/`의 실제 파일 목록을 대조하고 각 YAML을 읽는다. 변경사항이 테스트·의존성 설치·취약점 검사·버전 검사·VSIX 패키징에 주는 영향과 대상 OS·Node.js 버전을 확인한다. 태그나 일정에서만 실행되는 워크플로도 검토 대상이다.
2. **알려진 CI 실패 확인**: 현재 브랜치와 관련 PR의 실패한 실행이 있으면 해당 job의 OS·로그·실패 테스트를 확인한다. 변경사항과 관련되거나 현재 커밋에도 남아 있는 실패는 원인을 수정하고 다시 검증한다. 환경 또는 외부 서비스 문제로 재현·해결할 수 없으면 근거와 미검증 범위를 기록한다.
3. **로컬 검사 실행**: [버전 관리](AGENTS.md#버전-관리)에 따른 갱신을 마친 뒤, Node.js `22`와 잠금 파일 기준 `npm ci`로 설치를 확인하고 `npm run test` 전체와 `npm run package`를 통과시킨다. 두 명령이 먼저 수행하는 [버전 검사](#버전-검사)도 필수다. 변경 영향이 있는 Audit·Release 검사도 위 표에 따라 로컬에서 재현 가능한 항목을 실행한다. 실패 후 수정했으면 관련 검사와 필수 검사를 다시 통과시킨다.
4. **OS 차이 검토**: Linux/macOS에서 통과했어도 Windows 경로의 구분자·드라이브·대소문자, 공백과 비ASCII 경로, PowerShell/cmd 인자 인용, 자식 프로세스 종료와 파일 잠금, 타이머·취소·비동기 이벤트 순서를 확인한다. 특정 OS에 의존하는 가정을 테스트에 넣지 않았는지 검토하고, [플랫폼별 실행 테스트](#플랫폼별-실행-테스트)에 따라 로컬에서도 검사할 수 있는 실행 계획과 대상 OS의 실제 실행을 함께 검증한다.
5. **테스트 종료·정리 검증**: 테스트 본문이 통과했어도 `afterEach`·`teardown`의 임시 파일 삭제 실패는 CI 실패다. Windows에서 파일을 붙잡는 VS Code 편집기·탭·프로세스·파일 핸들이 정리되는지 확인한다. 짧은 고정 지연으로 성공을 가정하는 테스트는 완료 이벤트나 명시적인 조건으로 검증하고, 일시적인 잠금 때문에 정리 재시도가 필요하면 시간·횟수를 제한한다.
6. **변경 유형별 문서 동반 갱신**: 아래 [변경 유형별 체크리스트](#변경-유형별-체크리스트)를 따라 같은 커밋/PR에 필요한 문서가 모두 포함되었는지 확인한다.
7. **검증 결과 구분**: 로컬 OS·Node.js 버전·수행한 검사·결과를 기록하고, 실행하지 못한 검사는 항목과 이유를 명시한다. 실제 GitHub 결과를 보고할 때는 해당 커밋과 실행/job을 확인한다. 로컬 통과만으로 GitHub CI나 Windows 검사가 통과했다고 보고하지 않는다.

#### 로컬 Git hook

[.githooks/pre-commit](.githooks/pre-commit)은 커밋할 때마다 빠르게 끝나는 검사인 `check-version`·`check-types`·`lint`를 실행하고, 하나라도 실패하면 커밋을 중단한다. 저장소를 받은 뒤 한 번 `npm run hooks:install`(`git config core.hooksPath .githooks`)로 켠다. Windows에서는 Git for Windows의 sh로 실행된다.

이 hook은 위 체크리스트를 대신하지 않는다. 수 분이 걸리는 `npm run test` 전체와 `npm run package`는 hook에 넣지 않았으므로 체크리스트대로 직접 통과시킨다. hook을 한 번 건너뛰어야 할 때만 `git commit --no-verify`를 쓰고, 건너뛴 검사는 커밋 전에 따로 실행한다.

[.githooks/commit-msg](.githooks/commit-msg)는 커밋 메시지에 AI 도구 서명이 있으면 커밋을 중단한다([커밋 메시지 규칙](AGENTS.md#커밋-메시지)). 서명이 실제로 붙는 자리, 즉 줄 시작의 `Co-Authored-By:` trailer, 제목 앞의 `[claude]` 태그, `Generated with Claude Code` 꼬리말만 보므로 이 규칙을 설명하는 메시지는 막지 않는다. 같은 `npm run hooks:install`로 켜진다. `git commit -v`가 붙이는 scissors 줄 아래의 diff와 주석 줄(`core.commentChar`·`core.commentString`)은 메시지가 아니므로 검사하지 않는다. [.gitattributes](.gitattributes)가 `.githooks/`를 LF로 고정해 Windows 체크아웃에서도 sh가 실행할 수 있다.

Claude Code는 저장소의 [.claude/settings.json](.claude/settings.json)을 읽는다. `attribution`을 비워 서명을 붙이지 않고, PreToolUse hook([.claude/hooks/block-ai-attribution.cjs](.claude/hooks/block-ai-attribution.cjs))이 `git commit`·`gh pr create`·`gh pr edit`·`gh pr merge` 명령을 셸 낱말로 나눠, 메시지·제목·본문·`--trailer` 값과 `-F`·`--file`·`--body-file`로 넘긴 파일·표준 입력에서 commit-msg와 같은 자리의 서명을 찾으면 실행 전에 막는다. 본문 안의 코드 블록처럼 메시지 값이 아닌 텍스트는 보지 않는다. `gh pr merge --squash`의 메시지는 GitHub에서 만들어져 commit-msg를 거치지 않으므로 이 hook만 막는다. 명령을 실행하기 전에 문자열만 보고 판단하는 최선의 노력 검사다. 같은 명령에서 heredoc·`>`·`tee`로 만든 파일, pipe로 `-F -`에 넘긴 본문, `git -C`·`cd` 뒤의 상대 경로는 따라가지만, 변수에 담아 넘긴 메시지, 다른 스크립트 안에서 실행한 `git`·`gh`, 하위 셸 `( )` 안의 `cd`처럼 명령 문자열만으로 알 수 없는 경로는 잡지 못한다. git 커밋은 commit-msg가 한 번 더 막지만 PR 제목·본문에는 그런 안전망이 없으므로 올리기 전에 직접 확인한다. 판정은 [attributionHooks.test.ts](src/test/attributionHooks.test.ts)가 검증한다.

개인 설정은 추적하지 않는 `.claude/settings.local.json`에 둔다. `.claude/settings.json`을 추적하기 전에 받은 클론에 로컬 `settings.json`이 있으면 pull·checkout이 `untracked working tree files would be overwritten`으로 멈추므로, 그 내용을 `settings.local.json`으로 옮기고 `settings.json`을 지운 뒤 다시 받는다.

검증을 위해 원격 실행을 만드는 푸시·태그 게시·릴리스 생성은 별도 권한이 필요한 작업이다.
커밋과 푸시의 허용 범위는 [Git 커밋과 푸시 권한](AGENTS.md#git-커밋과-푸시-권한)을 따른다.

### 버전 검사

버전을 올려야 하는 작업의 기준은 [버전 관리](AGENTS.md#버전-관리)에서 관리한다.
`npm run check-version`은 [검사 스크립트](scripts/check-release-version.cjs)를 실행하며,
`npm test`와 `npm run package`에도 먼저 실행되도록 연결되어 있다.

- `package.json`, `package-lock.json` 최상위·루트 패키지, `CHANGELOG.md` 최상단의 버전이 모두 같아야 한다.
- 비교 범위에 실행 코드, 확장 리소스·스키마·번역, 실행에 영향을 주는 manifest·운영 의존성, 빌드·패키징 변경이 있으면 기준 버전보다 커야 한다. 테스트·문서(문서용 이미지 포함)·지침·CI·개발 도구만의 변경은 버전 증가를 요구하지 않는다. `package.json`과 lockfile은 개발 의존성·검사 명령 변경을 운영 변경과 구분한다. `compile`·`build`·`prepare`·`package`·`vscode:prepublish` 같은 빌드·패키징 명령과 이들의 pre/post·콜론 하위 명령은 검사 명령 예외에 포함하지 않는다.
- 로컬에 미커밋 변경이 있으면 `HEAD`와 작업 트리·스테이징·새 파일을 비교한다. 로컬이 깨끗하면 `HEAD^`와 비교한다. 로컬 미커밋 검사는 이전 커밋 전체를 다시 감사하는 검사가 아니며, 실제 커밋 범위는 CI에서도 확인한다.
- CI는 `TASKHUB_VERSION_BASE`에 PR의 base SHA 또는 push 직전 SHA를 지정한다. 여러 커밋을 한꺼번에 push하고 마지막 커밋이 문서뿐이어도 앞선 실행 변경을 검사한다. Release와 수동 실행처럼 명시 기준이 없으면 깨끗한 체크아웃의 `HEAD^`를 사용한다.
- 비교 기준이나 Git 이력을 읽지 못하면 실패한다. CI/Release는 `fetch-depth: 0`으로 이력을 가져온다. shallow clone이나 force-push 때문에 필요한 기준 커밋이 없으면 해당 이력을 확보해야 하며, 검사를 통과시키려고 임의의 기준으로 바꾸지 않는다.

[회귀 테스트](src/test/releaseVersion.test.ts)는 임시 Git 저장소에서 버전 누락·불일치·개발 전용 변경·여러 커밋의 비교를 직접 실행해 확인한다. 이 검사는 현재 파일의 버전을 검증하며, `git commit` 자체를 가로채는 hook은 아니다. 실제 커밋 전에는 검증한 버전 파일과 변경 파일을 함께 stage했는지도 확인한다.

자동 분류는 파일·필드 기준으로 보수적으로 판단한다. `src/`의 실행 코드 파일은 주석·서식만 바뀌어도 대상이며, 새 파일이 알려진 개발 전용 경로에 속하지 않으면 버전 증가를 요구한다. 개발 도구를 새로 추가해 분류 예외가 필요하면 검사 스크립트와 해당 회귀 테스트를 함께 갱신한다.

### 변경 유형별 체크리스트

같은 사실이 여러 문서에 복제되어 drift가 발생하지 않도록, 변경 유형별로 함께 갱신해야 하는 대상을 아래 표로 고정합니다. 새 항목을 추가하거나 기존 항목을 변경할 때는 **같은 PR**에서 해당 행의 모든 대상을 반영하세요.

| 변경 유형 | 동반 갱신 대상 (모두 같은 PR) |
| --- | --- |
| **기능 추가·변경·삭제 / 버그 수정** | 본 문서 [기능 변경 검증 의무](#기능-변경-검증-의무) 적용 |
| **새 설정** 추가 / 기본값·범위 변경 | [package.json](package.json) `contributes.configuration` (원본) · [docs/features.md §21 설정 레퍼런스](docs/features.md#21-설정-레퍼런스) 표 한 행 · 관련 기능 섹션에서 자연스러운 맥락으로 1회 언급 · [CHANGELOG.md](CHANGELOG.md) |
| **새 명령** 추가 / 인자 요구사항 변경 | [package.json](package.json) `contributes.commands` · 인자 없이 안전히 호출할 수 없는 명령은 `menus.commandPalette` 에 `{"command":"…","when":"false"}` 추가 · [docs/features.md](docs/features.md) 기능 섹션에서 진입점 설명 (컨텍스트 전용이면 "Command Palette" 언급 금지) · [CHANGELOG.md](CHANGELOG.md) |
| **`src/` 파일** 추가·이동·삭제 | [docs/architecture.md](docs/architecture.md) 프로젝트 구조 트리 (§프로젝트 구조) · 필요 시 주요 컴포넌트/데이터 구조 섹션 · 분리되는 모듈이 TreeDataProvider면 `src/providers/` 규약 준수 |
| **features.md 섹션 번호** 변경 (§N 또는 §N.M) | [examples/README.md](examples/README.md)의 `features.md §…` 참조 업데이트 · features.md 자체 TOC · 다른 문서에서 해당 번호를 인용하고 있지 않은지 `grep -rn '§15\.5'` 방식으로 확인 |
| **사용자에게 보이는 문자열** 추가 | `src/i18n.ts`의 `t(ko, en)` 헬퍼 사용 ([CLAUDE.md 다국어 지원](CLAUDE.md#다국어-지원-i18n) 참조) |
| **`package.json` `contributes.*`의 문자열** (명령 title, 뷰 name, `viewsWelcome`, 설정 설명) 추가·변경 | package.json에는 `%key%`만 두고 `package.nls.json` + `package.nls.ko.json` **양쪽**에 문구 추가 ([CLAUDE.md](CLAUDE.md#packagejson-안의-문자열-manifest)) · 한쪽만 넣으면 오류 없이 영어로 폴백한다 |
| **실험적 기능** 추가 / 안정화(graduation) | 본 문서 [실험적 기능 추가 가이드](#실험적-기능-추가-가이드) 전체 절차 · [docs/features.md §16](docs/features.md#16-experimental-features) |
| **태스크 실행 동작** (태스크 타입·입력 변환·조건·실행 로그 기록) 변경 | 확장 실행기와 [독립 실행기](src/standalone/runner.ts)에 함께 반영하고 [src/test/executorParity.test.ts](src/test/executorParity.test.ts)에 fixture를 추가한다. 한쪽만 바꾸면 CLI·MCP와 VS Code의 결과가 조용히 달라진다 |
| **보안 가드** (파서 한도·CSP·경로 검증) 변경 | [docs/architecture.md 보안 가드](docs/architecture.md#보안-가드) · 관련 유닛 테스트 (`defensive limits` 등) |
| **`IT-XXX` 통합 테스트** 추가 / suite 신설 | [docs/integration-tests.md](docs/integration-tests.md) "시나리오 그룹" 에 항목 한 줄 (+ 비자명한 제약은 상세 섹션) · `src/test/docConsistency.test.ts` 가 `test('IT-XXX` 제목과 대장을 대조하므로 빠뜨리면 CI 에서 실패 |
| **공용 커밋 메시지 형식**이 필요한 PR | [버전 관리](AGENTS.md#버전-관리)와 [버전 검사](#버전-검사)를 적용한다. 자세한 제목 형식은 [CLAUDE.md 커밋 메시지](CLAUDE.md#커밋-메시지). |

`src/test/docConsistency.test.ts`가 위 표의 일부(설정 키 정합성·팔레트 정책·§번호 참조 유효성·**구조 트리 ↔ `src/*.ts`**·**IT 대장 ↔ 테스트 제목**)와 **AGENTS.md ↔ CLAUDE.md 지침 일치**를 자동 검증하므로, 항목을 빠뜨리면 CI에서 실패합니다. 테스트가 잡지 못하는 범주(예: `examples/README.md` 문장 서술)는 사람 리뷰에서 보조 확인이 필요합니다.

### 로컬 테스트

Extension Development Host로 실행하려면 로컬에 `.vscode/launch.json`을 직접 생성합니다. (저장소에는 커밋되지 않습니다 — 개인별 설정이기 때문에 `.gitignore`에 포함되어 있습니다.)

```json
{
    "version": "0.2.0",
    "configurations": [
        {
            "name": "Run Extension",
            "type": "extensionHost",
            "request": "launch",
            "args": ["--extensionDevelopmentPath=${workspaceFolder}"],
            "outFiles": ["${workspaceFolder}/dist/**/*.js"]
        }
    ]
}
```

아래 절차에서 빌드를 먼저 실행하므로 이 설정에는 `preLaunchTask`가 없습니다. 새 clone에 별도의
`.vscode/tasks.json`이나 기본 빌드 태스크를 만들 필요가 없습니다.

이후 절차:

1. `npm run watch`로 빌드 watch 모드 실행 (또는 `npm run compile`로 일회성 빌드)
2. VS Code에서 `F5` 키를 눌러 Extension Development Host 실행
3. 새 창에서 변경사항 테스트

#### F5 실행 시 확장 호스트 연결 시간 초과

`Extension host did not start in 10 seconds`와 함께 디버거 로그에
`Could not connect to debug target at http://localhost:...`,
`Socket closed before the connection was established`가 나오면 디버거 연결 실패부터 확인합니다.
확장 활성화 로그가 시작되기 전의 오류라면 확장 로딩 시간이 원인이라고 단정하지 않습니다.
macOS의 VS Code 1.139.1 / 내장 js-debug 1.117.0에서는 IPv4로 응답하는 호스트를
`localhost`의 IPv4·IPv6 주소로 동시에 탐색하다 실패하는 사례를 확인했습니다.

이 경우 아래 구성을 `.vscode/launch.json`의 `configurations`에 추가하면 IPv4로 직접 연결할 수 있습니다.

```json
{
    "name": "Run Extension (IPv4)",
    "type": "node",
    "request": "attach",
    "address": "127.0.0.1",
    "port": 9239,
    "continueOnAttach": true,
    "autoAttachChildProcesses": false,
    "outFiles": ["${workspaceFolder}/dist/**/*.js"],
    "preLaunchTask": "Launch Extension Host (IPv4)"
}
```

`.vscode/tasks.json`의 `tasks`에는 다음 항목을 추가합니다. 위 절차대로 빌드를 먼저 실행하거나,
이미 빌드 태스크가 있으면 이 항목의 `dependsOn`으로 지정합니다.

```json
{
    "label": "Launch Extension Host (IPv4)",
    "type": "process",
    "command": "${execPath}",
    "args": [
        "--new-window",
        "--inspect-brk-extensions=9239",
        "--extensionDevelopmentPath=${workspaceFolder}"
    ],
    "problemMatcher": [],
    "presentation": { "reveal": "never", "panel": "dedicated" }
}
```

Run and Debug에서 **Run Extension (IPv4)**를 선택한 뒤 F5를 누릅니다. 이 구성은 attach 방식이므로
디버거를 끊은 뒤에는 Extension Development Host 창도 닫습니다. 재실행 전에 이전 호스트를 닫고,
9239 포트를 다른 프로세스가 사용 중이면 양쪽 포트를 함께 변경합니다. 한국어 호스트가 필요하면
태스크의 `args`에 `--locale=ko`를 추가합니다. 이 우회 구성은 macOS에서 확인했으며,
VS Code 자체 수정 후에는 기본 `extensionHost` 구성으로 다시 확인할 수 있습니다.

### VSIX 패키지 빌드 및 설치

```bash
npm exec --no -- vsce package # TaskHub-<version>.vsix 생성
```

생성된 `.vsix` 파일은 VS Code `Extensions: Install from VSIX...` 명령으로 설치해 실제 설치 환경과 동일하게 검증할 수 있습니다.

`.vscodeignore`는 허용 목록입니다. 모든 파일을 제외한 뒤 `!`로 파일 이름을 지정한 것만 VSIX에 넣으므로,
루트나 `dist/`·`media/` 등에 생긴 로그·메모·백업·임시 번들은 따로 적지 않아도 빠집니다. 넣는 파일은
매니페스트(`package.json`, `package.nls*.json`), `README.md`, `CHANGELOG.md`, `LICENSE`, 실행 번들, 매니페스트와
코드가 확장 폴더에서 읽는 스키마·내장 예제·아이콘·프리셋입니다. 번들·런타임 파일을 추가하면 `.vscodeignore`에도
적으세요.
Markdown은 `README.md`와 `CHANGELOG.md`만 넣습니다. `vsce`는 이 둘을 `readme.md`·`changelog.md`로 바꾸고 상대 링크와
이미지를 GitHub 주소로 바꾸므로, 확장 상세 화면과 업데이트 안내의 링크는 GitHub의 문서와 스크린샷을 엽니다.
그 밖의 Markdown(`README.en.md`, `docs/`, `CONTRIBUTING.md`)은 링크를 바꾸지 않은 채 들어가 설치본에서 이름이 바뀐
파일이나 배포하지 않는 파일을 가리키게 되고, 확장이 여는 곳도 없으므로 넣지 않습니다. 그래서 두 파일의 상대 링크는
저장소에 있는 파일을 가리켜야 합니다.
`node esbuild.js`(watch 빌드 제외)는 빌드한 모든 번들이 포함한 npm 패키지의 라이선스를 모아
`dist/THIRD-PARTY-NOTICES.txt`를 만들고, 이 파일도 VSIX에 들어갑니다. 라이선스 파일이 없는 패키지가 번들에
들어가면 빌드가 실패합니다.
포함 규칙을 바꾸면 실제 VSIX의 파일 목록과 README 링크를 확인하세요. `src/test/vsixPackaging.test.ts`가 파일 목록과
함께, 실제로 만든 VSIX ZIP 안의 Markdown 링크가 ZIP 안 파일(바뀐 이름 그대로)이나 저장소에 있는 파일의 GitHub 주소를
가리키는지 검사합니다.

스크린샷 갱신 시 `cwebp`로 원본 해상도와 ICC 프로필을 유지합니다. PNG는
`cwebp -lossless -exact -q 100 -m 6 -metadata icc input.png -o output.webp`, JPEG는
`cwebp -preset text -q 75 -m 6 -sharp_yuv -metadata icc input.jpg -o output.webp`를 사용합니다.
변환 뒤 작은 글자의 가독성과 README의 이미지 경로를 확인합니다. 이미지 변환 도구는 일반 빌드에 필요하지 않습니다.

## 코드 스타일

코딩 컨벤션(TypeScript strict, 세미콜론, `===`, 들여쓰기 등)은 [CLAUDE.md](CLAUDE.md#코딩-컨벤션)에서 단일 출처로 관리합니다. 기여 시 해당 규칙을 따라주세요.

## 테스트 작성

### 기능 변경 검증 의무

**기능을 추가·변경·삭제하거나 버그를 수정할 때는 영향받는 동작을 검증하는 자동화 테스트를
반드시 같은 작업에서 추가하거나 수정하고, 직접 실행해 검증합니다.** 커밋 여부와 관계없이
적용하며, 기존 테스트가 모두 통과한다는 사실만으로 변경된 동작의 검증을 대신하지 않습니다.

- **검증 수준 선택:** 계산·파싱·입력 검증은 유닛 테스트로 정상값·경계값·실패 경로를 확인합니다.
  명령 등록, UI와 호스트의 메시지 교환, 파일 접근, 설정 저장·복원처럼 여러 구성 요소가 연결되는
  기능은 통합 테스트로 연결된 동작을 확인합니다. 변경의 영향에 맞는 수준을 선택하고 필요하면
  함께 사용합니다.
- **사용자 결과 확인:** 함수 호출 여부나 소스 문자열의 존재만으로 동작 검증을 끝내지 않습니다.
  특히 웹뷰 초기화·상태 복원·렌더링은 실제 브라우저의 HTML 파싱·CSP·메시지 전달을 거치는
  테스트를 포함합니다. 가짜 DOM이나 메시지 핸들러만 사용하는 테스트가 놓치는 경계를 확인합니다.
- **버그 수정·기능 삭제:** 버그를 재현하는 회귀 테스트를 남기고 수정 후 통과를 확인합니다.
  기능 삭제 시 제거된 명령·UI·동작이 더 이상 제공되지 않고 남은 기능이 정상 동작하는지 검증하며,
  바뀐 사양에 맞춰 기존 테스트를 수정·정리합니다. 실패를 피하려고 테스트를 삭제·건너뛰거나
  단언을 약화하지 않습니다.
- **실행·보고:** 관련 테스트와 변경 영향이 있는 검사를 실행하고 실패 원인을 수정한 뒤 다시
  검증합니다. 수행한 명령·결과와 실행하지 못한 검사의 사유를 보고합니다. 전체 검증 범위와
  환경별 실행 절차는 [CI 워크플로와 커밋 전 검증](#ci-워크플로와-커밋-전-검증)을 따릅니다.

### 작성 형식

```typescript
suite('ModuleName Test Suite', () => {
    suite('Category', () => {
        test('should do something', () => {
            assert.strictEqual(result, expected);
        });
    });
});
```

- 테스트 파일: `src/test/<module>.test.ts`
- 프레임워크: Mocha + Node.js `assert`
- 테스트 설정: `.vscode-test.mjs`

실제 웹뷰 테스트는 창이 다른 창에 가려져도 Chromium의 배경 타이머·렌더링 제한 때문에 멈추지 않도록
테스트 호스트에서만 해당 제한을 해제합니다. 제품의 HTML·CSP·스크립트와 테스트 단언은 그대로 실행합니다.

AI 예약 통합 테스트는 별도 저장소의 컨트롤러를 생성하고 기본 활성화·설정 전환을 직접 검증합니다.
`.vscode-test.mjs`는 테스트 전용 사용자 프로필에서만 기본 확장의 예약 실행을 꺼 명령 중복을 막으며,
실제 사용자 설정이나 제품의 기본값은 변경하지 않습니다.

가짜 패널로 호스트의 타이머 동작을 검사할 때는 해당 타이머만 테스트용 시계로 진행시켜 시한 전후와
취소를 검증합니다. 실제 브라우저·프로세스 실행이나 정규식 watchdog의 시간 검증은 실제 시간으로 실행합니다.

### 플랫폼별 실행 테스트

특정 OS에서만 프로세스를 실행하는 테스트는 실행 파일 선택·인자 안전성처럼 순수 함수로 확인할 수
있는 조건을 다른 OS에서도 검사합니다. 실제 실행 테스트와 같은 fixture 데이터를 사용해야 하며,
별도의 안전한 입력을 복제해 검사하지 않습니다. 이렇게 하면 보안 정책이 바뀌어 기존 성공 입력이
거부될 때 macOS/Linux의 로컬 테스트에서도 발견할 수 있습니다.

실패 알림만으로 자식 프로세스의 실패 종료를 판정하지 않습니다. 실행 전에 거부되거나 실행 파일을
찾지 못해도 같은 알림이 나올 수 있으므로, 실제 실행 marker와 종료 코드를 확인합니다. 성공 대기는
실패 이벤트가 오면 즉시 끝내고, 시간 제한 안에서 실제 완료 신호를 기다립니다.

임시 Git 저장소의 정리는 `await fs.promises.rm(...)`으로 완료를 기다립니다. Windows의 읽기 전용
Git 객체를 처리하고 일시적인 파일 잠금만 제한적으로 재시도하며, 정리 실패를 경고로 숨기지 않습니다.
작은 테스트 저장소에서는 자동 GC를 꺼 백그라운드 프로세스의 파일 핸들이 정리를 방해하지 않게 합니다.

파일을 연속 변경하며 재조회 동작을 검증하는 테스트는 테스트마다 독립된 임시 워크스페이스를 사용합니다.
VS Code가 감시하는 공용 워크스페이스 파일과의 경합을 피하고, 종료 시 워크스페이스 API와 캐시를 복원합니다.

## Pull Requests

1. [기능 변경 검증 의무](#기능-변경-검증-의무) 준수 및 모든 테스트 통과 확인
2. 린팅 에러 없음 확인
3. 필요 시 문서 업데이트
4. 변경사항에 대한 명확한 설명 포함

## 커밋 메시지 형식

커밋 메시지 규칙(`[버전] 변경 설명`, 테스트/문서-only 예외 포함)은 [CLAUDE.md](CLAUDE.md#커밋-메시지)에서 관리합니다. 기여 시 해당 형식을 따라주세요.

## 다국어 메시지 (i18n)

사용자에게 보이는 모든 메시지는 `t(ko, en)`으로 감싸야 합니다. 적용 대상/제외/사용법 등 자세한 규칙은 [CLAUDE.md](CLAUDE.md#다국어-지원-i18n) "다국어 지원 (i18n)" 섹션에서 관리합니다.


## 실험적 기능 추가 가이드

API나 동작이 바뀔 수 있고 사용자 피드백이 필요한 기능만 experimental로 시작합니다. 버그 수정과 기존 기능의 작은 개선에는 사용하지 않습니다.

추가할 때:

1. `package.json`에 기본값이 `false`인 `taskhub.experimental.<name>.enabled` 설정을 추가하고, 사용자 노출 문구는 NLS 번들 양쪽에 넣습니다.
2. 조건부 뷰가 필요하면 `when: "config.taskhub.experimental.<name>.enabled"`를 사용합니다.
3. Provider는 `src/providers/`에 두고 `activate()`에서 설정을 확인해 등록합니다. TreeView가 아닌 기능도 동일한 게이트를 사용합니다.
4. [features.md §16](docs/features.md#16-experimental-features)에 활성화 방법·범위·한계를 문서화합니다.
5. 활성/비활성, 설정 토글, UI 노출과 핵심 동작을 테스트합니다.

안정화할 때는 Experimental 표기와 조건부 게이트를 제거하고, 설정 키를 바꾸는 경우 기존 사용자를 위한 마이그레이션을 제공합니다.
## npm overrides

보안 취약점 해결을 위해 다음 패키지에 override 적용 중:
- `minimatch`: mocha/eslint/vsce 내부 의존성 (11.0.1 미만의 globparts 서비스 거부 취약점)
- `diff`: mocha 내부 의존성
- `serialize-javascript`: mocha 내부 의존성 (RCE 취약점, 7.1.3 미만의 XSS 취약점)
- `glob`: mocha·test-cli 내부 의존성 (14.0.1 이하의 AbortSignal 취소 우회 취약점)

override 제거 전에 `npm audit`으로 취약점 상태 확인 필요.

VSIX 패키징 도구 `@vscode/vsce`는 `minimatch` 11의 named export API로 동작하는 버전으로 고정한다.
3.9.0처럼 callable default export를 요구하는 버전은 전역 override와 충돌하므로,
도구나 override 버전을 바꾸면 실제 VSIX 생성까지 검증한다.

### `@types/vscode` 잠금 정책

`engines.vscode`의 `^1.75.0`은 확장의 최소 런타임 호환 범위이고, 개발 시 사용하는 API 타입은
`package-lock.json`에서 `@types/vscode` 1.125.0으로 의도적으로 고정합니다. `package.json`의
`^1.75.0` 범위만으로는 이 버전이 고정되지 않으므로 재현 가능한 설치에는 `npm ci`를 사용합니다.

`npm install`이나 의존성 갱신으로 잠금 버전을 바꿀 때는 변경을 그대로 커밋하지 말고, 새로 허용된
API가 최소 지원 VS Code 1.75에서도 동작하는지 확인합니다. 최소 버전에 없는 API가 필요하면 런타임
기능 감지와 폴백을 함께 제공하고 해당 경로를 테스트합니다.

## 프로젝트 아키텍처

프로젝트 구조, 주요 컴포넌트, 데이터 구조에 대한 상세 설명은 [docs/architecture.md](docs/architecture.md)를 참조하세요.
