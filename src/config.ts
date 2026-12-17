import type { AccessoryConfig, Logging } from 'homebridge';

export type DoorModel = 'stop' | 'reverse';

export interface Config {
  name: string;
  host: string;
  switchId: number;
  sensorId: number;
  model: DoorModel;
  pulseSec: number;
  pulseGapMs: number;
  /** full travel bottom -> top */
  openSec: number;
  /** full travel top -> bottom */
  closeSec: number;
  /** closing longer than expected -> assume it reversed */
  closeExtraSec: number;
  startGraceSec: number;
  sensorPollSec: number;
  showButton: boolean;
  buttonName: string;
  buttonResetMs: number;
  debug: boolean;
}

export type Log = Pick<Logging, 'info' | 'warn' | 'error' | 'debug'>;

const num = (v: unknown, d: number): number => (typeof v === 'number' && !Number.isNaN(v) ? v : d);

export function parseConfig(c: Partial<AccessoryConfig> = {}): Config {
  return {
    name: c.name || 'Garage Door',
    host: c.host ? String(c.host) : '',
    switchId: num(c.switchId, 0),
    sensorId: num(c.sensorId, 202),
    model: c.model === 'reverse' ? 'reverse' : 'stop',
    pulseSec: num(c.pulseSec, 0.5),
    pulseGapMs: num(c.pulseGapMs, 800),
    // maxTravelSec: older config key used for both directions
    openSec: num(c.openSec, num(c.maxTravelSec, 20)),
    closeSec: num(c.closeSec, num(c.maxTravelSec, 20)),
    closeExtraSec: num(c.closeExtraSec, 10),
    startGraceSec: num(c.startGraceSec, 15),
    sensorPollSec: num(c.sensorPollSec, 2),
    showButton: c.showButton !== false,
    buttonName: c.buttonName || 'Garage Button',
    buttonResetMs: num(c.buttonResetMs, 100),
    debug: !!c.debug,
  };
}

/** Homebridge logger whose debug() shows up at info level when the "debug" option is on. */
export function makeLog(log: Logging, verbose: boolean): Log {
  return {
    info: (m) => log.info(m),
    warn: (m) => log.warn(m),
    error: (m) => log.error(m),
    debug: (m) => (verbose ? log.info(`[debug] ${m}`) : log.debug(m)),
  };
}
