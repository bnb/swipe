// Gives each test run its own temp folder, and fails the run if a test leaves anything in it. Tests
// make their folders with mkdtemp under os.tmpdir(), which reads TMPDIR, so every one lands here.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup(): () => void {
	const root = mkdtempSync(join(tmpdir(), 'swipe-test-run-'));
	process.env.TMPDIR = root;
	return () => {
		const left = readdirSync(root);
		rmSync(root, { recursive: true, force: true });
		if (left.length > 0) throw new Error(`Tests left temp folders behind: ${left.join(', ')}`);
	};
}
