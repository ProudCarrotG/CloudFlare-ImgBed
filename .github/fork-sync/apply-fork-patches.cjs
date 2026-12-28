#!/usr/bin/env node
'use strict';

/**
 * Re-apply fork-only customizations to .github/workflows/sync-upstream.yml.
 *
 * When upstream edits the sync workflow, a merge conflict is expected. This
 * script takes upstream's version (unmerged index stage 3, or a ref via --from)
 * and re-applies the minimal fork customizations:
 *
 *   1. pass UPSTREAM_SYNC_TOKEN to actions/checkout, so the push can update
 *      .github/workflows/* (GITHUB_TOKEN cannot) and triggers on: push deploys;
 *   2. remove the explicit "Trigger configured deployments" dispatch step,
 *      since a PAT push already triggers the on: push deploy workflows;
 *   3. install this conflict auto-resolver into the merge-failure branch so
 *      the next upstream edit is handled automatically again.
 *
 * Anything that does not match the expected upstream structure fails loudly.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const WORKFLOW = '.github/workflows/sync-upstream.yml';
const RESOLVER_MARKER = 'apply-fork-patches.cjs';
const TOKEN_VALUE = 'token: ${{ secrets.UPSTREAM_SYNC_TOKEN }}';

const RESOLVER_BLOCK = [
  '          if ! git merge --no-edit "$upstream_ref"; then',
  '            echo "Upstream merge failed; checking whether only sync-upstream.yml conflicted..."',
  '            # 仅冲突 sync-upstream.yml 时：取上游新版并重套 fork 补丁；其他文件冲突仍失败。',
  '            if [ "$(git diff --name-only --diff-filter=U)" = ".github/workflows/sync-upstream.yml" ] \\',
  '              && node .github/fork-sync/apply-fork-patches.cjs; then',
  '              git add .github/workflows/sync-upstream.yml',
  '              git commit --no-edit',
  '            else',
  '              echo "::error::Upstream merge failed; conflicts outside .github/workflows/sync-upstream.yml or patch reapply failed:"',
  '              git diff --name-only --diff-filter=U || true',
  '              git merge --abort || true',
  '              exit 1',
  '            fi',
  '          fi',
  '',
].join('\n');

class PatchError extends Error {}

function splitLines(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) || [];
}

function findStep(lines, name) {
  const needle = '- name: ' + name;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === needle) {
      let start = i;
      while (start > 0 && lines[start - 1].startsWith('      #')) start -= 1;
      let end = i + 1;
      while (end < lines.length && !lines[end].startsWith('      - ')) end += 1;
      return { start, end };
    }
  }
  return null;
}

function patchCheckout(text) {
  const lines = splitLines(text);
  const bounds = findStep(lines, 'Checkout target repo');
  if (!bounds) throw new PatchError("checkout step 'Checkout target repo' not found");

  const block = lines.slice(bounds.start, bounds.end);
  if (!block.some((line) => line.includes('actions/checkout@'))) {
    throw new PatchError('checkout step no longer uses actions/checkout');
  }
  if (block.some((line) => line.includes('UPSTREAM_SYNC_TOKEN'))) return text;

  const withLines = [];
  for (let i = bounds.start; i < bounds.end; i += 1) {
    if (lines[i].trim() === 'with:') withLines.push(i);
  }
  if (withLines.length !== 1) throw new PatchError("checkout step 'with:' block not found");

  let depthLine = -1;
  for (let i = withLines[0]; i < bounds.end; i += 1) {
    if (lines[i].trim().startsWith('fetch-depth:')) {
      depthLine = i;
      break;
    }
  }
  if (depthLine < 0) throw new PatchError("checkout step 'fetch-depth:' input not found");

  const indent = lines[depthLine].match(/^(\s*)/)[1];
  lines.splice(depthLine + 1, 0, indent + TOKEN_VALUE + '\n');
  return lines.join('');
}

function patchRemoveTrigger(text) {
  const lines = splitLines(text);
  const bounds = findStep(lines, 'Trigger configured deployments');
  if (!bounds) {
    if (text.includes('gh workflow run')) {
      throw new PatchError(
        "found 'gh workflow run' but the known deploy trigger step is gone"
      );
    }
    return text;
  }
  lines.splice(bounds.start, bounds.end - bounds.start);
  return lines.join('');
}

function patchMergeBlock(text) {
  if (text.includes(RESOLVER_MARKER)) return text;
  const lines = splitLines(text);
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^          if ! git merge --no-edit\b.*;\s*then\s*$/.test(lines[i])) {
      starts.push(i);
    }
  }
  if (starts.length !== 1) {
    throw new PatchError(
      'expected exactly one merge-failure block, found ' + starts.length
    );
  }
  const start = starts[0];
  let end = -1;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].replace(/\r?\n$/, '') === '          fi') {
      end = i;
      break;
    }
  }
  if (end < 0) throw new PatchError("closing 'fi' for the merge-failure block not found");

  lines.splice(start, end - start + 1, RESOLVER_BLOCK);
  return lines.join('');
}

function validate(text) {
  const problems = [];
  if (!text.includes(TOKEN_VALUE)) problems.push('PAT token input missing');
  if (!text.includes(RESOLVER_MARKER)) problems.push('conflict auto-resolver missing');
  if (!text.includes('git push origin HEAD:main')) {
    problems.push("'git push origin HEAD:main' missing");
  }
  if (text.includes('gh workflow run')) {
    problems.push("explicit 'gh workflow run' deploy dispatch still present");
  }
  if (/^(<<<<<<< |=======$|>>>>>>> )/m.test(text)) {
    problems.push('conflict markers still present');
  }
  if (problems.length > 0) throw new PatchError(problems.join('; '));
}

function transform(text) {
  let result = text.replace(/\r\n/g, '\n');
  result = patchCheckout(result);
  result = patchRemoveTrigger(result);
  result = patchMergeBlock(result);
  validate(result);
  return result;
}

function gitShow(spec) {
  try {
    return execFileSync('git', ['show', spec], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = String((error.stderr || error.message || '')).trim();
    throw new PatchError('git show ' + spec + ' failed: ' + detail);
  }
}

function parseArgs(argv) {
  const options = { out: WORKFLOW, from: null, stdin: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--from') {
      i += 1;
      if (i >= argv.length) throw new PatchError('--from requires a ref');
      options.from = argv[i];
    } else if (arg === '--out') {
      i += 1;
      if (i >= argv.length) throw new PatchError('--out requires a path');
      options.out = argv[i];
    } else if (arg === '--stdin') {
      options.stdin = true;
    } else {
      throw new PatchError('unknown argument: ' + arg);
    }
  }
  return options;
}

function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    let source;
    if (options.stdin) {
      source = fs.readFileSync(0, 'utf8');
    } else if (options.from) {
      source = gitShow(options.from + ':' + WORKFLOW);
    } else {
      source = gitShow(':3:' + WORKFLOW);
    }
    const patched = transform(source);
    const outPath = path.resolve(options.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, patched, { encoding: 'utf8' });
    console.log('Patched ' + options.out + ' from upstream version');
    return 0;
  } catch (error) {
    if (error instanceof PatchError) {
      console.error('ERROR: ' + error.message);
      return 1;
    }
    throw error;
  }
}

if (require.main === module) {
  process.exitCode = main();
}
