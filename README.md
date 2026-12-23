# vast-personal

Rent a GPU desktop on [Vast.ai](https://vast.ai) when you need one, stream it with Moonlight, and throw it away when you're done. Your home directory is backed up to an S3/R2 bucket with restic, so the next VM picks up where the last one left off.

- Terminal UI and CLI to search offers, rent, connect, back up, stop and destroy
- VM joins your Tailscale network and runs Sunshine for Moonlight streaming
- Home dir synced every 5 minutes, restored on the next boot
- Shows what you're paying: hourly rate, session cost, credit left

## Requirements

- [Bun](https://bun.sh)
- A Vast.ai account and API key
- [Tailscale](https://tailscale.com) with a reusable, ephemeral auth key
- [Moonlight](https://moonlight-stream.org)
- An S3-compatible bucket for restic (e.g. Cloudflare R2)

## Setup

```sh
bun install
bun link
vast-personal init
```

`init` asks for your keys and default search filters and saves them to `~/.config/vast-personal/`.

## Usage

```sh
vast-personal            # open the TUI
vast-personal up         # rent (or resume) a VM and stream it
vast-personal status     # cost, Tailscale and sync status
vast-personal down       # back up, then destroy the VM
vast-personal doctor     # check keys, credit, Tailscale, Moonlight, bucket
vast-personal --help     # all commands
```

Files you don't want backed up go in `~/Games` or `~/.cache` on the VM.

## Development

```sh
bun test
bun run typecheck
```
