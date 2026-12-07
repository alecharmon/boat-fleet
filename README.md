# boat-fleet

A pixel-art terminal dashboard for your [Boat](https://boat.dev) sandbox VMs. Each VM is a ship:

- Running ships raise their sails, and their crew wear the colours of the agent at work (Claude, Codex, …).
- Idle ships furl their sails.
- Stopping a VM fires a cannonball at it, and the ship sinks into a graveyard under the water.
- Resuming a VM floats its ship back up.

Ship size follows the machine type, and the scene turns to night by your local clock.

![boat-fleet in a Rex window](assets/demo.gif)

## Install

```sh
brew install alecharmon/tap/boat-fleet
```

You also need the `boat` CLI. If you are signed out, boat-fleet runs `boat login` for you.

## Run

```sh
boat-fleet                       # your fleet
BOAT_FLEET_DEMO=1 boat-fleet     # a made-up fleet, safe to poke at
```

| Key | Action |
| --- | --- |
| `←` `→` `tab` | choose a ship |
| `↓` / `k` · `↑` | dive to the graveyard · surface |
| `⏎` / `d` | open the VM's desktop in your browser |
| `e` | the agent's events, in a box (`↑` `↓` scroll) |
| `i` | the VM's details, in a box |
| `r` | resume |
| `s` `s` | stop (cannon) |
| `x` `x` | delete. This is permanent. |
| `g` | refresh |
| `?` | all the keys |
| `q` | quit |

Environment variables:

- `BOAT_FLEET_TIME=day|night` forces the time of day.
- `BOAT_BIN=/path/to/boat` sets the boat CLI to use, if it is not on your `PATH`.

## Develop

This needs Node 24 or later.

```sh
npm install
npm run dev
```

The sprites and backdrops were drawn as references with GPT Image 2.6 Flare in [FLORA](https://flora.ai), then pixelated with [codixel](https://github.com/mankidev/codixel) by `tools/ships.cjs` and `tools/scenes.cjs`. The reference images are not in the repo.
