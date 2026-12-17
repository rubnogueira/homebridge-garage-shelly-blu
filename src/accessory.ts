import { setTimeout as sleep } from 'node:timers/promises';
import type {
  API,
  AccessoryConfig,
  AccessoryPlugin,
  CharacteristicValue,
  HAP,
  Logging,
  Service,
} from 'homebridge';
import pkg from '../package.json' with { type: 'json' };
import { type Config, type Log, makeLog, parseConfig } from './config.ts';
import { DoorState, type Target } from './door-cycle.ts';
import { DoorTracker } from './door-tracker.ts';
import { ShellyClient, type StatusParams } from './shelly-client.ts';

/**
 * One HomeKit garage door built from a Shelly Gen2+ relay (e.g. Shelly 1 Gen4)
 * wired to a single-button opener, and a Shelly BLU Door/Window sensor paired
 * locally to that relay (BTHome).
 */
export class GarageShellyBlu implements AccessoryPlugin {
  private readonly cfg: Config;
  private readonly log: Log;
  private readonly hap: HAP;
  private readonly tracker: DoorTracker;
  private readonly shelly: ShellyClient;

  private readonly info: Service;
  private readonly door: Service;
  private readonly button: Service | undefined;

  private queue: Promise<void> = Promise.resolve();
  private inSequence = false; // true while a multi-press command runs
  private lastPulseAt = 0; // when the Shelly last confirmed a relay press (ms)
  private lateConfirmExpected = false; // a press was counted without its confirmation
  private heartbeat: NodeJS.Timeout | undefined;
  private poller: NodeJS.Timeout | undefined;

  constructor(logging: Logging, config: AccessoryConfig, api: API) {
    this.cfg = parseConfig(config);
    this.log = makeLog(logging, this.cfg.debug);
    this.hap = api.hap;
    this.shelly = new ShellyClient(this.cfg.host, this.log, {
      onOpen: () => this.startPolling(),
      onClose: () => this.stopPolling(),
      onNotify: (method, params) => {
        if (method === 'NotifyStatus') this.onStatus(params, true);
        else if (method === 'NotifyFullStatus') this.onStatus(params, false);
      },
    });
    this.tracker = new DoorTracker(
      this.cfg,
      this.log,
      () => this.shelly.linkFresh(),
      () => this.publish(),
    );

    const { Service, Characteristic: C } = this.hap;

    this.info = new Service.AccessoryInformation()
      .setCharacteristic(C.Manufacturer, 'Shelly')
      .setCharacteristic(C.Model, '1 Gen4 + BLU Door/Window')
      .setCharacteristic(C.SerialNumber, this.cfg.host || 'unknown')
      .setCharacteristic(C.FirmwareRevision, pkg.version);

    this.door = new Service.GarageDoorOpener(this.cfg.name);
    this.door.getCharacteristic(C.CurrentDoorState).onGet(() => this.getState()[0]);
    this.door
      .getCharacteristic(C.TargetDoorState)
      .onGet(() => this.getState()[1])
      .onSet((v) => this.setTarget(v));
    this.door.getCharacteristic(C.ObstructionDetected).onGet(() => false);

    if (this.cfg.showButton) {
      this.button = new Service.Switch(this.cfg.buttonName, 'button');
      if (!this.button.testCharacteristic(C.ConfiguredName)) {
        this.button.addOptionalCharacteristic(C.ConfiguredName);
      }
      this.button.setCharacteristic(C.ConfiguredName, this.cfg.buttonName);
      this.button
        .getCharacteristic(C.On)
        .onGet(() => false)
        .onSet((v) => this.pressButton(v));
    }

    if (!this.cfg.host) {
      this.log.error('No "host" configured - set it to the Shelly IP address.');
      return;
    }
    if (typeof WebSocket === 'undefined') {
      this.log.error('No WebSocket client available. Use Node.js 22+.');
      return;
    }

    api.on('shutdown', () => this.shutdown());
    setImmediate(() => this.shelly.connect());
  }

  getServices(): Service[] {
    return [this.info, this.door, this.button].filter((s) => s !== undefined);
  }

  // ---------------------------------------------------------------- HomeKit

  private unreachable(): boolean {
    return (
      this.tracker.state === null ||
      (!this.shelly.connected && Date.now() - this.shelly.disconnectedSince > 60000)
    );
  }

  /** [CurrentDoorState, TargetDoorState] */
  private toHomeKit(s: DoorState | null): [number, number] {
    const { CurrentDoorState: D, TargetDoorState: T } = this.hap.Characteristic;
    switch (s) {
      case DoorState.CLOSED:
        return [D.CLOSED, T.CLOSED];
      case DoorState.OPEN:
        return [D.OPEN, T.OPEN];
      case DoorState.OPENING:
        return [D.OPENING, T.OPEN];
      case DoorState.CLOSING:
        return [D.CLOSING, T.CLOSED];
      default:
        // stopped part-way: show as Open (the Home app renders "stopped" confusingly)
        return [D.OPEN, T.OPEN];
    }
  }

  private getState(): [number, number] {
    if (this.unreachable()) {
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.toHomeKit(this.tracker.state);
  }

  private setTarget(value: CharacteristicValue): void {
    this.getState(); // throws when unreachable
    const T = this.hap.Characteristic.TargetDoorState;
    this.command(value === T.OPEN ? 'open' : 'closed', 'HomeKit');
  }

  private pressButton(value: CharacteristicValue): void {
    if (!value) return;
    setTimeout(
      () => this.button?.updateCharacteristic(this.hap.Characteristic.On, false),
      this.cfg.buttonResetMs,
    );
    this.getState(); // throws when unreachable
    this.log.info(`${this.cfg.buttonName} pressed`);
    this.enqueue(async () => {
      if (!this.shelly.connected && !(await this.shelly.waitConnected())) {
        this.log.warn('Button press dropped: Shelly still unreachable');
        return;
      }
      await this.pressOnce('1/1');
      this.publish();
    });
  }

  private publish(): void {
    if (this.tracker.state === null || this.inSequence) return;
    const C = this.hap.Characteristic;
    const [cur, tgt] = this.toHomeKit(this.tracker.state);
    this.door.updateCharacteristic(C.TargetDoorState, tgt);
    this.door.updateCharacteristic(C.CurrentDoorState, cur);
  }

  // ------------------------------------------------------------ Shelly status

  /** Full status object (Shelly.GetStatus result or NotifyStatus params). */
  private onStatus(params: StatusParams, isDelta: boolean): void {
    const sw = params[`switch:${this.cfg.switchId}`] as { output?: unknown } | undefined;
    if (isDelta && sw?.output === true) this.onPulse();

    const se = params[`bthomesensor:${this.cfg.sensorId}`] as { value?: unknown } | undefined;
    if (typeof se?.value === 'boolean') this.tracker.applySensor(se.value);
  }

  /** The Shelly reported the relay turning on. */
  private onPulse(): void {
    if (this.tracker.state === null) return;
    this.lastPulseAt = Date.now();
    if (this.lateConfirmExpected) {
      // we already counted this press when its confirmation was missing
      this.lateConfirmExpected = false;
      this.log.info('Late relay confirmation arrived (press was already counted)');
      return;
    }
    this.log.info('Relay press confirmed by Shelly');
    this.tracker.advance();
  }

  private startPolling(): void {
    this.refresh();
    this.stopPolling();
    this.heartbeat = setInterval(() => this.refresh(), 10000);
    if (this.cfg.sensorPollSec > 0) {
      this.poller = setInterval(() => this.pollSensor(), this.cfg.sensorPollSec * 1000);
    }
  }

  private stopPolling(): void {
    clearInterval(this.heartbeat);
    clearInterval(this.poller);
  }

  /** Full status; also detects a dead link quickly. */
  private refresh(): void {
    this.shelly
      .rpc('Shelly.GetStatus', {}, { timeoutMs: 4000, dropOnTimeout: true })
      .then((st) => st && this.onStatus(st as StatusParams, false))
      .catch((e: Error) => this.log.debug(`status refresh failed: ${e.message}`));
  }

  private pollSensor(): void {
    const key = `bthomesensor:${this.cfg.sensorId}`;
    this.shelly
      .rpc('BTHomeSensor.GetStatus', { id: this.cfg.sensorId }, { timeoutMs: 3000 })
      .then((r) => r && this.onStatus({ [key]: r }, false))
      .catch((e: Error) => this.shelly.pollFailed(e));
  }

  // ---------------------------------------------------------------- commands

  private enqueue(fn: () => Promise<void>): void {
    this.queue = this.queue.then(fn).catch((e: Error) => this.log.warn(e.message));
  }

  private command(target: Target, from: string): void {
    this.enqueue(async () => {
      if (!this.shelly.connected) {
        this.log.warn(`${from} command while the Shelly connection is down - waiting for it...`);
        if (!(await this.shelly.waitConnected())) {
          this.log.warn(`${from} command dropped: Shelly still unreachable`);
          return;
        }
      }
      const n = this.tracker.pulsesNeeded(target);
      this.log.info(
        `${from} wants ${target.toUpperCase()} (state ${this.tracker.state}) -> ${n} press(es)`,
      );
      if (n === 0) this.publish();
      else await this.pressToward(target);
    });
  }

  /**
   * Press until the door heads toward the target. Each press is worked out from
   * the CURRENT state, so a slow or lost press can't leave the remaining presses
   * out of step with the door.
   */
  private async pressToward(target: Target): Promise<void> {
    const multi = this.tracker.pulsesNeeded(target) > 1;
    this.inSequence = multi; // don't show intermediate states (e.g. "stopped")
    try {
      for (let i = 0; i < 4; i++) {
        if (this.tracker.pulsesNeeded(target) === 0) break;
        if (i > 0) await sleep(this.cfg.pulseGapMs);
        if (!(await this.pressOnce(`${i + 1}`))) return;
      }
      if (multi) await sleep(300);
    } finally {
      this.inSequence = false;
      this.publish();
    }
  }

  /**
   * One relay press. Done when the Shelly confirms it; retried once only if it
   * never confirmed (so a lost reply can't cause a double press).
   */
  private async pressOnce(label: string): Promise<boolean> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (!this.shelly.connected && !(await this.shelly.waitConnected(5000))) {
        this.log.warn(`Press ${label}: Shelly unreachable`);
        return false;
      }
      this.lateConfirmExpected = false; // a confirmation from now on belongs to this press
      const sent = Date.now();
      const reply: { ok: boolean; error?: Error } = { ok: false };
      this.shelly
        .rpc(
          'Switch.Set',
          { id: this.cfg.switchId, on: true, toggle_after: this.cfg.pulseSec },
          { timeoutMs: 2000 },
        )
        .then(
          () => (reply.ok = true),
          (e: Error) => (reply.error = e),
        );

      // wait for the confirmation, the reply, or a failure
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline && this.lastPulseAt < sent && !reply.error) {
        if (reply.ok && Date.now() - sent > 1200) break; // replied, but no confirmation so far
        await sleep(50);
      }

      if (this.lastPulseAt >= sent) {
        this.log.info(`Press ${label} done (${Date.now() - sent} ms)`);
        return true;
      }
      if (reply.ok) {
        this.log.warn(
          `Press ${label}: Shelly accepted it but the relay confirmation was lost - counting it anyway`,
        );
        this.tracker.advance();
        this.lateConfirmExpected = true;
        return true;
      }
      this.log.warn(
        `Press ${label} attempt ${attempt} failed: ${reply.error?.message ?? 'no answer'}`,
      );
    }
    return false;
  }

  private shutdown(): void {
    this.shelly.close();
    this.stopPolling();
    this.tracker.clearTimers();
  }
}
