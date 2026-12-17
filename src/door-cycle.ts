import type { DoorModel } from './config.ts';

export const DoorState = {
  CLOSED: 'CLOSED',
  OPENING: 'OPENING',
  OPEN: 'OPEN',
  CLOSING: 'CLOSING',
  STOP_UP: 'STOP_UP',
  STOP_DOWN: 'STOP_DOWN',
} as const;
export type DoorState = (typeof DoorState)[keyof typeof DoorState];

export type Target = 'open' | 'closed';

const { CLOSED, OPENING, OPEN, CLOSING, STOP_UP, STOP_DOWN } = DoorState;

/** Where one button press on a single-button opener takes the door. */
export function nextState(model: DoorModel, s: DoorState | null): DoorState {
  if (model === 'reverse') {
    return s === CLOSED || s === CLOSING || s === STOP_DOWN ? OPENING : CLOSING;
  }
  if (s === CLOSED || s === STOP_DOWN) return OPENING;
  if (s === OPENING) return STOP_UP;
  if (s === CLOSING) return STOP_DOWN;
  return CLOSING; // OPEN, STOP_UP
}

/** Presses needed until the door is at, or heading to, the target. */
export function pulsesNeeded(model: DoorModel, state: DoorState | null, target: Target): number {
  let s = state;
  for (let n = 0; n < 4; n++) {
    if (target === 'open' && (s === OPENING || s === OPEN)) return n;
    if (target === 'closed' && (s === CLOSING || s === CLOSED)) return n;
    s = nextState(model, s);
  }
  return 0;
}
