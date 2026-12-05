'use strict';

/**
 * 주간 리뷰 PR(claude/weekly-review/*)의 자동 병합 여부를 정한다.
 * .github/workflows/weekly-review-auto-merge.yml 이 base 브랜치에서 실행한다.
 *
 * 입력(stdin): `gh api --paginate repos/{repo}/pulls/{n}/files --jq '.[]'` 의 출력.
 *   한 줄에 파일 객체 하나(filename, status, previous_filename?).
 * 인자: --changed-files <PR의 changed_files> --draft <true|false>
 * 출력(stdout): {"autoMerge": boolean, "reasons": string[], "outside": string[]}
 */

/** 저장소 루트의 문서 중 작업 규칙을 담아 사람이 봐야 하는 파일. */
const RULE_DOCUMENTS = new Set(['CHANGELOG.md', 'CLAUDE.md', 'AGENTS.md', 'CONTRIBUTING.md']);

/** 문서·테스트로 보고 자동 병합을 허용하는 경로인가. */
function isLowRiskPath(filePath) {
    if (typeof filePath !== 'string' || filePath === '') {
        return false;
    }
    if (filePath.startsWith('docs/') || filePath.startsWith('src/test/')) {
        return true;
    }
    return /^[^/]+\.md$/.test(filePath) && !RULE_DOCUMENTS.has(filePath);
}

/**
 * @param {Array<{filename: string, previous_filename?: string}>} files
 * @param {{changedFiles: number, draft: boolean}} pr
 */
function decide(files, pr) {
    const reasons = [];
    const outside = [];
    if (pr.draft) {
        reasons.push('draft PR');
    }
    if (files.length === 0) {
        reasons.push('no changed files listed');
    }
    if (files.length !== pr.changedFiles) {
        reasons.push(`listed ${files.length} of ${pr.changedFiles} changed files`);
    }
    for (const file of files) {
        // 이름 변경은 새 이름만 보면 src/x.ts → docs/x.md 처럼 제품 파일이 빠지는 것을 놓친다.
        for (const filePath of [file.filename, file.previous_filename]) {
            if (filePath !== undefined && filePath !== null && !isLowRiskPath(filePath) && !outside.includes(filePath)) {
                outside.push(filePath);
            }
        }
    }
    if (outside.length > 0) {
        reasons.push(`${outside.length} path(s) outside docs and tests`);
    }
    return { autoMerge: reasons.length === 0, reasons, outside };
}

function parseLines(text) {
    return text.split(/\r?\n/).filter(line => line.trim() !== '').map(line => JSON.parse(line));
}

function main(argv, input) {
    const value = name => {
        const index = argv.indexOf(name);
        if (index < 0 || index + 1 >= argv.length) {
            throw new Error(`missing ${name}`);
        }
        return argv[index + 1];
    };
    const changedFiles = Number(value('--changed-files'));
    if (!Number.isInteger(changedFiles) || changedFiles < 0) {
        throw new Error('--changed-files must be a non-negative integer');
    }
    return decide(parseLines(input), { changedFiles, draft: value('--draft') === 'true' });
}

if (require.main === module) {
    const result = main(process.argv.slice(2), require('node:fs').readFileSync(0, 'utf8'));
    process.stdout.write(`${JSON.stringify(result)}\n`);
}

module.exports = { decide, isLowRiskPath, main, RULE_DOCUMENTS };
