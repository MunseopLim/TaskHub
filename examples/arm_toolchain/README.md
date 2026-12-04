# ARM toolchain ELF 분석 예제

GNU Arm toolchain의 `arm-none-eabi-size`·`nm`·`addr2line`·`objdump`를 실행하는 액션입니다. TaskHub는 toolchain을 설치하지 않습니다.

| 파일 | toolchain을 찾는 방법 | 액션 ID |
| --- | --- | --- |
| [actions.json](actions.json) | VS Code가 받은 `PATH` | `arm.size`, `arm.nm.sizeSort`, `arm.addr2line`, `arm.objdump.range` |
| [actions.absolute.json](actions.absolute.json) | `command`에 적은 OS별 절대경로 | 위 ID의 `arm.` 뒤에 `abs.`를 붙인 이름 |

1. 쓸 파일의 배열 항목을 프로젝트의 `.vscode/actions.json` 배열에 병합합니다. 두 파일의 ID가 달라 함께 넣어도 됩니다.
2. 절대경로 형태를 쓰면 `command`의 경로를 실제 설치 위치로 바꿉니다.
3. TaskHub Actions에서 액션을 실행하고 ELF와 주소를 고릅니다. 결과는 터미널에 출력됩니다.

각 액션의 인자, 주소 형식, 출력 확인 방법은 [ARM toolchain으로 ELF 분석](../../docs/actions.md#arm-toolchain으로-elf-분석)을 참조하세요.
