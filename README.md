# homebridge-garage-shelly-blu

One HomeKit garage door built from:

- a **Shelly Gen2+ relay** (e.g. Shelly 1 Gen4) wired to a single-button garage opener, and
- a **Shelly BLU Door/Window** sensor paired locally to that Shelly (BTHome).

The plugin talks to the Shelly over its local WebSocket (`ws://<host>/rpc`). No MQTT, no cloud, no script on the Shelly. It also tracks the door's direction from relay presses, so HomeKit shows Opening / Closing / Open even though there is only one sensor (at the bottom).

## Requirements

- Homebridge 1.8+ or 2.x
- Node.js 22 or newer (check with `node -v`)
- The BLU Door/Window sensor added to the Shelly as a BTHome device

## Install

The plugin is not on npm. Install the `.tgz` from the [latest release](https://github.com/rubnogueira/homebridge-garage-shelly-blu/releases/latest).

**Raspberry Pi image / Debian or Ubuntu package** (run on the Pi over SSH):

```sh
VER=1.0.0
cd /var/lib/homebridge
sudo -u homebridge env PATH=/opt/homebridge/bin:$PATH npm install \
  "https://github.com/rubnogueira/homebridge-garage-shelly-blu/releases/download/v$VER/homebridge-garage-shelly-blu-$VER.tgz"
sudo hb-service restart
```

**Any other setup (Docker, macOS, …):** open the Homebridge UI → **⋮ → Terminal** and run:

```sh
VER=1.0.0
npm install "https://github.com/rubnogueira/homebridge-garage-shelly-blu/releases/download/v$VER/homebridge-garage-shelly-blu-$VER.tgz"
```

then restart Homebridge.

To **update**, run the same command with the new version number. Homebridge will not notify you about updates, since the plugin is not on npm.

## Configure

In the Homebridge UI go to **Plugins → Garage Door (Shelly + BLU sensor) → Settings**, or add an accessory to `config.json`:

```json
{
  "accessories": [
    {
      "accessory": "GarageShellyBlu",
      "name": "Garage Door",
      "host": "192.168.1.185",
      "sensorId": 202,
      "openSec": 20,
      "closeSec": 20
    }
  ]
}
```

**Finding `sensorId`:** open `http://<shelly-ip>/rpc/Shelly.GetStatus` in a browser and look for a `bthomesensor:<id>` entry whose `value` is `true` / `false` and flips when you open the door. That `<id>` is the `sensorId`.

**Timing it:** measure how long your door takes to open fully and to close fully, and set `openSec` / `closeSec`. The plugin uses them to decide when an opening door is fully open and when a closing door has reversed.

| Option          | Default         | What it does                                                                             |
| --------------- | --------------- | ---------------------------------------------------------------------------------------- |
| `name`          | `Garage Door`   | Name of the door in HomeKit                                                              |
| `host`          | —               | Shelly IP address (required)                                                             |
| `switchId`      | `0`             | Relay (switch) id on the Shelly                                                          |
| `sensorId`      | `202`           | `bthomesensor` id of the BLU door sensor                                                 |
| `model`         | `stop`          | What a press does while the door moves: `stop` (open → stop → close → stop) or `reverse` |
| `pulseSec`      | `0.5`           | How long the relay "presses" the button                                                  |
| `pulseGapMs`    | `800`           | Gap between presses when several are needed                                              |
| `openSec`       | `20`            | Full open time, closed → fully open                                                      |
| `closeSec`      | `20`            | Full close time, fully open → closed                                                     |
| `closeExtraSec` | `10`            | Extra seconds before a close that never reached the sensor counts as reversed            |
| `startGraceSec` | `15`            | After a press, ignore a stale "closed" reading for this long                             |
| `sensorPollSec` | `2`             | Safety poll of the sensor (`0` = off)                                                    |
| `showButton`    | `true`          | Add a separate switch tile that presses the button once                                  |
| `buttonName`    | `Garage Button` | Name of that tile                                                                        |
| `buttonResetMs` | `100`           | The button tile turns itself off after this long                                         |
| `debug`         | `false`         | Show debug messages in the Homebridge log                                                |

## How it works

- Every relay press is one press of the opener's button and moves its cycle on (e.g. closed → opening → stopped → closing).
- Asking HomeKit for Open or Closed presses as many times as needed, re-checking after each press.
- The sensor reading "closed" is the final answer: the door is Closed.
- The sensor reading "open" while the door was Closed means someone used the remote or wall button: the door is Opening.
- With no sensor at the top, the position is estimated from `openSec` / `closeSec`; an opening door becomes Open when it should have reached the top.
- If the Shelly is unreachable for over a minute, HomeKit shows "No Response".

## Development

```sh
pnpm install
pnpm check   # lint (oxlint), format check (oxfmt), typecheck, tests
pnpm build   # bundles src/ into dist/index.js with rolldown
```

**Releasing:** bump `version` in `package.json`, commit, then push a matching tag:

```sh
git tag -a v1.0.1 -m v1.0.1 && git push origin main v1.0.1
```

The [release workflow](.github/workflows/release.yml) runs the checks, builds the package and attaches the `.tgz` to a GitHub release.
