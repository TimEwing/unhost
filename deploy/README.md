# Running your own unhost

Two machines are involved: your own computer builds the page (Node 24 + pnpm via corepack), and a
Linux server serves it (nginx, Node 18+ for the two small services, a domain name pointing at it).
The page itself is static; the services next to it are:

- **Wisp proxy** (`unhost-wisp.service`): the guest machines' internet access (browsers cannot open TCP).
  Hosting needs it too: the guest downloads Node and the Flok bundle through it. Joiners do not use it.
- **Signaling** (`unhost-signal.service`): introduces a host's browser to its joiners for WebRTC. No jam
  traffic goes through it.


## Files

| File | On the server |
| --- | --- |
| `nginx-unhost.conf` | `/etc/nginx/sites-available/unhost.conf` (as deployed for unhost.tim.fish, with certbot's TLS lines) |
| `nginx-unhost-headers.conf` | `/etc/nginx/snippets/unhost-headers.conf` (COOP/COEP/CORP, included per location) |
| `unhost-wisp.service`, `wisp-config.json` | `/etc/systemd/system/`, `/opt/unhost/wisp/config.json` |
| `signal/unhost-signal.service`, `signal/server.mjs` | `/etc/systemd/system/`, `/opt/unhost/signal/server.mjs` |
| `hosts/flok/build.sh` | runs locally: builds the Flok bundle the guest downloads (`/host/flok/`) |
| `deploy.sh` | runs locally: build, bundle, upload, reload nginx, update signaling |

## One-time server setup

Replace `unhost.example.org` with your name everywhere below, in `nginx-unhost.conf`, in
`signal/unhost-signal.service` (`ORIGINS=`), and in the two `$http_origin` checks of the nginx config.

```sh
# on the server, as root
useradd --system --home /opt/unhost --shell /usr/sbin/nologin unhost
mkdir -p /opt/unhost/wisp /opt/unhost/signal /var/www/unhost
cd /opt/unhost/wisp   && echo '{"private":true}' > package.json && npm i @mercuryworkshop/wisp-js@0.5.3
cd /opt/unhost/signal && echo '{"private":true,"type":"module"}' > package.json && npm i ws@8.18.3
# copy wisp-config.json, signal/server.mjs, both .service files and the nginx files (table above), then:
chown -R unhost:unhost /opt/unhost
systemctl daemon-reload && systemctl enable --now unhost-wisp unhost-signal
ln -s /etc/nginx/sites-available/unhost.conf /etc/nginx/sites-enabled/
# first time only: remove the certbot-managed lines (listen 443 / ssl_*) from the copied config, then
nginx -t && systemctl reload nginx
certbot --nginx -d unhost.example.org --redirect
# optional: serve the source for `git clone https://<name>/unhost.git` (see the /unhost.git location)
git init --bare -b unhost /srv/git/unhost.git && printf '#!/bin/sh\nexec git update-server-info\n' > /srv/git/unhost.git/hooks/post-update && chmod +x /srv/git/unhost.git/hooks/post-update
```

## Deploying

```sh
git clone https://unhost.tim.fish/unhost.git && cd unhost      # branch unhost; a full clone (no --depth over plain HTTP)
UNHOST_HOST=root@your.server NODE=/path/to/node24/bin deploy/deploy.sh
```

`deploy.sh` builds the page against a pinned unkernel release (`KW_KERNEL_RELEASE`, default
`v0.2.0-261127-3b71fa5`, which branch `unhost` is based on; a different release needs a checkout with
the same kwemu ABI), extracts `index.html` from Nitro's
output, builds the Flok bundle if missing, refuses to upload an output without a page or distro images,
rsyncs to `/var/www/unhost`, tests and reloads nginx, and restarts signaling when `server.mjs` changed.

## Adding a host option

1. `web/public/host/<name>.sh`: a POSIX sh recipe run by the guest's `host <name>`. It starts a server
   on some port (detached, e.g. `setsid ... &`) and ends with `share PORT NAME`. `fetch URL` and
   `$BASE` (this origin's `/host`) are defined for it; large downloads belong in a bundle under
   `/host/<name>/` built by a script in `deploy/hosts/<name>/`.
2. A line in `web/public/host/index.txt`.
3. Deploy. Guests fetch recipes at run time, so no rebuild of the guest is needed.

## Policy and limits

- Wisp: TCP only to ports 80 and 443 (git over https works; ssh and git:// from guests do not); no UDP; no private, loopback or link-local destinations
  (checked on the resolved IP); per WebSocket connection, at most 32 streams to one host and 256 in all.
  nginx accepts its WebSocket only with your page's Origin, which stops other web pages but not
  scripts: it is a public proxy on the server's IP within that policy.
- Signaling: Origin-checked, 64 KiB messages, 500 rooms, 32 joiners per room, nothing stored. A room
  id is sha256 of a secret the host's browser keeps, so only that browser can hold its room.
- WebRTC uses public STUN servers and no TURN relay, so some strict networks cannot connect.
