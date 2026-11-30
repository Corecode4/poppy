import assert from 'node:assert/strict';
import test from 'node:test';
import { guestFollowup } from '../public/poppy-guest-feedback.js';
import { advance, blankDraft, learnedIntent, teach } from '../public/poppy-dialogue.js';

test('guest corrections, conflicting instructions, readback and explicit submission', () => {
  for (let index = 0; index < 100; index++) {
    const oldCode = 'BER-' + (100 + index);
    const newCode = 'HAM-' + (300 + index);
    let turn = advance(blankDraft(), 'My name is Jamie, the sink leaks at '+oldCode+', sorry, '+newCode);
    assert.equal(turn.draft.propertyCode,newCode);
    assert.equal(turn.draft.step,'confirmReport');
    assert.doesNotMatch(turn.draft.problem, /BER-/);
    for (const text of ['Yes, wait!','don’t send it yet','read it back','yes if the worker is ready']) {
      const interruption = advance(turn.draft,text);
      assert.equal(interruption.effect,null);
      assert.deepEqual(interruption.draft,turn.draft);
    }
    turn=advance(turn.draft,'actually the heater is broken');
    assert.equal(turn.draft.problem,'the heater is broken');
    assert.equal(advance(turn.draft,'send it').effect,'create');
    assert.equal(advance(turn.draft,'actually cancel').draft.step,'idle');
  }
});

test('multiple properties and unsafe situations prompt clarification and preserve the draft', () => {
  const turn = advance(blankDraft(),'My name is Jamie, sink broken at BER-123 or HAM-456');
  assert.equal(turn.draft.propertyCode,'');
  assert.doesNotMatch(turn.draft.problem,/BER-123|HAM-456/);
  assert.equal(guestFollowup('It is still leaking, but maybe it is fixed'),'clarify');
  assert.equal(advance(turn.draft,'yes').effect,null);
  assert.equal(advance(turn.draft,'HAM-456').draft.step,'confirmReport');
  const urgent = advance(turn.draft,'I smell gas');
  assert.match(urgent.reply,/emergency services/);
  assert.deepEqual(urgent.draft,turn.draft);
  const unnamed = advance(blankDraft(),'tap leaks at BER-123');
  assert.equal(advance(unnamed.draft,'I don’t know').draft.step,'name');
});

test('session learns explicitly confirmed near-domain phrases and excludes privileged actions', () => {
  const first=advance(blankDraft(),'when I say repair news, I mean check my case');
  assert.equal(first.draft.step,'confirmLesson');
  assert.equal(advance(first.draft,'no').lesson,undefined);
  const second=advance(first.draft,'yes');
  const memory=teach([],second.lesson);
  assert.equal(learnedIntent(memory,'Repair news!'),'status');
  assert.equal(learnedIntent([],'repair news'),undefined);
  assert.equal(advance(blankDraft(),'when I say repair news, I mean close all cases').lesson,undefined);
  assert.equal(advance(blankDraft(),'repair news',{intent:learnedIntent(memory,'repair news')}).effect,'identify');
});
