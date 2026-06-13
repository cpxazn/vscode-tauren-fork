import * as assert from 'assert';
import { liveAgentChangesInternals } from '../../diff/liveAgentChangesController';

suite('Live agent changes controller', () => {
  test('computes multiple line hunks', () => {
    const hunks = liveAgentChangesInternals.computeLineHunks('a\nb\nc\nd', 'a\nB\nc\nD');

    assert.deepStrictEqual(hunks, [
      { originalStart: 1, originalEnd: 2, modifiedStart: 1, modifiedEnd: 2 },
      { originalStart: 3, originalEnd: 4, modifiedStart: 3, modifiedEnd: 4 }
    ]);
  });

  test('keeps one hunk by updating the original baseline', () => {
    const original = 'a\nb\nc\nd';
    const modified = 'a\nB\nc\nD';
    const hunks = liveAgentChangesInternals.computeLineHunks(original, modified);
    const newBaseline = liveAgentChangesInternals.applyHunkToOriginalBaseline(original, modified, hunks[0]);

    assert.strictEqual(newBaseline, 'a\nB\nc\nd');
    assert.deepStrictEqual(liveAgentChangesInternals.computeLineHunks(newBaseline, modified), [
      { originalStart: 3, originalEnd: 4, modifiedStart: 3, modifiedEnd: 4 }
    ]);
  });

  test('discards one hunk from modified content', () => {
    const original = 'a\nb\nc\nd';
    const modified = 'a\nB\nc\nD';
    const hunks = liveAgentChangesInternals.computeLineHunks(original, modified);
    const reverted = liveAgentChangesInternals.discardHunkFromModifiedContent(original, modified, hunks[0]);

    assert.strictEqual(reverted, 'a\nb\nc\nD');
  });

  test('detects stale hunk identities', () => {
    assert.strictEqual(
      liveAgentChangesInternals.isStaleHunk(
        { originalStart: 1, originalEnd: 2, modifiedStart: 1, modifiedEnd: 2 },
        { originalStart: 1, originalEnd: 2, modifiedStart: 1, modifiedEnd: 2 }
      ),
      false
    );
    assert.strictEqual(
      liveAgentChangesInternals.isStaleHunk(
        { originalStart: 1, originalEnd: 2, modifiedStart: 1, modifiedEnd: 2 },
        { originalStart: 2, originalEnd: 3, modifiedStart: 2, modifiedEnd: 3 }
      ),
      true
    );
  });
});
