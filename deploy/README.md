# unhost host setup (unhost.tim.fish)

The page is static: `deploy.sh` builds it against an unkernel release (whose kernel and
distro images the build copies into the output) and rsyncs it to nginx. Guest networking
goes through a Wisp proxy on the same host, at `wss://<origin>/wisp/` (web/src/net.ts).

| File | On the host |
| --- | --- |
| `nginx-unhost.conf` | `/etc/nginx/sites-available/unhost.conf` (as deployed, with certbot's TLS lines) |
| `nginx-unhost-headers.conf` | `/etc/nginx/snippets/unhost-headers.conf` (COOP/COEP/CORP, included per location) |
| `unhost-wisp.service` | `/etc/systemd/system/unhost-wisp.service` (user `unhost`, 127.0.0.1:5001) |
| `wisp-config.json` | `/opt/unhost/wisp/config.json` (`npm i @mercuryworkshop/wisp-js@0.5.3` in `/opt/unhost/wisp`) |

New host, once: create the `unhost` system user, install wisp-js and the files above,
`systemctl enable --now unhost-wisp`, enable the nginx site with only the HTTP block, then
`certbot --nginx -d <name> --redirect`.

Wisp policy: TCP only to ports 80, 443, 22, 9418; no UDP; no private, loopback or
link-local destinations (checked on the resolved IP); per WebSocket connection, at most 32 streams to one destination host and 256 in all (nothing caps the number of
connections). nginx accepts the WebSocket only with `Origin: https://unhost.tim.fish`, which
stops other web pages but not scripts, so this is a public proxy on the host's IP within
that policy.
