from pathlib import Path

ROOT_DIRECTORY = Path(__file__).resolve().parents[2]


def _read_example_environment() -> dict[str, str]:
    values: dict[str, str] = {}
    for line in (ROOT_DIRECTORY / ".env.example").read_text().splitlines():
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", maxsplit=1)
        values[key] = value
    return values


def test_test_database_uses_an_isolated_service_and_database() -> None:
    environment = _read_example_environment()

    assert (
        environment["TEST_MIGRATION_DATABASE_URL"]
        != environment["MIGRATION_DATABASE_URL"]
    )
    assert environment["TEST_DATABASE_URL"] != environment["DATABASE_URL"]
    assert (
        "@postgres-test:5432/trace_test" in environment["TEST_MIGRATION_DATABASE_URL"]
    )
    assert "@postgres-test:5432/trace_test" in environment["TEST_DATABASE_URL"]


def test_compose_defines_a_test_database_and_dedicated_migration_runner() -> None:
    compose = (ROOT_DIRECTORY / "compose.yaml").read_text()

    assert "  postgres-test:\n" in compose
    assert "      POSTGRES_DB: trace_test" in compose
    assert "  migrate-test:\n" in compose
    assert "TEST_MIGRATION_DATABASE_URL" in compose


def test_production_vault_workers_start_through_their_token_loading_scripts() -> None:
    import yaml

    compose = yaml.safe_load((ROOT_DIRECTORY / "compose.production.yaml").read_text())

    for name, service in compose["services"].items():
        mounts_vault_token = any(
            secret.get("source") == "vault_runtime_token"
            for secret in service.get("secrets", [])
        )
        command = service.get("command")
        if not mounts_vault_token or command is None:
            continue
        # Vault encryption reads AUTH_VAULT_TOKEN, which only the start scripts
        # derive from the mounted AUTH_VAULT_TOKEN_FILE.
        assert command[0].startswith("./start-"), name
        assert (ROOT_DIRECTORY / "backend" / command[0]).is_file(), name


def _nginx_location(https: str, path: str) -> str | None:
    import re

    block = re.search(
        rf"location = {re.escape(path)} \{{(?P<body>[^}}]*)\}}", https, re.DOTALL
    )
    return block["body"] if block else None


def test_nginx_takes_no_source_uploads() -> None:
    import re

    https = (ROOT_DIRECTORY / "config/nginx/https.conf").read_text()
    # A local review sends only a fingerprint, so the default limit is enough.
    assert _nginx_location(https, "/api/v1/reviews") is None
    # Avatar uploads get a small explicit cap that still fits the backend's own.
    from agents.avatar import MAX_AVATAR_BYTES

    avatar_block = re.search(
        r"location ~ \^/api/v1/agents/\[\^/\]\+/avatar\$ \{(?P<body>[^}]*)\}",
        https,
        re.DOTALL,
    )
    assert avatar_block is not None
    avatar_limit = re.search(r"client_max_body_size (\d+)k;", avatar_block["body"])
    assert avatar_limit is not None
    assert int(avatar_limit[1]) * 1024 >= MAX_AVATAR_BYTES + 4 * 1024
    # Every other backend route keeps NGINX's default request body limit.
    assert https.count("client_max_body_size") == 1


def test_nginx_upgrades_the_device_websocket() -> None:
    from device_bridge.routes import DEVICE_PATH

    https = (ROOT_DIRECTORY / "config/nginx/https.conf").read_text()
    block = _nginx_location(https, DEVICE_PATH)

    assert block is not None
    assert "include /etc/nginx/trace/backend-proxy.conf;" in block
    assert "proxy_http_version 1.1;" in block
    assert "proxy_set_header Upgrade $http_upgrade;" in block
    assert 'proxy_set_header Connection "upgrade";' in block
    # Repeating a directive of the included file would stop NGINX from starting.
    assert "proxy_read_timeout" not in block


def test_the_workers_that_reach_a_desktop_are_given_redis() -> None:
    import yaml

    for name in ("compose.yaml", "compose.production.yaml"):
        services = yaml.safe_load((ROOT_DIRECTORY / name).read_text())["services"]
        for worker in ("review-dispatch-worker", "review-execution-worker"):
            service = services[worker]
            assert "REDIS_URL" in service["environment"], (name, worker)
            assert "redis" in service["depends_on"], (name, worker)
            assert "data" in service["networks"], (name, worker)
