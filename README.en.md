<div align="center">

# File Transfer Go · 文件快传

[简体中文](README.md) · **English**

**Send files and text or share your screen between devices in a browser.**

No account or app required. Connect directly over WebRTC when possible, or use your own NAS as a WebSocket relay.

[Try it](https://transfer.52python.cn/) · [Website](https://transfer.52python.cn/official/) · [Help](https://transfer.52python.cn/official/help/) · [Releases](https://github.com/MatrixSeven/file-transfer-go/releases) · [Report an issue](https://github.com/MatrixSeven/file-transfer-go/issues)

</div>

[Features](#features) · [NAS deployment](#nas-deployment) · [LAN address detection](#lan-address-detection) · [Direct and relayed connections](#direct-and-relayed-connections) · [Admin dashboard](#admin-dashboard) · [Development](#development)

| Send and receive | Admin dashboard |
|:---:|:---:|
| [![Select files or folders to transfer](docs/images/transfer.png)](docs/images/transfer.png) | [![Traffic trends and live connections](docs/images/dashboard.png)](docs/images/dashboard.png) |

## Features

| Use case | What you can do |
| --- | --- |
| Transfer between phones and computers | Send multiple files or a folder with its directory structure intact. Connect using a six-character code, link, or QR code. |
| Send large files | Transfer in chunks with SHA-256 verification and confirmation from the receiver. Browsers that support direct disk writes can resume from a saved checkpoint. |
| Share on the fly | Exchange text, paste images, or share a screen over WebRTC. |
| Self-host on a home NAS or office LAN | Run a single Go binary with the transfer UI and admin dashboard embedded. Settings live in SQLite. Devices on the same LAN can connect without internet-facing port forwarding. |
| Run a shared instance | Toggle features individually, set room creation passwords by type, and limit WebSocket (WS) relay bandwidth, daily traffic, and concurrent rooms. |

**Your first transfer**

On the sending device, select **File transfer → Send files**, add files, and generate a code. On the receiving device, scan the QR code or open **Receive files** on the same site and enter the code. Keep both pages open until the receiver finishes saving the files.

> The receiver saves the files. Even in WS relay mode, the server keeps no file copy for offline downloads. When auditing is enabled, the database may contain metadata such as filenames, sizes, and IP addresses.

## NAS deployment

### Docker Compose · x86-64

Copy this version of the source to your NAS. Run the following commands from the directory containing [docker-compose.yml](docker-compose.yml). Compose builds the local source and needs internet access to download dependencies on the first build.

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

### Standalone binary · ARM64 NAS and other platforms

The included [Dockerfile](Dockerfile) currently builds for Linux AMD64. For an ARM64 NAS, use the Linux ARM64 executable. Check the [releases](https://github.com/MatrixSeven/file-transfer-go/releases) for your platform or [build from source](#development). Older releases may have a different feature set.

```bash
chmod +x ./file-transfer-server-linux-arm64
CHUAN_OPEN_BROWSER=false ./file-transfer-server-linux-arm64 -port 8080
```

The server prints local and LAN addresses at startup. By default, it stores data in `data/` under the working directory and writes any generated initial password to `data/initial-admin-password`. Set `CHUAN_DATA_DIR` to choose a persistent directory. See the [environment example](.chuan.env.example) for more options.

## LAN address detection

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
- **For large files and screen sharing**, use HTTPS. File integrity checks work over LAN HTTP, but browsers may restrict direct disk writes, clipboard access, and screen capture. In-memory reception has a **256 MiB per-file limit**.

## Direct and relayed connections

Browsers negotiate a WebRTC connection using ICE. The app uses the selected ICE candidate pair and network information from the server to identify the route. Devices sharing a public IP can still be connected through a relay.

| Transport | When it applies | Where file traffic goes |
| --- | --- | --- |
| Direct WebRTC | The peers can connect directly | Between devices. The Go server handles signaling. |
| WebRTC via TURN | TURN is configured and ICE selects a relay candidate | Through the TURN server |
| WebSocket relay | Initial WebRTC setup fails in a file or text room and policy allows relaying | Through the NAS or public server running the Go service |

In **Feature management → Relay settings**, choose automatic WS fallback, prompt the user first, or disable relaying. WebRTC still needs WebSocket signaling when the data relay is disabled. Screen sharing uses WebRTC only.

**What happens after a disconnect?** An established WebRTC session pauses and tries to reconnect. It will not switch to WS mid-transfer. An active WS session also stays on WS if WebRTC connects later. Resuming depends on the receiver's disk permissions and confirmed checkpoints. Recovery after closing or reloading the page is not guaranteed.

## Admin dashboard

Open `/dashboard/` on your instance. For a home NAS, you can enable just file transfers and require a password to create file rooms. On a public server, you can also cap outgoing WS traffic.

| Section | Controls and data |
| --- | --- |
| Overview | Online users, page views, unique visitors, completed files, WebRTC file traffic, and WS egress over 7, 30, or 90 days. |
| Live transfers | Inspect room type, both peers, transport, progress, and speed. Close a room to invalidate its code. |
| Feature management | Toggle file transfer, text transfer, and screen sharing in the UI. Configure global STUN/TURN servers, WS fallback, and the maximum file size for relaying. |
| Feature management → Security settings | Require a password to create rooms. A per-type password overrides the global password. If both are empty, creation is unrestricted. Joining a room does not require its creation password. |
| Traffic and security | Set aggregate WS egress bandwidth, daily quota, and concurrent relay rooms. Configure IP allowlists, blocklists, and request rate limits. |
| Activity logs | Group audit records by room and date. Filenames, room codes, and IPs are masked on screen. Toggle auditing and prune old records by age or target SQLite size. |
| Appearance | Customize the logo, three-color gradient, and footer. |

The WS quota resets at midnight Beijing time (UTC+8) and excludes direct and TURN traffic. The SQLite size target only triggers cleanup of old audit records. Other tables can still exceed the target. See [dashboard settings and metrics (Chinese)](docs/dashboard.md).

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

---

[MIT license](LICENSE) · [Release notes](https://github.com/MatrixSeven/file-transfer-go/releases) · [Follow the author](https://x.com/_MatrixSeven)
