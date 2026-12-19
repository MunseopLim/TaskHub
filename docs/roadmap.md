# TaskHub 기능 로드맵

이 문서는 **아직 구현되지 않은 기능과 기술 부채**만 추적합니다. 이미 배포된 기능은
[CHANGELOG.md](../CHANGELOG.md), 현재 사용법은 [features.md](./features.md)를 참조하세요.

TaskHub는 VS Code의 편집·검색·정의 이동·프로젝트 설정을 대체하지 않습니다. VS Code와 ARM
toolchain이 이미 제공하는 기능을 연결하고, 반복 작업과 임베디드 분석에서 자주 생기는 작은 불편을
줄이는 데 집중합니다.

특히 프로젝트별로 같은 이름의 소스·레지스터 헤더를 유지하고 선택한 원본을 공용 경로로 복사해
빌드할 때, TaskHub의 Hover와 소스 이동이 다른 프로젝트 정의를 조용히 선택하지 않도록 합니다.

## 제품 원칙

- VS Code의 기본 검색, F12/Peek, C/C++ 확장의 IntelliSense를 우선 사용합니다.
- ARM toolchain 명령으로 해결할 수 있는 작업은 먼저 Action 예제로 제공합니다.
- 사용자 설정이나 프로젝트 파일을 자동으로 바꾸지 않는 읽기 전용 기능을 우선합니다.
- 내부 리팩터링이나 추측성 호환 기능은 사용자 결과가 확정된 뒤 구현 항목으로 올립니다.
- 실제 사용자 사례 또는 재현 fixture가 없는 큰 기능은 활성 로드맵에 두지 않습니다.

## 남은 확인 (0.9.18 기준)

0.9.4 검토에서 정한 Memory Map 용량 출처·바이트 범위 보기, CLI·MCP 실행 기록과 보고서에서 산출물 열기,
대표 예제 시작, CLI·MCP 입력 사전 점검, 선호 소스 루트·빌드 복사본 이동은 0.9.11~0.9.16에서 구현했고,
ARM toolchain Action 예제는 같은 시기에 [예제](../examples/arm_toolchain/README.md)와 문서로 추가했습니다.
다음은 자동 테스트로 대신할 수 없어 남은 확인입니다.

- **배포본 흐름**: 배포할 VSIX를 빈 VS Code 프로필에 설치해 Actions 빈 화면의 **센서 예제로 시작** →
  미리보기 → 실행 → 실행 보고서를 확인합니다. Python이 없는 환경(Windows Store 별칭만 있는 상태 포함)의
  안내도 확인합니다. [센서 예제로 시작](features.md#센서-예제로-시작)
- **ELF 검증 사례**: 작은 ARM ELF를 만드는 검증 사례를 추가해 독립 CLI 실행 → VS Code History → 보고서 →
  Memory Map을 따라가며 용량 출처를 확인합니다. 센서 예제는 ELF를 만들지 않으므로 별도 fixture가 필요합니다.
- **설치된 확장으로 MCP 사용**: 빈 VS Code 프로필에 VSIX만 설치한 상태에서 설정 복사 → MCP 클라이언트의
  `list_actions`·`run_action`·`start_action` → 확장 업데이트 뒤 재실행을 Windows·Linux에서 확인합니다.
  Windows는 VS Code 업데이트 뒤에도 실행 파일 위치가 유지되는지, PowerShell에서 붙여 넣은
  `claude mcp add`·`codex mcp add`가 `--` 뒤 인자를 그대로 넘기는지 확인합니다.
  [설치된 확장으로 사용](features.md#설치된-확장으로-사용)
- **선호 소스 루트**: clangd나 C/C++ 확장이 있는 대표 다중 정의 프로젝트에서 선택 전후의 실제 후보 수와
  Hover 해석 결과를 확인합니다. [선호 소스 루트와 빌드 복사본](features.md#157-선호-소스-루트와-빌드-복사본)

### 후속 후보

- JSON Editor에서 행 드래그 핸들을 오래 누른 뒤 끌면, 편집 중 셀의 지연 확정이 먼저 표를 다시 그려
  드래그가 시작되지 않을 수 있습니다. 셀 blur 뒤 지연 확정 구조를 함께 검토합니다.

## 실제 요청이 확인되면 재검토

- 현재 열린 Memory Map의 단일 주소 찾기: `addr2line` Action 사용 빈도가 충분할 때 검토합니다.
- 빌드 간 Memory Map 비교: 기존 Full Dump와 VS Code Diff로 부족한 사례가 쌓일 때 region 합계부터
  검토합니다.
- 압축 DWARF, DWARF64, `DW_FORM_strx*`, supplementary object: 실제 실패 ELF와 회귀 fixture가 확보된
  형식만 각각 독립적으로 검토합니다.
- 실행 중인 VS Code를 MCP 서버로 사용 (2026-11-28 검토): 확장의 실행기를 그대로 써 터미널·선택 텍스트처럼
  CLI가 거부하는 VS Code 전용 단계와 History 기록까지 지원할 수 있습니다. 대신 VS Code가 켜져 있을 때만
  동작하고, 여러 창 사이의 요청 전달과 로컬 접속 인증을 새로 설계해야 합니다. VS Code의 MCP 서버 등록 API는
  VS Code 안의 채팅에만 쓰여 외부 MCP 클라이언트에는 도움이 되지 않습니다. VS Code 전용 단계를 MCP로 실행해야
  하는 실제 요청이 확인되면 [설치된 확장으로 사용](features.md#설치된-확장으로-사용)하는 방식과 비교해 검토합니다.

## 범위 밖

- 자체 C/C++ parser, header indexer, language server 또는 기본 F12 대체
- Active Build Context, Build Set, compile DB·Listing 결합 및 Index Doctor
- 범용 source mirror/sync 엔진과 `stageSources` 태스크
- `search.exclude`나 C/C++ `browse.path`를 바꾸는 Focus Mode
- CMSIS-SVD 전체 정규화·탐색기와 별도 Register 데이터베이스
- debugger를 통한 live register 읽기·쓰기와 완전한 HardFault 분석기
- 자체 semantic Memory Map diff·회귀 gate
- 벤더별 flash/debug adapter와 범용 visual workflow node editor

## 실행 모듈의 기술 부채

0.9.17에서 `shell`·`command` 태스크의 프로세스 실행·출력 수집·중지·시간 제한 처리를
[taskProcess.ts](../src/taskProcess.ts)로 옮기고 `executeSingleTask`·`prepareTaskExecution`의 `any` 경계를
스키마 기반 타입으로 좁혔습니다. 환경 병합과 시스템 셸 경로는 `processEnvironment.ts`에 있습니다. 남은 단계는
실행 결과를 바꾸지 않는 별도 리팩터링으로, 기존 export와 실행 경로·실행 동등성 테스트를 유지하며 진행합니다.

- VS Code Task 경로(`prepareTaskExecution`·`createShellExecution`·`executeStreamedTask`와 실행 중 Task 목록)를
  `extension.ts`에서 분리하고, Stop All이 보는 실행 목록을 하나로 합칩니다.
- 대화형 태스크 핸들러와 입력 기억 함수에 남은 `any`를 스키마 타입으로 좁힙니다.
- `executeSingleTask`의 태스크 종류별 분기를 핸들러 단위로 나눕니다.
