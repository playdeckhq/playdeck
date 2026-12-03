#!/bin/sh
# The outbound-intercept CA exists only at runtime, so it is trusted here and never baked into the image
# (containers/configuration/outbound-traffic, "Trust the CA certificate").
set -eu

CA_SOURCE=/etc/cloudflare/certs/cloudflare-containers-ca.crt
CA_TARGET=/usr/local/share/ca-certificates/cloudflare-containers-ca.crt

# The Durable Object registers the HTTPS intercept before start(), so the file should already be here; 50 x 0.1 s
# covers a slow mount without hiding a real ordering bug.
attempt=0
while [ ! -s "$CA_SOURCE" ] && [ "$attempt" -lt 50 ]; do
	sleep 0.1
	attempt=$((attempt + 1))
done

if [ -s "$CA_SOURCE" ]; then
	cp "$CA_SOURCE" "$CA_TARGET"
	update-ca-certificates >/dev/null
	echo installed >/run/computer-ca
else
	# HTTPS through the handler cannot work without it; AgentComputer reports "missing" in its start timing instead of
	# failing, so commands without HTTPS still run.
	echo missing >/run/computer-ca
fi

touch /run/computer-ready
exec sleep infinity
