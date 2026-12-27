#!/usr/bin/env python3
"""
plugNmeet recorder — local TCP forwarder.

WHY THIS EXISTS
    The plugNmeet web client is told two "localhost" URLs that only exist on
    the machine running the browser:

      * the LiveKit signalling host — plugNmeet rewrites livekit_info.host
        "host.docker.internal" -> "localhost" for the client copy
        (pkg/models/nats_user_event.go:130);
      * the NATS websocket — nats_info.nats_ws_urls is handed to the client
        verbatim (pkg/controllers/auth.go:206).

    For the user's browser "localhost" is the Windows host, where LiveKit
    (published on 7883) and the Acadynex nginx (published on 8080) really are
    listening. For the RECORDER's headless Chrome, "localhost" is the recorder
    CONTAINER's own loopback, where neither is listening — so the recording
    never joins the room and every recording fails with "websocket url timeout
    reached" (pkg/recorder/chrome.go:125).

    This forwarder binds those two ports inside the recorder container and
    relays them to the compose services:

        127.0.0.1:8080 -> frontend:80    nginx: the classroom AND /ws (NATS)
        127.0.0.1:7883 -> livekit:7880   LiveKit signalling (SFU)

    The browser is not affected: it keeps using the host's published ports.

WHY IT RUNS INSIDE THE RECORDER
    The obvious alternative — a sidecar container with
    `network_mode: service:plugnmeet-recorder` — shares the recorder's network
    namespace, which is REPLACED every time the recorder container is
    recreated. The sidecar then keeps the OLD namespace and the forwards stop
    working (verified: after `docker compose up --force-recreate
    plugnmeet-recorder` the sidecar answered on a namespace the recorder no
    longer used, and every request was refused). Running the forwarder inside
    the recorder removes that ordering dependency entirely.

    The upstream entrypoint starts pulseaudio and then execs the recorder, so
    the forwarder is started as a Compose `post_start` hook instead of
    replacing the entrypoint.

IPV6
    musl's resolver returns the ::1 address for "localhost" FIRST, and Chrome
    tries it before 127.0.0.1. Each port is therefore bound on both stacks.
"""

import socket
import sys
import threading

# (listen port, target host, target port)
ROUTES = [
    (8080, "frontend", 80),
    (7883, "livekit", 7880),
]

CONNECT_TIMEOUT = 10


def pump(src, dst):
    """Copy bytes from src to dst until either side closes."""
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    finally:
        for s in (src, dst):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def handle(client, host, port):
    try:
        upstream = socket.create_connection((host, port), timeout=CONNECT_TIMEOUT)
    except OSError as exc:
        print(f"forwarder: cannot reach {host}:{port}: {exc}", file=sys.stderr, flush=True)
        client.close()
        return

    client.settimeout(None)
    upstream.settimeout(None)
    threading.Thread(target=pump, args=(client, upstream), daemon=True).start()
    threading.Thread(target=pump, args=(upstream, client), daemon=True).start()


def serve(port, host, target_port):
    for family, address in ((socket.AF_INET, ("127.0.0.1", port)),
                            (socket.AF_INET6, ("::1", port))):
        try:
            srv = socket.socket(family, socket.SOCK_STREAM)
        except OSError as exc:
            print(f"forwarder: cannot create {family} socket on {port}: {exc}",
                  file=sys.stderr, flush=True)
            continue
        try:
            srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if family == socket.AF_INET6:
                srv.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
            srv.bind(address)
            srv.listen(128)
        except OSError as exc:
            print(f"forwarder: cannot bind {address}: {exc}", file=sys.stderr, flush=True)
            srv.close()
            continue
        print(f"forwarder: {address[0]}:{port} -> {host}:{target_port}", flush=True)

        def acceptor(srv=srv, host=host, target_port=target_port):
            while True:
                try:
                    client, _ = srv.accept()
                except OSError:
                    return
                threading.Thread(target=handle,
                                 args=(client, host, target_port), daemon=True).start()

        threading.Thread(target=acceptor, daemon=True).start()


def main():
    for port, host, target_port in ROUTES:
        serve(port, host, target_port)
    threading.Event().wait()


if __name__ == "__main__":
    main()
