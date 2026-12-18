# Nookdeck

Nookdeck turns a secondary screen or terminal into a control deck for a host computer, pairing live **Tiles** across **Pages** with local **Agent** actions and AI prompts.

## Language

**Agent**:
The Nookdeck process running on the host computer that owns **Pages**, **Paired Devices**, live telemetry, and action execution.
_Avoid_: Daemon, backend, server

**Deck Client**:
An endpoint connected to an **Agent** that renders **Pages** and dispatches user actions or prompt responses.
_Avoid_: Viewer, frontend, remote

**TUI Client**:
A terminal-based **Deck Client** launched from the CLI that renders **Pages**, live **Tiles**, and interactive prompts in a terminal.
_Avoid_: Terminal viewer, telnet client, console UI

**Page**:
A named grid of **Tiles** with fixed column and row dimensions.
_Avoid_: Screen, tab, board

**Tile**:
A button or live widget occupying one or more contiguous cells on a **Page**.
_Avoid_: Item, cell, card

**Paired Device**:
A **Deck Client** authorized via PIN pairing and tracked by the **Agent** with a revocable device credential.
_Avoid_: Authorized client, session

**Local Trust**:
Same-host authorization allowing a local **TUI Client** to connect to the **Agent** without PIN pairing.
_Avoid_: Auto-login, passwordless mode
