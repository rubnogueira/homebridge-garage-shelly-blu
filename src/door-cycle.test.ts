import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DoorState, nextState, pulsesNeeded } from './door-cycle.ts';

const { CLOSED, OPENING, OPEN, CLOSING, STOP_UP, STOP_DOWN } = DoorState;

test('stop model cycles open > stop > close > stop', () => {
  assert.equal(nextState('stop', CLOSED), OPENING);
  assert.equal(nextState('stop', OPENING), STOP_UP);
  assert.equal(nextState('stop', STOP_UP), CLOSING);
  assert.equal(nextState('stop', OPEN), CLOSING);
  assert.equal(nextState('stop', CLOSING), STOP_DOWN);
  assert.equal(nextState('stop', STOP_DOWN), OPENING);
});

test('reverse model flips direction', () => {
  assert.equal(nextState('reverse', CLOSING), OPENING);
  assert.equal(nextState('reverse', OPENING), CLOSING);
  assert.equal(nextState('reverse', STOP_UP), CLOSING);
});

test('pulsesNeeded', () => {
  assert.equal(pulsesNeeded('stop', CLOSED, 'open'), 1);
  assert.equal(pulsesNeeded('stop', OPEN, 'open'), 0);
  assert.equal(pulsesNeeded('stop', OPENING, 'closed'), 2);
  assert.equal(pulsesNeeded('stop', CLOSING, 'open'), 2);
  assert.equal(pulsesNeeded('reverse', CLOSING, 'open'), 1);
});
