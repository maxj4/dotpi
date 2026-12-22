"""Harbor agent that runs pi with one of the setups from bench/setup.ts.

Use it for vanilla pi as well: Harbor's own pi agent skips the usage entries that
pi writes for subagents and cache warming, so its costs come out too low.
"""

import asyncio
import json
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Literal, override

from pydantic import Field

from harbor.agents.installed.pi import Pi, PiOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.trajectories import Metrics

BENCH_DIR = Path(__file__).resolve().parent.parent
INSTALL_DIR = "/opt/dotpi-bench"


def _locked_pi_version() -> str:
    """The pi version this repo is tested with, same as in the context check."""
    lock = json.loads((BENCH_DIR.parent / "package-lock.json").read_text())
    return lock["packages"]["node_modules/@earendil-works/pi-coding-agent"]["version"]


class DotpiOptions(PiOptions):
    profile: Literal["vanilla", "package", "headless", "full"] = Field(
        default="headless", description="Which setup to run, see bench/README.md."
    )
    ref: str | None = Field(
        default=None, description="Git ref of this repo. Default: the working tree."
    )
    anthropic_base_url: str | None = Field(
        default=None, description="Send Anthropic requests here, e.g. to a logging proxy."
    )


class Dotpi(Pi):
    options_model = DotpiOptions
    options: DotpiOptions

    # One bundle per setup and process, so all trials of a job run the same code
    # even if the working tree changes in the meantime.
    _bundles: dict[tuple[str | None, ...], tempfile.TemporaryDirectory] = {}
    _bundle_lock = asyncio.Lock()

    def __init__(self, *args: Any, version: str | None = None, **kwargs: Any):
        super().__init__(*args, version=version or _locked_pi_version(), **kwargs)

    @staticmethod
    @override
    def name() -> str:
        return "dotpi"

    async def _bundle(self) -> Path:
        options = self.options
        key = (options.profile, options.ref, options.anthropic_base_url)
        async with self._bundle_lock:
            if key not in self._bundles:
                directory = tempfile.TemporaryDirectory(prefix="dotpi-bundle-")
                command = ["node", "--experimental-strip-types", "--no-warnings", str(BENCH_DIR / "bundle.ts")]
                command += ["--profile", options.profile, "--out", directory.name, "--install-dir", INSTALL_DIR]
                if options.ref:
                    command += ["--ref", options.ref]
                if options.anthropic_base_url:
                    command += ["--anthropic-base-url", options.anthropic_base_url]
                result = await asyncio.to_thread(subprocess.run, command, capture_output=True, text=True)
                if result.returncode != 0:
                    raise RuntimeError(f"bench/bundle.ts failed: {result.stderr}")
                self._bundles[key] = directory
            return Path(self._bundles[key].name)

    @override
    async def configure(self, environment: BaseEnvironment) -> None:
        if self.mcp_servers or self.model_connection.execution_base_url:
            # Harbor would point pi to a config directory of its own, and the setup would silently not be used.
            raise ValueError(
                "MCP servers and custom endpoints from Harbor replace the setup. Unset ANTHROPIC_BASE_URL "
                "(use the anthropic_base_url kwarg instead) and don't pass --mcp-config or --base-url."
            )
        await super().configure(environment)
        bundle = await self._bundle()
        await self.exec_as_root(environment, command=f"mkdir -p {INSTALL_DIR}")
        await environment.upload_dir(bundle, INSTALL_DIR)
        await self.exec_as_root(environment, command=f"chmod -R a+rwX {INSTALL_DIR}")
        await self.exec_as_agent(
            environment,
            command=(
                f"set -e; . ~/.nvm/nvm.sh; agent=~/.pi/agent; mkdir -p $agent; cp -r {INSTALL_DIR}/agent/. $agent/; "
                f"if [ -f {INSTALL_DIR}/verify-gate.json ] && [ -f tsconfig.json ]; then "
                f'sed "s#@ROOT@#$PWD#" {INSTALL_DIR}/verify-gate.json > $agent/verify-gate.json; fi; '
                f"if [ -d {INSTALL_DIR}/packages ]; then cd {INSTALL_DIR}/packages; "
                "npm ci --ignore-scripts --legacy-peer-deps --no-audit --no-fund --loglevel=error; fi"
            ),
        )

    @override
    def _accounting_metrics(self, events: list[tuple[int, dict[str, Any]]], copied_until: int) -> list[Metrics]:
        metrics = super()._accounting_metrics(events, copied_until)
        for position, event in events:
            if position > copied_until and event.get("type") == "usage":
                if (extra := self._metrics_from_usage(event.get("usage"))) is not None:
                    metrics.append(extra)
        return metrics
