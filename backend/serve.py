"""Run the API in production, finishing open requests before it exits.

On SIGTERM Uvicorn stops accepting connections and waits for the responses it
has started.  A notification stream never finishes by itself, so streams are
ended first; otherwise the container is killed when its stop period runs out,
along with anything still in flight and the shutdown work after it.
"""

from __future__ import annotations

import socket
import sys
from typing import Any

import uvicorn

from notifications.stream import broker

# The longest an open request may take once a restart begins.  NGINX gives up on
# a silent upstream after 60 seconds (proxy_read_timeout).  The backend's
# stop_grace_period in compose.production.yaml must stay longer than this.
DRAIN_SECONDS = 60


class DrainingServer(uvicorn.Server):
    async def shutdown(self, sockets: list[socket.socket] | None = None) -> None:
        broker.close_streams()
        await super().shutdown(sockets)


def build_server(
    app: Any = "main:app", *, host: str = "0.0.0.0", port: int = 8000
) -> DrainingServer:
    return DrainingServer(
        uvicorn.Config(
            app,
            host=host,
            port=port,
            timeout_graceful_shutdown=DRAIN_SECONDS,
        )
    )


def main() -> None:
    server = build_server()
    server.run()
    if not server.started:
        # As the uvicorn command does, so Docker's restart policy applies.
        sys.exit(3)


if __name__ == "__main__":
    main()
