import fs from 'node:fs';

/**
 * Make a link from `at` to `target`, by whichever mechanism this platform
 * allows without elevation — and report whether anything worked.
 *
 * ── Why this tries more than one kind ──────────────────────────────────
 *
 * A symbolic link needs a privilege that is **not** granted by default on the
 * platform with drive letters, so a test that could only make one of those
 * would skip exactly where the guards under test matter most. A **junction**
 * needs no privilege at all, and it is not a lesser substitute: a junction is
 * the mechanism behind the real cases these guards exist for — a package
 * manager's linked dependency, a cloud-sync folder, a redirected profile
 * directory. `realpathSync.native` resolves both identically, which is
 * usually the property under test.
 *
 * A junction links only a directory, so a file-level link falls back to a
 * symbolic link and reports failure if that is refused. The directory cases
 * run everywhere; a file-level case that reports failure **skips with a stated
 * reason** rather than passing quietly — a skipped escape test is not a passing
 * escape test.
 */
export function linkTo(target: string, at: string, kind: 'dir' | 'file'): boolean {
  // A junction first for a directory: no elevation, and it is the shape the
  // accidental real-world escapes actually take.
  const attempts: fs.symlink.Type[] = kind === 'dir' ? ['junction', 'dir'] : ['file'];
  for (const type of attempts) {
    try {
      fs.symlinkSync(target, at, type);
      return true;
    } catch {
      continue;
    }
  }
  return false;
}
