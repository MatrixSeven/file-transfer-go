<div align="center">
  <img src="docs/images/swift.svg" width="112" alt="File Transfer Go origami swift">

# File Transfer Go

**Send files between phones and computers in a browser. Host it on your own NAS.**

No account or client app required. Devices connect directly when possible and can use your server as a relay.

[**Try it**](https://transfer.52python.cn/) · [Download](https://github.com/MatrixSeven/file-transfer-go/releases) · [Website](https://transfer.52python.cn/official/) · [Help](https://transfer.52python.cn/official/help/) · [Report an issue](https://github.com/MatrixSeven/file-transfer-go/issues)

[简体中文](README.md) · **English**

<img src="docs/images/receiving.png" width="760" alt="A transfer in progress over a direct P2P connection on the receiving device">
</div>

> [!TIP]
> **Manage Nginx and domains across multiple servers from one dashboard**
>
> Connect each server to [**SuperNGP**](https://github.com/MatrixSeven/SuperNGP), our new open-source project, with one command. Update configurations without logging in to each machine, look up a domain to trace requests from server to backend, and see traffic by site. SuperNGP automatically renews and distributes TLS certificates.

## Send your first file

1. **Sender** — Open [File Transfer Go](https://transfer.52python.cn/), [drop in files or choose a folder](docs/images/transfer.png), then generate a code.
2. **Receiver** — Scan the QR code, open the shared link, or choose **Receive files** on the same site and enter the six-character code.
3. **Receiver** — Select the files and start the transfer. Keep both pages open until the files finish saving.

> The receiver saves the files. Even in relay mode, the server keeps no copy for offline downloads. When auditing is enabled, the database may record filenames, sizes, and IP addresses.

| What do you want to do? | Where to start |
| --- | --- |
| Host a transfer site at home or at work | [Deploy on a NAS](#nas-deployment). One Go binary serves the transfer page and dashboard. SQLite stores your settings. |
| Send a folder across networks | [Check the transfer routes](#direct-and-relayed-connections). Folder structure is preserved, and you can allow a relay if the initial connection fails. |
| Recover from a network interruption | [Resume from a checkpoint](#large-files-and-resuming-transfers) in a browser that supports direct disk writes. |
| Control server costs | [Use the dashboard](#admin-dashboard) to cap WS relay bandwidth, daily traffic, and concurrent rooms. |

You can also exchange text, paste images, and share your screen over WebRTC.

## NAS deployment

Devices on the same LAN need no internet-facing port forwarding. Both x86-64 and ARM64 NAS devices support Docker Compose and standalone binaries.

### Docker Compose · x86-64 and ARM64

Pull the multi-platform image with `docker pull matrixseven/file-transfer-go:v2.0.0`.

To build from source, copy this version of the source to your NAS. Run the following commands from the directory containing [docker-compose.yml](docker-compose.yml). Compose builds the local source and needs internet access to download dependencies on the first build.

```bash
docker compose up -d --build
docker compose ps
```

The default port is `8080`. If your NAS is at `192.168.1.10`, open either address from a phone or computer on the same network.

| Page | Address |
| --- | --- |
| Transfer | `http://192.168.1.10:8080/` |
| Dashboard | `http://192.168.1.10:8080/dashboard/` |

Sign in as `admin`. To set the initial password, define `CHUAN_ADMIN_PASSWORD` before first startup (12–72 bytes, no leading or trailing whitespace). Otherwise, the server generates a random password. Read it only in a trusted terminal and change it after signing in.

```bash
docker compose exec file-transfer-go cat /app/data/initial-admin-password
```

**Back up before upgrading.** Compose mounts the named volume `chuan-data` at `/app/data`. Stop the service and back up the entire data directory to preserve accounts, policies, and logs. Running `docker compose down -v` deletes the volume. See the [upgrade checklist (Chinese)](docs/deployment.md).

<details>
<summary>Standalone binary · ARM64 NAS and other platforms</summary>

On an ARM64 NAS, you can run the Linux ARM64 executable directly. Check the [releases](https://github.com/MatrixSeven/file-transfer-go/releases) for your platform or [build from source](#development). Older releases may have a different feature set.

```bash
chmod +x ./file-transfer-server-linux-arm64
CHUAN_OPEN_BROWSER=false ./file-transfer-server-linux-arm64 -port 8080
```

The server prints local and LAN addresses at startup. By default, it stores data in `data/` under the working directory and writes any generated initial password to `data/initial-admin-password`. Set `CHUAN_DATA_DIR` to choose a persistent directory. See the [environment example](.chuan.env.example) for more options.

</details>

<details>
<summary>LAN addresses, reverse proxies, and QR code troubleshooting</summary>

By default, production builds use the protocol, host, and port of the page you opened. Moving to a different NAS, changing a port mapping, or adding an HTTPS domain usually requires no frontend rebuild.

For example, change the Compose port mapping to `"18080:8080"` and run `docker compose up -d` to apply the new mapping. Open the transfer page at a NAS address reachable from your phone. Share links, QR codes, and WebSocket connections will use the external port.

| Purpose | Example |
| --- | --- |
| Browser entry point | `http://192.168.1.10:18080/` |
| Share link and QR code | `http://192.168.1.10:18080/s/<code>` |
| WebRTC signaling | `ws://192.168.1.10:18080/api/ws/webrtc` |
| WS data relay | `ws://192.168.1.10:18080/api/ws/relay` |

- **If scanning the QR code fails**, check the address. On a phone, `localhost` points to the phone itself. Internal container addresses are usually unreachable too. Reopen the page using the NAS LAN address and generate a new link. Avoid external ports `3000` and `3001`, which the client treats as development ports.
- **Behind a reverse proxy**, serve the app at the domain root `/`, preserve `/s/` and `/api/`, and allow WebSocket upgrades on both paths above. HTTPS pages automatically use `wss://`.

</details>

## Direct and relayed connections

The Go service exchanges connection information between the peers. Each file transfer follows one of these three paths.

```mermaid
flowchart LR
    A[Sender] -->|Direct WebRTC| B[Receiver]
    A -->|WebRTC| C[TURN server] -->|WebRTC| B
    A -->|WS| D[Go server] -->|WS| B
```

| Transport | When it applies | Where file traffic goes |
| --- | --- | --- |
| Direct WebRTC | The peers can connect directly | Between devices. The Go server handles signaling. |
| WebRTC via TURN | TURN is configured and ICE selects a relay candidate | Through the TURN server |
| WebSocket relay | Initial WebRTC setup fails in a file or text room and policy allows relaying | Through the NAS or public server running the Go service |

In **Feature management → Relay settings**, choose automatic WS fallback, prompt the user first, or disable relaying. WebRTC still needs WebSocket signaling when the data relay is disabled. Screen sharing uses WebRTC only.

Browsers negotiate a WebRTC connection using ICE. The app uses the selected ICE candidate pair and network information from the server to identify the route. Devices sharing a public IP can still be connected through a relay.

## Large files and resuming transfers

- **Before you start**, open the page over HTTPS and choose a save location if the browser supports direct disk writes. In-memory reception is limited to **256 MiB per file**.
- **During a transfer**, each chunk is verified with SHA-256. The receiver confirms completion. Integrity checks also work over LAN HTTP, though browsers may restrict disk writes, clipboard access, and screen capture.
- **After a disconnect**, keep the sender page open. The receiver can rejoin the room and resume from a confirmed checkpoint on disk if write permission is still available. Recovery after closing or reloading a page is not guaranteed.

An established WebRTC transfer tries to reconnect without switching to WS mid-transfer. A session using WS stays on WS even if WebRTC connects later.

## Admin dashboard

Open `/dashboard/` on your instance. For a home NAS, you can enable just file transfers and require a password to create file rooms. On a public server, you can also cap outgoing WS traffic.

![Dashboard showing historical trends and live connections](docs/images/dashboard.png)

<details>
<summary>Explore dashboard settings and metrics</summary>

| Section | Controls and data |
| --- | --- |
| Overview | Browsers with a visible transfer page, page views, unique visitors, completed files, WebRTC file traffic, and WS egress over 7, 30, or 90 days. |
| Live transfers | Inspect room type, both peers, transport, progress, and speed. Close a room to invalidate its code. |
| Feature management | Toggle file transfer, text transfer, and screen sharing in the UI. Configure global STUN/TURN servers, WS fallback, and the maximum file size for relaying. |
| Feature management → Security settings | Require a password to create rooms. A per-type password overrides the global password. If both are empty, creation is unrestricted. Joining a room does not require its creation password. |
| Traffic and security | Set aggregate WS egress bandwidth, daily quota, and concurrent relay rooms. Configure IP allowlists, blocklists, and request rate limits. |
| Activity logs | Group audit records by room and date. Filenames, room codes, and IPs are masked on screen. Toggle auditing and prune old records by age or target SQLite size. |
| Appearance | Customize the logo, three-color gradient, and footer. |

The WS quota resets at midnight Beijing time (UTC+8) and excludes direct and TURN traffic. The SQLite size target only triggers cleanup of old audit records. Other tables can still exceed the target. See [dashboard settings and metrics (Chinese)](docs/dashboard.md).

</details>

## Development

Install Go 1.24+, Node.js 22, Yarn Classic 1.22, Make, and Bash. The frontend uses Next.js 15, React 19, TypeScript, and Tailwind CSS 4.

```bash
make install-deps
make install-dev-tools
make dev
```

Make sure `air` is on your `PATH` before running `make dev`. The frontend defaults to port `3000` and the Go service to `8080`. To change both, run `PORT=18080 FRONTEND_PORT=13000 make dev`.

**Test and build**

```bash
go test ./...
go vet ./...
(cd chuan-next && yarn test && yarn typecheck && yarn lint)
./build-fullstack.sh
```

The build script embeds the frontend in the Go binary and writes Linux, macOS, and Windows executables to `dist/`. Start exploring the [Go entry points](cmd/), [backend services](internal/services/), or [frontend source](chuan-next/src/).

The [website and help center](https://github.com/MatrixSeven/file-transfer-go-website) are built and deployed separately. Self-hosting the transfer app requires no website build. Set `CHUAN_WEBSITE_URL` to point the website and help links to your own site.

## Dual licensing

File Transfer Go offers two licensing options. Commercial use under the AGPL requires no separate purchase.

### Open source

[AGPL-3.0-only](LICENSE) allows personal use, NAS deployments, business use, and paid services. When distributing the software, retain the notices and provide source code as required by the license. If you modify the program and run it as a network service, Section 13 requires a prominent offer of free access to that version's Corresponding Source for everyone who interacts with it remotely.

### Commercial license

If you want to distribute a proprietary modified version or offer a modified service while keeping its source private, see the [commercial licensing guide](COMMERCIAL.md#english) and [contact the author](https://x.com/_MatrixSeven) for a separate agreement.

Earlier versions released under MIT remain under MIT. Third-party components retain their own licenses.

---

[AGPL-3.0 text](LICENSE) · [Commercial license](COMMERCIAL.md#english) · [Release notes](https://github.com/MatrixSeven/file-transfer-go/releases) · [Follow the author](https://x.com/_MatrixSeven) · [Logo SVG](docs/images/swift.svg) · [PNG](docs/images/swift.png)
