import type { API } from 'homebridge';
import { GarageShellyBlu } from './accessory.ts';

export default (api: API): void => {
  api.registerAccessory('homebridge-garage-shelly-blu', 'GarageShellyBlu', GarageShellyBlu);
};
