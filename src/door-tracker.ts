import type { Config, Log } from './config.ts';
import { DoorState, nextState, pulsesNeeded, type Target } from './door-cycle.ts';

const { CLOSED, OPENING, OPEN, CLOSING } = DoorState;

/**
 * Tracks where the door is from relay presses and the BLU door sensor.
 *
 *   - every relay press advances the opener's cycle
 *   - sensor "closed" is the final answer -> CLOSED immediately
 *   - sensor "open" while CLOSED (no press seen) -> OPENING (remote / wall button)
 *   - after any press, a stale "closed" reading is ignored until the sensor
 *     reports again or startGraceSec passes
 *   - with no top sensor, the position is estimated from openSec/closeSec
 *     (works from any mid-way position); OPENING becomes OPEN when it reaches the top
 */
export class DoorTracker {
  state: DoorState | null = null;

  private pos: number | null = null; // estimated position 0 = closed .. 1 = open
  private moveDir = 0; // +1 up, -1 down, 0 still
  private moveStart = 0;
  private lastSensorOpen: boolean | null = null;
  private lastSensorChange = 0; // when the sensor value last CHANGED (ms)
  private pulseTime = 0;
  private closeOverdue = false; // close time ran out while the Shelly link was stale
  private travelTimer: NodeJS.Timeout | undefined;
  private closeCheckTimer: NodeJS.Timeout | undefined;

  private readonly cfg: Config;
  private readonly log: Log;
  private readonly linkFresh: () => boolean;
  private readonly onChange: () => void;

  constructor(cfg: Config, log: Log, linkFresh: () => boolean, onChange: () => void) {
    this.cfg = cfg;
    this.log = log;
    this.linkFresh = linkFresh;
    this.onChange = onChange;
  }

  pulsesNeeded(target: Target): number {
    return pulsesNeeded(this.cfg.model, this.state, target);
  }

  /** One button press happened -> move the opener's cycle on. */
  advance(): void {
    this.pulseTime = Date.now();
    this.setState(nextState(this.cfg.model, this.state));
  }

  /**
   * Only a CHANGE of the sensor value counts as news. BLU sensors re-send their
   * current value now and then; a repeated "closed" right after an Open press
   * must not be taken as "the door closed again".
   */
  applySensor(isOpen: boolean): void {
    if (this.lastSensorOpen !== null && isOpen !== this.lastSensorOpen) {
      this.lastSensorChange = Date.now();
      this.log.debug(`sensor changed: ${isOpen ? 'open' : 'closed'}`);
    }
    this.lastSensorOpen = isOpen;

    if (!isOpen) {
      if (this.state === CLOSED) return;
      const changedSincePress = this.lastSensorChange > this.pulseTime;
      const inGrace = Date.now() - this.pulseTime < this.cfg.startGraceSec * 1000;
      this.updatePos();
      const estimatedDown = this.state === CLOSING && this.pos !== null && this.pos <= 0.02;
      // right after a press the sensor may still read "closed" from before:
      // ignore that until it changes (or the grace time runs out)
      if (!changedSincePress && inGrace && !estimatedDown) {
        this.log.debug(`ignoring unchanged "closed" reading (state ${this.state})`);
        return;
      }
      this.log.info('Sensor reports closed');
      this.setState(CLOSED); // closed sensor = final answer
      return;
    }

    if (this.state === null) this.setState(OPEN);
    else if (this.state === CLOSING && this.closeOverdue) {
      this.log.warn(
        'Fresh reading after an overdue close: sensor still open -> assuming it reversed (OPEN)',
      );
      this.setState(OPEN);
    } else if (this.state === CLOSED) {
      // moved without a Shelly press (remote/wall button, or a missed notification)
      this.setState(OPENING);
    }
  }

  clearTimers(): void {
    clearTimeout(this.travelTimer);
    clearTimeout(this.closeCheckTimer);
    this.travelTimer = undefined;
    this.closeCheckTimer = undefined;
  }

  /** Integrate movement since the last update into the position estimate. */
  private updatePos(): void {
    const now = Date.now();
    if (this.moveDir !== 0 && this.pos !== null) {
      const secs = (now - this.moveStart) / 1000;
      const full = this.moveDir > 0 ? this.cfg.openSec : this.cfg.closeSec;
      this.pos = Math.min(1, Math.max(0, this.pos + this.moveDir * (secs / full)));
    }
    this.moveStart = now;
  }

  private setState(s: DoorState): void {
    if (s === this.state) return;
    this.updatePos();
    const prev = this.state;
    this.state = s;
    this.clearTimers();
    this.closeOverdue = false;

    const pos = s === CLOSED ? 0 : s === OPEN ? 1 : (this.pos ?? (s === OPENING ? 0 : 1));
    this.pos = pos;
    this.moveDir = s === OPENING ? 1 : s === CLOSING ? -1 : 0;
    this.moveStart = Date.now();

    if (s === OPENING) {
      this.travelTimer = setTimeout(
        () => {
          this.travelTimer = undefined;
          this.log.debug('estimated position reached the top -> OPEN');
          this.setState(OPEN);
        },
        (1 - pos) * this.cfg.openSec * 1000,
      );
    } else if (s === CLOSING) {
      this.startCloseTimers(pos);
    }

    this.log.info(`${prev || 'UNKNOWN'} -> ${s} (position ~${Math.round(pos * 100)}%)`);
    this.onChange();
  }

  private startCloseTimers(pos: number): void {
    // whichever comes first: the sensor reporting closed (applySensor), or
    // the expected close time passing while the sensor reads closed
    this.closeCheckTimer = setTimeout(
      () => {
        this.closeCheckTimer = undefined;
        if (this.state === CLOSING && this.lastSensorOpen === false && this.linkFresh()) {
          this.log.info('Close time reached and the sensor reads closed -> CLOSED');
          this.setState(CLOSED);
        }
      },
      (pos * this.cfg.closeSec + 2) * 1000,
    );

    // last resort: full close time + margin
    this.travelTimer = setTimeout(
      () => {
        this.travelTimer = undefined;
        if (!this.linkFresh()) {
          // no fresh word from the Shelly: don't guess - decide on the next sensor reading
          this.log.warn(
            'Close time passed but the Shelly link is stale - waiting for a fresh sensor reading',
          );
          this.closeOverdue = true;
          return;
        }
        if (this.lastSensorOpen === false) {
          this.log.info('Close time passed and the sensor reads closed -> CLOSED');
          this.setState(CLOSED);
        } else {
          this.log.warn(
            'Closing took longer than expected and the sensor still reads open -> assuming it reversed (OPEN)',
          );
          this.setState(OPEN);
        }
      },
      (this.cfg.closeSec + this.cfg.closeExtraSec) * 1000,
    );
  }
}
