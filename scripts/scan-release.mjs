import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const local = join(root, '.local');
mkdirSync(local, { recursive: true });
if (realpathSync(local) !== local)
  throw new Error('Unexpected local release directory.');
const scan = mkdtempSync(join(local, 'release-scan-'));

try {
  const names = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    {
      cwd: root,
      encoding: 'utf8',
    },
  )
    .split('\0')
    .filter(Boolean);
  for (const name of new Set(names)) {
    const from = join(root, name);
    const path = relative(root, realpathSync(from));
    if (
      isAbsolute(path) ||
      path.startsWith('..' + sep) ||
      !lstatSync(from).isFile()
    ) {
      throw new Error(
        'The release contains a path outside the source tree or a non-regular file.',
      );
    }
    const to = join(scan, name);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }

  const scanner = process.env.GITLEAKS_PATH ?? 'gitleaks';
  execFileSync(scanner, ['dir', scan, '--no-banner', '--redact=100'], {
    cwd: root,
    stdio: 'inherit',
  });
} finally {
  const resolved = realpathSync(scan);
  if (resolved !== scan || dirname(resolved) !== local) {
    console.error(
      'Unexpected release scan path. The directory was left intact.',
    );
    process.exitCode = 1;
  } else {
    rmSync(resolved, { recursive: true, force: true });
  }
}
