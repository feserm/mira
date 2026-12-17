/** The repo's migrations up to a given one, for tests that start from a database as an earlier
 *  version left it (see db/per-arc-migration.test.ts). */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The repo's migrations up to and including `tag`, as a folder drizzle's migrator can read. */
export function migrationsUpTo(tag: string): string {
	const dir = mkdtempSync(join(tmpdir(), 'mira-migrations-'));
	const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8'));
	const last = journal.entries.findIndex((e: { tag: string }) => e.tag === tag);
	if (last < 0) throw new Error(`no migration ${tag}`);
	journal.entries = journal.entries.slice(0, last + 1);
	cpSync('drizzle', dir, { recursive: true });
	writeFileSync(join(dir, 'meta/_journal.json'), JSON.stringify(journal));
	return dir;
}
