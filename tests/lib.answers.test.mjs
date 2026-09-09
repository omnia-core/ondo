// Answer-pool parsing and the containment rules that stop an answer leaking by
// spelling. These rules are the difference between a fair puzzle and one where
// guessing 자동차산업 reads the answer off the screen, so they are worth pinning
// down precisely.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseAnswerFile, resolveAnswers } from '../lib/answers.mjs';

describe('parseAnswerFile', () => {
  test('keeps one word per line', () => {
    assert.deepEqual(parseAnswerFile('고양이\n바다\n김치'), ['고양이', '바다', '김치']);
  });

  test('drops comments, blank lines, and surrounding whitespace', () => {
    const text = '# 동물\n고양이\n\n  바다  \n#김치\n\t\n학교\n';
    assert.deepEqual(parseAnswerFile(text), ['고양이', '바다', '학교']);
  });

  test('an inline # is not a comment marker — only a leading one', () => {
    assert.deepEqual(parseAnswerFile('고양이 # 동물'), ['고양이 # 동물']);
  });

  test('empty input yields an empty list', () => {
    assert.deepEqual(parseAnswerFile(''), []);
    assert.deepEqual(parseAnswerFile('\n\n# only comments\n'), []);
  });
});

describe('resolveAnswers', () => {
  test('keeps the shorter word when one answer contains another', () => {
    const { answers, dropped } = resolveAnswers(['지하철역', '지하철']);
    assert.deepEqual(answers, ['지하철']);
    assert.deepEqual(dropped, [{ dropped: '지하철역', because: '지하철' }]);
  });

  test('resolves regardless of the order the pair appears in the file', () => {
    const a = resolveAnswers(['지하철', '지하철역']);
    const b = resolveAnswers(['지하철역', '지하철']);
    assert.deepEqual(a.answers, b.answers);
  });

  test('preserves file order for the words it keeps', () => {
    // File order is the play order, so a published puzzle number must not shift
    // just because an unrelated word was dropped.
    const { answers } = resolveAnswers(['김치', '지하철역', '고양이', '지하철', '바다']);
    assert.deepEqual(answers, ['김치', '고양이', '지하철', '바다']);
  });

  test('deduplicates', () => {
    const { answers } = resolveAnswers(['김치', '바다', '김치']);
    assert.deepEqual(answers, ['김치', '바다']);
  });

  test('detects containment in the middle and at the start', () => {
    assert.deepEqual(resolveAnswers(['나무', '소나무']).answers, ['나무']);
    assert.deepEqual(resolveAnswers(['경찰', '경찰서']).answers, ['경찰']);
  });

  test('unrelated words are all kept', () => {
    const list = ['고양이', '바다', '김치', '학교'];
    assert.deepEqual(resolveAnswers(list).answers, list);
  });

  test('is deterministic across runs for same-length collisions', () => {
    const list = ['가나', '나가', '다라', '라다'];
    assert.deepEqual(resolveAnswers(list).answers, resolveAnswers(list).answers);
  });
});
