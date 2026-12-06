# Piu for Orca

[Orca](https://orca.dev) plugin for [Piu](https://piu.sh): the Piu engine on your computer,
inside Orca.

- **Every agent Orca launches gets Piu's tools.** Orca adds the `piu` MCP server to Claude Code,
  Codex and the other agents it starts, so an agent can read and move cards on your boards, start
  and follow processes, answer what waits for you, and use Piu's memory and agents.
- **A Piu panel in Orca's right sidebar**, in four tabs:
  - **Waiting** — decisions processes wait for, with Approve / Reject right there, and anything
    else that needs you (a stuck agent, a missing key, a held step);
  - **Processes** — what runs now and what ran recently; stop a run, retry a failed one from the
    step it stopped on, or start a process and fill in its inputs;
  - **Boards** — your Piu boards: add a card, move a card to another column;
  - **Automatic** — what starts by itself (schedules, board columns, webhooks) and Piu's agents.
- **A status bar item** — `Piu: 2 waiting`, `Piu: 1 running` or `Piu: offline` — and a desktop
  notification when something new starts waiting for you.
- **Optional:** keep a Piu board in step with Orca's agents: each agent gets a card that moves
  between *Working*, *Needs a person* and *Done* as it works.

The panel speaks English and Russian: the language you chose in Piu Desktop, unless you pick one
in the plugin's settings.

## Requirements

- Orca 1.4.276 or newer.
- [Piu Desktop](https://piu.sh/en/desktop) on the same computer (macOS, Windows or Linux). The
  plugin finds its engine by itself; while Piu Desktop is closed the panel says so and the status
  bar reads `Piu: offline`.

## Install

```sh
orca plugin install mtsakharov/piu-orca
```

Orca shows what the plugin asks for and the command to approve it. The plugin runs its own code
(a worker), so Orca asks before it runs anything. It asks for:

| Access | Why |
| --- | --- |
| Runs a worker on this computer | Talks to Piu Desktop and serves Piu's tools to Orca's agents |
| `storage:own`, `settings:own` | Remembers what it already notified you about; reads its settings |
| `agent:read` | Hears agents' status, only to keep the optional Orca board current |
| `notifications:show` | Tells you when something starts waiting for you |

`orca plugin update mtsakharov.piu` moves you to the newest version.

## What it does on your computer

- It reads `local-runtime.json` and `language.json` in Piu Desktop's data folder to find the
  engine's address and your language, and talks to that engine only, over `127.0.0.1`.
- It listens on `127.0.0.1:29317`, the address Orca gives its agents for the `piu` server, and
  passes their requests to the engine wherever it runs now (Piu Desktop picks a new port each
  time it opens). Only programs on this computer reach it: requests addressed to another host
  name, and any request a web page makes, are refused.
- Nothing is sent anywhere else. The plugin has no telemetry.

## Settings

Orca → Settings → Plugins → Piu:

| Setting | Default | |
| --- | --- | --- |
| Language | Auto | Auto: Piu Desktop's language, else Orca's |
| Notify when something in Piu starts waiting for you | on | |
| Keep a Piu board in step with Orca agents | off | Orca's sidebar already shows agents; turn on to have them on a Piu board too |
| Board for Orca agents | `orca` | Created on first use; an existing board is reused, never overwritten |

## Develop

No build step: Orca loads `src/worker.ts` and `src/panel.tsx` as they are.

```sh
bun install                      # TypeScript and Node typings, for type-checking only
orca plugin types .              # writes Orca's typings to .orca/types
bun run typecheck                # tsc -p .
orca plugin test .               # test/*.test.ts(x) against a fake Piu engine
orca plugin check .              # renders the panel with the worker, against Piu Desktop if it runs
orca plugin dev watch .          # loads this folder into Orca and reloads on save
```

`src/protocol.ts` is the panel ↔ worker contract; `src/proxy.ts` the agents' address;
`src/piu.ts` finds and calls the engine; `src/i18n.ts` holds every word in both languages.

---

## По-русски

Плагин Piu для Orca. Агенты, которых запускает Orca, получают инструменты Piu Desktop с этого
компьютера (MCP-сервер `piu`), а в правой панели Orca видно, что ждёт вашего решения, какие
процессы идут, ваши доски и что запускается само. Нужен запущенный Piu Desktop на том же
компьютере.

```sh
orca plugin install mtsakharov/piu-orca
```

Язык панели — тот, что выбран в Piu Desktop; его можно сменить в настройках плагина.

## License

MIT
