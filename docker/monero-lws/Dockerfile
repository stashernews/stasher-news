FROM ghcr.io/vtnerd/monero-lws:v1.0.6@sha256:fd06b22df032750a95e9bbc783dc6fe1912dc8346c429341a43e4ae18cdcc173

USER root

RUN command -v openssl >/dev/null 2>&1 || \
    (apt-get update && apt-get install -y --no-install-recommends openssl \
     && rm -rf /var/lib/apt/lists/*)

RUN command -v curl >/dev/null 2>&1 || \
    (apt-get update && apt-get install -y --no-install-recommends curl \
     && rm -rf /var/lib/apt/lists/*)

RUN mkdir -p /keys && chown monero-lws:monero-lws /keys

COPY gen-keys.sh   /usr/local/bin/gen-keys.sh
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/gen-keys.sh /usr/local/bin/entrypoint.sh

USER monero-lws
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
