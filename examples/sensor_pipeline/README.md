# 센서 이미지 파이프라인 예제

Python 3 표준 라이브러리로 센서 프레임 바이너리를 생성하고, CRC32·SHA-256을 검증한 뒤 TaskHub 내장 ZIP 태스크로 압축합니다. 펌웨어 컴파일러 없이 실행할 수 있는 데모입니다.

## VS Code에서 시작

액션이 없는 워크스페이스의 Actions 패널에서 **센서 예제로 시작**을 누르거나, 명령 팔레트에서 **TaskHub: 센서 예제로 시작**을 실행합니다. 이 폴더의 파일을 워크스페이스의 `examples/sensor_pipeline/`에 복사하고 [actions.json](actions.json)의 액션을 `.vscode/actions.json`에 병합한 뒤 실행 미리보기를 엽니다. 기존 파일 처리와 Python 확인은 [센서 예제로 시작](../../docs/features.md#센서-예제로-시작)을 참조하세요.

이 저장소를 워크스페이스로 열었다면 [actions.json](actions.json)의 배열 항목을 `.vscode/actions.json` 배열에 직접 병합해도 됩니다. Windows는 `python`, macOS·Linux는 `python3`를 사용하며 필요하면 `command`를 수정합니다.

결과는 이 폴더의 `build/`에 저장됩니다. 태스크 필드 설명은 [actions.json 작성 가이드](../../docs/actions.md)를 참조하세요.

## CLI에서 실행

위 방법으로 예제를 넣은 워크스페이스 폴더에서 [Standalone CLI](../../docs/features.md#standalone-cli)로 같은 액션을 실행합니다. ID가 `sensor.release-2`처럼 바뀌었다면 그 ID를 씁니다.

```sh
taskhub preview sensor.release --workspace .
taskhub run sensor.release --workspace . --trust --capture-output
taskhub history --workspace .
```

실행 기록은 신뢰한 워크스페이스의 VS Code History에 `CLI` 배지와 함께 나타나며, 클릭하면 실행 보고서가 열립니다.
