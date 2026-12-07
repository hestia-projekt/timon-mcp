# Operator notes for this deployment

This file is not in the package `files` list. Do not copy these paths or this host name into `README.md`.

The public URL is `https://timon-mcp.hestia-projekt.com/mcp`. Settings on this machine set `resource` to that URL. Both the daemon plugin and the standalone host answer OAuth from that value. Claude, ChatGPT, and Grok paste that URL only.

Today the vhost sends `/mcp` and the OAuth routes to the daemon. That process lists six tools. `/pilote/mcp` already reaches the standalone host. The URL exposes the full list with OAuth once the vhost sends `/mcp`, `/.well-known/oauth-*`, and `/oauth/*` to the standalone host.

Do not run `ambactos-surface mount` on this vhost: a mount overwrites the hand-written locations.

In `/etc/nginx/sites-available/timon-mcp.hestia-projekt.com`, four locations include `/etc/nginx/snippets/timon-mcp-daemon.conf`. Point them at the host snippet instead. The line to change, in each of these locations, is the `include`:

```nginx
# location ~ ^/\.well-known/oauth-protected-resource(/mcp)?$
# location ~ ^/\.well-known/(oauth-authorization-server|openid-configuration)(/.*)?$
# location ~ ^/oauth/(protected-resource|authorization-server|register|token)$
# location = /mcp
include /etc/nginx/snippets/timon-mcp-host.conf;
```

Leave `location = /pilote/mcp` on the host snippet, leave `location = /api/triggers/hooks/gh-workspace-app` on the daemon snippet, and leave `location /` on the Ambactos gateway.

Consent must use the same store. In `/etc/nginx/sites-available/timon-mcp-authorize-local`, the `location = /oauth/authorize` block proxies to the daemon. Change that one line to `proxy_pass http://127.0.0.1:3098;`.

Reload nginx after both edits. Tokens already issued by the daemon are not in the host database: each OAuth client registers and consents again. Until that reload, `/mcp` is the six plugin tools, and `/pilote/mcp` is the full list for a static bearer only.

The standalone host already serves OAuth on the loopback, because it calls `apply()`. `GET http://127.0.0.1:3098/api/plugins/timon-mcp/oauth/protected-resource` and `GET http://127.0.0.1:3098/api/plugins/timon-mcp/oauth/authorization-server` answer 200 when `public_url`, `issuer`, and `resource` are set. The public well-known URLs answer from the daemon until the vhost change above.

The consent page is behind the Ambactos gateway. Claude and ChatGPT open the Ambactos login, then the consent page. The account needs the right `timon`, and the address must be on `email_allowlist`.
