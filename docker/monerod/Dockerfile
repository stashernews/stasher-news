# madebytimo/monerod v0.1.2-2026.12.20 bundles the official monerod
# v0.18.5.5 'Fluorine Fermi' linux-x64 binary. Hash chain verified 2026-12-22:
# release tarball sha256 143522112e46ff2a878e96986302da732fa51a34411e4a3a75e75c3775f82978
# equals the value in the GPG-signed release hash list (signature checked with
# binaryfate's key from the monero repo; list fetched from getmonero.org over TLS);
# the tarball's extracted monerod and the image's /opt/monero/monerod are both
# sha256 f3feea0d0263977d13e7239f9b016ce4e99ffd3e46443c0c64693966cef0fddc
# (bit-identical). Candidate image digest:
# sha256:75c54578247ef1ffc34b54fe031a4e575ce41d10e60b11d2651f13650939cc98.
# Verify in a built image: /opt/monero/monerod --version
# Tag scheme is the image's own version + build date, NOT the monero version —
# bump deliberately and re-check --version whenever this tag changes.
# Since 2026-12 the release tarballs download from
# downloads.getmonero.org/cli/<filename>; the bare /<filename> path is gone.
FROM madebytimo/monerod:v0.1.2-2026.12.20

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
